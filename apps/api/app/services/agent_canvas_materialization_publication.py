"""Deterministic publication of one validated capability Materialization."""

from __future__ import annotations

from app.persistence.agent_canvas_guided_interaction_repository import (
    AgentCanvasGuidedInteractionRepository,
)

from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from hashlib import sha256
import json
import logging

from pydantic import BaseModel, ValidationError

from app.persistence.agent_canvas_conversation_repository import (
    AgentCanvasConversationRepository,
)
from app.persistence.agent_canvas_continuation_repository import (
    AgentCanvasContinuationOutboxRepository,
)
from app.persistence.agent_canvas_materialization_repository import (
    AgentCanvasMaterializationRepository,
)
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.agent_canvas_execution_settings_repository import (
    AgentCanvasExecutionSettingsRepository,
)
from app.persistence.agent_canvas_storyboard_prompt_ready_promotion_repository import (
    StoryboardPromptReadyPromotionRepository,
)
from app.persistence.agent_canvas_storyboard_progress import StoryboardAuthoringProgress
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.agent_canvas_requirement_repository import AgentCanvasRequirementRepository
from app.persistence.agent_working_document_repository import AgentWorkingDocumentRepository
from app.persistence.errors import V2PersistenceError
from app.services.agent_canvas_node_change_authority import creative_node_input_digest
from app.services.agent_canvas_human_style_rules import SELECTED_SEQUENCE_VISUAL_STYLE
from app.services.agent_canvas_parent_identity import parent_snapshot_matches
from app.schemas.agent_canvas import CanvasNodeV2, ProjectAssetSummaryV2
from app.schemas.agent_canvas_ad_media import (
    StoryboardGridContentV2,
    StoryboardPanelV2,
    VisualStyleContractV2,
)
from app.schemas.agent_canvas_production_journey import JourneyStageV2
from app.services.agent_canvas_production_journey import GuidedProductionJourneyPolicyService
from app.services.agent_canvas_proposal_publication import ProposalPublicationSuperseded
from app.schemas.agent_canvas_role_prompt_preparation import is_user_edited_prompt
from app.schemas.agent_canvas_storyboard_sequences import (
    StoryboardSegmentMaterializationDraftV2,
    StoryboardSequenceRowDraftV2,
)
from app.schemas.agent_canvas_materialization import (
    CapabilityMaterializationContextV1,
    MaterializationNormalizationV1,
    ProposalApplicationEnvelopeV1,
    StoryboardMaterializationResultV1,
)
from app.schemas.agent_canvas_materialization_commit import (
    MaterializationOutcomeV1,
    MaterializationAuthoringSnapshotV1,
    MaterializationDocumentWriteV1,
)
from app.schemas.agent_canvas_progressive_authoring import StageAuthoringContextV1
from app.schemas.v2_persistence import V2EventInsert
from app.schemas.agent_working_documents import (
    AgentAnchorRoleSourceV3,
    AgentAnchorNodeSourceV3,
    AgentAnchorSkillSnapshotSourceV3,
    AgentAnchorV3,
    AgentDocumentMutationPlanV3,
    AgentWorkingDocumentV2,
    AnchorAcceptanceEvidenceV1,
    AnchorRegistryContentV3,
    StoryboardPlannedNodeV3,
    StoryboardPlanGlobalParametersV2,
    StoryboardProductionPlanContentV3,
    StoryboardSegmentMaterializationV3,
)
from app.services.agent_canvas_conversation import (
    VideoAgentGateway,
)
from app.services.agent_canvas_guided_duration import GuidedDurationAuthorityPolicy
from app.services.agent_canvas_materialization_runtime import (
    materialization_context_from_state,
    validate_materialization_reference_snapshots,
)
from app.services.agent_canvas_materialization_normalizer import (
    CapabilityMaterializationNormalizer,
)
from app.services.agent_canvas_parent_derived_materialization import (
    ParentDerivedMaterializationCoordinator,
)
from app.services.agent_canvas_materialization_commit import (
    AgentCanvasMaterializationCommitService,
)
from app.services.agent_canvas_materialization_prompt_barrier import (
    AgentCanvasMaterializationPromptPreparationBarrier,
)
from app.services.agent_canvas_materialization_plan import (
    CapabilityMaterializationPlanCompiler,
)
from app.services.agent_canvas_production_journey_reducer import (
    GuidedProductionJourneyReducer,
)
from app.services.agent_canvas_storyboard_sequences import (
    StoryboardSequenceAuthoringService,
    is_storyboard_timing_seed,
    timing_seed_segments,
)
from app.services.agent_canvas_capability_draft_bundle import (
    stage_definitions,
    stage_draft_parameters,
    stage_draft_title,
)
from app.services.agent_canvas_prompt_preparation import (
    NodePromptPreparationService,
    context_digest,
)
from app.services.agent_canvas_prompt_assertion_policy import (
    current_source_snapshots_for_evidence,
)
from app.services.agent_canvas_storyboard_prompt_ready_promotion import (
    StoryboardPromptReadyPromotionService,
)
from app.services.agent_canvas_stage_authoring_context import (
    stage_authoring_context_from_materialization,
    combined_style_guidance,
)
from app.services.brand_production_context import project_brand_production_context
from app.services.agent_working_documents import AgentWorkingDocumentService
from app.services.storyboard_authoring_retry import storyboard_authoring_request_identity


logger = logging.getLogger(__name__)


class CapabilityMaterializationPublicationService:
    """Compile platform-owned fields and publish one Materialization exactly once."""

    def __init__(
        self,
        *,
        workflows: AgentCanvasWorkflowRepository,
        conversations: AgentCanvasConversationRepository,
        commit_service: AgentCanvasMaterializationCommitService | None = None,
        asset_resolver: Callable[[str], ProjectAssetSummaryV2] | None = None,
        storyboard_authoring: StoryboardSequenceAuthoringService | None = None,
        storyboard_gateway: VideoAgentGateway | None = None,
        storyboard_promotion: StoryboardPromptReadyPromotionService | None = None,
        prompt_ready_activation: Callable[..., object] | None = None,
        parent_derived: ParentDerivedMaterializationCoordinator | None = None,
        prompt_dispatch: AgentCanvasPromptPreparationDispatchRepository | None = None,
        prompt_preparation_barrier: (
            AgentCanvasMaterializationPromptPreparationBarrier | None
        ) = None,
        reference_source_opener: Callable[..., object] | None = None,
        on_storyboard_authored: Callable[[MaterializationOutcomeV1], None] | None = None,
        on_guided_materialization_completed: (
            Callable[[ProposalApplicationEnvelopeV1, MaterializationOutcomeV1], object] | None
        ) = None,
    ) -> None:
        self._workflows = workflows
        self._conversations = conversations
        materialization_repository = AgentCanvasMaterializationRepository(
            workflows.database,
            conversations.events,
        )
        self._commit_service = commit_service or AgentCanvasMaterializationCommitService(
            materialization_repository,
            GuidedProductionJourneyReducer(),
        )
        self._prompt_dispatch = prompt_dispatch or AgentCanvasPromptPreparationDispatchRepository(
            workflows.database,
            conversations.events,
        )
        self._prompt_preparation_barrier = prompt_preparation_barrier or (
            AgentCanvasMaterializationPromptPreparationBarrier(
                dispatches=self._prompt_dispatch,
                continuations=AgentCanvasContinuationOutboxRepository(
                    workflows.database,
                    conversations.events,
                ),
                events=conversations.events,
            )
        )
        self._parent_derived = parent_derived or ParentDerivedMaterializationCoordinator(
            workflows=workflows,
            conversations=conversations,
            materializations=materialization_repository,
        )
        self._plan_compiler = CapabilityMaterializationPlanCompiler()
        self._asset_resolver = asset_resolver
        self._storyboard_authoring = storyboard_authoring
        self._storyboard_gateway = storyboard_gateway
        self._working_documents = AgentWorkingDocumentRepository(
            workflows.database,
            conversations.events,
        )
        self._requirements = AgentCanvasRequirementRepository(workflows.database)
        self._duration_authority = GuidedDurationAuthorityPolicy()
        self._prompt_ready_activation = prompt_ready_activation
        self._reference_source_opener = reference_source_opener
        self._on_storyboard_authored = on_storyboard_authored
        self._on_guided_materialization_completed = on_guided_materialization_completed
        self._storyboard_promotion = storyboard_promotion or (
            StoryboardPromptReadyPromotionService(
                workflows,
                conversations,
                StoryboardPromptReadyPromotionRepository(
                    workflows.database,
                    conversations.events,
                ),
                self._working_documents,
                AgentCanvasExecutionSettingsRepository(
                    workflows.database,
                    conversations.events,
                ),
            )
        )

    def publish(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        result: BaseModel | None,
        lease_guard: Callable[[], None],
    ) -> str | None:
        recovered = self.resume_committed(envelope, lease_guard)
        if recovered is not None:
            return recovered

        lease_guard()
        self._validate_target(envelope)
        validate_materialization_reference_snapshots(
            envelope,
            workflows=self._workflows,
            asset_resolver=self._asset_resolver,
        )
        # Read the revision before assembling current facts. A concurrent edit
        # then invalidates the whole plan at commit, including its prompt context.
        session = self._conversations.get_guidance_session(envelope.workflow_id)
        materialization_context = materialization_context_from_state(
            envelope,
            conversations=self._conversations,
            workflows=self._workflows,
            asset_resolver=self._asset_resolver,
        )
        if result is None:
            normalization: MaterializationNormalizationV1 | CapabilityMaterializationContextV1 = (
                self._storyboard_normalization(envelope, materialization_context)
                if envelope.capability_id == "storyboard_design"
                else materialization_context
            )
        elif isinstance(result, MaterializationNormalizationV1):
            normalization = result
        else:
            normalization = CapabilityMaterializationNormalizer().normalize(
                capability_id=envelope.capability_id,
                result=result,
                context=materialization_context,
            )

        authority_documents: tuple[MaterializationDocumentWriteV1, ...] = ()
        if isinstance(normalization, MaterializationNormalizationV1):
            normalization, authority_documents = self._prepare_storyboard(
                envelope,
                normalization,
                materialization_context,
                session.session_id,
                session_revision=session.revision,
                lease_guard=lease_guard,
            )
        authority_documents += self._prepare_guided_document_stage(
            envelope,
            normalization,
            materialization_context,
            session.session_id,
        )
        workflow = self._workflows.get_workflow(envelope.workflow_id)
        reference_nodes = {node.node_id: node for node in workflow.nodes}
        preview_bundle = self._plan_compiler.compile_draft_bundle(
            envelope,
            normalization,
            reference_nodes=reference_nodes,
        )
        authority_documents += self._prepare_bgm_plan(
            envelope,
            session.session_id,
            preview_bundle.nodes,
        )
        authority_documents += self._prepare_anchor_registry(
            envelope,
            session.session_id,
            preview_bundle.nodes,
        )
        frozen_prompt_context = stage_authoring_context_from_materialization(
            materialization_context,
            session_id=session.session_id,
            session_revision=session.revision,
            stage=session.journey.stage,
            occurrence_id=(
                envelope.occurrence_id
                or (
                    session.journey.active_action.occurrence_id
                    if session.journey.active_action is not None
                    else None
                )
            ),
            references=envelope.reference_plan.references,
        )
        if envelope.capability_id == "storyboard_design":
            # The role projector will apply the same role boundary again when
            # the Node prompt is prepared.  Freeze the storyboard projection
            # here as well so the durable Stage snapshot does not carry every
            # product/character/scene section alongside the sequence excerpt.
            storyboard_brand = project_brand_production_context(
                frozen_prompt_context.brand_decisions,
                role="storyboard",
            )
            if storyboard_brand is not None and storyboard_brand.review is not None:
                # Findings are QA commentary already represented by the
                # reviewed digest; production requirements remain in the
                # snapshot.  Excluding repeated finding prose keeps the
                # durable Stage payload within its ASCII-encoded bound.
                storyboard_brand = storyboard_brand.model_copy(
                    update={"review": storyboard_brand.review.model_copy(update={"findings": ()})}
                )
            frozen_prompt_context = frozen_prompt_context.model_copy(
                update={
                    "brand_decisions": storyboard_brand,
                    # Storyboard consumes the plain style projection.  The
                    # typed StyleGuidance object is only read by Scene prompt
                    # projection and would duplicate the same guidance here.
                    "style_guidance": None,
                }
            )
        if envelope.capability_id == "storyboard_design" and preview_bundle.nodes:
            first_node = preview_bundle.nodes[0]
            document_id = first_node.metadata.get("source_agent_document_id")
            sequence_id = first_node.metadata.get("source_sequence_id")
            write = next(
                (item for item in authority_documents if item.document_id == document_id),
                None,
            )
            candidate = None
            if write is not None and write.payload is not None:
                candidate = AgentWorkingDocumentV2.model_validate(write.payload)
            elif write is not None and write.mutation_plan is not None:
                current_document = self._working_documents.get(write.document_id)
                candidate = current_document.model_copy(
                    update={
                        "content": write.mutation_plan.next_content,
                        "revision": write.mutation_plan.next_revision,
                        "content_digest": self._working_documents.digest_content(
                            write.mutation_plan.next_content
                        ),
                    }
                )
            if candidate is not None:
                frozen_prompt_context = frozen_prompt_context.model_copy(
                    update={
                        "working_document_excerpts": (
                            AgentWorkingDocumentService.compact_storyboard_sequence_context_from_document(
                                candidate, f"sequence:{sequence_id}"
                            ),
                        ),
                    }
                )
        plan = self._plan_compiler.compile(
            envelope,
            normalization,
            snapshot=MaterializationAuthoringSnapshotV1(
                workflow_revision=workflow.revision,
                session_revision=session.revision,
                proposal_revision=envelope.proposal_revision,
                target_node_revision=envelope.target_node_revision,
                current_journey=session.journey,
            ),
            storyboard_documents=authority_documents,
            prompt_context=frozen_prompt_context,
            reference_source_admission=self._requires_reference_source_checkpoint(envelope),
            reference_nodes=reference_nodes,
        )
        lease_guard()
        try:
            outcome = self._commit_service.commit(plan)
        except Exception as error:
            if (
                result is None
                and session.active_proposal_id == envelope.proposal_id
                and isinstance(error, V2PersistenceError)
                and (
                    error.code == "guidance_revision_conflict"
                    or (
                        error.code == "proposal_revision_conflict"
                        and self._workflows.get_workflow(envelope.workflow_id).revision
                        != workflow.revision
                    )
                )
            ):
                raise ProposalPublicationSuperseded from error
            if envelope.capability_id != "character_design":
                raise
            raise V2PersistenceError(
                "character_pair_publication_failed",
                "Character reference pair publication failed atomically.",
                stage="capability_materialization_publication",
            ) from error
        reference_wait_opened = self._open_reference_source_checkpoint(
            envelope,
            outcome,
            source_turn_id=envelope.action_turn_id,
        )
        if not reference_wait_opened:
            self._prepare_prompts(
                envelope,
                materialization_context,
                session_id=session.session_id,
                session_revision=session.revision,
                stage=session.journey.stage,
                occurrence_id=(
                    session.journey.active_action.occurrence_id
                    if session.journey.active_action is not None
                    else None
                ),
                node_ids=outcome.node_ids,
                operation_ids=outcome.prompt_preparation_ids,
                lease_guard=lease_guard,
            )
        self._prepare_storyboard_dependencies(
            envelope,
            materialization_context,
            outcome,
            session_id=session.session_id,
            lease_guard=lease_guard,
        )
        lease_guard()
        promotion = self._storyboard_promotion.promote(
            outcome,
            action_turn_id=envelope.action_turn_id,
            session_id=session.session_id,
        )
        if promotion is not None and self._on_storyboard_authored is not None:
            created = self._on_storyboard_authored(outcome)
            self._prepare_progressive_storyboard_nodes(
                envelope,
                outcome,
                created,
                lease_guard=lease_guard,
            )
        self._activate_prompt_ready_media(envelope, outcome)
        if envelope.operation_kind == "parent" and not reference_wait_opened:
            self._parent_derived.reconcile_after_parent(
                self._refreshed_parent_reconciliation_envelope(envelope, outcome),
                lease_guard=lease_guard,
            )
        self._continue_guided_authoring(envelope, outcome)
        return outcome.node_ids[0] if outcome.node_ids else None

    def _open_reference_source_checkpoint(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        outcome,
        *,
        source_turn_id: str,
    ) -> bool:
        """Open optional Main reference input before prompt-ready admission."""

        reference_source_opener = getattr(self, "_reference_source_opener", None)
        if reference_source_opener is None or not self._requires_reference_source_checkpoint(
            envelope
        ):
            return False
        expected_operation_kind = {
            "character_design": "parent",
            "scene_design": "standalone",
        }.get(envelope.capability_id)
        if expected_operation_kind is None or envelope.operation_kind != expected_operation_kind:
            return False
        if not outcome.node_ids:
            return False
        opened = reference_source_opener(
            workflow_id=envelope.workflow_id,
            target_node_id=outcome.node_ids[0],
            target_node_revision=1,
            reference_kind=(
                "character_main" if envelope.capability_id == "character_design" else "scene_main"
            ),
            occurrence_id=envelope.occurrence_id
            if envelope.capability_id == "character_design"
            else None,
            source_turn_id=source_turn_id,
        )
        return bool(opened)

    def _requires_reference_source_checkpoint(
        self,
        envelope: ProposalApplicationEnvelopeV1,
    ) -> bool:
        if getattr(self, "_reference_source_opener", None) is None:
            return False
        eligible = (
            envelope.capability_id == "character_design" and envelope.operation_kind == "parent"
        ) or (envelope.capability_id == "scene_design" and envelope.operation_kind == "standalone")
        if not eligible:
            return False
        interactions = AgentCanvasGuidedInteractionRepository(
            self._conversations.database, self._conversations.events
        )
        return not interactions.has_product_source_submission(
            envelope.workflow_id,
            input_kind="multiview",
            source_role="character" if envelope.capability_id == "character_design" else "scene",
            occurrence_id=envelope.occurrence_id
            if envelope.capability_id == "character_design"
            else None,
        )

    def _allows_prompt_successor_recovery(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        node: CanvasNodeV2,
    ) -> bool:
        """Allow the exact successor created by an internal Scene Main refresh."""

        if self._requires_reference_source_checkpoint(envelope):
            return True
        return (
            envelope.capability_id == "scene_design"
            and envelope.operation_kind == "standalone"
            and node.creative_role == "scene"
            and (
                node.structured_content.get("scene_asset_kind") == "multi_view"
                or node.parameters.get("scene_asset_kind") == "multi_view"
            )
        )

    def _prepare_guided_document_stage(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        normalization: MaterializationNormalizationV1 | CapabilityMaterializationContextV1,
        context: CapabilityMaterializationContextV1,
        session_id: str,
    ) -> tuple[MaterializationDocumentWriteV1, ...]:
        if envelope.capability_id != "script_authoring":
            return ()
        stage = self._conversations.get_guidance_session(envelope.workflow_id).journey.stage
        if stage not in {"narrative_direction", "style_lock", "storyboard_plan"}:
            raise V2PersistenceError(
                "guided_document_stage_invalid",
                "Script Writer can author only the fixed document stages.",
                stage="capability_materialization_publication",
            )
        text = _document_authoring_text(envelope, normalization)
        if not text:
            raise V2PersistenceError(
                "guided_document_content_invalid",
                "Document-only guided authorship requires non-empty accepted content.",
                stage="capability_materialization_publication",
            )
        requirement = self._requirements.get_current(envelope.workflow_id)
        current = self._working_documents.get_by_kind(
            envelope.workflow_id,
            session_id,
            "storyboard_production_plan",
        )
        if current is None:
            authority_plan = self._duration_authority.plan_sequences(
                requirement,
                aspect_ratio=context.explicit_constraints.get("aspect_ratio", "16:9"),
            )
            segments = timing_seed_segments(authority_plan)
            try:
                content = StoryboardProductionPlanContentV3(
                    creative_direction_snapshot_id=context.style_projection.get(
                        "creative_direction_snapshot_id"
                    ),
                    narrative_outline=text,
                    requirement_revision_id=requirement.revision_id,
                    requirement_revision_no=requirement.revision_no,
                    global_parameters=StoryboardPlanGlobalParametersV2(
                        aspect_ratio=authority_plan.aspect_ratio,
                        total_duration_seconds=authority_plan.total_duration_seconds,
                        segment_count=len(authority_plan.windows),
                    ),
                    segments=segments,
                    rows=(),
                    segment_materializations=tuple(
                        StoryboardSegmentMaterializationV3(
                            sequence_id=segment.sequence_id,
                            materialization_id=_sequence_materialization_id(
                                envelope.materialization_id,
                                segment.sequence_id,
                            ),
                        )
                        for segment in segments
                    ),
                )
            except ValidationError as error:
                raise V2PersistenceError(
                    "agent_working_document_content_invalid",
                    "Agent working document content is invalid.",
                    stage="capability_materialization_publication",
                ) from error
            document_id = (
                "adoc_" + _digest(f"{envelope.workflow_id}:{session_id}:storyboard-plan")[:32]
            )
            document = AgentWorkingDocumentV2(
                document_id=document_id,
                workflow_id=envelope.workflow_id,
                guidance_session_id=session_id,
                kind="storyboard_production_plan",
                title="Storyboard Production Plan",
                revision=1,
                content_schema_version=3,
                content_digest=self._working_documents.digest_content(content),
                content=content,
                created_by_agent_run_id=envelope.materialization_id,
                updated_by_agent_run_id=envelope.materialization_id,
                created_at=envelope.created_at,
                updated_at=envelope.created_at,
            )
            return (
                MaterializationDocumentWriteV1(
                    document_type="agent_working_document",
                    document_id=document_id,
                    payload=document.model_dump(mode="json"),
                    relation_metadata={"guided_stage": stage},
                ),
            )
        if not isinstance(current.content, StoryboardProductionPlanContentV3):
            raise V2PersistenceError(
                "agent_storyboard_plan_invalid",
                "The guided document stage requires the authoritative V3 Storyboard Plan.",
                stage="capability_materialization_publication",
            )
        self._duration_authority.validate_plan(requirement, current.content)
        outline = (
            f"{current.content.narrative_outline}\nStyle lock: {text}"
            if stage == "style_lock"
            else text
        )
        next_content = current.content.model_copy(
            update={
                "narrative_outline": outline,
                **(
                    {
                        "creative_direction_snapshot_id": context.style_projection.get(
                            "creative_direction_snapshot_id"
                        )
                    }
                    if stage in {"style_lock", "storyboard_plan"}
                    else {}
                ),
            }
        )
        operation = f"accept_{stage}"
        request_digest = self._working_documents.digest_mutation(
            document_id=current.document_id,
            expected_revision=current.revision,
            operation=operation,
            content=next_content,
            agent_run_id=envelope.materialization_id,
        )
        return (
            MaterializationDocumentWriteV1(
                document_type="agent_working_document",
                document_id=current.document_id,
                mutation_plan=AgentDocumentMutationPlanV3(
                    document_id=current.document_id,
                    expected_revision=current.revision,
                    next_revision=current.revision + 1,
                    operation=operation,
                    idempotency_key=f"guided-document:{envelope.materialization_id}",
                    request_digest=request_digest,
                    next_content=next_content,
                ),
                relation_metadata={"guided_stage": stage},
            ),
        )

    def _prepare_bgm_plan(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        session_id: str,
        nodes: tuple,
    ) -> tuple[MaterializationDocumentWriteV1, ...]:
        if envelope.capability_id != "bgm_direction":
            return ()
        current = self._working_documents.get_by_kind(
            envelope.workflow_id,
            session_id,
            "storyboard_production_plan",
        )
        if current is None:
            return ()
        if not isinstance(current.content, StoryboardProductionPlanContentV3):
            raise V2PersistenceError(
                "agent_storyboard_plan_invalid",
                "BGM planning requires the authoritative V3 Storyboard Plan.",
                stage="capability_materialization_publication",
            )
        requirement = self._requirements.get_current(envelope.workflow_id)
        self._duration_authority.validate_plan(requirement, current.content)
        bgm_node = next(
            (node for node in nodes if node.node_type == "audio" and node.creative_role == "bgm"),
            None,
        )
        if bgm_node is None:
            raise V2PersistenceError(
                "agent_storyboard_plan_invalid",
                "BGM materialization did not plan an Audio Node.",
                stage="capability_materialization_publication",
            )
        next_content = current.content.model_copy(
            update={
                "planned_nodes": tuple(
                    item for item in current.content.planned_nodes if item.node_role != "bgm"
                )
                + (
                    StoryboardPlannedNodeV3(
                        node_role="bgm",
                        node_id=bgm_node.node_id,
                        node_revision=bgm_node.revision,
                        materialization_id=envelope.materialization_id,
                    ),
                ),
                "excluded_media": tuple(
                    item for item in current.content.excluded_media if item.node_role != "bgm"
                ),
            }
        )
        operation = "register_planned_bgm"
        request_digest = self._working_documents.digest_mutation(
            document_id=current.document_id,
            expected_revision=current.revision,
            operation=operation,
            content=next_content,
            agent_run_id=envelope.materialization_id,
        )
        return (
            MaterializationDocumentWriteV1(
                document_type="agent_working_document",
                document_id=current.document_id,
                mutation_plan=AgentDocumentMutationPlanV3(
                    document_id=current.document_id,
                    expected_revision=current.revision,
                    next_revision=current.revision + 1,
                    operation=operation,
                    idempotency_key=f"storyboard-plan:bgm:{envelope.materialization_id}",
                    request_digest=request_digest,
                    next_content=next_content,
                ),
                relation_metadata={"node_id": bgm_node.node_id, "node_role": "bgm"},
            ),
        )

    def _prepare_anchor_registry(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        session_id: str,
        nodes: tuple,
    ) -> tuple[MaterializationDocumentWriteV1, ...]:
        role_by_capability = {
            "world_setting": "world_setting",
            "product_design": "product",
            "prop_design": "prop",
            "character_design": "character",
            "scene_design": "scene",
        }
        semantic_role = role_by_capability.get(envelope.capability_id)
        if semantic_role is None and envelope.style_skill_run_id is None:
            return ()
        source_node = (
            next((node for node in nodes if node.creative_role == semantic_role), None)
            if semantic_role is not None
            else None
        )
        if semantic_role is not None and source_node is None:
            raise V2PersistenceError(
                "agent_anchor_source_invalid",
                "Accepted identity materialization did not plan its source Node.",
                stage="capability_materialization_publication",
            )
        requirement = self._requirements.get_current(envelope.workflow_id)
        current = self._working_documents.get_by_kind(
            envelope.workflow_id,
            session_id,
            "anchor_registry",
        )
        if current is not None and not isinstance(current.content, AnchorRegistryContentV3):
            raise V2PersistenceError(
                "agent_anchor_source_invalid",
                "The current Anchor Registry is not authoritative V3 content.",
                stage="capability_materialization_publication",
            )
        next_revision = 1 if current is None else current.revision + 1
        existing_content = (
            AnchorRegistryContentV3(schema_version="3") if current is None else current.content
        )
        anchors = existing_content.anchors
        affected_aliases: list[str] = []
        replaced = False
        attached_derived = False
        if semantic_role is not None and source_node is not None:
            current_anchor = existing_content.current_anchor(semantic_role)
            source = AgentAnchorNodeSourceV3(
                workflow_id=envelope.workflow_id,
                node_id=source_node.node_id,
                node_revision=source_node.revision,
            )
            materialized_role = _anchor_materialized_role(envelope)
            if envelope.operation_kind == "derivative":
                if current_anchor is None or envelope.parent_snapshot is None:
                    raise V2PersistenceError(
                        "parent_materialization_missing",
                        "The accepted parent identity is not available in the Anchor Registry.",
                        stage="capability_materialization_publication",
                    )
                expected_parent_role = (
                    "character_main" if semantic_role == "character" else "product_main"
                )
                parent_source_matches = (
                    isinstance(current_anchor.source, AgentAnchorNodeSourceV3)
                    and current_anchor.source.node_id == envelope.parent_snapshot.node_id
                )
                parent_revision_matches = False
                if parent_source_matches:
                    try:
                        current_parent = self._workflows.get_node(
                            envelope.workflow_id,
                            envelope.parent_snapshot.node_id,
                        )
                    except V2PersistenceError:
                        current_parent = None
                    parent_revision_matches = (
                        current_parent is not None
                        and parent_snapshot_matches(envelope.parent_snapshot, current_parent)
                    )
                if (
                    not parent_source_matches
                    or not parent_revision_matches
                    or (envelope.parent_snapshot.semantic_role != expected_parent_role)
                ):
                    raise V2PersistenceError(
                        "parent_materialization_revision_stale",
                        "The Anchor Registry parent identity no longer matches the derivative.",
                        stage="capability_materialization_publication",
                    )
                role_sources = current_anchor.role_sources or (
                    AgentAnchorRoleSourceV3(
                        role=expected_parent_role,
                        source=current_anchor.source,
                    ),
                )
                existing_role = next(
                    (item for item in role_sources if item.role == materialized_role),
                    None,
                )
                if existing_role is not None and existing_role.source != source:
                    raise V2PersistenceError(
                        "derived_materialization_conflict",
                        "The derived identity role is already attached to another Node.",
                        stage="capability_materialization_publication",
                    )
                next_anchor = current_anchor.model_copy(
                    update={
                        "role_sources": (
                            role_sources
                            if existing_role is not None
                            else (
                                *role_sources,
                                AgentAnchorRoleSourceV3(role=materialized_role, source=source),
                            )
                        ),
                        "acceptance_evidence": (
                            *current_anchor.acceptance_evidence,
                            _anchor_acceptance(
                                envelope,
                                requirement_revision_id=requirement.revision_id,
                                requirement_revision_no=requirement.revision_no,
                                document_revision=next_revision,
                                evidence_scope=materialized_role,
                                node_revision=source_node.revision,
                            ),
                        ),
                    }
                )
                anchors = tuple(
                    next_anchor if anchor.alias == current_anchor.alias else anchor
                    for anchor in anchors
                )
                affected_aliases.append(current_anchor.alias)
                attached_derived = True
            else:
                if current_anchor is not None:
                    anchors = tuple(
                        anchor.model_copy(update={"lifecycle": "retired"})
                        if anchor.alias == current_anchor.alias
                        else anchor
                        for anchor in anchors
                    )
                    replaced = True
                alias = _next_authoritative_alias(semantic_role, anchors)
                affected_aliases.append(alias)
                anchors += (
                    AgentAnchorV3(
                        alias=alias,
                        identity_id="identity_"
                        + _digest(f"{envelope.materialization_id}:{semantic_role}")[:32],
                        semantic_role=semantic_role,
                        display_name=envelope.selected_option.title,
                        summary=envelope.selected_option.public_summary,
                        lifecycle=("active" if semantic_role == "world_setting" else "planned"),
                        source=source,
                        role_sources=(
                            (AgentAnchorRoleSourceV3(role=materialized_role, source=source),)
                            if materialized_role is not None
                            else ()
                        ),
                        acceptance_evidence=(
                            _anchor_acceptance(
                                envelope,
                                requirement_revision_id=requirement.revision_id,
                                requirement_revision_no=requirement.revision_no,
                                document_revision=next_revision,
                                evidence_scope=semantic_role,
                                node_revision=source_node.revision,
                            ),
                        ),
                    ),
                )
        if envelope.style_skill_run_id is not None:
            snapshot = self._conversations.get_active_creative_direction_snapshot(
                envelope.workflow_id
            )
            if (
                snapshot.skill_run_id != envelope.style_skill_run_id
                or snapshot.source_skill_id is None
                or snapshot.source_skill_version is None
                or snapshot.source_skill_digest is None
            ):
                raise V2PersistenceError(
                    "style_skill_snapshot_invalid",
                    "The selected Style Skill snapshot is incomplete or stale.",
                    stage="capability_materialization_publication",
                )
            style_source = AgentAnchorSkillSnapshotSourceV3(
                skill_id=snapshot.source_skill_id,
                skill_version=snapshot.source_skill_version,
                package_digest=_sha256_digest(snapshot.source_skill_digest),
            )
            current_style = existing_content.current_anchor("style")
            if current_style is None or current_style.source != style_source:
                if current_style is not None:
                    anchors = tuple(
                        anchor.model_copy(update={"lifecycle": "retired"})
                        if anchor.alias == current_style.alias
                        else anchor
                        for anchor in anchors
                    )
                    replaced = True
                style_alias = _next_authoritative_alias("style", anchors)
                affected_aliases.append(style_alias)
                anchors += (
                    AgentAnchorV3(
                        alias=style_alias,
                        identity_id="identity_"
                        + _digest(f"{envelope.style_skill_run_id}:style")[:32],
                        semantic_role="style",
                        display_name=snapshot.source_skill_id,
                        summary=f"Approved Style Skill {snapshot.source_skill_id}.",
                        lifecycle="active",
                        source=style_source,
                        acceptance_evidence=(
                            _anchor_acceptance(
                                envelope,
                                requirement_revision_id=requirement.revision_id,
                                requirement_revision_no=requirement.revision_no,
                                document_revision=next_revision,
                                evidence_scope="style",
                                node_revision=None,
                            ),
                        ),
                    ),
                )
        next_content = AnchorRegistryContentV3(schema_version="3", anchors=anchors)
        document_id = (
            current.document_id
            if current is not None
            else "adoc_" + _digest(f"{envelope.workflow_id}:{session_id}:anchor-registry")[:32]
        )
        if current is None:
            document = AgentWorkingDocumentV2(
                document_id=document_id,
                workflow_id=envelope.workflow_id,
                guidance_session_id=session_id,
                kind="anchor_registry",
                title="Anchor Registry",
                revision=1,
                content_schema_version=3,
                content_digest=self._working_documents.digest_content(next_content),
                content=next_content,
                created_by_agent_run_id=envelope.materialization_id,
                updated_by_agent_run_id=envelope.materialization_id,
                created_at=envelope.created_at,
                updated_at=envelope.created_at,
            )
            return (
                MaterializationDocumentWriteV1(
                    document_type="agent_working_document",
                    document_id=document_id,
                    payload=document.model_dump(mode="json"),
                    relation_metadata={"anchor_aliases": affected_aliases},
                ),
            )
        operation = (
            "attach_derived_anchor_role"
            if attached_derived
            else "replace_anchor"
            if replaced
            else (
                "register_planned_anchor" if semantic_role is not None else "activate_style_anchor"
            )
        )
        request_digest = self._working_documents.digest_mutation(
            document_id=document_id,
            expected_revision=current.revision,
            operation=operation,
            content=next_content,
            agent_run_id=envelope.materialization_id,
        )
        return (
            MaterializationDocumentWriteV1(
                document_type="agent_working_document",
                document_id=document_id,
                mutation_plan=AgentDocumentMutationPlanV3(
                    document_id=document_id,
                    expected_revision=current.revision,
                    next_revision=current.revision + 1,
                    operation=operation,
                    idempotency_key=f"anchor:{envelope.materialization_id}",
                    request_digest=request_digest,
                    next_content=next_content,
                ),
                relation_metadata={"anchor_aliases": affected_aliases},
            ),
        )

    def resume_committed(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        lease_guard: Callable[[], None],
        *,
        continuation_source_turn_id: str | None = None,
    ) -> str | None:
        """Resume only prompt preparation after an immutable commit."""

        outcome = self._commit_service.get_completed_outcome(
            envelope.materialization_id,
            envelope.action_turn_id,
        )
        if outcome is None:
            return None
        pending_preparations: list[tuple[str, str]] = []
        reference_source_resolved = False
        for node_id, operation_id in zip(
            outcome.node_ids,
            outcome.prompt_preparation_ids,
            strict=True,
        ):
            try:
                node = self._workflows.get_node(envelope.workflow_id, node_id)
            except V2PersistenceError as error:
                if error.code == "node_not_found":
                    # The periodic recovery check can run between Delete and Undo.
                    self._prompt_preparation_barrier.require_terminal(
                        workflow_id=envelope.workflow_id,
                        materialization_id=envelope.materialization_id,
                        operations=((node_id, operation_id),),
                    )
                raise
            if (
                is_user_edited_prompt(node.prompt_presentation)
                and node.prompt_preparation.status == "ready"
                and (node.generation_prompt or "").strip()
            ):
                # The user's prompt resolves authoring, including reference selection.
                # Do not reopen that checkpoint or require the old managed operation.
                reference_source_resolved = True
                continue
            current_operation_id = self._resolve_reference_prompt_successor(
                workflow_id=envelope.workflow_id,
                node_id=node_id,
                committed_operation_id=operation_id,
                current_operation_id=node.prompt_preparation.operation_id,
                allow_reference_successor=self._allows_prompt_successor_recovery(envelope, node),
                allow_dependency_successor=True,
            )
            if current_operation_id is None:
                raise V2PersistenceError(
                    "prompt_preparation_dispatch_stale",
                    "Committed prompt-preparation operation is no longer current.",
                    stage="capability_materialization_publication",
                    details={"node_id": node_id, "operation_id": operation_id},
                )
            reference_source_resolved = reference_source_resolved or (
                current_operation_id != operation_id
            )
            if node.prompt_preparation.status == "ready":
                continue
            pending_preparations.append((node_id, current_operation_id))
        pending_preparations = tuple(pending_preparations)
        session = self._conversations.get_guidance_session(envelope.workflow_id)
        reference_wait_opened = False
        if not reference_source_resolved:
            reference_wait_opened = self._open_reference_source_checkpoint(
                envelope,
                outcome,
                source_turn_id=envelope.action_turn_id,
            )
        if pending_preparations and not reference_wait_opened:
            # A committed materialization is recovered from the exact
            # dispatch operation that was persisted with its Draft.  Rebuilding
            # context from the mutable requirement/session state here could
            # silently change the prompt after a restart or a later Journey
            # revision.  Resolve every pending operation before preparing any
            # sibling so malformed or missing authority fails closed.
            persisted_contexts = {
                node_id: self._load_persisted_prompt_context(
                    workflow_id=envelope.workflow_id,
                    node_id=node_id,
                    operation_id=operation_id,
                )
                for node_id, operation_id in pending_preparations
            }
            self._prepare_prompts(
                envelope,
                next(iter(persisted_contexts.values())),
                session_id=session.session_id,
                session_revision=outcome.session_revision,
                stage=outcome.journey_stage,
                occurrence_id=(
                    envelope.occurrence_id if envelope.capability_id == "character_design" else None
                ),
                node_ids=tuple(item[0] for item in pending_preparations),
                operation_ids=tuple(item[1] for item in pending_preparations),
                lease_guard=lease_guard,
                context_by_node=persisted_contexts,
            )
        context = materialization_context_from_state(
            envelope,
            conversations=self._conversations,
            workflows=self._workflows,
            asset_resolver=self._asset_resolver,
            validate_references=False,
        )
        self._prepare_storyboard_dependencies(
            envelope,
            context,
            outcome,
            session_id=session.session_id,
            lease_guard=lease_guard,
        )
        lease_guard()
        promotion = self._storyboard_promotion.promote(
            outcome,
            action_turn_id=envelope.action_turn_id,
            session_id=session.session_id,
        )
        if promotion is not None and self._on_storyboard_authored is not None:
            created = self._on_storyboard_authored(outcome)
            self._prepare_progressive_storyboard_nodes(
                envelope,
                outcome,
                created,
                lease_guard=lease_guard,
            )
        self._activate_prompt_ready_media(envelope, outcome)
        if envelope.operation_kind == "parent":
            parent = self._refreshed_parent_reconciliation_envelope(envelope, outcome)
            if continuation_source_turn_id is None:
                self._parent_derived.reconcile_after_parent(
                    parent,
                    lease_guard=lease_guard,
                )
            else:
                self._parent_derived.reconcile_after_parent(
                    parent,
                    lease_guard=lease_guard,
                    source_turn_id=continuation_source_turn_id,
                )
        self._continue_guided_authoring(envelope, outcome)
        return outcome.node_ids[0] if outcome.node_ids else None

    def _continue_guided_authoring(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        outcome: MaterializationOutcomeV1,
    ) -> None:
        """Resume authoring after prompt publication, including Storyboard promotion."""

        if self._on_guided_materialization_completed is None:
            return
        if envelope.operation_kind == "derivative":
            self._on_guided_materialization_completed(envelope, outcome)
            return
        session = self._conversations.get_guidance_session(envelope.workflow_id)
        journey = session.journey
        ready_authoring = (
            session.status == "active"
            and any(
                evidence.source_id == outcome.materialization_id
                and evidence.evidence_kind != "targeted_action_finished"
                for evidence in journey.transition_evidence
            )
            and journey.active_action is None
            and journey.suspended_action is None
            and journey.stage_status == "ready"
            and GuidedProductionJourneyPolicyService().evaluate(journey).action
            in {"invoke_capability", "invoke_internal_checkpoint", "prepare_editing"}
        )
        if ready_authoring:
            self._on_guided_materialization_completed(envelope, outcome)

    def _prepare_progressive_storyboard_nodes(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        outcome: MaterializationOutcomeV1,
        created: object,
        *,
        lease_guard: Callable[[], None],
    ) -> None:
        """Attach the same durable wait to the next single storyboard Draft."""

        if not isinstance(created, tuple) or not created:
            return
        pairs: list[tuple[str, str]] = []
        contexts: dict[str, StageAuthoringContextV1] = {}
        for node_id in created:
            node = self._workflows.get_node(envelope.workflow_id, node_id)
            operation_id = node.prompt_preparation.operation_id
            if not isinstance(operation_id, str) or not operation_id:
                raise V2PersistenceError(
                    "storyboard_prompt_dispatch_missing",
                    "Progressive Storyboard Draft has no durable prompt operation.",
                    stage="capability_materialization_publication",
                )
            pairs.append((node_id, operation_id))
            contexts[node_id] = self._load_persisted_prompt_context(
                workflow_id=envelope.workflow_id,
                node_id=node_id,
                operation_id=operation_id,
            )
        session = self._conversations.get_guidance_session(envelope.workflow_id)
        self._prepare_prompts(
            envelope,
            next(iter(contexts.values())),
            session_id=session.session_id,
            session_revision=outcome.session_revision,
            stage=outcome.journey_stage,
            occurrence_id=None,
            node_ids=tuple(node_id for node_id, _ in pairs),
            operation_ids=tuple(operation_id for _, operation_id in pairs),
            lease_guard=lease_guard,
            context_by_node=contexts,
        )

    def _resolve_reference_prompt_successor(
        self,
        *,
        workflow_id: str,
        node_id: str,
        committed_operation_id: str,
        current_operation_id: str | None,
        allow_reference_successor: bool,
        allow_dependency_successor: bool = False,
    ) -> str | None:
        if current_operation_id == committed_operation_id:
            return current_operation_id
        if current_operation_id is None:
            return None
        allowed_reasons = (
            {"guided_reference_source_resolved"} if allow_reference_successor else set()
        )
        if allow_dependency_successor:
            allowed_reasons.add("dependency_or_binding_revision_changed")
        if not allowed_reasons:
            return None
        current = self._prompt_preparation_barrier.resolve_current_dispatch(
            workflow_id,
            node_id,
            committed_operation_id,
            allowed_reasons=allowed_reasons,
        )
        if (
            current is None
            or current.operation_id != current_operation_id
            or current.status not in {"queued", "leased", "completed", "failed"}
        ):
            return None
        return current.operation_id

    def _refreshed_parent_reconciliation_envelope(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        outcome,
    ) -> ProposalApplicationEnvelopeV1:
        """Build a reconciliation input from the committed current parent Node.

        The accepted publication envelope is immutable historical authority.  Prompt
        preparation is a post-commit Node mutation that may advance its revision and
        replace the provisional operation identity with the durable dispatch identity.
        Parent-derived reconciliation must therefore use a detached envelope carrying
        the exact persisted snapshot without mutating or replacing the original.
        """

        if envelope.operation_kind != "parent" or envelope.derivative_intent is None:
            return envelope
        parent_snapshot = envelope.derivative_intent.parent
        try:
            outcome_index = outcome.node_ids.index(parent_snapshot.node_id)
        except ValueError as error:
            raise V2PersistenceError(
                "parent_materialization_missing",
                "Committed parent outcome does not contain the derived source Node.",
                stage="capability_materialization_publication",
            ) from error
        try:
            expected_operation_id = outcome.prompt_preparation_ids[outcome_index]
        except IndexError as error:
            raise V2PersistenceError(
                "prompt_preparation_dispatch_missing",
                "Committed parent outcome has no preparation identity for its source Node.",
                stage="capability_materialization_publication",
            ) from error
        current = self._workflows.get_node(envelope.workflow_id, parent_snapshot.node_id)
        current_operation_id = current.prompt_preparation.operation_id
        resolved_operation_id = self._resolve_reference_prompt_successor(
            workflow_id=envelope.workflow_id,
            node_id=parent_snapshot.node_id,
            committed_operation_id=expected_operation_id,
            current_operation_id=current_operation_id,
            allow_reference_successor=self._requires_reference_source_checkpoint(envelope),
        )
        if resolved_operation_id is None and not (
            current_operation_id is None
            and is_user_edited_prompt(current.prompt_presentation)
            and current.prompt_preparation.status == "ready"
            and (current.generation_prompt or "").strip()
        ):
            raise V2PersistenceError(
                "prompt_preparation_dispatch_stale",
                "Current parent Node does not match its committed preparation identity.",
                stage="capability_materialization_publication",
                details={
                    "node_id": current.node_id,
                    "expected_operation_id": expected_operation_id,
                    "current_operation_id": current_operation_id,
                },
            )
        current_operation_id = resolved_operation_id
        refreshed_snapshot = parent_snapshot.model_copy(
            update={
                "node_revision": current.revision,
                "prompt_preparation_operation_id": current_operation_id,
                "creative_input_digest": creative_node_input_digest(current),
            }
        )
        refreshed_intent = envelope.derivative_intent.model_copy(
            update={
                "parent": refreshed_snapshot,
                "payload_digest": _digest(
                    f"{envelope.workflow_id}:{current.node_id}:{current.revision}:"
                    f"{current_operation_id}:{envelope.derivative_intent.derivative_role}"
                ),
            }
        )
        return envelope.model_copy(update={"derivative_intent": refreshed_intent})

    def _load_persisted_prompt_context(
        self,
        *,
        workflow_id: str,
        node_id: str,
        operation_id: str,
    ) -> StageAuthoringContextV1:
        """Load and verify the immutable context for one recovery operation."""

        dispatch = self._prompt_dispatch.get_by_node_operation(
            workflow_id,
            node_id,
            operation_id,
        )
        if dispatch is None:
            raise V2PersistenceError(
                "prompt_preparation_dispatch_missing",
                "Prompt-preparation recovery has no matching dispatch authority.",
                stage="capability_materialization_publication",
                details={"node_id": node_id, "operation_id": operation_id},
            )
        if any(
            getattr(dispatch, field, None) != expected
            for field, expected in (
                ("workflow_id", workflow_id),
                ("node_id", node_id),
                ("operation_id", operation_id),
            )
        ):
            raise V2PersistenceError(
                "prompt_preparation_dispatch_stale",
                "Prompt-preparation dispatch identity does not match recovery authority.",
                stage="capability_materialization_publication",
            )
        payload = getattr(dispatch, "context_json", None)
        if not isinstance(payload, Mapping) or not payload:
            raise V2PersistenceError(
                "prompt_preparation_context_missing",
                "Prompt-preparation dispatch has no immutable context snapshot.",
                stage="capability_materialization_publication",
            )
        try:
            context = StageAuthoringContextV1.model_validate(dict(payload))
        except (TypeError, ValueError, ValidationError) as error:
            raise V2PersistenceError(
                "prompt_preparation_context_invalid",
                "Persisted prompt-preparation context is invalid.",
                stage="capability_materialization_publication",
            ) from error
        persisted_digest = getattr(dispatch, "context_digest", None)
        if not isinstance(persisted_digest, str) or not persisted_digest:
            raise V2PersistenceError(
                "prompt_preparation_context_invalid",
                "Persisted prompt-preparation context has no digest proof.",
                stage="capability_materialization_publication",
            )
        try:
            current_digest = context_digest(context)
        except (TypeError, ValueError) as error:
            raise V2PersistenceError(
                "prompt_preparation_context_invalid",
                "Persisted prompt-preparation context cannot be serialized.",
                stage="capability_materialization_publication",
            ) from error
        if current_digest != persisted_digest or context.workflow_id != workflow_id:
            raise V2PersistenceError(
                "prompt_preparation_dispatch_stale",
                "Persisted prompt-preparation context does not match its dispatch proof.",
                stage="capability_materialization_publication",
            )
        return context

    def _activate_prompt_ready_media(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        outcome,
    ) -> None:
        if envelope.capability_id != "bgm_direction" or self._prompt_ready_activation is None:
            return
        self._prompt_ready_activation(
            outcome.workflow_id,
            outcome.node_ids,
            source_id=outcome.materialization_id,
        )

    @staticmethod
    def _storyboard_normalization(
        envelope: ProposalApplicationEnvelopeV1,
        context: CapabilityMaterializationContextV1,
    ) -> MaterializationNormalizationV1:
        draft_key, _, _, title_suffix, _ = stage_definitions("storyboard_design")[0]
        summary = envelope.selected_option.public_summary
        style_prompt = (
            combined_style_guidance(context.style_projection) or SELECTED_SEQUENCE_VISUAL_STYLE
        )
        style = VisualStyleContractV2(
            style_prompt=style_prompt,
            source=("video_skill" if context.style_projection else "platform_default"),
        )
        result = StoryboardMaterializationResultV1(
            title=stage_draft_title(envelope.selected_option.title, title_suffix),
            summary_prompt=summary,
            generation_prompt=f"Create one 3x3 storyboard grid. {summary}",
            structured_content=StoryboardGridContentV2(
                sequence_summary=summary,
                narrative_goal=envelope.selected_option.public_summary,
                style=style,
                panels=tuple(
                    StoryboardPanelV2(
                        panel_index=index,
                        beat=f"Narrative beat {index}: {summary}",
                        composition=f"Distinct composition {index}",
                        camera=f"Camera setup {index}",
                        subject_action=f"Ordered action {index}",
                        continuity_from_previous=(
                            "Opening state" if index == 1 else f"Continue from panel {index - 1}"
                        ),
                    )
                    for index in range(1, 10)
                ),
            ),
        )
        return MaterializationNormalizationV1(
            result=result,
            parameters=stage_draft_parameters("storyboard_design", draft_key, context),
            parameter_provenance={},
            mode="deterministic_fallback",
        )

    def _validate_target(self, envelope: ProposalApplicationEnvelopeV1) -> None:
        if envelope.target_node_id is None:
            return
        try:
            target = self._workflows.get_node(
                envelope.workflow_id,
                envelope.target_node_id,
            )
        except V2PersistenceError as error:
            raise V2PersistenceError(
                "proposal_target_revision_stale",
                "The targeted Node is no longer available.",
                stage="capability_materialization_publication",
            ) from error
        if target.revision != envelope.target_node_revision:
            raise V2PersistenceError(
                "proposal_target_revision_stale",
                "The targeted Node changed before Materialization publication.",
                stage="capability_materialization_publication",
            )

    def _prepare_storyboard(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        normalization: MaterializationNormalizationV1,
        context: CapabilityMaterializationContextV1,
        session_id: str,
        *,
        session_revision: int,
        lease_guard: Callable[[], None] | None = None,
    ) -> tuple[MaterializationNormalizationV1, tuple[MaterializationDocumentWriteV1, ...]]:
        if (
            envelope.capability_id != "storyboard_design"
            or self._storyboard_authoring is None
            or self._storyboard_gateway is None
        ):
            return normalization, ()

        requirement = self._requirements.get_current(envelope.workflow_id)
        materialization = self._conversations.get_private_proposal(
            envelope.proposal_id
        ).materialization
        attempt_no = (
            materialization.attempt_no if materialization is not None else envelope.attempt_no
        )

        def request_identity(suffix: str, contract_name: str) -> str:
            # Preserve existing run identities unless the accepted brief has changed.
            if session_revision > envelope.expected_session_revision + 1:
                suffix = f"{suffix}:revision:{session_revision}"
            return storyboard_authoring_request_identity(
                self._workflows.database,
                request_identity=f"{envelope.materialization_id}:{suffix}",
                contract_name=contract_name,
                attempt_no=attempt_no,
            )

        current = self._working_documents.get_by_kind(
            envelope.workflow_id,
            session_id,
            "storyboard_production_plan",
        )
        if current is not None:
            if not isinstance(current.content, StoryboardProductionPlanContentV3):
                raise V2PersistenceError(
                    "agent_storyboard_plan_invalid",
                    "Storyboard Grid preparation requires the authoritative V3 Storyboard Plan.",
                    stage="capability_materialization_publication",
                )
            content = current.content
            if is_storyboard_timing_seed(content):
                authority_plan = self._duration_authority.plan_sequences(
                    requirement,
                    aspect_ratio=context.explicit_constraints.get("aspect_ratio", "16:9"),
                )
                outline_context = context.model_copy(
                    update={
                        "capability_facts": {
                            **context.capability_facts,
                            "approved_narrative": content.narrative_outline,
                            "storyboard_sequence_plan": authority_plan.model_dump(mode="json"),
                        },
                    }
                )
                outline = self._storyboard_gateway.plan_storyboard_sequence_outline(
                    outline_context,
                    request_identity=request_identity(
                        "outline", "StoryboardSequenceOutlineDraftV2"
                    ),
                )
                outlined = self._storyboard_authoring.build_outline_content(
                    outline,
                    authority_plan,
                )
                content = content.model_copy(
                    update={
                        "requirement_revision_id": requirement.revision_id,
                        "requirement_revision_no": requirement.revision_no,
                        "global_parameters": outlined.global_parameters,
                        "segments": outlined.segments,
                        "segment_materializations": tuple(
                            StoryboardSegmentMaterializationV3(
                                sequence_id=segment.sequence_id,
                                materialization_id=_sequence_materialization_id(
                                    envelope.materialization_id, segment.sequence_id
                                ),
                            )
                            for segment in outlined.segments
                        ),
                    }
                )
            self._duration_authority.validate_plan(requirement, content)
            document_id = current.document_id
            document_revision = current.revision
        else:
            authority_plan = self._duration_authority.plan_sequences(
                requirement,
                aspect_ratio=context.explicit_constraints.get("aspect_ratio", "16:9"),
            )
            context = context.model_copy(
                update={
                    "capability_facts": {
                        **context.capability_facts,
                        "storyboard_sequence_plan": authority_plan.model_dump(mode="json"),
                    }
                }
            )
            outline = self._storyboard_gateway.plan_storyboard_sequence_outline(
                context,
                request_identity=request_identity("outline", "StoryboardSequenceOutlineDraftV2"),
            )
            legacy_outline = self._storyboard_authoring.build_outline_content(
                outline,
                authority_plan,
            )
            content = StoryboardProductionPlanContentV3(
                schema_version="3",
                creative_direction_snapshot_id=context.style_projection.get(
                    "creative_direction_snapshot_id"
                ),
                narrative_outline=legacy_outline.narrative_outline,
                requirement_revision_id=requirement.revision_id,
                requirement_revision_no=requirement.revision_no,
                global_parameters=legacy_outline.global_parameters,
                segments=legacy_outline.segments,
                rows=(),
                segment_materializations=tuple(
                    StoryboardSegmentMaterializationV3(
                        sequence_id=segment.sequence_id,
                        materialization_id=_sequence_materialization_id(
                            envelope.materialization_id,
                            segment.sequence_id,
                        ),
                    )
                    for segment in legacy_outline.segments
                ),
            )
            document_id = "adoc_" + _digest(f"{envelope.materialization_id}:storyboard-plan")[:32]
            document_revision = 1
        node_id = "node_" + _digest(envelope.materialization_id)[:32]
        segment_drafts: dict[str, StoryboardSegmentMaterializationDraftV2] = {}
        pending_sequence_ids = tuple(
            sequence.sequence_id
            for sequence in content.segments
            if _existing_segment_draft(content, sequence.sequence_id) is None
        )
        target_sequence_id = pending_sequence_ids[0] if pending_sequence_ids else None
        progress = StoryboardAuthoringProgress(self._workflows.database, self._conversations.events)
        completed_count = len(content.segments) - len(pending_sequence_ids)

        def publish_progress() -> None:
            if lease_guard is not None:
                lease_guard()
            if (
                self._conversations.get_guidance_session(envelope.workflow_id).revision
                != session_revision
            ):
                raise ProposalPublicationSuperseded
            progress.publish(
                envelope,
                attempt_no=attempt_no,
                completed=completed_count,
                total=len(content.segments),
                response_locale=context.response_locale,
            )

        publish_progress()
        for sequence in content.segments:
            sequence_id = sequence.sequence_id
            existing_draft = _existing_segment_draft(content, sequence_id)
            if existing_draft is not None:
                segment_drafts[sequence_id] = existing_draft
                continue
            segment_context = self._storyboard_authoring.build_segment_context_from_content(
                envelope.workflow_id,
                document_id,
                document_revision,
                AgentWorkingDocumentRepository.digest_content(content),
                content,
                sequence_id,
                style_excerpt=combined_style_guidance(context.style_projection),
                response_locale=context.response_locale,
                selected_direction=_selected_direction_text(envelope.selected_option),
                brand_decisions=project_brand_production_context(
                    context.brand_decisions,
                    role="storyboard",
                ),
            )
            segment_draft = self._storyboard_gateway.materialize_storyboard_segment(
                segment_context,
                request_identity=request_identity(
                    sequence_id, "StoryboardSegmentMaterializationDraftV2"
                ),
            )
            segment_drafts[sequence_id] = segment_draft
            content = self._storyboard_authoring.plan_materialized_sequence_v3(
                content,
                sequence_id,
                segment_draft,
                planned_node=(
                    StoryboardPlannedNodeV3(
                        sequence_id=sequence_id,
                        node_role="storyboard_grid",
                        node_id=node_id,
                        node_revision=1,
                        materialization_id=envelope.materialization_id,
                    )
                    if sequence_id == target_sequence_id
                    else None
                ),
                materialization_id=_sequence_materialization_id(
                    envelope.materialization_id,
                    sequence_id,
                ),
            )
            completed_count += 1
            publish_progress()
        target_sequence = next(
            (
                sequence
                for sequence in content.segments
                if sequence.sequence_id == target_sequence_id
            ),
            None,
        )
        if target_sequence is None:
            target_sequence = _first_storyboard_sequence(content)
        if current is None:
            document_write = MaterializationDocumentWriteV1(
                document_type="agent_working_document",
                document_id=document_id,
                payload=AgentWorkingDocumentV2(
                    document_id=document_id,
                    workflow_id=envelope.workflow_id,
                    guidance_session_id=session_id,
                    kind="storyboard_production_plan",
                    title="Storyboard Production Plan",
                    revision=1,
                    content_schema_version=3,
                    content_digest=AgentWorkingDocumentRepository.digest_content(content),
                    content=content,
                    created_by_agent_run_id=envelope.materialization_id,
                    updated_by_agent_run_id=envelope.materialization_id,
                    created_at=envelope.created_at,
                    updated_at=envelope.created_at,
                ).model_dump(mode="json"),
                relation_metadata={
                    "node_id": node_id,
                    "sequence_id": target_sequence.sequence_id,
                },
            )
        else:
            operation = "materialize_storyboard_grids"
            document_write = MaterializationDocumentWriteV1(
                document_type="agent_working_document",
                document_id=document_id,
                mutation_plan=AgentDocumentMutationPlanV3(
                    document_id=document_id,
                    expected_revision=current.revision,
                    next_revision=current.revision + 1,
                    operation=operation,
                    idempotency_key=f"storyboard-grids:{envelope.materialization_id}",
                    request_digest=self._working_documents.digest_mutation(
                        document_id=document_id,
                        expected_revision=current.revision,
                        operation=operation,
                        content=content,
                        agent_run_id=envelope.materialization_id,
                    ),
                    next_content=content,
                ),
                relation_metadata={
                    "node_id": node_id,
                    "sequence_id": target_sequence.sequence_id,
                },
            )
        original = StoryboardMaterializationResultV1.model_validate(normalization.result)
        sequence = target_sequence
        sequence_id = sequence.sequence_id
        segment = segment_drafts[sequence_id]
        result = original.model_copy(
            update={
                "title": f"{original.title} 1",
                "summary_prompt": sequence.narrative_goal,
                "generation_prompt": segment.generation_prompt,
                "structured_content": StoryboardGridContentV2(
                    sequence_summary=sequence.narrative_goal,
                    narrative_goal=sequence.narrative_goal,
                    style=original.structured_content.style,
                    panels=tuple(
                        StoryboardPanelV2(
                            panel_index=row.panel_index,
                            beat=row.content_beat,
                            composition=row.camera_description,
                            camera=row.camera_description,
                            subject_action=row.content_beat,
                            continuity_from_previous=(
                                sequence.start_state
                                if row.panel_index == 1
                                else "Continue the prior panel action."
                            ),
                        )
                        for row in segment.rows
                    ),
                ),
            }
        )
        return (
            normalization.model_copy(
                update={
                    "result": result,
                    "parameters": {
                        **normalization.parameters,
                        "source_agent_document_id": document_id,
                        "source_sequence_id": sequence_id,
                        "sequence_index": sequence.order,
                    },
                }
            ),
            (document_write,),
        )

    def _prepare_prompts(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        context: CapabilityMaterializationContextV1 | StageAuthoringContextV1,
        *,
        session_id: str,
        session_revision: int,
        stage: JourneyStageV2,
        occurrence_id: str | None,
        node_ids: tuple[str, ...],
        operation_ids: tuple[str, ...],
        lease_guard: Callable[[], None],
        context_by_node: Mapping[str, StageAuthoringContextV1] | None = None,
    ) -> None:
        if not operation_ids:
            return
        operation_pairs = tuple(zip(node_ids, operation_ids, strict=True))
        dispatch_owned: list[tuple[str, str]] = []
        direct: list[tuple[str, str]] = []
        for node_id, operation_id in operation_pairs:
            dispatch = self._prompt_dispatch.get_by_node_operation(
                envelope.workflow_id,
                node_id,
                operation_id,
            )
            if dispatch is None:
                direct.append((node_id, operation_id))
            else:
                dispatch_owned.append((node_id, operation_id))
        if dispatch_owned:
            self._prompt_preparation_barrier.require_terminal(
                workflow_id=envelope.workflow_id,
                materialization_id=envelope.materialization_id,
                operations=tuple(dispatch_owned),
            )
        if not direct:
            return
        node_ids = tuple(node_id for node_id, _operation_id in direct)
        operation_ids = tuple(operation_id for _node_id, operation_id in direct)
        if context_by_node is not None:
            # A dependency wave must carry one immutable context for every
            # operation.  Never let a missing entry fall back to a sibling (or
            # to mutable session state), because that would prepare a prompt
            # under the wrong identity and digest.
            missing_context_nodes = tuple(
                node_id for node_id in node_ids if node_id not in context_by_node
            )
            if missing_context_nodes:
                raise V2PersistenceError(
                    "prompt_preparation_context_missing",
                    "Prompt-preparation context is missing for a required Node.",
                    stage="capability_materialization_publication",
                    details={"node_ids": list(missing_context_nodes)},
                )
            invalid_context_nodes = tuple(
                node_id
                for node_id in node_ids
                if not isinstance(context_by_node[node_id], StageAuthoringContextV1)
            )
            if invalid_context_nodes:
                raise V2PersistenceError(
                    "prompt_preparation_context_invalid",
                    "Prompt-preparation context is invalid for a required Node.",
                    stage="capability_materialization_publication",
                    details={"node_ids": list(invalid_context_nodes)},
                )
            stage_context = context_by_node[node_ids[0]] if node_ids else context
        elif isinstance(context, StageAuthoringContextV1):
            stage_context = context
        else:
            stage_context = stage_authoring_context_from_materialization(
                context,
                session_id=session_id,
                session_revision=session_revision,
                stage=stage,
                occurrence_id=occurrence_id,
                references=envelope.reference_plan.references,
            )
        prompt_service = NodePromptPreparationService(
            self._workflows,
            asset_resolver=self._asset_resolver,
        )
        if self._storyboard_gateway is not None:
            prompt_service = NodePromptPreparationService(
                self._workflows,
                role_brief_author=lambda role_context, request_identity: (
                    self._storyboard_gateway.author_role_brief(
                        role_context,
                        request_identity=request_identity,
                    )
                ),
                asset_resolver=self._asset_resolver,
            )
        errors: list[Exception] = []
        operation_by_node = dict(zip(node_ids, operation_ids, strict=True))
        for node_id in node_ids:
            operation_id = operation_by_node.get(node_id)
            if operation_id is None:
                continue
            lease_guard()
            try:
                prompt_service.prepare(
                    envelope.workflow_id,
                    node_id,
                    operation_id=operation_id,
                    context=(
                        context_by_node[node_id] if context_by_node is not None else stage_context
                    ),
                )
            except Exception as error:  # noqa: BLE001 - preserve sibling preparation.
                errors.append(error)
        if errors:
            raise V2PersistenceError(
                "prompt_preparation_failed",
                "One or more Draft prompts could not be prepared.",
                stage="capability_materialization_publication",
                details={"retryable": True},
            ) from errors[0]

    def _prepare_storyboard_dependencies(
        self,
        envelope: ProposalApplicationEnvelopeV1,
        context: CapabilityMaterializationContextV1,
        outcome,
        *,
        session_id: str,
        lease_guard: Callable[[], None],
    ) -> None:
        """Best-effort preparation of source Drafts before strict promotion.

        The materialization commit and continuation identity are the durable
        retry boundary. An idempotent event records the exact dependency set so
        restart/replay can resume without a second state machine.
        """

        if outcome.journey_stage != "storyboard_grids":
            return
        action_id = f"storyboard-prompt-ready:{outcome.materialization_id}"
        if any(
            event.event_type == "storyboard_prompt_ready_dependency_barrier_satisfied"
            and event.transition_key == f"{action_id}:satisfied"
            for event in self._conversations.events.list_after(envelope.workflow_id)
        ):
            return
        workflow = self._workflows.get_workflow(envelope.workflow_id)
        dependency_discovery = getattr(
            self._storyboard_promotion,
            "required_dependency_node_ids",
            None,
        )
        if dependency_discovery is None:
            return
        anchor_discovery = getattr(self._storyboard_promotion, "_guided_anchor_node_ids", None)
        anchors = (
            anchor_discovery(envelope.workflow_id, session_id)
            if anchor_discovery is not None
            else frozenset()
        )
        dependency_ids = dependency_discovery(
            workflow,
            outcome.node_ids,
            guided_anchor_node_ids=anchors,
        )
        nodes = {node.node_id: node for node in workflow.nodes}
        pending: list[tuple[str, str]] = []
        contexts: dict[str, StageAuthoringContextV1] = {}
        prompt_service = NodePromptPreparationService(
            self._workflows,
            asset_resolver=self._asset_resolver,
        )
        for node_id in dependency_ids:
            node = nodes.get(node_id)
            if node is None or node.status != "draft":
                continue
            operation_id = node.prompt_preparation.operation_id
            stale = False
            evidence = node.prompt_preparation.assertion_evidence
            if node.prompt_preparation.status == "ready" and evidence is not None:
                try:
                    current_sources = current_source_snapshots_for_evidence(
                        evidence,
                        workflow,
                        self._asset_resolver,
                    )
                    stale = current_sources != evidence.source_snapshots
                except V2PersistenceError:
                    stale = True
            if stale:
                if not operation_id:
                    raise V2PersistenceError(
                        "storyboard_prompt_ready_authority_invalid",
                        "Stale Draft source has no prompt preparation operation.",
                        stage="storyboard_prompt_ready_promotion",
                    )
                invalidated = prompt_service.invalidate_for_dependency_change(
                    envelope.workflow_id,
                    node_id,
                    operation_id=operation_id,
                )
                # Invalidation creates a new fenced preparation identity.  Do
                # not carry the stale operation into the next dependency wave;
                # the returned Node is the only current snapshot authority.
                node = invalidated
                if node.prompt_preparation.status == "ready":
                    # A READY prompt was refreshed in place, not re-authored.
                    continue
                operation_id = node.prompt_preparation.operation_id
                if not operation_id:
                    raise V2PersistenceError(
                        "storyboard_prompt_ready_authority_invalid",
                        "Invalidated Draft source has no successor operation.",
                        stage="storyboard_prompt_ready_promotion",
                    )
                turn = self._conversations.get_turn(envelope.action_turn_id)
                self._conversations.events.append(
                    V2EventInsert(
                        workflow_id=envelope.workflow_id,
                        node_id=node_id,
                        conversation_id=turn.conversation_id,
                        turn_id=envelope.action_turn_id,
                        action_id=f"storyboard-prompt-ready:{outcome.materialization_id}",
                        event_type="downstream_prompt_evidence_invalidated",
                        transition_key=(
                            f"storyboard-prompt-ready:{outcome.materialization_id}:"
                            f"{node_id}:invalidated:{invalidated.revision}"
                        ),
                        created_at=datetime.now(timezone.utc).isoformat(),
                        payload={
                            "materialization_id": outcome.materialization_id,
                            "target_node_id": node_id,
                            "operation_id": operation_id,
                            "reason": "required_source_revision_or_asset_version_changed",
                        },
                    )
                )
            if node.prompt_preparation.status == "ready" and not stale:
                continue
            if not operation_id:
                raise V2PersistenceError(
                    "storyboard_prompt_ready_authority_invalid",
                    "Required Draft source has no prompt preparation operation.",
                    stage="storyboard_prompt_ready_promotion",
                    details={"invariant": "required_source_operation"},
                )
            occurrence_id = (
                str(node.metadata["occurrence_id"])
                if node.creative_role == "character" and node.metadata.get("occurrence_id")
                else None
            )
            source_context = stage_authoring_context_from_materialization(
                context,
                session_id=session_id,
                session_revision=outcome.session_revision,
                stage=outcome.journey_stage,
                occurrence_id=occurrence_id,
                references=envelope.reference_plan.references,
            )
            if node.creative_role == "character":
                source_context = source_context.model_copy(
                    update={
                        "internal_skill_ref": (
                            "agent/skills/video_agent_character_design/SKILL.md"
                        ),
                    }
                )
            contexts[node_id] = source_context
            pending.append((node_id, operation_id))
        if not pending:
            return
        pending.sort()
        turn = self._conversations.get_turn(envelope.action_turn_id)
        payload = {
            "materialization_id": outcome.materialization_id,
            "barrier_status": "pending",
            "source_node_ids": [item[0] for item in pending],
            "operation_ids": [item[1] for item in pending],
        }
        self._conversations.events.append(
            V2EventInsert(
                workflow_id=envelope.workflow_id,
                node_id=outcome.node_ids[0] if outcome.node_ids else None,
                conversation_id=turn.conversation_id,
                turn_id=envelope.action_turn_id,
                action_id=action_id,
                event_type="storyboard_prompt_ready_dependency_barrier",
                transition_key=f"{action_id}:pending",
                created_at=datetime.now(timezone.utc).isoformat(),
                payload=payload,
            )
        )
        warned_sources: set[str] = set()

        def prepare_sources(
            operations: list[tuple[str, str]],
            source_contexts: Mapping[str, StageAuthoringContextV1],
        ) -> None:
            for node_id, operation_id in operations:
                lease_guard()
                error_code = None
                try:
                    self._prepare_prompts(
                        envelope,
                        context,
                        session_id=session_id,
                        session_revision=outcome.session_revision,
                        stage=outcome.journey_stage,
                        occurrence_id=None,
                        node_ids=(node_id,),
                        operation_ids=(operation_id,),
                        lease_guard=lease_guard,
                        context_by_node=source_contexts,
                    )
                    preparation = self._workflows.get_node(
                        envelope.workflow_id, node_id
                    ).prompt_preparation
                    if preparation.status == "failed":
                        error_code = (
                            preparation.error.code
                            if preparation.error is not None
                            else "prompt_preparation_failed"
                        )
                except Exception as error:  # noqa: BLE001 - source failures never block siblings.
                    error_code = str(getattr(error, "code", type(error).__name__))
                # Source failures are advisory; continuation ownership is not.
                lease_guard()
                if error_code is not None and node_id not in warned_sources:
                    warned_sources.add(node_id)
                    logger.warning(
                        "%s",
                        json.dumps(
                            {
                                "event": "storyboard_source_prompt_preparation_failed",
                                "workflow_id": envelope.workflow_id,
                                "materialization_id": outcome.materialization_id,
                                "node_id": node_id,
                                "error_code": error_code,
                            },
                            sort_keys=True,
                        ),
                    )

        prepare_sources(pending, contexts)

        # Upstream preparation can publish new Node revisions or AssetVersions
        # after a downstream Draft was initially prepared. Re-scan the closure
        # and prepare another deterministic wave before promotion admits any
        # execution with stale reference evidence.
        refreshed_workflow = self._workflows.get_workflow(envelope.workflow_id)
        refreshed_nodes = {node.node_id: node for node in refreshed_workflow.nodes}
        followup_pending: list[tuple[str, str]] = []
        followup_contexts: dict[str, StageAuthoringContextV1] = {}
        for node_id in dependency_ids:
            node = refreshed_nodes.get(node_id)
            if node is None or node.status != "draft":
                continue
            evidence = node.prompt_preparation.assertion_evidence
            if node.prompt_preparation.status != "ready" or evidence is None:
                continue
            try:
                current_sources = current_source_snapshots_for_evidence(
                    evidence,
                    refreshed_workflow,
                    self._asset_resolver,
                )
                stale = current_sources != evidence.source_snapshots
            except V2PersistenceError:
                stale = True
            if not stale:
                continue
            operation_id = node.prompt_preparation.operation_id
            if not operation_id:
                raise V2PersistenceError(
                    "storyboard_prompt_ready_authority_invalid",
                    "Stale Draft source has no prompt preparation operation.",
                    stage="storyboard_prompt_ready_promotion",
                )
            invalidated = prompt_service.invalidate_for_dependency_change(
                envelope.workflow_id,
                node_id,
                operation_id=operation_id,
            )
            # The dependency wave may publish a new Node revision and must be
            # prepared under the successor identity returned by invalidation.
            node = invalidated
            if node.prompt_preparation.status == "ready":
                # A READY prompt was refreshed in place, not re-authored.
                continue
            operation_id = node.prompt_preparation.operation_id
            if not operation_id:
                raise V2PersistenceError(
                    "storyboard_prompt_ready_authority_invalid",
                    "Invalidated Draft source has no successor operation.",
                    stage="storyboard_prompt_ready_promotion",
                )
            self._conversations.events.append(
                V2EventInsert(
                    workflow_id=envelope.workflow_id,
                    node_id=node_id,
                    conversation_id=turn.conversation_id,
                    turn_id=envelope.action_turn_id,
                    action_id=action_id,
                    event_type="downstream_prompt_evidence_invalidated",
                    transition_key=f"{action_id}:{node_id}:invalidated:{invalidated.revision}",
                    created_at=datetime.now(timezone.utc).isoformat(),
                    payload={
                        "materialization_id": outcome.materialization_id,
                        "target_node_id": node_id,
                        "operation_id": operation_id,
                        "reason": "upstream_dependency_wave_published_new_revision",
                    },
                )
            )
            occurrence_id = (
                str(node.metadata["occurrence_id"])
                if node.creative_role == "character" and node.metadata.get("occurrence_id")
                else None
            )
            followup_contexts[node_id] = stage_authoring_context_from_materialization(
                context,
                session_id=session_id,
                session_revision=outcome.session_revision,
                stage=outcome.journey_stage,
                occurrence_id=occurrence_id,
                references=envelope.reference_plan.references,
            )
            if node.creative_role == "character":
                followup_contexts[node_id] = followup_contexts[node_id].model_copy(
                    update={
                        "internal_skill_ref": "agent/skills/video_agent_character_design/SKILL.md"
                    }
                )
            followup_pending.append((node_id, operation_id))
        if followup_pending:
            followup_pending.sort()
            prepare_sources(followup_pending, followup_contexts)
        self._conversations.events.append(
            V2EventInsert(
                workflow_id=envelope.workflow_id,
                node_id=outcome.node_ids[0] if outcome.node_ids else None,
                conversation_id=turn.conversation_id,
                turn_id=envelope.action_turn_id,
                action_id=action_id,
                event_type="storyboard_prompt_ready_dependency_barrier_satisfied",
                transition_key=f"{action_id}:satisfied",
                created_at=datetime.now(timezone.utc).isoformat(),
                payload={**payload, "barrier_status": "satisfied"},
            )
        )


def _digest(value: str) -> str:
    return sha256(value.encode("utf-8")).hexdigest()


def _first_storyboard_sequence(content: StoryboardProductionPlanContentV3):
    sequence = next((item for item in content.segments if item.order == 1), None)
    if sequence is None:
        raise V2PersistenceError(
            "agent_storyboard_plan_invalid",
            "The Storyboard Plan has no first sequence.",
            stage="capability_materialization_publication",
        )
    return sequence


def _existing_segment_draft(
    content: StoryboardProductionPlanContentV3,
    sequence_id: str,
) -> StoryboardSegmentMaterializationDraftV2 | None:
    record = next(
        (
            item
            for item in content.segment_materializations
            if item.sequence_id == sequence_id and item.status == "materialized"
        ),
        None,
    )
    rows = tuple(row for row in content.rows if row.sequence_id == sequence_id)
    if record is None or record.generation_prompt is None or len(rows) not in (4, 9):
        return None
    return StoryboardSegmentMaterializationDraftV2(
        generation_prompt=record.generation_prompt,
        rows=tuple(
            StoryboardSequenceRowDraftV2(
                panel_index=row.panel_index,
                content_beat=row.content_beat,
                anchor_aliases=row.anchor_aliases,
                camera_description=row.camera_description,
            )
            for row in rows
        ),
    )


def _selected_direction_text(option: object) -> str:
    values = [
        getattr(option, "title", None),
        getattr(option, "public_summary", None),
        *tuple(getattr(option, "key_decisions", ()) or ()),
    ]
    return "\n".join(value.strip() for value in values if isinstance(value, str) and value.strip())[
        :8_192
    ]


def _sequence_materialization_id(parent_materialization_id: str, sequence_id: str) -> str:
    return "materialization_" + _digest(f"{parent_materialization_id}:{sequence_id}")[:32]


def _document_authoring_text(
    envelope: ProposalApplicationEnvelopeV1,
    normalization: MaterializationNormalizationV1 | CapabilityMaterializationContextV1,
) -> str:
    if isinstance(normalization, MaterializationNormalizationV1):
        structured = normalization.result.structured_content
        content = getattr(structured, "content", None)
        if isinstance(content, str) and content.strip():
            return content.strip()
    return "\n".join(
        item.strip()
        for item in (
            envelope.selected_option.public_summary,
            *tuple(getattr(envelope.selected_option, "key_decisions", ())),
        )
        if item and item.strip()
    )[:16_384]


def _sha256_digest(value: str) -> str:
    normalized = value.removeprefix("sha256:")
    if len(normalized) != 64 or any(
        character not in "0123456789abcdef" for character in normalized
    ):
        raise V2PersistenceError(
            "style_skill_snapshot_invalid",
            "The selected Style Skill digest is invalid.",
            stage="capability_materialization_publication",
        )
    return f"sha256:{normalized}"


def _anchor_acceptance(
    envelope: ProposalApplicationEnvelopeV1,
    *,
    requirement_revision_id: str,
    requirement_revision_no: int,
    document_revision: int,
    evidence_scope: str,
    node_revision: int | None,
) -> AnchorAcceptanceEvidenceV1:
    return AnchorAcceptanceEvidenceV1(
        evidence_id="evidence_"
        + _digest(f"{envelope.materialization_id}:anchor:{evidence_scope}")[:32],
        actor=envelope.selection_actor,
        decision=("accepted" if envelope.selection_actor == "user" else "delegated"),
        action_id=envelope.action_turn_id,
        requirement_revision_id=requirement_revision_id,
        requirement_revision_no=requirement_revision_no,
        node_revision=node_revision,
        document_revision=document_revision,
        recorded_at=envelope.created_at,
    )


def _next_authoritative_alias(semantic_role: str, anchors: tuple[AgentAnchorV3, ...]) -> str:
    prefix = {
        "world_setting": "WORLD",
        "product": "PRODUCT",
        "prop": "PROP",
        "character": "CHARACTER",
        "scene": "SCENE",
        "style": "STYLE",
        "composition": "COMPOSITION",
    }[semantic_role]
    existing = {anchor.alias for anchor in anchors}
    for index in range(1, 100):
        candidate = f"{prefix}{index:02d}"
        if candidate not in existing:
            return candidate
    raise V2PersistenceError(
        "agent_anchor_alias_conflict",
        "The Anchor Registry alias range is exhausted.",
        stage="capability_materialization_publication",
    )


def _anchor_materialized_role(
    envelope: ProposalApplicationEnvelopeV1,
) -> str | None:
    if envelope.capability_id == "product_design":
        return "product_multiview" if envelope.operation_kind == "derivative" else "product_main"
    if envelope.capability_id == "character_design":
        return (
            "character_turnaround" if envelope.operation_kind == "derivative" else "character_main"
        )
    return None
