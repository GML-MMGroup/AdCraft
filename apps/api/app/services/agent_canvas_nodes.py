"""Node lifecycle rules for Agent Canvas V1 authoring."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timezone
from hashlib import sha256
from typing import Literal
from uuid import uuid4

from sqlalchemy import Connection

from app.persistence.agent_canvas_repository import (
    AgentCanvasWorkflowRepository,
    _has_managed_prompt_preparation,
    repeat_if_overtaken,
)
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import (
    node_text,
    AgentCanvasWorkflowV2,
    CanvasBindingV2,
    CanvasNodeCreateRequestV2,
    CanvasNodePatchRequestV2,
    CanvasNodeRestoreResponseV2,
    CanvasNodeV2,
    USER_AUTHORING_ORIGIN,
    USER_AUTHORING_ORIGIN_KEY,
)
from app.schemas.agent_canvas_editing import default_editing_content
from app.persistence.agent_canvas_editing_default_export_repository import DEFAULT_EXPORT_INTENT
from app.schemas.agent_canvas_prompt_preparation import NodePromptPreparationV1
from app.schemas.agent_canvas_role_prompt_preparation import (
    NODE_PROMPT_MAX_CHARACTERS,
    EditablePromptProjectionV1,
)
from app.schemas.agent_canvas_video_parameters import CanvasParameterProvenanceV2
from app.services.agent_canvas_authoring_validation import validate_node_patch
from app.services.agent_canvas_node_change_authority import creative_node_inputs_changed, same_json
from app.services.agent_canvas_outside_calls import provider_enabled
from app.services.agent_canvas_prompt_projection_lag import (
    projection_consistency,
)
from app.services.model_selection import ModelSelectionService
from app.services.agent_canvas_video_subtitles import with_managed_video_subtitles


class AgentCanvasNodeService:
    """Apply visible node lifecycle invariants before persistence."""

    def __init__(
        self,
        repository: AgentCanvasWorkflowRepository,
        *,
        model_selection: ModelSelectionService | None = None,
        candidate_validator: Callable[[AgentCanvasWorkflowV2], None] | None = None,
    ) -> None:
        self._repository = repository
        self._model_selection = model_selection
        self._candidate_validator = candidate_validator

    def create(
        self,
        workflow_id: str,
        request: CanvasNodeCreateRequestV2,
        *,
        expected_revision: int,
        user_authored: bool = False,
    ) -> CanvasNodeV2:
        validate_prompt_length(request.generation_prompt, request.summary_prompt)
        now = datetime.now(timezone.utc)
        workflow = self._repository.get_workflow(workflow_id)
        normalized_generation_prompt = normalize_manual_generation_prompt(request.generation_prompt)
        node = CanvasNodeV2(
            node_id=f"node_{uuid4().hex}",
            workflow_id=workflow_id,
            node_type=request.node_type,
            creative_role=request.creative_role,
            title=request.title,
            status=_initial_status(request),
            summary_prompt=request.summary_prompt,
            generation_prompt=normalized_generation_prompt,
            structured_content=(
                default_editing_content()
                if request.node_type == "editing" and not request.structured_content
                else request.structured_content
            ),
            model_selection_mode=request.model_selection_mode,
            model_ref=request.model_ref,
            parameters=request.parameters,
            parameter_provenance=_manual_parameter_provenance(request.parameters),
            prompt_context_snapshot_id=None,
            output_asset_id=request.source_asset_id,
            position=request.position,
            revision=1,
            error=None,
            prompt_preparation=_initial_prompt_preparation(request, now),
            # Canvas-created nodes belong to the user and stay outside Agent journeys.
            metadata={
                **({USER_AUTHORING_ORIGIN_KEY: USER_AUTHORING_ORIGIN} if user_authored else {}),
                **({DEFAULT_EXPORT_INTENT: True} if request.node_type == "editing" else {}),
            },
            created_at=now,
            updated_at=now,
        )
        if normalized_generation_prompt is not None:
            node = node.model_copy(
                update={
                    "prompt_presentation": _editable_prompt_projection(
                        normalized_generation_prompt,
                        source="user_edited",
                        revision=1,
                    )
                }
            )
        bindings: tuple[CanvasBindingV2, ...] = ()
        if self._model_selection is not None:
            self._model_selection.validate_authoring(
                node,
                provider_required=provider_enabled(self._repository.database, workflow_id),
            )
            node = node.model_copy(
                update={"model_summary": self._model_selection.summary_for(node.model_ref)}
            )
        if self._candidate_validator is not None:
            self._candidate_validator(
                workflow.model_copy(
                    update={
                        "nodes": (*workflow.nodes, node),
                        "bindings": (*workflow.bindings, *bindings),
                    }
                )
            )
        self._repository.add_node_with_bindings(
            node,
            bindings,
            expected_revision=expected_revision,
        )
        return self._repository.get_node(workflow_id, node.node_id)

    def patch(
        self,
        workflow_id: str,
        node_id: str,
        request: CanvasNodePatchRequestV2,
        *,
        expected_revision: int,
        expected_node_revision: int | None = None,
        transaction: Connection | None = None,
    ) -> CanvasNodeV2:
        validate_prompt_length(request.generation_prompt, request.summary_prompt)
        return repeat_if_overtaken(
            lambda: self._patch(
                workflow_id,
                node_id,
                request,
                expected_revision=expected_revision,
                expected_node_revision=expected_node_revision,
                transaction=transaction,
            )
        )

    def _patch(
        self,
        workflow_id: str,
        node_id: str,
        request: CanvasNodePatchRequestV2,
        *,
        expected_revision: int,
        expected_node_revision: int | None = None,
        transaction: Connection | None = None,
    ) -> CanvasNodeV2:
        current = self._repository.get_node(workflow_id, node_id)
        if expected_node_revision is not None and current.revision != expected_node_revision:
            raise V2PersistenceError(
                "node_revision_conflict",
                "This Node changed since the draft was loaded. Review the latest version before saving.",
                stage="agent_canvas_nodes",
            )
        workflow = self._repository.get_workflow(workflow_id)
        changes = request.model_dump(exclude_unset=True)
        if "generation_prompt" in changes:
            changes["generation_prompt"] = normalize_manual_generation_prompt(
                request.generation_prompt
            )
            if current.execution_mode == "source_only" and current.generation_prompt == "":
                changes["generation_prompt"] = changes["generation_prompt"] or ""
        current_values = current.model_dump(mode="python")
        changes = {
            key: value
            for key, value in changes.items()
            if not same_json(value, current_values[key])
        }
        if not changes:
            self._repository.update_node(
                current,
                expected_revision=expected_revision,
                expected_node_revision=current.revision,
                expected_updated_at=current.updated_at,
                node_scoped=expected_node_revision is not None,
                transaction=transaction,
            )
            return self._repository.get_node(workflow_id, node_id, connection=transaction)
        if (
            "generation_prompt" not in request.model_fields_set
            and current.prompt_presentation is not None
            and current.prompt_preparation.status == "ready"
        ):
            _validate_inherited_prompt_projection(current)
        if "position" in changes:
            changes["position"] = request.position
        now = datetime.now(timezone.utc)
        creative_change = creative_node_inputs_changed(current, current.model_copy(update=changes))
        provider_required = provider_enabled(self._repository.database, workflow_id, node_id)
        if (
            provider_required
            and _has_managed_prompt_preparation(current)
            and current.prompt_preparation.status in {"queued", "working"}
            and (
                creative_change
                or bool({"parameters", "model_selection_mode", "model_ref"} & changes.keys())
            )
        ):
            raise V2PersistenceError(
                "prompt_preparation_in_progress",
                "Prompt preparation is still in progress.",
                stage="agent_canvas_nodes",
            )
        source_only_product = (
            current.node_type == "image"
            and current.creative_role == "product"
            and current.execution_mode == "source_only"
            and current.metadata.get("source_input_kind") in {"main", "multiview"}
        )
        if source_only_product:
            immutable_changes = {
                "model_selection_mode",
                "model_ref",
                "parameters",
                "structured_content",
            } & changes.keys()
            if immutable_changes:
                raise V2PersistenceError(
                    "ready_node_immutable",
                    "Source-only Product Nodes only allow generation prompt text edits.",
                    stage="agent_canvas_nodes",
                )
        if "parameters" in changes:
            changes["parameter_provenance"] = _manual_parameter_provenance(request.parameters or {})
        creative_prompt_edited = "generation_prompt" in changes
        subtitle_prompt_changed = False
        if (
            current.node_type == "video"
            and current.execution_mode != "source_only"
            and (
                "generation_prompt" in changes
                or (
                    "parameters" in changes
                    and changes["parameters"].get("generate_subtitles", True)
                    != current.parameters.get("generate_subtitles", True)
                )
            )
        ):
            video_prompt = changes.get("generation_prompt", current.generation_prompt)
            if isinstance(video_prompt, str) and video_prompt.strip():
                parameters = changes.get("parameters", current.parameters)
                subtitle_prompt = with_managed_video_subtitles(video_prompt, parameters)
                validate_prompt_length(subtitle_prompt)
                subtitle_prompt_changed = subtitle_prompt != video_prompt
                changes["generation_prompt"] = subtitle_prompt
        prompt_source = (
            current.prompt_presentation.source
            if subtitle_prompt_changed
            and not creative_prompt_edited
            and current.prompt_presentation is not None
            else "user_edited"
        )
        if "generation_prompt" in changes:
            normalized_prompt = normalize_manual_generation_prompt(changes["generation_prompt"])
            changes["generation_prompt"] = (
                "" if normalized_prompt is None and source_only_product else normalized_prompt
            )
            changes["prompt_presentation"] = (
                _editable_prompt_projection(
                    normalized_prompt,
                    source=prompt_source,
                    revision=current.revision + 1,
                    prior=current.prompt_presentation,
                )
                if normalized_prompt is not None
                else None
            )
        if _has_managed_prompt_preparation(current) and creative_change:
            changes["prompt_context_snapshot_id"] = None
            changes["metadata"] = {
                key: value
                for key, value in current.metadata.items()
                if not key.startswith("prompt_")
                and key not in {"prepared_reference_snapshots", "editable_prompt_projection"}
            }
            visible_prompt = changes.get("generation_prompt", current.generation_prompt)
            if isinstance(visible_prompt, str) and visible_prompt.strip():
                normalized_visible_prompt = visible_prompt.strip()
                changes["generation_prompt"] = normalized_visible_prompt
                changes["prompt_preparation"] = _ready_prompt_preparation(
                    normalized_visible_prompt,
                    now,
                )
                changes["prompt_presentation"] = _editable_prompt_projection(
                    normalized_visible_prompt,
                    source=prompt_source,
                    revision=current.revision + 1,
                    prior=current.prompt_presentation,
                )
            else:
                changes["generation_prompt"] = None
                changes["prompt_preparation"] = NodePromptPreparationV1.waiting_user(updated_at=now)
                changes["prompt_presentation"] = None
        elif "generation_prompt" in changes and not source_only_product:
            if changes["generation_prompt"] is None:
                changes["prompt_preparation"] = NodePromptPreparationV1.waiting_user(updated_at=now)
            elif not _has_managed_prompt_preparation(current):
                changes["prompt_preparation"] = _ready_prompt_preparation(
                    str(changes["generation_prompt"]),
                    now,
                )
        status = (
            current.status
            if source_only_product
            else validate_node_patch(
                status=current.status,
                node_type=current.node_type,
                current=current.model_dump(mode="python"),
                changes=changes,
            )
        )
        updated = current.model_copy(
            update={
                **changes,
                "status": status,
                "revision": current.revision + 1,
                "updated_at": now,
            }
        )
        if self._model_selection is not None:
            self._model_selection.validate_authoring(
                updated, provider_required=provider_required, previous_model_ref=current.model_ref
            )
            updated = updated.model_copy(
                update={"model_summary": self._model_selection.summary_for(updated.model_ref)}
            )
        if self._candidate_validator is not None:
            self._candidate_validator(
                workflow.model_copy(
                    update={
                        "nodes": tuple(
                            updated if item.node_id == node_id else item for item in workflow.nodes
                        )
                    }
                )
            )
        self._repository.update_node(
            updated,
            expected_revision=expected_revision,
            expected_node_revision=current.revision,
            expected_updated_at=current.updated_at,
            node_scoped=expected_node_revision is not None,
            transaction=transaction,
            prompt_revision_intent="author" if "prompt_presentation" in changes else "carry",
            update_position="position" in changes,
        )
        return self._repository.get_node(workflow_id, node_id, connection=transaction)

    def restore(
        self,
        workflow_id: str,
        node_id: str,
        *,
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
        project_workflow: Callable[[AgentCanvasWorkflowV2], AgentCanvasWorkflowV2] | None = None,
    ) -> CanvasNodeRestoreResponseV2:
        return self._repository.restore_node(
            workflow_id,
            node_id,
            expected_revision=expected_revision,
            idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint,
            project_workflow=project_workflow,
        )

    def delete(
        self,
        workflow_id: str,
        node_id: str,
        *,
        expected_revision: int,
    ) -> AgentCanvasWorkflowV2:
        workflow = self._repository.get_workflow(workflow_id)
        if self._candidate_validator is not None:
            self._candidate_validator(
                workflow.model_copy(
                    update={
                        "nodes": tuple(item for item in workflow.nodes if item.node_id != node_id),
                        "bindings": tuple(
                            binding
                            for binding in workflow.bindings
                            if getattr(binding.source, "source_node_id", None) != node_id
                            and binding.target_node_id != node_id
                        ),
                    }
                )
            )
        return self._repository.delete_node(
            workflow_id,
            node_id,
            expected_revision=expected_revision,
        )


def _initial_status(request: CanvasNodeCreateRequestV2) -> str:
    if request.source_asset_id is not None:
        return "ready"
    return validate_node_patch(
        status="draft",
        node_type=request.node_type,
        current={},
        changes={"structured_content": request.structured_content},
    )


def validate_prompt_length(generation: str | None, summary: str | None = None) -> None:
    for name, value in (("Generation prompt", generation), ("Summary prompt", summary)):
        if value and len(value) > NODE_PROMPT_MAX_CHARACTERS:
            raise V2PersistenceError(
                "node_prompt_too_long",
                f"{name} must contain at most {NODE_PROMPT_MAX_CHARACTERS} characters.",
                stage="agent_canvas_nodes",
            )


def normalize_manual_generation_prompt(value: str | None) -> str | None:
    """Normalize user-authored prompt text at the persistence boundary."""

    if value is None:
        return None
    normalized = value.strip()
    return normalized or None


def _initial_prompt_preparation(
    request: CanvasNodeCreateRequestV2,
    now: datetime,
) -> NodePromptPreparationV1:
    prompt = normalize_manual_generation_prompt(request.generation_prompt)
    if not prompt and request.node_type in {"text", "script"}:
        prompt = (node_text(request.structured_content) or "").strip() or None
    if not prompt and request.source_asset_id is not None:
        prompt = request.source_asset_id
    if prompt:
        return _ready_prompt_preparation(prompt, now)
    return NodePromptPreparationV1.waiting_user(updated_at=now)


def _ready_prompt_preparation(
    prompt: str,
    now: datetime,
) -> NodePromptPreparationV1:
    normalized_prompt = normalize_manual_generation_prompt(prompt)
    if normalized_prompt is None:
        return NodePromptPreparationV1.waiting_user(updated_at=now)
    return NodePromptPreparationV1(
        status="ready",
        operation_id=None,
        attempt_no=0,
        context_snapshot_id=None,
        prompt_digest=sha256(normalized_prompt.encode("utf-8")).hexdigest(),
        error=None,
        updated_at=now,
    )


def _editable_prompt_projection(
    text: str,
    *,
    source: Literal["agent_authored", "deterministic_projection", "user_edited"],
    revision: int,
    prior: EditablePromptProjectionV1 | None = None,
) -> EditablePromptProjectionV1:
    return EditablePromptProjectionV1(
        text=text,
        locale=prior.locale if prior is not None else "und",
        source=source,
        revision=revision,
        brief_digest=prior.brief_digest if prior is not None else None,
        prompt_digest=f"sha256:{sha256(text.encode('utf-8')).hexdigest()}",
    )


def _validate_inherited_prompt_projection(node: CanvasNodeV2) -> None:
    if projection_consistency(node) == "conflict":
        raise V2PersistenceError(
            "prompt_revision_conflict",
            "The editable prompt projection does not match the Node revision.",
            stage="agent_canvas_nodes",
        )


def _manual_parameter_provenance(
    parameters: dict[str, object],
) -> dict[str, CanvasParameterProvenanceV2]:
    return {
        field: CanvasParameterProvenanceV2(
            origin="manual",
            requested_value=value,
            effective_value=value,
        )
        for field, value in parameters.items()
        if isinstance(value, (str, int, float, bool))
    }


def _copy_incoming_bindings(
    workflow: AgentCanvasWorkflowV2,
    *,
    source_node_id: str,
    target_node_id: str,
    now: datetime,
) -> tuple[CanvasBindingV2, ...]:
    return tuple(
        binding.model_copy(
            update={
                "binding_id": f"binding_{uuid4().hex}",
                "target_node_id": target_node_id,
                "created_at": now,
                "updated_at": now,
            }
        )
        for binding in workflow.bindings
        if binding.target_node_id == source_node_id
    )
