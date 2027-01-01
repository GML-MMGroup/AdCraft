"""Isolated deterministic preparation for one visible Agent Canvas Draft."""

from __future__ import annotations

from app.services.agent_canvas_selected_reference import selected_reference_facts

from collections.abc import Callable
from datetime import datetime, timezone
from hashlib import sha256
import json
import inspect
import logging
from pathlib import Path
from time import monotonic

from app.services.agent_runtime_recovery import recoverable_runtime_outage

from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.errors import V2PersistenceError
from app.persistence.project_repository import ProjectRepository
from app.persistence.provider_model_repository import ProviderModelRepository
from app.schemas.agent_canvas import (
    AgentCanvasWorkflowV2,
    CanvasNodeV2,
    ProjectAssetSummaryV2,
    node_text,
)
from app.schemas.agent_canvas_errors import ActionableFailureV1, CanvasNodeErrorV2
from app.schemas.agent_canvas_progressive_authoring import StageAuthoringContextV1
from app.schemas.agent_canvas_prompt_preparation import (
    INTERRUPTED_PREPARATION_CODES,
    NodePromptPreparationV1,
    interrupted_prompt_error,
)
from app.schemas.agent_canvas_prompt_preparation_dispatch import canonical_context_bytes
from app.schemas.agent_canvas_prompt_assertion import (
    PromptAssertionEvidenceV1,
    PromptAssertionSourceSnapshotV1,
    safe_prompt_assertion_metadata,
)
from app.schemas.agent_canvas_role_prompt_preparation import (
    EditablePromptProjectionV1,
    is_user_edited_prompt,
    RoleBindingSnapshotV2,
    RoleBoundTextControlV2,
    RoleCreativeBriefV2,
    RolePromptPreparationContextV2,
    SceneEnvironmentProjectionV1,
)
from app.services.agent_canvas_role_prompt_compiler import (
    AgentCanvasRolePromptCompiler,
    role_prompt_failure_disposition,
)
from app.services.agent_canvas_role_prompt_authoring import deterministic_role_brief
from app.services.agent_canvas_role_prompt_context import (
    ROLE_PARAMETER_CONTROL_NAMES,
    RolePromptContextProjector,
    RolePromptParameterResolver,
    character_identity_projection_from_node,
    product_identity_projection_from_node,
    scene_environment_projection_from_node,
)
from app.services.agent_canvas_role_prompt_recipes import RolePromptRecipeRegistry
from app.services.agent_canvas_authoring_validation import require_node_runnable
from app.services.agent_canvas_nodes import _validate_inherited_prompt_projection
from app.services.agent_canvas_prompt_projection_lag import resync_derived_parameter_lag
from app.services.agent_structured_validation_audit import (
    safe_structured_validation_attempts,
)
from app.services.agent_trace import V2AgentTraceWriter
from app.services.agent_canvas_presentation import PresentationStreamPublisher
from app.services.agent_canvas_character_prompt_reuse import (
    can_reuse_character_prompt,
    can_reuse_legacy_character_prompt,
    character_prompt_authority_digest,
    character_prompt_reuse_proof,
)
from app.services.agent_canvas_derivative_prompt_reuse import (
    can_reuse_derivative_prompt,
    derivative_prompt_authority_digest,
    derivative_prompt_reuse_proof,
)
from app.persistence.agent_canvas_conversation_repository import AgentCanvasConversationRepository
from app.persistence.event_repository import EventRepository


RoleBriefAuthor = Callable[..., RoleCreativeBriefV2]
LockedElementGuard = Callable[[str, CanvasNodeV2, str], None]
_GUIDED_REVIEW_ROLES = frozenset({"storyboard_sequence", "storyboard_video", "bgm"})
logger = logging.getLogger(__name__)


def _prompt_stream_id(workflow_id: str, node_id: str, operation_id: str) -> str:
    """Derive a stable opaque identity for one prompt generation."""

    digest = sha256(f"prompt:{workflow_id}:{node_id}:{operation_id}".encode("utf-8")).hexdigest()
    return f"prs_{digest[:32]}"


class NodePromptPreparationService:
    """Prepare one Draft without invoking media execution or copying sibling prompts."""

    def __init__(
        self,
        workflows: AgentCanvasWorkflowRepository,
        *,
        role_brief_author: RoleBriefAuthor | None = None,
        asset_resolver: Callable[[str], ProjectAssetSummaryV2] | None = None,
        presentation_publisher: PresentationStreamPublisher | None = None,
        recipe_registry: RolePromptRecipeRegistry | None = None,
        locked_element_guard: LockedElementGuard | None = None,
    ) -> None:
        self._workflows = workflows
        self._role_brief_author = role_brief_author
        self._asset_resolver = asset_resolver
        self._presentation_publisher = presentation_publisher
        self._projector = RolePromptContextProjector(
            style_snapshot_loader=lambda snapshot_id: AgentCanvasConversationRepository(
                workflows.database, EventRepository(workflows.database)
            ).get_creative_direction_snapshot(snapshot_id)
        )
        self._recipes = recipe_registry or RolePromptRecipeRegistry()
        self._locked_element_guard = locked_element_guard
        self._parameter_resolver = RolePromptParameterResolver()
        self._compiler = AgentCanvasRolePromptCompiler(self._recipes)

    def prepare(
        self,
        workflow_id: str,
        node_id: str,
        *,
        operation_id: str,
        context: StageAuthoringContextV1,
        defer_runtime_failure: bool = False,
    ) -> CanvasNodeV2:
        started_at = _now()
        started_monotonic = monotonic()
        current = self._workflows.get_node(workflow_id, node_id)
        require_node_runnable(current)
        preparation = current.prompt_preparation
        if (
            preparation.operation_id == operation_id
            and preparation.error
            and preparation.error.code in INTERRUPTED_PREPARATION_CODES
        ):
            # A stale worker or guided resume cannot stand in for an explicit retry.
            raise V2PersistenceError(
                preparation.error.code, preparation.error.message, stage="node_prompt_preparation"
            )
        if current.prompt_preparation.status == "ready" and is_user_edited_prompt(
            current.prompt_presentation
        ):
            _validate_inherited_prompt_projection(resync_derived_parameter_lag(current))
            return current
        if (
            current.prompt_preparation.status == "ready"
            and current.prompt_preparation.operation_id == operation_id
        ):
            return current
        if _is_scene_multiview(current):
            _ensure_scene_main_projection_available(
                current,
                self._workflows,
                self._binding_snapshots(current),
            )
        snapshot_digest = context_digest(context)
        preserve_storyboard_text = (
            current.creative_role in {"storyboard_sequence", "storyboard_video"}
            and current.metadata.get("prepared_authoring_context_digest") == snapshot_digest
            and current.prompt_presentation is not None
            and current.prompt_presentation.brief_digest is not None
            and current.prompt_presentation.source in {"agent_authored", "deterministic_projection"}
            and current.prompt_presentation.text == current.generation_prompt
            and current.prompt_presentation.prompt_digest
            == f"sha256:{sha256(current.generation_prompt.encode('utf-8')).hexdigest()}"
        )
        presentation_stream = None
        if self._presentation_publisher is not None:
            presentation_stream = self._presentation_publisher.create_prompt_stream(
                workflow_id=workflow_id,
                node_id=node_id,
                node_revision=current.revision,
                generation_id=operation_id,
                stream_id=_prompt_stream_id(workflow_id, node_id, operation_id),
                idempotency_key=f"prompt:{workflow_id}:{node_id}:{operation_id}",
            )
            if presentation_stream is not None:
                self._presentation_publisher.started(presentation_stream)
        working = self._transition(
            current,
            NodePromptPreparationV1(
                status="working",
                operation_id=operation_id,
                presentation_stream_id=(
                    presentation_stream.stream_id if presentation_stream is not None else None
                ),
                attempt_no=current.prompt_preparation.attempt_no + 1,
                context_snapshot_id=snapshot_digest,
                occurrence_id=(
                    str(current.metadata["occurrence_id"])
                    if current.metadata.get("occurrence_id")
                    else None
                ),
                character_phase=current.metadata.get("character_phase"),
                updated_at=_now(),
            ),
        )
        role_context: RolePromptPreparationContextV2 | None = None
        authored_presentation: EditablePromptProjectionV1 | None = None
        streamed_answer = ""
        streamed_attempt = 1

        def on_presentation(event) -> None:
            nonlocal streamed_answer, streamed_attempt
            if event.attempt < streamed_attempt:
                return
            if event.attempt > streamed_attempt:
                streamed_attempt = event.attempt
                streamed_answer = ""
            if event.segment == "answer":
                streamed_answer += event.text
            if self._presentation_publisher is not None:
                self._presentation_publisher.publish_runtime_delta(workflow_id, event)

        try:
            role_context = self._project_context(working, context)
            character_authority_digest = (
                character_prompt_authority_digest(
                    working,
                    role_context,
                    stage_digest=snapshot_digest,
                    recipe_digest=self._recipes.resolve(role_context.role_variant).recipe_digest,
                )
                if role_context.role_variant == "character_turnaround"
                else None
            )
            derivative_authority_digest = derivative_prompt_authority_digest(
                working,
                role_context,
                stage_digest=snapshot_digest,
                recipe_digest=self._recipes.resolve(role_context.role_variant).recipe_digest,
            )
            preserve_creative_text = preserve_storyboard_text or (
                character_authority_digest is not None
                and (
                    can_reuse_character_prompt(current, character_authority_digest)
                    or can_reuse_legacy_character_prompt(
                        current,
                        role_context,
                        stage_digest=snapshot_digest,
                        recipe_digest=self._recipes.resolve(
                            role_context.role_variant
                        ).recipe_digest,
                    )
                )
                or (
                    derivative_authority_digest is not None
                    and can_reuse_derivative_prompt(
                        current,
                        role_context,
                        authority_digest=derivative_authority_digest,
                    )
                )
            )
            if (
                self._role_brief_author is not None
                and role_context.user_prompt is None
                and not preserve_creative_text
            ):
                try:
                    author_parameters = inspect.signature(self._role_brief_author).parameters
                    accepts_presentation = "presentation_stream_id" in author_parameters or any(
                        parameter.kind is inspect.Parameter.VAR_KEYWORD
                        for parameter in author_parameters.values()
                    )
                    if accepts_presentation:
                        brief = self._role_brief_author(
                            role_context,
                            operation_id,
                            presentation_stream_id=(
                                presentation_stream.stream_id
                                if presentation_stream is not None
                                else None
                            ),
                            on_presentation=on_presentation,
                        )
                    else:
                        brief = self._role_brief_author(role_context, operation_id)
                except Exception as error:
                    if (
                        role_context.role_variant == "scene_board"
                        and getattr(error, "code", None) == "agent_structured_output_invalid"
                    ):
                        # A malformed Scene brief must not block the authoring
                        # journey.  The deterministic role contract keeps the
                        # environment-only boundary and creates a retryable,
                        # provider-neutral prompt without another paid call.
                        brief = deterministic_role_brief(role_context)
                    else:
                        raise
                else:
                    # Complete authored text is displayable before execution evidence is ready.
                    authored_brief = brief.root if isinstance(brief, RoleCreativeBriefV2) else brief
                    if authored_brief.editable_prompt:
                        authored_text = authored_brief.editable_prompt.strip()
                        authored_presentation = EditablePromptProjectionV1(
                            text=authored_text,
                            locale=role_context.response_locale,
                            source="agent_authored",
                            revision=working.revision + 1,
                            prompt_digest=f"sha256:{sha256(authored_text.encode('utf-8')).hexdigest()}",
                        )
                compilation = self._compiler.compile_with_projections(
                    brief,
                    role_context,
                    parameters=self._parameter_resolver.resolve(
                        role_context,
                        self._recipes.resolve(role_context.role_variant),
                    ),
                    editable_prompt_override=role_context.user_prompt,
                )
            else:
                compilation = self._compiler.compile_with_projections(
                    deterministic_role_brief(role_context),
                    role_context,
                    parameters=self._parameter_resolver.resolve(
                        role_context,
                        self._recipes.resolve(role_context.role_variant),
                    ),
                    editable_prompt_override=(
                        current.generation_prompt
                        if preserve_creative_text
                        else role_context.user_prompt
                    ),
                    preserved_node=current if preserve_creative_text else None,
                )
            compiled_prompt = compilation.compiled_prompt
            prompt = compiled_prompt.prompt
            structured_content = compiled_prompt.structured_content
            editable_text = compiled_prompt.prompt
            prompt_presentation = EditablePromptProjectionV1(
                text=editable_text,
                locale=role_context.response_locale,
                source=(
                    current.prompt_presentation.source
                    if preserve_creative_text
                    else "user_edited"
                    if role_context.user_prompt is not None
                    else (
                        "agent_authored"
                        if compiled_prompt.editable_prompt is not None
                        else "deterministic_projection"
                    )
                ),
                revision=working.revision + 1,
                brief_digest=compiled_prompt.brief_digest,
                prompt_digest=f"sha256:{sha256(editable_text.encode('utf-8')).hexdigest()}",
            )
            if role_context.role_variant == "world_view":
                provenance = dict(structured_content.get("authoring_provenance", {}))
                provenance.update(
                    {
                        "source_proposal_id": str(
                            working.parameters.get("source_proposal_id")
                            or provenance.get("source_proposal_id")
                        ),
                        "source_option_id": str(
                            working.parameters.get("source_option_id")
                            or provenance.get("source_option_id")
                        ),
                    }
                )
                structured_content = {
                    **structured_content,
                    "authoring_provenance": provenance,
                }
            digest = sha256(prompt.encode("utf-8")).hexdigest()
            if self._locked_element_guard is not None:
                self._locked_element_guard(workflow_id, working, prompt)
            recipe = self._recipes.resolve(role_context.role_variant)
            ready = working.model_copy(
                update={
                    "generation_prompt": prompt,
                    "prompt_presentation": prompt_presentation,
                    "structured_content": structured_content,
                    "status": "ready" if working.node_type == "text" else working.status,
                    "metadata": {
                        **working.metadata,
                        **(
                            {"guided_review_node_revision": working.revision + 1}
                            if working.creative_role in _GUIDED_REVIEW_ROLES
                            else {}
                        ),
                        "prompt_context_digest": snapshot_digest,
                        **(
                            {
                                "prepared_character_prompt": character_prompt_reuse_proof(
                                    authority_digest=character_authority_digest,
                                    prompt=prompt,
                                    content=structured_content,
                                    brief_digest=compiled_prompt.brief_digest,
                                ).model_dump(mode="json")
                            }
                            if character_authority_digest is not None
                            else {}
                        ),
                        **(
                            {
                                "prepared_derivative_prompt": derivative_prompt_reuse_proof(
                                    authority_digest=derivative_authority_digest,
                                    prompt=prompt,
                                    content=structured_content,
                                    brief_digest=compiled_prompt.brief_digest,
                                ).model_dump(mode="json")
                            }
                            if derivative_authority_digest is not None
                            else {}
                        ),
                        **(
                            {"prepared_authoring_context_digest": snapshot_digest}
                            if working.creative_role in {"storyboard_sequence", "storyboard_video"}
                            else {}
                        ),
                        "prompt_digest": digest,
                        "prompt_recipe_id": recipe.recipe_id,
                        "prompt_recipe_version": recipe.recipe_version,
                        "prompt_recipe_digest": recipe.recipe_digest,
                        "prompt_reference_bundle_digest": (compiled_prompt.reference_bundle_digest),
                        "prompt_character_identity_projection_digest": (
                            compiled_prompt.assertion_evidence.character_identity_projection_digest
                        ),
                        "prompt_scene_environment_projection_digest": (
                            compiled_prompt.assertion_evidence.scene_environment_projection_digest
                        ),
                        **_scene_environment_projection_metadata(
                            working,
                            compilation.scene_environment_projection,
                            role_context,
                        ),
                        "role_reference_policy_version": (
                            compiled_prompt.role_reference_policy_version
                        ),
                        "prompt_style_projection_digest": (compiled_prompt.style_projection_digest),
                        "prompt_assertion_policy_ref": (
                            compiled_prompt.assertion_evidence.policy_ref
                        ),
                        "prompt_assertion_policy_digest": (
                            compiled_prompt.assertion_evidence.policy_digest
                        ),
                        "prompt_assertion_evidence_digest": (
                            compiled_prompt.assertion_evidence.evidence_digest
                        ),
                        "prompt_compaction_policy_version": (
                            compiled_prompt.compaction_policy_version
                        ),
                        "prompt_compaction_policy_digest": (
                            compiled_prompt.compaction_policy_digest
                        ),
                        "prompt_compaction_decisions": [
                            item.model_dump(mode="json")
                            for item in compiled_prompt.compaction_decisions
                        ],
                        **(
                            {
                                "prompt_reference_conditioning_plan": (
                                    compiled_prompt.reference_conditioning_plan.model_dump(
                                        mode="json"
                                    )
                                )
                            }
                            if compiled_prompt.reference_conditioning_plan is not None
                            else {}
                        ),
                        "prepared_reference_snapshots": [
                            item.model_dump(mode="json") for item in role_context.bindings
                        ],
                        **(
                            {
                                "prompt_occurrence_id": role_context.occurrence_id,
                                "prompt_character_phase": role_context.character_phase,
                                "prompt_requirement_revision_id": (
                                    role_context.requirement_revision_id
                                ),
                                "prompt_requirement_revision_no": (
                                    role_context.requirement_revision_no
                                ),
                            }
                            if role_context.occurrence_id is not None
                            else {}
                        ),
                    },
                    "revision": working.revision + 1,
                    "updated_at": _now(),
                    "prompt_preparation": NodePromptPreparationV1(
                        status="ready",
                        operation_id=operation_id,
                        presentation_stream_id=(
                            presentation_stream.stream_id
                            if presentation_stream is not None
                            else None
                        ),
                        attempt_no=working.prompt_preparation.attempt_no,
                        context_snapshot_id=snapshot_digest,
                        prompt_digest=digest,
                        role_variant=role_context.role_variant,
                        recipe_id=recipe.recipe_id,
                        recipe_version=recipe.recipe_version,
                        recipe_digest=recipe.recipe_digest,
                        requirement_revision_id=role_context.requirement_revision_id,
                        requirement_revision_no=role_context.requirement_revision_no,
                        occurrence_id=role_context.occurrence_id,
                        character_phase=role_context.character_phase,
                        document_revisions=role_context.document_revisions,
                        binding_digest=compiled_prompt.reference_bundle_digest,
                        character_identity_projection_digest=(
                            compiled_prompt.assertion_evidence.character_identity_projection_digest
                        ),
                        scene_environment_projection_digest=(
                            compiled_prompt.assertion_evidence.scene_environment_projection_digest
                        ),
                        style_projection_digest=compiled_prompt.style_projection_digest,
                        brief_digest=compiled_prompt.brief_digest,
                        parameter_origins=compiled_prompt.parameters,
                        compaction_policy_version=compiled_prompt.compaction_policy_version,
                        compaction_policy_digest=compiled_prompt.compaction_policy_digest,
                        compaction_decisions=compiled_prompt.compaction_decisions,
                        assertion_evidence=compiled_prompt.assertion_evidence,
                        attempt_stage="completed",
                        updated_at=_now(),
                    ),
                }
            )
            persisted = self._persist(working, ready, context=context)
            self._append_trace(
                persisted,
                prompt=prompt,
                output=structured_content,
                error=None,
                started_at=started_at,
                duration_ms=round((monotonic() - started_monotonic) * 1000),
            )
            if presentation_stream is not None and self._presentation_publisher is not None:
                if not streamed_answer:
                    self._presentation_publisher.publish_validated_text(presentation_stream, prompt)
                elif streamed_answer != prompt:
                    self._presentation_publisher.reset(
                        presentation_stream,
                        reason="final_replaced",
                        event_key="reset:final_replaced",
                    )
                    self._presentation_publisher.publish_validated_text(presentation_stream, prompt)
                self._presentation_publisher.commit(
                    presentation_stream,
                    authoritative_id=f"{node_id}:{persisted.revision}",
                    content=prompt,
                )
            return persisted
        except Exception as error:
            if defer_runtime_failure and recoverable_runtime_outage(error):
                # The durable worker owns the wait and eventual failure publication.
                # Keep its lease and Node operation alive until it records that wait.
                raise
            error_code = str(getattr(error, "code", "prompt_preparation_failed"))
            error_details = _prompt_preparation_error_details(error, role_context)
            actionable_failure = error_details.get("actionable_failure")
            if not isinstance(actionable_failure, ActionableFailureV1):
                actionable_failure = None
            failed_recipe = (
                self._recipes.resolve(role_context.role_variant)
                if role_context is not None
                else None
            )
            interrupted = error_code in INTERRUPTED_PREPARATION_CODES
            if interrupted:
                authored_presentation = None
            failed = working.model_copy(
                update={
                    **(
                        {
                            "generation_prompt": authored_presentation.text,
                            "prompt_presentation": authored_presentation,
                        }
                        if authored_presentation is not None
                        else {}
                    ),
                    "revision": working.revision + 1,
                    "updated_at": _now(),
                    "prompt_preparation": NodePromptPreparationV1(
                        status="failed",
                        operation_id=operation_id,
                        presentation_stream_id=(
                            presentation_stream.stream_id
                            if presentation_stream is not None
                            else None
                        ),
                        attempt_no=(
                            current.prompt_preparation.attempt_no
                            if interrupted
                            else working.prompt_preparation.attempt_no
                        ),
                        context_snapshot_id=snapshot_digest,
                        occurrence_id=working.prompt_preparation.occurrence_id,
                        character_phase=working.prompt_preparation.character_phase,
                        role_variant=(role_context.role_variant if role_context else None),
                        recipe_id=(failed_recipe.recipe_id if failed_recipe else None),
                        recipe_version=(failed_recipe.recipe_version if failed_recipe else None),
                        recipe_digest=(failed_recipe.recipe_digest if failed_recipe else None),
                        requirement_revision_id=(
                            role_context.requirement_revision_id if role_context else None
                        ),
                        requirement_revision_no=(
                            role_context.requirement_revision_no if role_context else None
                        ),
                        document_revisions=(
                            role_context.document_revisions if role_context else {}
                        ),
                        binding_digest=(
                            _role_binding_digest(role_context.bindings)
                            if role_context is not None
                            else None
                        ),
                        compaction_policy_version=(
                            failed_recipe.compaction_policy.policy_version
                            if failed_recipe is not None
                            else None
                        ),
                        compaction_policy_digest=(
                            failed_recipe.compaction_policy.digest
                            if failed_recipe is not None
                            else None
                        ),
                        error=interrupted_prompt_error(error_code)
                        if interrupted
                        else CanvasNodeErrorV2(
                            code=error_code,
                            message="Node prompt preparation failed.",
                            retryable=(
                                actionable_failure.retryable
                                if actionable_failure is not None
                                else bool(error_details.get("retryable", False))
                            ),
                            actionable_failure=actionable_failure,
                            role_variant=error_details.get("role_variant"),
                            violation_category=error_details.get("violation_category"),
                            field_path=error_details.get("field_path"),
                        ),
                        attempt_stage="failed",
                        updated_at=_now(),
                    ),
                }
            )
            persisted = self._persist(working, failed, context=context)
            self._append_trace(
                persisted,
                prompt=(
                    authored_presentation.text
                    if authored_presentation is not None
                    else current.summary_prompt or current.generation_prompt or ""
                ),
                output=None,
                error=error_code,
                started_at=started_at,
                duration_ms=round((monotonic() - started_monotonic) * 1000),
            )
            if presentation_stream is not None and self._presentation_publisher is not None:
                self._presentation_publisher.fail(presentation_stream, error_code)
            raise error

    def invalidate_for_dependency_change(
        self,
        workflow_id: str,
        node_id: str,
        *,
        operation_id: str,
    ) -> CanvasNodeV2:
        """Invalidate one prepared Draft and create its successor identity."""

        current = self._workflows.get_node(workflow_id, node_id)
        if current.prompt_preparation.operation_id != operation_id:
            raise V2PersistenceError(
                "node_prompt_preparation_conflict",
                "Prompt preparation operation identity changed before invalidation.",
                stage="node_prompt_preparation",
            )
        if current.prompt_preparation.status != "ready":
            return current
        if current.prompt_preparation.assertion_evidence is not None:
            # A READY prompt keeps its text; only its references follow the
            # current sources (user rule, 2026-10-19).
            return self.refresh_dependency_evidence(
                workflow_id,
                node_id,
                operation_id=operation_id,
            )
        if (
            self._presentation_publisher is not None
            and current.prompt_preparation.presentation_stream_id is not None
        ):
            stream = self._presentation_publisher.get(
                workflow_id,
                current.prompt_preparation.presentation_stream_id,
            )
            if stream is not None:
                self._presentation_publisher.supersede(stream)
        return self._workflows.invalidate_prompt_preparation_for_dependency_change(
            workflow_id,
            node_id,
            operation_id=operation_id,
        )

    def refresh_dependency_evidence(
        self,
        workflow_id: str,
        node_id: str,
        *,
        operation_id: str,
    ) -> CanvasNodeV2:
        """Atomically recompile current dependency evidence without reauthoring."""

        current = self._workflows.get_node(workflow_id, node_id)
        preparation = current.prompt_preparation
        if preparation.operation_id != operation_id:
            raise V2PersistenceError(
                "node_prompt_preparation_conflict",
                "Prompt preparation operation identity changed before evidence refresh.",
                stage="node_prompt_preparation",
            )
        if preparation.status != "ready" or preparation.assertion_evidence is None:
            raise V2PersistenceError(
                "node_prompt_preparation_not_ready",
                "Current prompt preparation evidence is not ready for dependency refresh.",
                stage="node_prompt_preparation",
                details={"retryable": True},
            )
        bindings = self._binding_snapshots(current)
        binding_sources = tuple(
            PromptAssertionSourceSnapshotV1(
                source_kind="binding",
                binding_id=item.binding_id,
                binding_revision=item.binding_revision,
                source_node_id=item.source_node_id,
                source_node_revision=item.source_node_revision,
                asset_id=item.asset_id,
                asset_version_id=item.asset_version_id,
                reference_purpose=item.reference_purpose,
                sequence_id=item.source_sequence_id,
            )
            for item in bindings
        )
        evidence = preparation.assertion_evidence
        current_sources = binding_sources + tuple(
            item for item in evidence.source_snapshots if item.source_kind != "binding"
        )
        binding_digest = _role_binding_digest(bindings)
        if (
            current_sources == evidence.source_snapshots
            and preparation.binding_digest == binding_digest
        ):
            return current
        # User rule (2026-10-19): a READY prompt is never re-authored by an
        # automatic trigger. Upstream reference changes refresh the evidence,
        # binding digest, and reference snapshots in place; the prompt text,
        # status, and outputs stay untouched and no model is called.
        refreshed_evidence = PromptAssertionEvidenceV1.build(
            **{
                key: value
                for key, value in evidence.model_dump(mode="json").items()
                if key not in {"schema_version", "evidence_digest", "source_snapshots"}
            },
            source_snapshots=[item.model_dump(mode="json") for item in current_sources],
        )
        return self._workflows.refresh_ready_prompt_references(
            workflow_id,
            node_id,
            operation_id=operation_id,
            assertion_evidence=refreshed_evidence,
            binding_digest=binding_digest,
            prepared_reference_snapshots=[item.model_dump(mode="json") for item in bindings],
        )

    def _append_trace(
        self,
        node: CanvasNodeV2,
        *,
        prompt: str,
        output: object,
        error: str | None,
        started_at: datetime,
        duration_ms: int,
    ) -> None:
        database_path = self._workflows.database.engine.url.database
        if database_path is None:
            return
        preparation = node.prompt_preparation
        V2AgentTraceWriter(Path(database_path).parent.parent, node.workflow_id).append(
            agent="video_agent_role_prompt_authoring",
            model=node.model_ref,
            prompt=prompt,
            output=output,
            error=error,
            started_at=started_at,
            finished_at=_now(),
            duration_ms=duration_ms,
            metadata={
                "trace_role": "node_prompt_preparation",
                "node_id": node.node_id,
                "node_revision": node.revision,
                "creative_role": node.creative_role,
                "operation_id": preparation.operation_id,
                "attempt_no": preparation.attempt_no,
                "attempt_stage": preparation.attempt_stage,
                "occurrence_id": preparation.occurrence_id,
                "character_phase": preparation.character_phase,
                "recipe_id": preparation.recipe_id,
                "recipe_version": preparation.recipe_version,
                "recipe_digest": preparation.recipe_digest,
                "requirement_revision_id": preparation.requirement_revision_id,
                "requirement_revision_no": preparation.requirement_revision_no,
                "document_revisions": preparation.document_revisions,
                "binding_digest": preparation.binding_digest,
                "style_projection_digest": preparation.style_projection_digest,
                "brief_digest": preparation.brief_digest,
                "prompt_digest": preparation.prompt_digest,
                "compaction_policy_version": preparation.compaction_policy_version,
                "compaction_policy_digest": preparation.compaction_policy_digest,
                "compaction_decisions": [
                    item.model_dump(mode="json") for item in preparation.compaction_decisions
                ],
                "parameter_origins": [
                    item.model_dump(mode="json") for item in preparation.parameter_origins
                ],
                **(
                    safe_prompt_assertion_metadata(preparation.assertion_evidence)
                    if preparation.assertion_evidence is not None
                    else {}
                ),
                "error_code": error,
            },
        )

    def _project_context(
        self,
        node: CanvasNodeV2,
        context: StageAuthoringContextV1,
    ) -> RolePromptPreparationContextV2:
        is_character = node.creative_role == "character"
        requirement_revision_id = (
            str(node.metadata.get("requirement_revision_id"))
            if is_character and node.metadata.get("requirement_revision_id")
            else f"requirements:{context.session_id}:{context.session_revision}"
        )
        requirement_revision_no = (
            int(node.metadata["requirement_revision_no"])
            if is_character and isinstance(node.metadata.get("requirement_revision_no"), int)
            else context.session_revision
        )
        workflow = self._workflows.get_workflow(node.workflow_id)
        bindings = self._binding_snapshots(node)
        character_projection = None
        scene_projection = None
        product_projection = None
        if (
            node.creative_role == "character"
            and node.metadata.get("character_phase") == "turnaround"
        ):
            nodes = {item.node_id: item for item in workflow.nodes}
            parents = tuple(
                item
                for item in bindings
                if item.reference_purpose == "character_main_identity"
                and item.source_node_id is not None
                and item.occurrence_id == node.metadata.get("occurrence_id")
                and item.character_phase == "main"
            )
            if len(parents) != 1:
                raise V2PersistenceError(
                    "character_parent_identity_projection_invalid",
                    "Character Turnaround requires one exact same-occurrence Main authority.",
                    stage="node_prompt_preparation",
                )
            parent = parents[0]
            source = nodes.get(parent.source_node_id)
            if source is None:
                raise V2PersistenceError(
                    "character_parent_identity_projection_invalid",
                    "Character Main authority is unavailable.",
                    stage="node_prompt_preparation",
                )
            character_projection = character_identity_projection_from_node(
                source,
                occurrence_id=str(node.metadata.get("occurrence_id")),
                source_asset_id=parent.asset_id,
                source_asset_version_id=parent.asset_version_id,
            )
        elif node.creative_role == "character":
            asset_version_id = None
            if node.output_asset_id is not None and self._asset_resolver is not None:
                asset_version_id = self._asset_resolver(node.output_asset_id).version_id
            character_projection = character_identity_projection_from_node(
                node,
                occurrence_id=str(node.metadata.get("occurrence_id")),
                source_asset_id=node.output_asset_id,
                source_asset_version_id=asset_version_id,
                allow_uninitialized_main=True,
            )
        elif node.creative_role == "scene":
            if _is_scene_multiview(node):
                nodes = {item.node_id: item for item in workflow.nodes}
                parents = tuple(
                    item
                    for item in bindings
                    if item.reference_purpose == "scene_main_identity"
                    and item.source_node_id is not None
                    and item.source_role == "scene"
                )
                if len(parents) != 1:
                    raise V2PersistenceError(
                        "scene_parent_environment_projection_invalid",
                        "Scene Multi-view requires one exact Scene Main authority.",
                        stage="node_prompt_preparation",
                    )
                parent = parents[0]
                source = nodes.get(parent.source_node_id)
                if source is None:
                    raise V2PersistenceError(
                        "scene_parent_environment_projection_invalid",
                        "Scene Main authority is unavailable.",
                        stage="node_prompt_preparation",
                    )
                scene_projection = scene_environment_projection_from_node(
                    source,
                    prefer_persisted=True,
                )
                expected_digest = source.prompt_preparation.scene_environment_projection_digest
                if expected_digest is not None and scene_projection is not None:
                    if scene_projection.projection_digest != expected_digest:
                        # Historical preparations rebuilt this projection from content panels.
                        logger.warning(
                            "%s",
                            json.dumps(
                                {
                                    "event": "scene_projection_digest_mismatch",
                                    "workflow_id": node.workflow_id,
                                    "node_id": node.node_id,
                                    "source_node_id": source.node_id,
                                },
                                sort_keys=True,
                            ),
                        )
            else:
                scene_projection = scene_environment_projection_from_node(
                    node,
                    allow_uninitialized_seed=True,
                )
        elif node.creative_role == "product" and _is_product_multiview(node):
            nodes = {item.node_id: item for item in workflow.nodes}
            parents = tuple(
                item
                for item in bindings
                if item.reference_purpose == "product_main_identity"
                and item.source_node_id is not None
                and item.source_role == "product"
            )
            if len(parents) == 1:
                source = nodes.get(parents[0].source_node_id)
                if source is not None:
                    product_projection = product_identity_projection_from_node(source)
        controls = {
            key: value
            for key, value in context.requirement_facts.items()
            if key
            in {
                "aspect_ratio",
                "audio_mode",
                "duration_seconds",
                "output_resolution",
                "resolution",
                "size",
                "video_representation_mode",
            }
        }
        # Read only current, explicitly bound sources; never infer hidden inputs.
        selected_authorities = []
        for binding in bindings:
            if binding.source_node_id is None:
                continue
            source = self._workflows.get_node(node.workflow_id, binding.source_node_id)
            facts = selected_reference_facts(source)
            if facts:
                selected_authorities.append({**binding.model_dump(mode="json"), **facts})
        if selected_authorities:
            controls["selected_reference_authorities"] = selected_authorities
        return self._projector.project(
            node,
            context,
            requirement_revision_id=requirement_revision_id,
            requirement_revision_no=requirement_revision_no,
            document_revisions={
                item.document_kind: item.revision for item in context.working_document_excerpts
            },
            bindings=bindings,
            model_policy_revision=(
                node.model_summary.catalog_revision if node.model_summary else 1
            ),
            explicit_controls=controls,
            bound_text_controls=self._bound_text_controls(node),
            storyboard_parameters={
                "sequence_id": node.metadata.get("source_sequence_id"),
                "storyboard_production_plan_id": node.metadata.get("source_agent_document_id"),
            }
            if node.metadata.get("source_sequence_id")
            else {},
            world_view_projection=self._world_view_projection(node, workflow),
            world_view_appearance_only=(
                is_character
                and node.metadata.get("character_phase") == "main"
                and ProjectRepository(self._workflows.database).get(workflow.project_id).mode
                == "creation"
            ),
            character_identity_projection=character_projection,
            scene_environment_projection=scene_projection,
            product_identity_projection=product_projection,
            allow_uninitialized_scene=(node.creative_role == "scene" and scene_projection is None),
            turnaround_model_ref=self._turnaround_model_ref(node),
        )

    def _turnaround_model_ref(self, node: CanvasNodeV2) -> str | None:
        """Expose the actual image selection only to Turnaround prompt authoring."""
        if (
            node.creative_role != "character"
            or node.structured_content.get("character_asset_kind") != "turnaround"
        ):
            return None
        if node.model_selection_mode == "explicit":
            return node.model_ref
        default = ProviderModelRepository(self._workflows.database).get_defaults().get("image")
        return default.model_ref if default is not None else None

    @staticmethod
    def _world_view_projection(node: CanvasNodeV2, workflow: AgentCanvasWorkflowV2) -> str | None:
        nodes = {item.node_id: item for item in workflow.nodes}
        projections: list[str] = []
        for binding in workflow.bindings:
            if (
                binding.target_node_id != node.node_id
                or not binding.enabled
                or binding.source.kind != "node_output"
            ):
                continue
            source = nodes.get(binding.source.source_node_id)
            if source is None or source.creative_role != "world_setting":
                continue
            content = node_text(source.structured_content)
            projection = content if isinstance(content, str) else source.generation_prompt
            if projection:
                projections.append(projection)
        if len(projections) > 1:
            raise V2PersistenceError(
                "node_prompt_context_stale",
                "Prompt context contains ambiguous WorldView authority.",
                stage="node_prompt_preparation",
            )
        return projections[0] if projections else None

    def _bound_text_controls(
        self,
        node: CanvasNodeV2,
    ) -> tuple[RoleBoundTextControlV2, ...]:
        workflow = self._workflows.get_workflow(node.workflow_id)
        nodes = {item.node_id: item for item in workflow.nodes}
        resolved: dict[str, RoleBoundTextControlV2] = {}
        for binding in sorted(
            workflow.bindings,
            key=lambda item: (item.order, item.binding_id),
        ):
            if (
                binding.target_node_id != node.node_id
                or not binding.enabled
                or binding.input_role != "text_context"
                or binding.source.kind != "node_output"
            ):
                continue
            source = nodes.get(binding.source.source_node_id)
            if source is None or source.node_type not in {"text", "script"}:
                continue
            for name, value in _structured_parameter_controls(source.structured_content).items():
                candidate = RoleBoundTextControlV2(
                    name=name,
                    value=value,
                    binding_id=binding.binding_id,
                    source_node_id=source.node_id,
                    source_node_revision=source.revision,
                )
                existing = resolved.get(name)
                if existing is not None and existing.value != candidate.value:
                    raise V2PersistenceError(
                        "node_prompt_parameter_conflict",
                        "Bound Text controls contain conflicting canonical values.",
                        stage="node_prompt_preparation",
                    )
                resolved.setdefault(name, candidate)
        return tuple(resolved[name] for name in sorted(resolved))

    def _binding_snapshots(self, node: CanvasNodeV2) -> tuple[RoleBindingSnapshotV2, ...]:
        workflow = self._workflows.get_workflow(node.workflow_id)
        nodes = {item.node_id: item for item in workflow.nodes}
        snapshots: list[RoleBindingSnapshotV2] = []
        for binding in workflow.bindings:
            if binding.target_node_id != node.node_id or not binding.enabled:
                continue
            source_node_id = getattr(binding.source, "source_node_id", None)
            source_node = nodes.get(source_node_id) if source_node_id else None
            if (
                node.creative_role == "storyboard_video"
                and source_node is not None
                and source_node.creative_role == "character"
            ):
                if (
                    binding.metadata.get("explicit_occurrence_mapping") is not True
                    or binding.metadata.get("occurrence_id")
                    != source_node.metadata.get("occurrence_id")
                    or binding.metadata.get("character_phase") != "turnaround"
                    or source_node.metadata.get("character_phase") != "turnaround"
                ):
                    raise V2PersistenceError(
                        "character_reference_mapping_invalid",
                        "Video Character Binding provenance is ambiguous or stale.",
                        stage="node_prompt_preparation",
                    )
            asset_id = (
                source_node.output_asset_id
                if source_node is not None
                else getattr(binding.source, "source_asset_id", None)
            )
            version_id = None
            if asset_id and self._asset_resolver is not None:
                asset = self._asset_resolver(asset_id)
                version_id = asset.version_id
            snapshots.append(
                RoleBindingSnapshotV2(
                    binding_id=binding.binding_id,
                    binding_revision=int(binding.metadata.get("revision") or 1),
                    source_node_id=source_node_id,
                    source_node_revision=source_node.revision if source_node is not None else None,
                    source_role=(source_node.creative_role if source_node is not None else None),
                    character_human_face=(
                        _character_human_face(source_node, nodes)
                        if source_node is not None and source_node.creative_role == "character"
                        else None
                    ),
                    asset_id=asset_id,
                    asset_version_id=version_id,
                    reference_purpose=_reference_purpose(node, source_node),
                    occurrence_id=(
                        str(source_node.metadata["occurrence_id"])
                        if source_node is not None
                        and source_node.creative_role == "character"
                        and source_node.metadata.get("occurrence_id")
                        else None
                    ),
                    character_phase=(
                        source_node.metadata.get("character_phase")
                        if source_node is not None and source_node.creative_role == "character"
                        else None
                    ),
                    requirement_revision_id=(
                        str(source_node.metadata["requirement_revision_id"])
                        if source_node is not None
                        and source_node.creative_role == "character"
                        and source_node.metadata.get("requirement_revision_id")
                        else None
                    ),
                    requirement_revision_no=(
                        int(source_node.metadata["requirement_revision_no"])
                        if source_node is not None
                        and source_node.creative_role == "character"
                        and isinstance(source_node.metadata.get("requirement_revision_no"), int)
                        else None
                    ),
                    source_sequence_id=(
                        str(source_node.metadata["source_sequence_id"])
                        if source_node is not None
                        and source_node.metadata.get("source_sequence_id")
                        else None
                    ),
                    display_order=binding.order,
                )
            )
        return tuple(sorted(snapshots, key=lambda item: (item.display_order, item.binding_id)))

    def _transition(
        self,
        current: CanvasNodeV2,
        preparation: NodePromptPreparationV1,
        *,
        context: StageAuthoringContextV1 | None = None,
    ) -> CanvasNodeV2:
        next_node = current.model_copy(
            update={
                "revision": current.revision + 1,
                "updated_at": _now(),
                "prompt_preparation": preparation,
            }
        )
        return self._persist(current, next_node, context=context)

    def _persist(
        self,
        current: CanvasNodeV2,
        next_node: CanvasNodeV2,
        *,
        context: StageAuthoringContextV1 | None = None,
    ) -> CanvasNodeV2:
        workflow = self._workflows.get_workflow(current.workflow_id)
        return self._workflows.update_node_prompt_preparation(
            next_node,
            expected_node_revision=current.revision,
            expected_workflow_revision=workflow.revision,
            dispatch_context=(context.model_dump(mode="json") if context is not None else None),
        )


def _prompt_preparation_error_details(
    error: Exception,
    context: RolePromptPreparationContextV2 | None,
) -> dict[str, object]:
    raw_details = getattr(error, "details", {})
    details = dict(raw_details) if isinstance(raw_details, dict) else {}
    if getattr(error, "code", None) != "node_prompt_role_contract_invalid":
        return {"retryable": bool(getattr(error, "retryable", False))}
    attempts = safe_structured_validation_attempts(details.get("structured_validation_attempts"))
    terminal_attempt = attempts[-1] if attempts else {}
    categories = terminal_attempt.get("violation_categories", [])
    paths = terminal_attempt.get("validation_paths", [])
    disposition = role_prompt_failure_disposition(
        user_authored=context is not None and context.user_prompt is not None
    )
    return {
        "retryable": disposition.retryable,
        "actionable_failure": disposition,
        "role_variant": details.get("role_variant")
        or (context.role_variant if context is not None else None),
        "violation_category": details.get("violation_category")
        or (categories[0] if categories else None),
        "field_path": details.get("field_path") or (paths[0] if paths else None),
    }


def context_digest(context: StageAuthoringContextV1) -> str:
    return sha256(canonical_context_bytes(context)).hexdigest()


def _is_scene_multiview(node: CanvasNodeV2) -> bool:
    return node.creative_role == "scene" and (
        node.structured_content.get("scene_asset_kind") == "multi_view"
        or node.parameters.get("scene_asset_kind") == "multi_view"
    )


def _is_product_multiview(node: CanvasNodeV2) -> bool:
    return node.creative_role == "product" and (
        node.structured_content.get("asset_kind") == "multi_view"
        or node.parameters.get("asset_kind") == "multi_view"
    )


def _ensure_scene_main_projection_available(
    node: CanvasNodeV2,
    workflows: AgentCanvasWorkflowRepository,
    bindings: tuple[RoleBindingSnapshotV2, ...],
) -> None:
    """Keep Scene Multi-view queued until an incomplete Main authority is usable."""

    parents = tuple(
        item
        for item in bindings
        if item.reference_purpose == "scene_main_identity" and item.source_node_id is not None
    )
    if len(parents) != 1:
        return
    source_id = parents[0].source_node_id
    source = next(
        (
            item
            for item in workflows.get_workflow(node.workflow_id).nodes
            if item.node_id == source_id
        ),
        None,
    )
    if source is None or source.prompt_preparation.status == "ready":
        return
    try:
        scene_environment_projection_from_node(source)
    except V2PersistenceError as error:
        if error.code == "scene_environment_projection_invalid":
            raise V2PersistenceError(
                "prompt_preparation_pending",
                "Scene Multi-view prompt preparation waits for Scene Main.",
                stage="node_prompt_preparation",
                details={
                    "retryable": True,
                    "source_node_ids": [source.node_id],
                    "reason": "scene_main_prompt_preparation_pending",
                },
            ) from error
        raise


def _scene_environment_projection_metadata(
    node: CanvasNodeV2,
    projection: SceneEnvironmentProjectionV1 | None,
    context: RolePromptPreparationContextV2,
) -> dict[str, object]:
    if context.role_variant != "scene_board" or _is_scene_multiview(node):
        return {}
    if projection is None:
        return {}
    return {"scene_environment_projection": projection.model_dump(mode="json")}


def _character_human_face(source: CanvasNodeV2, nodes: dict[str, CanvasNodeV2]) -> bool | None:
    """Resolve missing face classification from the same occurrence's unique Main."""

    human_face = source.structured_content.get("human_face")
    if human_face is not None:
        return human_face
    occurrence_id = source.metadata.get("occurrence_id")
    if not occurrence_id:
        return None
    mains = [
        node
        for node in nodes.values()
        if node.workflow_id == source.workflow_id
        and node.creative_role == "character"
        and node.metadata.get("character_phase") == "main"
        and node.metadata.get("occurrence_id") == occurrence_id
    ]
    if len(mains) != 1:
        return None
    human_face = mains[0].structured_content.get("human_face")
    return human_face if isinstance(human_face, bool) else None


def _role_binding_digest(bindings: tuple[RoleBindingSnapshotV2, ...]) -> str:
    payload = json.dumps(
        [
            item.model_dump(
                mode="json",
                exclude={"character_human_face"} if item.character_human_face is None else set(),
            )
            for item in bindings
        ],
        ensure_ascii=True,
        separators=(",", ":"),
        sort_keys=True,
    )
    return f"sha256:{sha256(payload.encode('utf-8')).hexdigest()}"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _reference_purpose(
    target: CanvasNodeV2,
    source: CanvasNodeV2 | None,
) -> str:
    if (
        target.creative_role == "product"
        and target.structured_content.get("asset_kind") == "multi_view"
        and source is not None
        and source.creative_role == "product"
        and source.structured_content.get("asset_kind") == "main"
    ):
        return "product_main_identity"
    if (
        target.creative_role == "character"
        and target.structured_content.get("character_asset_kind") == "turnaround"
        and source is not None
        and source.creative_role == "character"
        and source.structured_content.get("character_asset_kind") == "identity_master"
    ):
        return "character_main_identity"
    if (
        target.creative_role == "scene"
        and (
            target.structured_content.get("scene_asset_kind") == "multi_view"
            or target.parameters.get("scene_asset_kind") == "multi_view"
        )
        and source is not None
        and source.creative_role == "scene"
        and (
            source.structured_content.get("scene_asset_kind") == "main"
            or source.parameters.get("scene_asset_kind") == "main"
        )
    ):
        return "scene_main_identity"
    if target.creative_role == "storyboard_video" and (
        source is not None and source.creative_role == "storyboard_sequence"
    ):
        return "storyboard_grid"
    if target.creative_role == "storyboard_sequence" and (
        source is not None and source.creative_role == "storyboard_sequence"
    ):
        return "storyboard_grid_anchor"
    return "identity_reference"


def _structured_parameter_controls(
    content: dict[str, object],
) -> dict[str, object]:
    candidates: list[dict[str, object]] = [content]
    for container_name in (
        "controls",
        "required_video_parameters",
        "required_image_parameters",
        "bgm_parameters",
    ):
        container = content.get(container_name)
        if isinstance(container, dict):
            candidates.append(container)
    return {
        name: value
        for candidate in candidates
        for name, value in candidate.items()
        if name in ROLE_PARAMETER_CONTROL_NAMES
        and value is not None
        and isinstance(value, (str, int, float, bool))
    }
