"""Typed binding validation and immutable input resolution for Agent Canvas."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
from uuid import uuid4

from app.persistence.agent_canvas_repository import (
    AgentCanvasDocumentRepository,
    AgentCanvasWorkflowRepository,
)
from app.persistence.agent_canvas_requirement_repository import (
    AgentCanvasRequirementRepository,
)
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import (
    CanvasBindingCreateRequestV2,
    CanvasBindingRestoreRequestV2,
    CanvasMutationResponseV2,
    CanvasBindingPatchRequestV2,
    CanvasBindingMutationResponseV2,
    CanvasBindingSourceNodeV2,
    CanvasBindingSourceImageAssetV2,
    CanvasBindingV2,
    AgentCanvasPromptContextSnapshotV2,
    AgentCanvasWorkflowV2,
    ProjectAssetSummaryV2,
    ResolvedInputSnapshotV2,
    ResolvedMediaInputSnapshotV2,
    ResolvedTextInputSnapshotV2,
    StorageAccessDescriptorV2,
)
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingNodeContentV2,
    EditingVideoEntryV2,
)
from app.schemas.agent_canvas_runtime import NodeRunBindingSnapshotV2
from app.services.agent_canvas_authoring_validation import (
    BindingValidationState,
    validate_node_binding,
)
from app.services.agent_canvas_connection_policy import AgentCanvasConnectionPolicyService
from app.services.agent_canvas_outside_calls import provider_enabled
from app.services.agent_canvas_reference_semantics import AgentCanvasReferenceSemanticPolicy


@dataclass(frozen=True, slots=True)
class ResolvedRunInputs:
    """Resolved runnable inputs plus bounded optional-source omissions."""

    inputs: tuple[ResolvedInputSnapshotV2, ...]
    optional_omissions: tuple[dict[str, str], ...] = ()


def _semantic_reference_role(metadata: dict[str, object]) -> str | None:
    value = metadata.get("semantic_reference_role")
    return value if isinstance(value, str) and value else None


class AgentCanvasBindingService:
    """Persist real edges and resolve bounded, storage-backed inputs."""

    def __init__(
        self,
        workflows: AgentCanvasWorkflowRepository,
        documents: AgentCanvasDocumentRepository,
        *,
        asset_resolver: Callable[[str], ProjectAssetSummaryV2],
        asset_version_resolver: Callable[[str, str], ProjectAssetSummaryV2] | None = None,
        asset_version_batch_resolver: (
            Callable[
                [tuple[tuple[str, str], ...]],
                dict[tuple[str, str], ProjectAssetSummaryV2],
            ]
            | None
        ) = None,
        binding_capability_validator: (
            Callable[[object, frozenset[str], int], object] | None
        ) = None,
        connection_policy: AgentCanvasConnectionPolicyService | None = None,
        candidate_validator: Callable[[AgentCanvasWorkflowV2], None] | None = None,
    ) -> None:
        self._workflows = workflows
        self._documents = documents
        self._asset_resolver = asset_resolver
        self._asset_version_resolver = asset_version_resolver
        self._asset_version_batch_resolver = asset_version_batch_resolver
        self._binding_capability_validator = binding_capability_validator
        self._connection_policy = connection_policy or AgentCanvasConnectionPolicyService()
        self._candidate_validator = candidate_validator
        self._reference_semantics = AgentCanvasReferenceSemanticPolicy()
        self._requirements = AgentCanvasRequirementRepository(workflows.database)

    def create(
        self,
        workflow_id: str,
        request: CanvasBindingCreateRequestV2,
        *,
        expected_revision: int,
    ) -> CanvasBindingV2:
        binding = self._prepare_create(workflow_id, request, binding_id=f"binding_{uuid4().hex}")
        self._workflows.add_binding(
            binding, expected_revision=expected_revision, user_authoring=True
        )
        return binding

    def restore(
        self,
        workflow_id: str,
        request: CanvasBindingRestoreRequestV2,
        *,
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
        project_workflow: Callable[[AgentCanvasWorkflowV2], AgentCanvasWorkflowV2] | None = None,
    ) -> CanvasMutationResponseV2:
        return self._workflows.restore_binding(
            workflow_id,
            request.binding_id,
            prepare_binding=lambda: self._prepare_create(
                workflow_id, request, binding_id=request.binding_id
            ),
            expected_revision=expected_revision,
            idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint,
            project_workflow=project_workflow,
        )

    def _prepare_create(
        self,
        workflow_id: str,
        request: CanvasBindingCreateRequestV2,
        *,
        binding_id: str,
    ) -> CanvasBindingV2:
        workflow = self._workflows.get_workflow(workflow_id)
        target = self._workflows.get_node(workflow_id, request.target_node_id)
        character_turnaround_target = (
            target.creative_role == "character"
            and target.structured_content.get("character_asset_kind") == "turnaround"
        )
        incoming = tuple(
            binding for binding in workflow.bindings if binding.target_node_id == target.node_id
        )
        world_setting_source = False
        source_node = None
        if isinstance(request.source, CanvasBindingSourceNodeV2):
            source = self._workflows.get_node(workflow_id, request.source.node_id)
            source_node = source
            if character_turnaround_target and source.execution_mode == "source_only":
                raise V2PersistenceError(
                    "role_reference_mismatch",
                    "Character Turnaround must derive from its Character Main Node.",
                    stage="agent_canvas_binding_service",
                )
            world_setting_source = source.creative_role == "world_setting"
            validate_node_binding(
                bindings=tuple(
                    BindingValidationState(
                        source_node_id=(
                            binding.source.node_id
                            if isinstance(binding.source, CanvasBindingSourceNodeV2)
                            else None
                        ),
                        target_node_id=binding.target_node_id,
                        binding_kind=binding.input_role,
                        semantic_reference_role=_semantic_reference_role(binding.metadata),
                    )
                    for binding in workflow.bindings
                ),
                source_node_id=source.node_id,
                source_node_type=source.node_type,
                source_semantic_role=source.semantic_role,
                target_node_id=target.node_id,
                target_node_type=target.node_type,
                binding_kind=request.input_role,
                semantic_reference_role=_semantic_reference_role(request.metadata),
            )
            policy_decision = self._connection_policy.decide(
                source_node_type=source.node_type,
                target_node_type=target.node_type,
                input_role=request.input_role,
            )
        else:
            if not isinstance(request.source, CanvasBindingSourceImageAssetV2):
                raise _media_incompatible_error()
            if character_turnaround_target:
                raise V2PersistenceError(
                    "role_reference_mismatch",
                    "Character Turnaround must derive from its Character Main Node.",
                    stage="agent_canvas_binding_service",
                )
            asset = (
                self.resolve_asset_version(
                    request.source.asset_id,
                    request.source.source_asset_version_id,
                )
                if request.source.source_asset_version_id is not None
                else self._resolve_asset(request.source.asset_id)
            )
            if asset.media_type != "image":
                raise _media_incompatible_error()
            normalized_source = request.source.model_copy(
                update={"source_asset_version_id": asset.version_id}
            )
            policy_decision = self._connection_policy.decide(
                source_node_type="image",
                target_node_type=target.node_type,
                input_role=request.input_role,
                is_image_asset=True,
            )
        if not policy_decision.accepted or request.input_role != policy_decision.input_role:
            raise _media_incompatible_error()
        _validate_storyboard_visual_anchor_binding(
            request,
            source_node=source_node,
            target_node=target,
        )
        if request.metadata.get("storyboard_reference_purpose") == "sequence_visual_anchor":
            if any(
                binding.metadata.get("storyboard_reference_purpose") == "sequence_visual_anchor"
                for binding in incoming
            ):
                raise V2PersistenceError(
                    "storyboard_visual_anchor_invalid",
                    "A storyboard grid cannot have more than one sequence visual anchor.",
                    stage="agent_canvas_binding_service",
                )
        if (
            self._binding_capability_validator is not None
            and target.node_type in {"image", "video", "audio"}
            and provider_enabled(self._workflows.database, workflow_id, target.node_id)
        ):
            input_types = {
                _binding_input_type(binding.input_role)
                for binding in incoming
                if binding.target_node_id == target.node_id
            }
            input_types.add(_binding_input_type(request.input_role))
            reference_count = sum(
                _binding_input_type(binding.input_role) in {"image", "video", "audio"}
                for binding in incoming
            ) + (1 if policy_decision.input_type in {"image", "video", "audio"} else 0)
            capability_decision = self._binding_capability_validator(
                target,
                frozenset(input_types),
                reference_count,
            )
            if not getattr(capability_decision, "accepted", False):
                if request.metadata.get("storyboard_reference_purpose") == "sequence_visual_anchor":
                    raise V2PersistenceError(
                        "guided_reference_model_incompatible",
                        "The selected model cannot consume the required sequence visual anchor.",
                        stage="agent_canvas_binding_service",
                    )
                raise _binding_model_incompatible_error(capability_decision)
        now = datetime.now(timezone.utc)
        binding = CanvasBindingV2(
            binding_id=binding_id,
            workflow_id=workflow_id,
            source=(
                normalized_source
                if isinstance(request.source, CanvasBindingSourceImageAssetV2)
                else request.source
            ),
            target_node_id=request.target_node_id,
            input_role=policy_decision.input_role or "text_context",
            enabled=request.enabled,
            order=min(
                request.order if request.order is not None else len(incoming),
                len(incoming),
            ),
            label=request.label,
            metadata=self._reference_semantics.external_metadata(
                source_role="world_setting" if world_setting_source else None,
                target_role=target.creative_role,
                metadata=request.metadata,
            ),
            created_at=now,
            updated_at=now,
        )
        if self._candidate_validator is not None:
            self._candidate_validator(
                _candidate_with_reconciled_editing(
                    workflow,
                    bindings=(*workflow.bindings, binding),
                    target_node_id=binding.target_node_id,
                )
            )
        return binding

    def delete(
        self,
        workflow_id: str,
        binding_id: str,
        *,
        expected_revision: int,
    ):
        workflow = self._workflows.get_workflow(workflow_id)
        existing = next((item for item in workflow.bindings if item.binding_id == binding_id), None)
        if existing is None:
            raise V2PersistenceError(
                "binding_not_found",
                "Binding was not found.",
                stage="agent_canvas_binding_service",
            )
        if self._candidate_validator is not None:
            self._candidate_validator(
                _candidate_with_reconciled_editing(
                    workflow,
                    bindings=tuple(
                        item for item in workflow.bindings if item.binding_id != binding_id
                    ),
                    target_node_id=existing.target_node_id,
                )
            )
        return self._workflows.remove_binding(
            workflow_id,
            binding_id,
            expected_revision=expected_revision,
            user_authoring=True,
        )

    def patch(
        self,
        workflow_id: str,
        binding_id: str,
        request: CanvasBindingPatchRequestV2,
        *,
        expected_revision: int,
        idempotency_key: str,
        request_fingerprint: str,
    ) -> CanvasBindingMutationResponseV2:
        workflow = self._workflows.get_workflow(workflow_id)
        existing = next((item for item in workflow.bindings if item.binding_id == binding_id), None)
        if existing is None:
            raise V2PersistenceError(
                "binding_not_found",
                "Binding was not found.",
                stage="agent_canvas_binding_service",
            )
        target = self._workflows.get_node(workflow_id, existing.target_node_id)
        if isinstance(existing.source, CanvasBindingSourceNodeV2):
            source = self._workflows.get_node(workflow_id, existing.source.node_id)
            policy_decision = self._connection_policy.require(
                source_node_type=source.node_type,
                target_node_type=target.node_type,
                input_role=request.input_role or existing.input_role,
            )
        else:
            asset = self._resolve_direct_asset(existing.source)
            if asset.media_type != "image":
                raise _media_incompatible_error()
            policy_decision = self._connection_policy.require(
                source_node_type="image",
                target_node_type=target.node_type,
                input_role=request.input_role or existing.input_role,
                is_image_asset=True,
            )
        incoming = tuple(
            item for item in workflow.bindings if item.target_node_id == existing.target_node_id
        )
        order = request.order if request.order is not None else existing.order
        updated = existing.model_copy(
            update={
                "input_role": policy_decision.input_role or existing.input_role,
                "enabled": request.enabled if request.enabled is not None else existing.enabled,
                "order": min(order, len(incoming) - 1),
                "label": request.label if request.label is not None else existing.label,
                "metadata": self._binding_metadata(
                    source_role=(
                        source.creative_role
                        if isinstance(existing.source, CanvasBindingSourceNodeV2)
                        else None
                    ),
                    target_role=target.creative_role,
                    metadata=(
                        request.metadata if request.metadata is not None else existing.metadata
                    ),
                ),
                "updated_at": datetime.now(timezone.utc),
            }
        )
        if self._candidate_validator is not None:
            self._candidate_validator(
                workflow.model_copy(
                    update={
                        "bindings": tuple(
                            updated if item.binding_id == binding_id else item
                            for item in workflow.bindings
                        )
                    }
                )
            )
        return self._workflows.update_binding(
            binding=updated,
            expected_revision=expected_revision,
            idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint,
            user_authoring=True,
        )

    def _binding_metadata(
        self,
        *,
        source_role: str | None,
        target_role: str,
        metadata: dict[str, object],
    ) -> dict[str, object]:
        return self._reference_semantics.external_metadata(
            source_role=source_role,
            target_role=target_role,
            metadata=metadata,
        )

    def snapshot_prompt_context(
        self,
        workflow_id: str,
        target_node_id: str,
    ) -> tuple[ResolvedTextInputSnapshotV2, ...]:
        return self.capture_prompt_context_snapshot(
            workflow_id,
            target_node_id,
        ).inputs

    def capture_prompt_context_snapshot(
        self,
        workflow_id: str,
        target_node_id: str,
        *,
        node_run_id: str | None = None,
    ) -> AgentCanvasPromptContextSnapshotV2:
        if node_run_id is not None:
            existing = self._documents.find_prompt_context_snapshot(
                workflow_id=workflow_id,
                target_node_id=target_node_id,
                operation=node_run_id,
            )
            if existing is not None:
                return existing
        workflow = self._workflows.get_workflow(workflow_id)
        snapshots: list[ResolvedTextInputSnapshotV2] = []
        for binding in workflow.bindings:
            if (
                binding.target_node_id != target_node_id
                or not binding.enabled
                or binding.input_role != "text_context"
                or not isinstance(binding.source, CanvasBindingSourceNodeV2)
            ):
                continue
            source = self._workflows.get_node(workflow_id, binding.source.node_id)
            try:
                document = self._documents.get(source.node_id)
                document_kind = document.document_kind
                content = str(document.content.get("content", ""))
                content_hash = document.content_hash
            except V2PersistenceError as error:
                if error.code != "canvas_document_not_found":
                    raise
                document_kind = "script" if source.node_type == "script" else "text"
                content = str(source.structured_content.get("content", ""))
                content_hash = hashlib.sha256(content.encode()).hexdigest()
            snapshots.append(
                ResolvedTextInputSnapshotV2(
                    source_node_id=source.node_id,
                    source_node_revision=source.revision,
                    binding_kind="text_context",
                    document_kind=document_kind,
                    content=content[:16000],
                    content_hash=content_hash,
                    source_semantic_role=source.semantic_role,
                    binding_metadata=binding.metadata,
                    source_structured_content=source.structured_content,
                    binding_id=binding.binding_id,
                    input_role=binding.input_role,
                    display_order=binding.display_order,
                )
            )
        result = tuple(
            sorted(snapshots, key=lambda item: (item.display_order, item.binding_id or ""))
        )
        content_digest = hashlib.sha256(
            "\n".join(item.content_hash for item in result).encode()
        ).hexdigest()
        requirement_lineage = self._requirement_lineage(
            workflow_id,
            target_node_id=target_node_id,
            content_digest=content_digest,
        )
        return self._documents.put_prompt_context_snapshot(
            workflow_id=workflow_id,
            target_node_id=target_node_id,
            inputs=result,
            operation=node_run_id,
            binding_ids=tuple(item.binding_id for item in result if item.binding_id is not None),
            content_digest=content_digest,
            **requirement_lineage,
        )

    def resolve_run_inputs(
        self,
        workflow_id: str,
        target_node_id: str,
    ) -> tuple[ResolvedInputSnapshotV2, ...]:
        return self.resolve_run_input_resolution(workflow_id, target_node_id).inputs

    def resolve_available_media_inputs(
        self,
        workflow_id: str,
        target_node_id: str,
    ) -> tuple[ResolvedMediaInputSnapshotV2, ...]:
        """Resolve only currently available media without creating prompt state."""

        resolved, _omissions = self._resolve_media_inputs(workflow_id, target_node_id)
        return resolved

    def resolve_run_input_resolution(
        self,
        workflow_id: str,
        target_node_id: str,
    ) -> "ResolvedRunInputs":
        target = self._workflows.get_node(workflow_id, target_node_id)
        text_inputs: tuple[ResolvedTextInputSnapshotV2, ...] = ()
        if target.prompt_context_snapshot_id is not None:
            text_inputs = self._documents.get_prompt_context_snapshot(
                target.prompt_context_snapshot_id
            ).inputs
        else:
            text_inputs = self.snapshot_prompt_context(workflow_id, target_node_id)
        media_inputs, optional_omissions = self._resolve_media_inputs(workflow_id, target_node_id)
        return ResolvedRunInputs(
            inputs=tuple(
                sorted(
                    (*text_inputs, *media_inputs),
                    key=lambda item: (item.display_order, item.binding_id or ""),
                )
            ),
            optional_omissions=optional_omissions,
        )

    def _resolve_media_inputs(
        self,
        workflow_id: str,
        target_node_id: str,
    ) -> tuple[tuple[ResolvedMediaInputSnapshotV2, ...], tuple[dict[str, str], ...]]:
        workflow = self._workflows.get_workflow(workflow_id)
        resolved: list[ResolvedMediaInputSnapshotV2] = []
        optional_omissions: list[dict[str, str]] = []
        for binding in workflow.bindings:
            if (
                binding.target_node_id != target_node_id
                or not binding.enabled
                or binding.input_role
                not in {
                    "image_reference",
                    "video_reference",
                    "audio_reference",
                }
            ):
                continue
            source_node_id: str | None = None
            source_revision: int | None = None
            source_structured_content: dict[str, object] = {}
            if isinstance(binding.source, CanvasBindingSourceNodeV2):
                source = self._workflows.get_node(workflow_id, binding.source.node_id)
                _check_chat_media_version(binding.metadata, source.output_asset_version_id)
                if source.output_asset_id is None or source.output_asset_version_id is None:
                    optional_omissions.append(
                        {
                            "binding_id": binding.binding_id,
                            "source_node_id": source.node_id,
                            "reason": "omitted_no_output",
                        }
                    )
                    continue
                asset = self.resolve_asset_version(
                    source.output_asset_id,
                    source.output_asset_version_id,
                )
                source_kind = "node_output"
                source_node_id = source.node_id
                source_revision = source.revision
                source_semantic_role = source.semantic_role
                source_structured_content = source.structured_content
            else:
                asset = self._resolve_direct_asset(binding.source)
                source_kind = "image_asset"
                source_semantic_role = asset.source_semantic_role
            resolved.append(
                ResolvedMediaInputSnapshotV2(
                    source_kind=source_kind,
                    source_node_id=source_node_id,
                    source_node_revision=source_revision,
                    binding_kind=binding.input_role,
                    source_semantic_role=source_semantic_role,
                    binding_metadata=binding.metadata,
                    source_structured_content=source_structured_content,
                    asset_id=asset.asset_id,
                    asset_version_id=asset.version_id,
                    media_type=asset.media_type,
                    asset_checksum=asset.checksum,
                    access_descriptor=StorageAccessDescriptorV2(
                        asset_id=asset.asset_id,
                        media_url=asset.media_url or "",
                        checksum=asset.checksum,
                    ),
                    binding_id=binding.binding_id,
                    input_role=binding.input_role,
                    display_order=binding.display_order,
                )
            )
        return tuple(resolved), tuple(optional_omissions)

    def _resolve_asset(self, asset_id: str) -> ProjectAssetSummaryV2:
        try:
            asset = self._asset_resolver(asset_id)
        except (KeyError, LookupError) as error:
            raise V2PersistenceError(
                "binding_source_not_found",
                "Binding source asset was not found.",
                stage="agent_canvas_binding_service",
            ) from error
        if asset.status != "ready" or not asset.media_url:
            raise V2PersistenceError(
                "binding_source_not_ready",
                "Binding source asset is not ready.",
                stage="agent_canvas_binding_service",
            )
        return asset

    def resolve_asset_version(
        self,
        asset_id: str,
        version_id: str | None,
    ) -> ProjectAssetSummaryV2:
        if version_id is None:
            return self._resolve_asset(asset_id)
        try:
            asset = (
                self._asset_version_resolver(asset_id, version_id)
                if self._asset_version_resolver is not None
                else self._resolve_asset(asset_id)
            )
        except (KeyError, LookupError) as error:
            raise V2PersistenceError(
                "asset_version_not_found",
                "Asset version was not found.",
                stage="agent_canvas_binding_service",
            ) from error
        if asset.version_id not in {None, version_id}:
            raise V2PersistenceError(
                "asset_version_not_found",
                "Asset version was not found.",
                stage="agent_canvas_binding_service",
            )
        return asset

    def resolve_bound_asset_version(
        self,
        workflow_id: str,
        asset_id: str,
        version_id: str,
    ) -> ProjectAssetSummaryV2:
        """Resolve one exact Binding asset through canonical Workflow authority."""

        asset = self._resolve_required_asset_version(asset_id, version_id)
        if asset.workflow_id is not None and asset.workflow_id != workflow_id:
            raise V2PersistenceError(
                "binding_source_workflow_mismatch",
                "Binding source asset belongs to another Workflow.",
                stage="agent_canvas_binding_service",
            )
        return asset

    def resolve_bound_asset_versions(
        self,
        workflow_id: str,
        pairs: tuple[tuple[str, str], ...],
    ) -> dict[tuple[str, str], ProjectAssetSummaryV2]:
        """Resolve exact Binding assets in one bounded canonical lookup."""

        unique_pairs = tuple(dict.fromkeys(pairs))
        resolved = (
            self._asset_version_batch_resolver(unique_pairs)
            if self._asset_version_batch_resolver is not None
            else {
                pair: self._resolve_required_asset_version(pair[0], pair[1])
                for pair in unique_pairs
            }
        )
        for pair in unique_pairs:
            asset = resolved.get(pair)
            if asset is None or asset.asset_id != pair[0] or asset.version_id != pair[1]:
                raise V2PersistenceError(
                    "asset_version_not_found",
                    "Asset version was not found.",
                    stage="agent_canvas_binding_service",
                )
            if asset.workflow_id is not None and asset.workflow_id != workflow_id:
                raise V2PersistenceError(
                    "binding_source_workflow_mismatch",
                    "Binding source asset belongs to another Workflow.",
                    stage="agent_canvas_binding_service",
                )
        return resolved

    def _resolve_direct_asset(
        self,
        source: CanvasBindingSourceImageAssetV2,
    ) -> ProjectAssetSummaryV2:
        return self._resolve_required_asset_version(
            source.source_asset_id,
            source.source_asset_version_id,
        )

    def _resolve_required_asset_version(
        self,
        asset_id: str,
        version_id: str | None,
    ) -> ProjectAssetSummaryV2:
        if version_id is None:
            raise V2PersistenceError(
                "canvas_asset_reference_version_required",
                "Direct asset bindings require an immutable asset version.",
                stage="agent_canvas_binding_service",
            )
        return self.resolve_asset_version(
            asset_id,
            version_id,
        )

    def get_workflow(self, workflow_id: str) -> AgentCanvasWorkflowV2:
        return self._workflows.get_workflow(workflow_id)

    def resolve_media_input_snapshots(
        self,
        workflow_id: str,
        target_node_id: str,
    ) -> tuple[tuple[ResolvedMediaInputSnapshotV2, ...], tuple[dict[str, str], ...]]:
        return self._resolve_media_inputs(workflow_id, target_node_id)

    def resolve_frozen_run_input_resolution(
        self,
        workflow_id: str,
        target_node_id: str,
        binding_snapshots: tuple[NodeRunBindingSnapshotV2, ...],
        *,
        node_run_id: str,
    ) -> ResolvedRunInputs:
        """Resolve only bindings captured when the execution was accepted."""

        existing = self._documents.find_prompt_context_snapshot(
            workflow_id=workflow_id,
            target_node_id=target_node_id,
            operation=node_run_id,
        )
        frozen_text_by_binding = (
            {item.binding_id: item for item in existing.inputs if item.binding_id is not None}
            if existing is not None
            else {}
        )
        text_inputs: list[ResolvedTextInputSnapshotV2] = []
        media_inputs: list[ResolvedMediaInputSnapshotV2] = []
        optional_omissions: list[dict[str, str]] = []
        for binding in sorted(binding_snapshots, key=lambda item: (item.order, item.binding_id)):
            if binding.input_role == "text_context":
                if binding.source_kind != "node_output":
                    raise _frozen_binding_error()
                frozen_input = frozen_text_by_binding.get(binding.binding_id)
                if frozen_input is not None:
                    text_inputs.append(frozen_input)
                    continue
                source = self._workflows.get_node(workflow_id, binding.source_id)
                try:
                    document = self._documents.get(source.node_id)
                    document_kind = document.document_kind
                    content = str(document.content.get("content", ""))
                    content_hash = document.content_hash
                except V2PersistenceError as error:
                    if error.code != "canvas_document_not_found":
                        raise
                    document_kind = "script" if source.node_type == "script" else "text"
                    content = str(source.structured_content.get("content", ""))
                    content_hash = hashlib.sha256(content.encode()).hexdigest()
                text_inputs.append(
                    ResolvedTextInputSnapshotV2(
                        source_node_id=source.node_id,
                        source_node_revision=binding.source_node_revision or source.revision,
                        binding_kind="text_context",
                        document_kind=document_kind,
                        content=content[:16_000],
                        content_hash=content_hash,
                        source_semantic_role=(binding.source_semantic_role or source.semantic_role),
                        binding_metadata=binding.binding_metadata,
                        source_structured_content=source.structured_content,
                        binding_id=binding.binding_id,
                        input_role="text_context",
                        display_order=binding.order,
                    )
                )
                continue

            asset: ProjectAssetSummaryV2
            source_node_id: str | None = None
            source_semantic_role: str | None = None
            source_structured_content: dict[str, object] = {}
            if binding.source_kind == "node_output":
                source_asset_id = binding.source_asset_id
                version_id = binding.source_asset_version_id
                _check_chat_media_version(binding.binding_metadata, version_id)
                if source_asset_id is None and version_id is None:
                    optional_omissions.append(
                        {
                            "binding_id": binding.binding_id,
                            "source_node_id": binding.source_id,
                            "reason": "omitted_no_output",
                        }
                    )
                    continue
                if source_asset_id is None or version_id is None:
                    raise _frozen_binding_error()
                asset = self.resolve_asset_version(
                    source_asset_id,
                    version_id,
                )
                source_node_id = binding.source_id
                source_semantic_role = binding.source_semantic_role
                source_structured_content = binding.source_structured_content
            else:
                asset = self._resolve_required_asset_version(
                    binding.source_id,
                    binding.source_asset_version_id,
                )
                source_semantic_role = asset.source_semantic_role
            media_inputs.append(
                ResolvedMediaInputSnapshotV2(
                    source_kind=binding.source_kind,
                    source_node_id=source_node_id,
                    source_node_revision=(
                        binding.source_node_revision if source_node_id is not None else None
                    ),
                    binding_kind=binding.input_role,
                    source_semantic_role=source_semantic_role,
                    binding_metadata=binding.binding_metadata,
                    source_structured_content=source_structured_content,
                    asset_id=asset.asset_id,
                    asset_version_id=asset.version_id,
                    media_type=asset.media_type,
                    asset_checksum=asset.checksum,
                    access_descriptor=StorageAccessDescriptorV2(
                        asset_id=asset.asset_id,
                        media_url=asset.media_url or "",
                        checksum=asset.checksum,
                    ),
                    binding_id=binding.binding_id,
                    input_role=binding.input_role,
                    display_order=binding.order,
                )
            )

        if existing is None:
            content_digest = hashlib.sha256(
                "\n".join(item.content_hash for item in text_inputs).encode()
            ).hexdigest()
            text_snapshot = self._documents.put_prompt_context_snapshot(
                workflow_id=workflow_id,
                target_node_id=target_node_id,
                inputs=tuple(text_inputs),
                operation=node_run_id,
                binding_ids=tuple(item.binding_id for item in text_inputs if item.binding_id),
                content_digest=content_digest,
                **self._requirement_lineage(
                    workflow_id,
                    target_node_id=target_node_id,
                    content_digest=content_digest,
                ),
            )
        else:
            text_snapshot = existing
        return ResolvedRunInputs(
            inputs=tuple(
                sorted(
                    (*text_snapshot.inputs, *media_inputs),
                    key=lambda item: (item.display_order, item.binding_id or ""),
                )
            ),
            optional_omissions=tuple(optional_omissions),
        )

    def get_prompt_context_snapshot_for_run(
        self,
        workflow_id: str,
        target_node_id: str,
        *,
        node_run_id: str,
    ) -> AgentCanvasPromptContextSnapshotV2:
        snapshot = self._documents.find_prompt_context_snapshot(
            workflow_id=workflow_id,
            target_node_id=target_node_id,
            operation=node_run_id,
        )
        if snapshot is None:
            raise V2PersistenceError(
                "run_input_snapshot_not_found",
                "The frozen prompt input snapshot was not found.",
                stage="agent_canvas_binding_service",
            )
        return snapshot

    def _requirement_lineage(
        self,
        workflow_id: str,
        *,
        target_node_id: str,
        content_digest: str,
    ) -> dict[str, object]:
        revision = self._requirements.get_current(workflow_id)
        projection_digest = hashlib.sha256(
            f"{revision.digest}:{target_node_id}:{content_digest}".encode("utf-8")
        ).hexdigest()
        return {
            "requirement_revision_id": revision.revision_id,
            "requirement_revision_no": revision.revision_no,
            "requirement_digest": revision.digest,
            "requirement_projection_digest": projection_digest,
        }

    def resolve_asset(self, asset_id: str) -> ProjectAssetSummaryV2:
        return self._resolve_asset(asset_id)


def _media_incompatible_error() -> V2PersistenceError:
    return V2PersistenceError(
        "binding_media_incompatible",
        "Binding kind is incompatible with the source media.",
        stage="agent_canvas_binding_service",
    )


def _candidate_with_reconciled_editing(
    workflow: AgentCanvasWorkflowV2,
    *,
    bindings: tuple[CanvasBindingV2, ...],
    target_node_id: str,
) -> AgentCanvasWorkflowV2:
    """Mirror binding membership changes for the pre-commit candidate only."""

    target = next(
        (node for node in workflow.nodes if node.node_id == target_node_id),
        None,
    )
    if target is None or target.node_type != "editing":
        return workflow.model_copy(update={"bindings": bindings})
    content = EditingNodeContentV2.model_validate(target.structured_content)
    video_ids = [
        binding.binding_id
        for binding in bindings
        if binding.target_node_id == target_node_id and binding.input_role == "video_reference"
    ]
    audio_ids = [
        binding.binding_id
        for binding in bindings
        if binding.target_node_id == target_node_id and binding.input_role == "audio_reference"
    ]
    video_entries = [
        entry
        for entry in content.manifest.video_entries
        if entry.binding_id is None or entry.binding_id in video_ids
    ]
    selected_video_bindings = {
        entry.binding_id for entry in video_entries if entry.binding_id is not None
    }
    video_entries.extend(
        EditingVideoEntryV2(binding_id=binding_id)
        for binding_id in video_ids
        if binding_id not in selected_video_bindings
    )
    bgm = content.manifest.bgm
    if bgm is not None and bgm.binding_id is not None and bgm.binding_id not in audio_ids:
        bgm = None
    if bgm is None and audio_ids:
        bgm = EditingBgmEntryV2(binding_id=audio_ids[0])
    manifest = content.manifest.model_copy(
        update={
            "video_entries": tuple(video_entries),
            "bgm": bgm,
            "manifest_revision": content.manifest.manifest_revision + 1,
        }
    )
    updated_target = target.model_copy(
        update={
            "structured_content": content.model_copy(
                update={"manifest": manifest, "dirty": True}
            ).model_dump(mode="json"),
            "revision": target.revision + 1,
        }
    )
    return workflow.model_copy(
        update={
            "nodes": tuple(
                updated_target if node.node_id == target_node_id else node
                for node in workflow.nodes
            ),
            "bindings": bindings,
        }
    )


def _validate_storyboard_visual_anchor_binding(
    request: CanvasBindingCreateRequestV2,
    *,
    source_node: object | None,
    target_node: object,
) -> None:
    purpose = request.metadata.get("storyboard_reference_purpose")
    if purpose is None:
        return
    valid = (
        purpose == "sequence_visual_anchor"
        and request.metadata.get("semantic_reference_role") == "storyboard_visual_reference"
        and source_node is not None
        and getattr(source_node, "node_type", None) == "image"
        and getattr(source_node, "creative_role", None) == "storyboard_sequence"
        and getattr(target_node, "node_type", None) == "image"
        and getattr(target_node, "creative_role", None) == "storyboard_sequence"
        and request.input_role == "image_reference"
        and request.enabled
    )
    if not valid:
        raise V2PersistenceError(
            "storyboard_visual_anchor_invalid",
            "Storyboard visual-anchor Binding metadata is invalid.",
            stage="agent_canvas_binding_service",
        )


def _binding_input_type(binding_kind: str) -> str:
    return {
        "text_context": "text",
        "image_reference": "image",
        "video_reference": "video",
        "audio_reference": "audio",
    }[binding_kind]


def _binding_model_incompatible_error(decision: object) -> V2PersistenceError:
    error = V2PersistenceError(
        "binding_model_incompatible",
        "Selected model is incompatible with the complete binding set.",
        stage="agent_canvas_binding_service",
    )
    error.details = {
        "target_node_id": getattr(decision, "target_node_id"),
        "selected_model_id": getattr(decision, "selected_model_id"),
        "required_input_types": sorted(getattr(decision, "required_input_types")),
        "compatible_model_ids": list(getattr(decision, "compatible_model_ids")),
        "switch_model_required": True,
    }
    return error


def _check_chat_media_version(metadata: dict[str, object], version_id: str | None) -> None:
    pinned = metadata.get("chat_media_version_id")
    if pinned is not None and pinned != version_id:
        raise V2PersistenceError(
            "media_reference_stale",
            "A selected media version changed. Select it again.",
            stage="agent_canvas_bindings",
        )


def _frozen_binding_error() -> V2PersistenceError:
    return V2PersistenceError(
        "frozen_binding_invalid",
        "The frozen execution Binding is incompatible with its input role.",
        stage="agent_canvas_binding_service",
    )
