"""Director-owned Agent Canvas conversation and proposal orchestration."""

from __future__ import annotations

from app.core.storyboard_layout import storyboard_layout_name

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import logging
from threading import Lock
from typing import Literal, Protocol, cast

from pydantic import BaseModel, TypeAdapter, ValidationError

from app.persistence.agent_canvas_conversation_repository import (
    AgentCanvasConversationRepository,
)
from app.persistence.agent_canvas_decision_bundle_repository import (
    AgentCanvasDecisionBundleRepository,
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
from app.persistence.agent_working_document_repository import (
    AgentWorkingDocumentRepository,
)
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.agent_canvas_command_repository import (
    AgentCanvasCommandRepository,
)
from app.persistence.agent_canvas_capability_proposal_repository import (
    AgentCanvasCapabilityProposalRepository,
)
from app.persistence.event_repository import EventRepository
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.brand_decision_repository import BrandDecisionRepository
from app.services.agent_canvas_parent_derived_materialization import (
    ParentDerivedMaterializationCoordinator,
)
from app.persistence.errors import V2PersistenceError
from app.services.brand_decision_document import BrandDecisionDocumentService
from app.services.agent_canvas_human_style_rules import SELECTED_SEQUENCE_VISUAL_STYLE
from app.services.brand_journey_state import TREATMENT_SUBSTEP_ORDER
from app.schemas.agent_canvas import (
    node_text,
    AgentCanvasWorkflowV2,
    CanvasNodeV2,
    ProjectAssetSummaryV2,
)
from app.schemas.brand_professional_mode import BrandJourneyStateV1, BrandTreatmentDocumentV1
from app.schemas.agent_canvas_conversation import (
    ChatTimelineListResponseV2,
    ChatMediaReferenceV2,
    ChatTurnAcceptedV2,
    ChatTurnV2,
    ConceptProposalCreateV2,
    ContinuationCommitV2,
    ProposalActionRequestV2,
)
from app.schemas.agent_canvas_capabilities import (
    ConversationQueryV1,
    AgentCapabilitiesOrdinaryIntentV1,
    AgentIdentityOrdinaryIntentV1,
    CAPABILITY_RESULT_CONTRACTS,
    CapabilityCommandEnvelopeV2,
    CapabilityInvocationContextV2,
    CapabilityReferencePlanV1,
    CompactTurnIntentDecisionV3,
    DocumentExplanationOrdinaryIntentV1,
    FreeformReplyOrdinaryIntentV1,
    GuidanceSourceActionV1,
    NextActionCommandV1,
    NextActionContextV1,
    PlannedCapabilityReferenceV1,
    TurnIntentContextV2,
    TurnIntentDecisionV2,
    WorkflowStatusOrdinaryIntentV1,
    expand_compact_turn_intent,
)
from app.schemas.agent_canvas_decision_bundles import (
    DecisionBundleDraftV1,
)
from app.schemas.agent_canvas_storyboard_sequences import (
    StoryboardOutlineSegmentDraftV2,
    StoryboardSegmentAuthoringContextV2,
    StoryboardSegmentMaterializationDraftV2,
    StoryboardSequenceAuthorityPlanV2,
    StoryboardSequenceOutlineDraftV2,
    StoryboardSequenceRowDraftV2,
)
from app.schemas.agent_canvas_capability_identity import (
    CAPABILITY_DISPLAY_NAMES,
    CapabilityIdV1,
)
from app.schemas.agent_canvas_materialization import (
    CAPABILITY_MATERIALIZATION_RESULT_CONTRACTS,
    CapabilityMaterializationContextV1,
    GuidedScriptCheckpointDraftV1,
)
from app.schemas.agent_canvas_prompt_preparation import (
    INTERRUPTED_PREPARATION_CODES,
    RECOVERABLE_PREPARATION_CODES,
)
from app.schemas.agent_canvas_requirements import RequirementPatchV1
from app.schemas.agent_canvas_role_prompt_preparation import (
    RoleCreativeBriefV2,
    RolePromptPreparationContextV2,
)
from app.schemas.agent_canvas_creative_session import (
    ProposedDraftReferenceV2,
    CreativeElementDecisionV2,
    CreativeGoalV2,
    GuidanceCompletionProjectionV2,
    GuidanceSessionActionV2,
    SpecialistDraftV2,
    StyleGuidanceContextV2,
)
from app.schemas.agent_canvas_production_journey import JourneyEvidenceV2
from app.schemas.agent_canvas_guided_interactions import awaiting_blocks_authoring
from app.schemas.agent_operation_recovery import AgentOperationFailureV2
from app.schemas.agent_canvas_errors import ActionableFailureV1
from app.schemas.agent_operation_contexts import (
    AgentCommandReplanContextV2,
    WorkflowConversationAgentContext,
    WorkflowStateCapsuleV1,
)
from app.schemas.v2_agent_conversations import (
    WorkflowConversationAnswerContextV1,
    WorkflowConversationReply,
)
from app.schemas.agent_runtime import (
    AgentActionEnvelopeV2,
    AgentCommandPlanDraftV2,
    AgentPresentationDeltaV1,
    AgentRunRequest,
    AgentRunCompletedPayload,
)
from app.schemas.agent_working_documents import AgentDocumentContextExcerptV2
from app.services.durable_pi_run import DurablePiRunResult, DurablePiRunService
from app.services.model_resolution import ModelResolutionService
from app.services.agent_run_context_registry import (
    AGENT_RUN_CONTEXT_REGISTRY,
    AgentRunContextRegistryError,
    validate_video_agent_context_parity,
    validate_video_agent_operation_context,
)
from app.services.pi_agent_runtime_client import PiAgentRuntimeError
from app.services.agent_canvas_nodes import AgentCanvasNodeService
from app.services.agent_canvas_presentation import (
    presentation_stream_id as derive_presentation_stream_id,
)
from app.services.agent_canvas_requirement_projection import (
    AgentCanvasRequirementProjectionService,
    requirement_projection_digest,
)
from app.services.agent_canvas_command_compiler import (
    AgentCommandPlanCompiler,
    ResolvedAgentMentionsV2,
)
from app.services.agent_canvas_commands import AgentCanvasCommandService
from app.services.agent_canvas_context import (
    AgentLocalContextAssembler,
    AssetVersionResolver,
    HistoryVersionLookup,
    annotate_media_availability,
    media_reference_summaries,
    validate_media_references,
)
from app.services.agent_canvas_connection_policy import AgentCanvasConnectionPolicyService
from app.services.agent_canvas_capability_dispatch import (
    CapabilityDispatchService,
    SourceTurnReplyPublicationV1,
)
from app.services.brand_production_handoff import BrandProductionHandoffService
from app.services.brand_production_context import project_brand_production_context
from app.services.agent_canvas_creative_methods import creative_method_catalog_facts
from app.services.agent_canvas_creative_method_validation import creative_method_option_violations
from app.services.agent_canvas_capability_context import (
    build_capability_context_snapshot,
)
from app.services.agent_canvas_character_proposal_scope import (
    resolve_character_proposal_target,
    resolve_character_proposal_target_for_dispatch,
)
from app.services.agent_canvas_capability_policy import CapabilityPolicyService
from app.services.agent_canvas_production_journey_orchestration import (
    GuidedProductionJourneyService,
)
from app.services.agent_canvas_capability_reference_planner import CapabilityReferencePlanner
from app.services.model_selection import ModelSelectionService
from app.services.agent_canvas_next_action import NextActionExecutionService
from app.services.agent_canvas_next_action_context import (
    assemble_capability_policy_context,
)
from app.services.agent_canvas_next_action_dispatch import NextActionDispatchService
from app.services.agent_canvas_materialization_prompt_barrier import latest_wait_operations
from app.services.agent_canvas_materialization_submission import (
    ProposalPublicationSubmissionService,
    QuickMediaMaterializationSubmissionService,
)
from app.services.agent_canvas_turn_intent import TurnIntentService
from app.services.agent_canvas_user_presentation import AgentCanvasTimelinePresentation
from app.services.agent_canvas_public_concept_projection import (
    AgentCanvasPublicConceptProjector,
)
from app.services.agent_canvas_requirements import (
    AgentCanvasRequirementService,
    character_occurrences_for_authoring,
)
from app.services.agent_canvas_guided_duration import GuidedDurationAuthorityPolicy
from app.services.agent_canvas_guided_bgm import music_fallback
from app.services.advertising_production_readiness import advertising_production_is_ready
from app.services.agent_canvas_node_ownership import agent_journey_nodes
from app.services.authoritative_workflow_context import (
    AuthoritativeWorkflowContextProjector,
)
from app.services.agent_working_documents import AgentWorkingDocumentService
from app.services.agent_product_information_reply import (
    AgentProductInformationReplyRenderer,
)
from app.services.workflow_status_reply import WorkflowStatusReplyRenderer
from app.services.conversation_query_documents import ConversationQueryDocumentResolver
from app.services.conversation_project_summary import ConversationProjectSummaryBuilder
from app.persistence.agent_canvas_requirement_repository import (
    AgentCanvasRequirementRepository,
)
from app.services.agent_canvas_ad_media import AdMediaDraftValidationService
from app.services.agent_canvas_role_prompt_authoring import deterministic_role_brief
from app.services.agent_canvas_video_skills import VideoSkillRegistry
from app.schemas.agent_canvas_capabilities import StyleSkillConsultationOrdinaryIntentV1
from app.schemas.style_skill_consultation import (
    StyleSkillConsultationAuditV1,
    StyleSkillConsultationQueryV1,
)
from app.schemas.agent_operation_contexts import InteractionMessageSummary
from app.services.style_skill_consultation import StyleSkillConsultationResolver
from app.services.agent_canvas_decision_bundles import DecisionBundleAuthoringService
from app.services.agent_operation_policy import (
    AgentOperationPolicyRegistryV2,
    AgentRunRequestFactory,
)
from app.services.agent_request_digest import frozen_agent_request_digest
from app.services.agent_structured_validation_audit import ordered_validation_path_union
from app.services.v2_agent_contract_registry import (
    AGENT_STRUCTURED_CONTRACT_REGISTRY,
)
from app.services.video_agent_operation_registry import VideoAgentOperationRegistry


logger = logging.getLogger(__name__)
# Request and poll runtimes are separate, but only one of them may own a turn.
_turn_lock = Lock()
_active_turns: set[str] = set()

_TARGETED_DRAFT_MESSAGE = "The exact requested design is now an editable Draft."


def _answer_context_from_agent_context(
    context: WorkflowConversationAgentContext,
) -> WorkflowConversationAnswerContextV1 | None:
    if context.workflow_revision is None:
        return None
    return WorkflowConversationAnswerContextV1(
        workflow_id=context.workflow_id,
        workflow_revision=context.workflow_revision,
        response_locale=context.response_locale,
        journey_stage=context.journey_stage,
        journey_status=context.journey_status,
        awaiting_action=context.awaiting_action,
        next_action=context.next_action,
        source_revision=context.source_revision,
    )


def _workflow_conversation_summary(workflow: AgentCanvasWorkflowV2) -> str:
    # User-created canvas nodes are outside the Agent journey and stay unreported.
    nodes = agent_journey_nodes(workflow.nodes)
    status_counts: dict[str, int] = {}
    for node in nodes:
        status_counts[node.status] = status_counts.get(node.status, 0) + 1
    counts = ", ".join(f"{status}={count}" for status, count in sorted(status_counts.items()))
    return f"Canvas nodes: {len(nodes)} ({counts or 'none'})."


@dataclass(frozen=True, slots=True)
class PiStructuredRunResult:
    """One validated terminal structured result with private audit identity."""

    value: dict[str, object]
    run_id: str
    audit: dict[str, object]
    model_ref: str


class VideoAgentGateway(Protocol):
    def classify_turn_intent(
        self, context: TurnIntentContextV2, *, turn_id: str
    ) -> TurnIntentDecisionV2: ...

    def choose_next_action(
        self, context: NextActionContextV1, *, turn_id: str
    ) -> NextActionCommandV1: ...

    def author_decision_bundle(
        self, context: NextActionContextV1, *, turn_id: str
    ) -> DecisionBundleDraftV1: ...

    def author_role_brief(
        self,
        context: RolePromptPreparationContextV2,
        *,
        request_identity: str,
        presentation_stream_id: str | None = None,
        on_presentation: Callable[..., None] | None = None,
    ) -> RoleCreativeBriefV2: ...

    def answer_workflow_conversation(
        self,
        context: WorkflowConversationAgentContext,
        *,
        turn_id: str,
    ) -> WorkflowConversationReply: ...

    def plan_storyboard_sequence_outline(
        self,
        context: CapabilityMaterializationContextV1,
        *,
        request_identity: str,
    ) -> StoryboardSequenceOutlineDraftV2: ...

    def materialize_storyboard_segment(
        self,
        context: StoryboardSegmentAuthoringContextV2,
        *,
        request_identity: str,
    ) -> StoryboardSegmentMaterializationDraftV2: ...

    def run_capability(
        self,
        *,
        request_identity: str,
        capability_id: str,
        operation: str,
        result_contract_name: str,
        candidate_count: int,
        context: Mapping[str, object],
        repair_error: str | None,
    ) -> BaseModel: ...

    def run_materialization(
        self,
        *,
        request_identity: str,
        capability_id: str,
        operation: str,
        result_contract_name: str,
        context: Mapping[str, object],
        repair_error: str | None,
    ) -> BaseModel: ...


class DeterministicVideoAgentGateway:
    """Test/offline gateway that never performs semantic keyword routing."""

    def classify_turn_intent(
        self,
        context: TurnIntentContextV2,
        *,
        turn_id: str,
    ) -> TurnIntentDecisionV2:
        return TurnIntentDecisionV2(
            mode="ordinary_conversation",
            objective=context.user_input,
            ordinary_intent={
                "intent_kind": "freeform_reply",
                "assistant_message": (
                    f"Your request is recorded for this canvas: {context.user_input}"
                ),
            },
        )

    def choose_next_action(
        self,
        context: NextActionContextV1,
        *,
        turn_id: str,
    ) -> NextActionCommandV1:
        return NextActionCommandV1(
            action="reply",
            message="No deterministic creative capability was requested.",
        )

    def author_decision_bundle(
        self,
        context: NextActionContextV1,
        *,
        turn_id: str,
    ) -> DecisionBundleDraftV1:
        return DecisionBundleDraftV1.model_validate(
            {
                "title": "Creative decisions",
                "introduction": "Choose the direction for the remaining production.",
                "questions": [
                    {
                        "prompt": context.objective,
                        "selection_mode": "single",
                        "allow_custom_answer": True,
                        "allow_skip": True,
                        "options": [
                            {
                                "label": "Recommended direction",
                                "description": "Use the current creative recommendation.",
                                "effects": [],
                            },
                            {
                                "label": "Alternative direction",
                                "description": "Request a bounded alternative direction.",
                                "effects": [],
                            },
                        ],
                    }
                ],
            }
        )

    def author_role_brief(
        self,
        context: RolePromptPreparationContextV2,
        *,
        request_identity: str,
        presentation_stream_id: str | None = None,
        on_presentation: Callable[[AgentPresentationDeltaV1], None] | None = None,
    ) -> RoleCreativeBriefV2:
        del request_identity
        brief = deterministic_role_brief(context)
        return RoleCreativeBriefV2.model_validate(
            {
                **brief.root.model_dump(mode="json"),
                "editable_prompt": context.user_prompt
                or context.selected_direction
                or "Current creative direction.",
            }
        )

    def answer_workflow_conversation(
        self,
        context: WorkflowConversationAgentContext,
        *,
        turn_id: str,
    ) -> WorkflowConversationReply:
        del turn_id
        return WorkflowConversationReply(
            message=(
                "I can answer questions about the current workflow without changing "
                "its authoring state."
            ),
            answer_kind="general",
            state_reference=_answer_context_from_agent_context(context),
        )

    def plan_storyboard_sequence_outline(
        self,
        context: CapabilityMaterializationContextV1,
        *,
        request_identity: str,
    ) -> StoryboardSequenceOutlineDraftV2:
        authority = StoryboardSequenceAuthorityPlanV2.model_validate(
            context.capability_facts.get("storyboard_sequence_plan")
        )
        return StoryboardSequenceOutlineDraftV2(
            narrative_outline=context.creative_goal,
            aspect_ratio=authority.aspect_ratio,
            total_duration_seconds=authority.total_duration_seconds,
            segments=tuple(
                StoryboardOutlineSegmentDraftV2(
                    order=window.order,
                    start_seconds=window.start_seconds,
                    end_seconds=window.end_seconds,
                    narrative_goal=f"Advance storyboard sequence {window.order}.",
                    start_state=(
                        "Establish the campaign action."
                        if window.order == 1
                        else f"Continue from sequence {window.order - 1} end state."
                    ),
                    end_state=f"Sequence {window.order} end state.",
                    continuity_from_previous=(
                        None
                        if window.order == 1
                        else f"Continue from Sequence {window.order - 1} end state."
                    ),
                )
                for window in authority.windows
            ),
        )

    def materialize_storyboard_segment(
        self,
        context: StoryboardSegmentAuthoringContextV2,
        *,
        request_identity: str,
    ) -> StoryboardSegmentMaterializationDraftV2:
        aliases = tuple(item.alias for item in context.anchors)
        return StoryboardSegmentMaterializationDraftV2(
            generation_prompt=(
                f"Create one ordered {storyboard_layout_name(context.panel_count)} storyboard grid "
                f"with exactly {context.panel_count} frames for "
                f"{context.sequence.narrative_goal}."
            ),
            rows=tuple(
                StoryboardSequenceRowDraftV2(
                    panel_index=index,
                    content_beat=f"{context.sequence.narrative_goal} Beat {index}.",
                    anchor_aliases=aliases,
                    camera_description=f"Distinct camera composition {index}.",
                )
                for index in range(1, context.panel_count + 1)
            ),
        )

    def run_capability(
        self,
        *,
        request_identity: str,
        capability_id: str,
        operation: str,
        result_contract_name: str,
        candidate_count: int,
        context: Mapping[str, object],
        repair_error: str | None,
    ) -> BaseModel:
        contract = CAPABILITY_RESULT_CONTRACTS[capability_id]
        result = _deterministic_capability_result(capability_id, candidate_count)
        catalog = context.get("creative_method_catalog")
        if capability_id == "world_setting" and isinstance(catalog, (list, tuple)):
            for option, method in zip(result["options"], catalog):
                option["creative_method_id"] = method["skill_id"]
        return contract.model_validate(result)

    def run_materialization(
        self,
        *,
        request_identity: str,
        capability_id: str,
        operation: str,
        result_contract_name: str,
        context: Mapping[str, object],
        repair_error: str | None,
    ) -> BaseModel:
        if operation == "author_guided_script_checkpoint":
            return GuidedScriptCheckpointDraftV1(
                title="Narrative Direction",
                summary_prompt="A product-first narrative direction.",
                content="Open on the product and close on refreshment.",
            )
        contract = (
            GuidedScriptCheckpointDraftV1
            if operation == "author_guided_script_checkpoint"
            else CAPABILITY_MATERIALIZATION_RESULT_CONTRACTS[capability_id]
        )
        return contract.model_validate(
            _deterministic_materialization_result(capability_id, context=context)
        )


class PiVideoAgentGateway:
    """Boundary for the private single-identity Video Agent runtime."""

    def __init__(
        self,
        durable_runner: DurablePiRunService,
        *,
        timeout_seconds: float,
        model_resolution: ModelResolutionService,
        operation_policies: AgentOperationPolicyRegistryV2 | None = None,
        on_provider_waiting: Callable[..., object] | None = None,
        on_presentation: Callable[..., None] | None = None,
    ) -> None:
        self._durable_runner = durable_runner
        self._timeout_seconds = timeout_seconds
        self._model_resolution = model_resolution
        self._operation_policies = operation_policies or AgentOperationPolicyRegistryV2()
        self._on_provider_waiting = on_provider_waiting
        self._on_presentation = on_presentation
        self._operation_registry = VideoAgentOperationRegistry()
        self._request_factory = AgentRunRequestFactory(
            policy_registry=self._operation_policies,
            operation_registry=self._operation_registry,
        )
        validate_video_agent_context_parity(self._operation_registry.definitions())

    def classify_turn_intent(
        self,
        context: TurnIntentContextV2,
        *,
        turn_id: str,
    ) -> TurnIntentDecisionV2:
        value, _ = self._run(
            operation="decide_turn_intent",
            context=context,
            contract=CompactTurnIntentDecisionV3,
            identity_fields={
                "workflow_id": context.workflow_id,
                "conversation_id": context.conversation_id,
                "turn_id": turn_id,
                "agent_name": "video_agent",
                "operation": "decide_turn_intent",
            },
        )
        return expand_compact_turn_intent(
            CompactTurnIntentDecisionV3.model_validate(value),
            current_response_locale=context.current_response_locale,
        )

    def choose_next_action(
        self,
        context: NextActionContextV1,
        *,
        turn_id: str,
    ) -> NextActionCommandV1:
        value, _ = self._run(
            operation="decide_next_action",
            context=context,
            contract=NextActionCommandV1,
            identity_fields={
                "workflow_id": context.workflow_id,
                "conversation_id": context.conversation_id,
                "turn_id": turn_id,
                "agent_name": "video_agent",
                "operation": "decide_next_action",
            },
        )
        return NextActionCommandV1.model_validate(value)

    def author_decision_bundle(
        self,
        context: NextActionContextV1,
        *,
        turn_id: str,
    ) -> DecisionBundleDraftV1:
        value, _ = self._run(
            operation="author_decision_bundle",
            context=context,
            contract=DecisionBundleDraftV1,
            identity_fields={
                "workflow_id": context.workflow_id,
                "conversation_id": context.conversation_id,
                "turn_id": turn_id,
                "agent_name": "video_agent",
                "operation": "author_decision_bundle",
            },
        )
        return DecisionBundleDraftV1.model_validate(value)

    def author_role_brief(
        self,
        context: RolePromptPreparationContextV2,
        *,
        request_identity: str,
        presentation_stream_id: str | None = None,
        on_presentation: Callable[[AgentPresentationDeltaV1], None] | None = None,
    ) -> RoleCreativeBriefV2:
        completed = self._run_structured(
            operation="author_role_brief",
            context=context,
            contract=RoleCreativeBriefV2,
            identity_fields={
                "agent_request_identity": request_identity,
                "workflow_id": context.workflow_id,
                "node_id": context.node_id,
                "node_revision": context.node_revision,
                "role_variant": context.role_variant,
            },
            presentation_channel="node_prompt" if presentation_stream_id else None,
            presentation_stream_id=presentation_stream_id,
            on_presentation=on_presentation,
        )
        brief = RoleCreativeBriefV2.model_validate(completed.value)
        if not brief.root.editable_prompt or not brief.root.editable_prompt.strip():
            raise V2PersistenceError(
                "agent_structured_output_invalid",
                "Role brief must include a non-blank editable_prompt.",
                stage="agent_canvas_conversation",
            )
        return brief

    def answer_workflow_conversation(
        self,
        context: WorkflowConversationAgentContext,
        *,
        turn_id: str,
    ) -> WorkflowConversationReply:
        completed = self._run_structured(
            operation="workflow_conversation",
            context=context,
            contract=WorkflowConversationReply,
            identity_fields={
                "workflow_id": context.workflow_id,
                "conversation_id": context.conversation_id,
                "turn_id": turn_id,
                "agent_name": "video_agent",
                "operation": "workflow_conversation",
            },
        )
        if "answer_kind" not in completed.value:
            raise V2PersistenceError(
                "agent_structured_output_invalid",
                "Workflow conversation reply must include answer_kind.",
                stage="agent_canvas_conversation",
            )
        return WorkflowConversationReply.model_validate(completed.value)

    def plan_storyboard_sequence_outline(
        self,
        context: CapabilityMaterializationContextV1,
        *,
        request_identity: str,
    ) -> StoryboardSequenceOutlineDraftV2:
        completed = self._run_structured(
            operation="plan_storyboard_sequence_outline",
            context=context,
            contract=StoryboardSequenceOutlineDraftV2,
            identity_fields={
                "agent_request_identity": request_identity,
                "capability_id": "storyboard_design",
                "result_contract_name": "StoryboardSequenceOutlineDraftV2",
            },
        )
        return StoryboardSequenceOutlineDraftV2.model_validate(completed.value)

    def materialize_storyboard_segment(
        self,
        context: StoryboardSegmentAuthoringContextV2,
        *,
        request_identity: str,
    ) -> StoryboardSegmentMaterializationDraftV2:
        completed = self._run_structured(
            operation="materialize_storyboard_segment",
            context=context,
            contract=StoryboardSegmentMaterializationDraftV2,
            identity_fields={
                "agent_request_identity": request_identity,
                "capability_id": "storyboard_design",
                "result_contract_name": "StoryboardSegmentMaterializationDraftV2",
            },
        )
        return StoryboardSegmentMaterializationDraftV2.model_validate(completed.value)

    def run_capability(
        self,
        *,
        request_identity: str,
        capability_id: str,
        operation: str,
        result_contract_name: str,
        candidate_count: int,
        context: Mapping[str, object],
        repair_error: str | None,
    ) -> BaseModel:
        contract = CAPABILITY_RESULT_CONTRACTS[capability_id]
        invocation = CapabilityInvocationContextV2.model_validate(
            {
                **context,
                "context_kind": "capability_operation",
                "capability_id": capability_id,
                "repair_error": repair_error,
            }
        )
        if invocation.candidate_count != candidate_count:
            raise AgentRunContextRegistryError(
                "agent_context_registry_invalid",
                "Capability invocation count conflicts with the immutable dispatch count.",
                details={
                    "candidate_count": candidate_count,
                    "context_candidate_count": invocation.candidate_count,
                    "field_path": "candidate_count",
                },
            )
        completed = self._run_structured(
            operation=operation,
            context=invocation,
            contract=contract,
            identity_fields={
                "agent_request_identity": request_identity,
                "capability_id": capability_id,
                "result_contract_name": result_contract_name,
                "candidate_count": candidate_count,
            },
        )
        return contract.model_validate(completed.value)

    def run_materialization(
        self,
        *,
        request_identity: str,
        capability_id: str,
        operation: str,
        result_contract_name: str,
        context: Mapping[str, object],
        repair_error: str | None,
    ) -> BaseModel:
        contract = (
            GuidedScriptCheckpointDraftV1
            if operation == "author_guided_script_checkpoint"
            else CAPABILITY_MATERIALIZATION_RESULT_CONTRACTS[capability_id]
        )
        operation_definition = self._operation_registry.resolve(operation)
        context_model = AGENT_RUN_CONTEXT_REGISTRY.resolve(
            operation_definition.context_contract_name
        )
        invocation = context_model.model_validate({**context, "repair_error": repair_error})
        completed = self._run_structured(
            operation=operation,
            context=invocation,
            contract=contract,
            identity_fields={
                "agent_request_identity": request_identity,
                "capability_id": capability_id,
                "result_contract_name": result_contract_name,
                "repair_error": repair_error or "none",
            },
        )
        return contract.model_validate(completed.value)

    def replan(
        self,
        context: AgentCommandReplanContextV2,
    ) -> AgentCommandPlanDraftV2:
        value, _ = self._run(
            operation="command_replan",
            context=context,
            contract=AgentCommandPlanDraftV2,
            identity_fields={
                "workflow_id": context.workflow_id,
                "conversation_id": context.conversation_id,
                "workflow_revision": context.workflow_revision,
                "conflict_code": context.conflict_code,
                "agent_name": "video_agent",
                "operation": "command_replan",
            },
        )
        return AgentCommandPlanDraftV2.model_validate(value)

    def _run(
        self,
        *,
        operation: str,
        context: (TurnIntentContextV2 | NextActionContextV1 | AgentCommandReplanContextV2),
        contract,
        identity_fields: dict[str, str | int],
        parent_run_id: str | None = None,
    ) -> tuple[dict[str, object], str]:
        completed = self._run_structured(
            operation=operation,
            context=context,
            contract=contract,
            identity_fields=identity_fields,
            parent_run_id=parent_run_id,
        )
        return completed.value, completed.run_id

    def _run_structured(
        self,
        *,
        operation: str,
        context: BaseModel,
        contract,
        identity_fields: dict[str, str | int],
        parent_run_id: str | None = None,
        presentation_channel: Literal["assistant", "node_prompt"] | None = None,
        presentation_stream_id: str | None = None,
        on_presentation: Callable[[AgentPresentationDeltaV1], None] | None = None,
    ) -> PiStructuredRunResult:
        operation_definition = self._operation_registry.resolve(operation)
        validate_video_agent_operation_context(operation, context)
        AGENT_STRUCTURED_CONTRACT_REGISTRY.validate_operation_model(
            operation_definition,
            contract,
        )
        resolution = self._model_resolution.resolve_selection(
            node_type="script",
            model_selection_mode="default",
            model_ref=None,
        )
        style_lineage = _style_skill_lineage(context)
        turn_id = identity_fields.get("turn_id")
        validation_profile = operation_definition.validation_profile
        validation_context: dict[str, object] = {}
        if operation == "decide_turn_intent" and isinstance(turn_id, str):
            validation_profile = "agent_intake_source_quotes_v1"
            validation_context = {"source_turn_id": turn_id}
        elif (
            operation == "workflow_conversation"
            and isinstance(context, WorkflowConversationAgentContext)
            and context.style_skill_consultation is not None
        ):
            validation_profile = "style_skill_consultation_v1"
            validation_context = {
                "allowed_skill_ids": [
                    entry.skill_id for entry in context.style_skill_consultation.entries
                ],
            }
        elif operation == "plan_storyboard_sequence_outline" and isinstance(
            context, CapabilityMaterializationContextV1
        ):
            authority = StoryboardSequenceAuthorityPlanV2.model_validate(
                context.capability_facts.get("storyboard_sequence_plan")
            )
            validation_profile = "storyboard_sequence_window_parity_v1"
            validation_context = authority.model_dump(mode="json")
        elif operation == "materialize_storyboard_segment" and isinstance(
            context, StoryboardSegmentAuthoringContextV2
        ):
            validation_profile = "storyboard_panel_count_v1"
            validation_context = {"panel_count": context.panel_count}
        elif operation == "author_role_brief" and isinstance(
            context, RolePromptPreparationContextV2
        ):
            validation_context = {
                "role_variant": context.role_variant,
                **(
                    {"panel_count": len(context.storyboard_projection.rows)}
                    if context.role_variant == "storyboard_grid"
                    and context.storyboard_projection is not None
                    else {}
                ),
                "prompt_authority": (
                    "user_authored" if context.user_prompt is not None else "system_generated"
                ),
                "scene_projection_digest": (
                    context.scene_environment_projection.projection_digest
                    if context.scene_environment_projection is not None
                    else None
                ),
                "scene_projection_required": context.scene_projection_required,
            }
        elif validation_profile == "proposal_candidate_count_v1":
            validation_context = {
                "expected_candidate_count": getattr(context, "candidate_count", None),
                **(
                    {
                        "creative_method_catalog": [
                            item.model_dump(mode="json") for item in context.creative_method_catalog
                        ]
                    }
                    if getattr(context, "creative_method_catalog", None) is not None
                    else {}
                ),
                "operation": operation,
                "capability_id": getattr(context, "capability_id", None),
                "brand_decisions": context.capability_context.get("brand_decisions"),
                "result_contract_name": contract.__name__,
            }
        request = self._request_factory.build(
            run_id="candidate_agent_run",
            request_id="candidate_agent_request",
            parent_run_id=parent_run_id,
            agent_name="video_agent",
            operation=operation,
            model_ref=resolution.model_ref,
            thinking_mode=getattr(resolution, "thinking_mode", None),
            context=context,
            contract_name=contract.__name__,
            contract_schema=contract.model_json_schema(),
            validation_profile=validation_profile,
            validation_context=validation_context,
            audit_metadata={
                "tool_mode": "structured_only",
                "model_identity": {
                    "model_ref": resolution.model_ref,
                    "provider_id": resolution.provider_id,
                    "provider_model_id": resolution.provider_model_id,
                    "capability": resolution.capability,
                    "provider_protocol": resolution.provider_protocol,
                    "catalog_revision": resolution.catalog_revision,
                    "provider_revision": resolution.credential_revision,
                },
                **_workflow_context_audit(
                    context,
                    operation=operation_definition.operation,
                    skill_id=operation_definition.internal_skill_id,
                ),
                **(
                    {
                        "model_result_contract_name": contract.__name__,
                        "canonical_result_contract_name": "ScriptMaterializationResultV1",
                        "normalization_id": "guided-script-checkpoint-v1",
                        "canonical_duration_seconds": _context_duration_seconds(context),
                    }
                    if operation == "author_guided_script_checkpoint"
                    else {}
                ),
                **({"style_skill_lineage": style_lineage} if style_lineage is not None else {}),
            },
        )
        if operation in {"decide_turn_intent", "decide_next_action", "author_decision_bundle"}:
            request = request.model_copy(
                update={
                    "presentation_channel": "assistant",
                    "presentation_stream_id": (
                        derive_presentation_stream_id(context.workflow_id, turn_id)
                        if isinstance(turn_id, str)
                        else None
                    ),
                }
            )
        elif presentation_channel is not None:
            request = request.model_copy(
                update={
                    "presentation_channel": presentation_channel,
                    "presentation_stream_id": presentation_stream_id,
                }
            )
        if operation == "decide_turn_intent":
            schema_bytes = len(
                json.dumps(
                    request.contract_schema,
                    ensure_ascii=True,
                    separators=(",", ":"),
                    sort_keys=True,
                ).encode("utf-8")
            )
            request_bytes = len(
                json.dumps(
                    request.model_dump(mode="json"),
                    ensure_ascii=True,
                    separators=(",", ":"),
                    sort_keys=True,
                ).encode("utf-8")
            )
            if schema_bytes > 16_384 or request_bytes > 131_072:
                raise PiAgentRuntimeError(
                    "agent_intake_context_too_large",
                    "The Agent intake context exceeds its safe input bound.",
                    retryable=False,
                    details={
                        "schema_bytes": schema_bytes,
                        "request_bytes": request_bytes,
                    },
                )
        on_dispatch_owned = None
        if (
            self._on_provider_waiting is not None
            and operation == "decide_turn_intent"
            and isinstance(turn_id, str)
        ):

            def on_dispatch_owned(frozen_request: AgentRunRequest) -> None:
                self._on_provider_waiting(
                    turn_id=turn_id,
                    operation=operation,
                    deadline_at=frozen_request.deadline_at,
                    model_ref=resolution.model_ref,
                    frozen_agent_request_digest=frozen_agent_request_digest(frozen_request),
                    response_locale=getattr(context, "current_response_locale", "und"),
                )

        result = self._durable_runner.run(
            request,
            identity_fields=identity_fields,
            model_ref=resolution.model_ref,
            on_dispatch_owned=on_dispatch_owned,
            on_presentation=(
                on_presentation
                or (
                    (lambda event: self._on_presentation(event, context.workflow_id))
                    if self._on_presentation is not None
                    else None
                )
            ),
        )
        return _completed_structured_run(result, model_ref=resolution.model_ref)


def _completed_structured_run(
    result: DurablePiRunResult,
    *,
    model_ref: str,
) -> PiStructuredRunResult:
    completed = AgentRunCompletedPayload.model_validate(result.terminal_payload)
    return PiStructuredRunResult(
        value=completed.value,
        run_id=result.run_id,
        audit=completed.audit,
        model_ref=model_ref,
    )


def _context_duration_seconds(context: BaseModel) -> float | None:
    """Read the already projected duration only for bounded audit metadata."""

    capability_context = getattr(context, "capability_context", None)
    if not isinstance(capability_context, Mapping):
        return None
    constraints = capability_context.get("explicit_constraints")
    if not isinstance(constraints, Mapping):
        return None
    value = constraints.get("duration_seconds")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _workflow_context_audit(
    context: BaseModel,
    *,
    operation: str,
    skill_id: str | None,
) -> dict[str, object]:
    """Return bounded identity-only diagnostics for an authoritative capsule."""

    capsule = getattr(context, "workflow_context", None)
    if not isinstance(capsule, WorkflowStateCapsuleV1):
        return {}
    document = getattr(context, "document_excerpt", None)
    document_audit: dict[str, object] = {}
    if isinstance(document, AgentDocumentContextExcerptV2):
        document_audit = {
            "conversation_query_kind": "document_explanation",
            "document_id": document.document_id,
            "document_kind": document.document_kind,
            "document_revision": document.revision,
            "document_digest": document.content_digest,
            "document_selector": document.selector,
        }
    return {
        "workflow_context": {
            "operation": operation,
            "skill_id": skill_id,
            "projection_digest": capsule.projection_digest,
            "capsule_bytes": len(capsule.model_dump_json().encode("utf-8")),
            "workflow_revision": capsule.workflow_revision,
            "guidance_session_revision": capsule.guidance_session_revision,
            "truncation": capsule.truncation.model_dump(mode="json"),
            **document_audit,
        }
    }


def _deterministic_capability_result(
    capability_id: str,
    candidate_count: int,
) -> dict[str, object]:
    count = 1 if capability_id == "quick_media" else candidate_count
    options: list[dict[str, object]] = []
    for index in range(1, count + 1):
        summary = f"Deterministic {capability_id} option {index}."
        options.append(
            {
                "title": f"Option {index}",
                "public_summary": summary,
            }
        )
    return {"options": options}


def _deterministic_materialization_result(
    capability_id: str,
    *,
    context: Mapping[str, object],
) -> dict[str, object]:
    summary = f"Deterministic {capability_id} materialization."
    if capability_id == "world_setting":
        return {
            "title": "World Setting",
            "summary_prompt": summary,
            "structured_content": {
                "content": summary,
                "core": {
                    "premise": "A coherent premium advertising world.",
                    "era_and_place": "A contemporary studio environment.",
                    "world_rules": ["Keep visual identity consistent."],
                    "visual_continuity": ["Use one controlled lighting language."],
                },
            },
        }
    if capability_id == "quick_media":
        return {
            "title": "Quick Media",
            "summary_prompt": summary,
            "generation_prompt": summary,
            "structured_content": {"media_type": "image", "content_summary": summary},
        }
    proposal_kind = {
        "product_design": "product",
        "prop_design": "prop",
        "character_design": "character",
        "scene_design": "scene",
        "script_authoring": "script",
        "storyboard_design": "storyboard",
        "video_direction": "video",
        "bgm_direction": "bgm",
    }[capability_id]
    result: dict[str, object] = {
        "title": f"{proposal_kind.title()} Draft",
        "summary_prompt": summary,
        **({} if proposal_kind == "script" else {"generation_prompt": summary}),
        "structured_content": _structured_content_for_proposal(proposal_kind, summary),
    }
    if proposal_kind == "script":
        requirement_projection = context.get("requirement_projection")
        hard_controls = (
            requirement_projection.get("hard_controls")
            if isinstance(requirement_projection, Mapping)
            else None
        )
        duration_seconds = (
            next(
                (
                    control.get("value")
                    for control in hard_controls
                    if isinstance(control, Mapping) and control.get("control") == "duration_seconds"
                ),
                None,
            )
            if isinstance(hard_controls, list)
            else None
        )
        if not isinstance(duration_seconds, (int, float)) or isinstance(duration_seconds, bool):
            raise ValueError("Canonical production duration is required.")
        result["structured_content"] = {
            **dict(result["structured_content"]),
            "total_duration_seconds": duration_seconds,
        }
    return result


def _style_skill_lineage(context: object) -> dict[str, str | None] | None:
    style_guidance = getattr(context, "style_guidance", None)
    if not isinstance(style_guidance, StyleGuidanceContextV2):
        return None
    return {
        "skill_run_id": style_guidance.skill_run_id,
        "creative_direction_snapshot_id": style_guidance.creative_direction_snapshot_id,
        "skill_id": style_guidance.skill_id,
        "skill_version": style_guidance.skill_version,
        "package_digest": style_guidance.package_digest,
        "role": style_guidance.role or "director",
        "role_guidance_digest": style_guidance.role_guidance_digest,
    }


class GuidanceSessionActionService:
    """Project the one action available for the current Guidance session state."""

    def project(
        self,
        session,
        *,
        creating_turn_id: str,
    ) -> tuple[GuidanceSessionActionV2, ...]:
        if session is None or session.status == "completed":
            return ()
        if session.creative_authority is None:
            return tuple(
                GuidanceSessionActionV2(
                    action_id=(
                        "guided_"
                        + hashlib.sha256(
                            (
                                f"{session.session_id}:{session.revision}:"
                                f"set_creative_authority:{authority}"
                            ).encode("utf-8")
                        ).hexdigest()[:32]
                    ),
                    logical_key=(
                        f"{session.session_id}:{session.revision}:"
                        f"set_creative_authority:{authority}"
                    ),
                    action="set_creative_authority",
                    authority=authority,
                    state="pending",
                    creating_turn_id=creating_turn_id,
                    expected_session_revision=session.revision,
                    label=label,
                    workflow_id=session.workflow_id,
                    confirmation_required=False,
                    reason="Choose who supplies the next creative direction.",
                )
                for authority, label in (
                    ("user", "I have a direction"),
                    ("director", "Take the lead"),
                )
            )
        action = "stop_guidance" if session.status == "active" else "resume_guidance"
        logical_key = f"{session.session_id}:{session.revision}:{action}"
        return (
            GuidanceSessionActionV2(
                action_id=(
                    "guided_" + hashlib.sha256(logical_key.encode("utf-8")).hexdigest()[:32]
                ),
                logical_key=logical_key,
                action=action,
                state="pending",
                creating_turn_id=creating_turn_id,
                expected_session_revision=session.revision,
                label="Stop guidance" if action == "stop_guidance" else "Resume guidance",
                workflow_id=session.workflow_id,
                confirmation_required=True,
                reason=(
                    "Pause progressive guidance without changing the Canvas."
                    if action == "stop_guidance"
                    else "Resume progressive guidance from the persisted session state."
                ),
            ),
        )


class ProjectCreativeMemoryService:
    """Maintain bounded, non-authoritative creative memory references."""

    def __init__(
        self,
        repository: AgentCanvasConversationRepository,
        workflows: AgentCanvasWorkflowRepository,
    ) -> None:
        self._repository = repository
        self._workflows = workflows

    def get(self, workflow_id: str):
        self._workflows.get_workflow(workflow_id)
        return self._repository.get_creative_memory(workflow_id)

    def update(self, memory):
        self._workflows.get_workflow(memory.workflow_id)
        return self._repository.upsert_creative_memory(memory)

    def reconcile_deleted_nodes(self, workflow_id: str):
        self._workflows.get_workflow(workflow_id)
        return self._repository.reconcile_deleted_memory_nodes(workflow_id)

    def compact_non_authoritative(
        self,
        workflow_id: str,
        *,
        through_sequence_no: int,
        summarize: Callable[[], str],
    ):
        """Persist an optional conversation summary without changing approved facts.

        The caller owns Pi invocation. A summary failure must never invalidate
        authoritative memory or interrupt the conversation that triggered it.
        """

        memory = self.get(workflow_id)
        if through_sequence_no <= memory.summary_through_sequence_no:
            return memory
        try:
            summary = summarize().strip()
        except Exception:  # noqa: BLE001 - compaction is intentionally non-authoritative.
            return memory
        if not summary:
            return memory
        return self.update(
            memory.model_copy(
                update={
                    "conversation_summary": summary,
                    "summary_through_sequence_no": through_sequence_no,
                }
            )
        )


def with_agent_document_provenance(
    node: CanvasNodeV2,
    context: AgentDocumentContextExcerptV2,
) -> CanvasNodeV2:
    """Attach bounded source-document identity without creating an input."""

    return node.model_copy(
        update={
            "metadata": {
                **node.metadata,
                "source_agent_document_id": context.document_id,
                "source_agent_document_kind": context.document_kind,
                "source_agent_document_revision": context.revision,
                "source_agent_document_digest": context.content_digest,
                "source_agent_document_selector": context.selector,
            }
        }
    )


class SpecialistDraftValidationService:
    """Reject incompatible Specialist Drafts without creatively repairing them."""

    def validate(
        self,
        proposal,
        draft: SpecialistDraftV2,
    ) -> None:
        self.validate_identity(proposal, draft)
        try:
            AdMediaDraftValidationService().validate(
                node_type=draft.node_type,
                semantic_role=draft.creative_role,
                structured_content=draft.structured_content,
            )
        except V2PersistenceError as error:
            raise V2PersistenceError(
                "specialist_draft_invalid",
                "Specialist Draft structured content is invalid.",
                stage="draft_materialization",
            ) from error
        if draft.node_type != "script" and not draft.generation_prompt:
            raise V2PersistenceError(
                "specialist_draft_invalid",
                "Media Draft requires a generation prompt.",
                stage="draft_materialization",
            )
        if draft.node_type == "script" and not (node_text(draft.structured_content) or "").strip():
            raise V2PersistenceError(
                "specialist_draft_invalid",
                "Script Draft requires structured content.",
                stage="draft_materialization",
            )

    def validate_identity(self, proposal, draft: SpecialistDraftV2) -> None:
        """Validate stage ownership before detailed content exists."""

        if proposal.capability_id == "world_setting":
            expected_node_type = "text"
            expected_role = "world_setting"
        elif proposal.capability_id == "quick_media":
            expected_node_type = draft.node_type
            expected_role = {
                "image": "general_image",
                "video": "general_video",
                "audio": "general_audio",
            }.get(draft.node_type)
        else:
            expected_node_type = _node_type_for_proposal(proposal.proposal_kind)
            expected_role = _semantic_role_for_proposal(proposal.proposal_kind)
        if draft.node_type != expected_node_type or draft.creative_role != expected_role:
            raise V2PersistenceError(
                "specialist_draft_invalid",
                "Specialist Draft is incompatible with the selected concept.",
                stage="draft_materialization",
            )


def _journey_state_action_evidence(stage: str, action: str) -> str | None:
    if action == "defer_topic":
        return None
    return {
        "world_view": "world_view_excluded",
        "props": "props_excluded",
        "character": "character_excluded",
        "bgm": "bgm_excluded",
    }.get(stage)


class AgentConversationService:
    """Persist asynchronous Director turns and apply validated proposal actions."""

    def __init__(
        self,
        *,
        workflows: AgentCanvasWorkflowRepository,
        conversations: AgentCanvasConversationRepository,
        nodes: AgentCanvasNodeService,
        gateway: VideoAgentGateway,
        provider_runner: Callable[..., object] | None = None,
        video_skills: VideoSkillRegistry | None = None,
        context_assembler: AgentLocalContextAssembler | None = None,
        command_compiler: AgentCommandPlanCompiler | None = None,
        command_service: AgentCanvasCommandService | None = None,
        run_nodes: Callable[
            [str, tuple[str, ...], str],
            tuple[str, ...],
        ]
        | None = None,
        resolve_asset_version: AssetVersionResolver | None = None,
        history_version_lookup: HistoryVersionLookup | None = None,
        asset_resolver: Callable[[str], ProjectAssetSummaryV2] | None = None,
        connection_policy: AgentCanvasConnectionPolicyService | None = None,
        continuation_outbox: AgentCanvasContinuationOutboxRepository | None = None,
        operation_policies: AgentOperationPolicyRegistryV2 | None = None,
        model_selection: ModelSelectionService | None = None,
        requirements: AgentCanvasRequirementService | None = None,
        production_journey: GuidedProductionJourneyService | None = None,
        brand_interaction_resumer: Callable[[str, str], object] | None = None,
        progressive_storyboard_advance: Callable[[str], object] | None = None,
        resume_codex_media: Callable[[AgentCanvasWorkflowV2], bool] | None = None,
    ) -> None:
        self._workflows = workflows
        self._brand_decisions = BrandDecisionRepository(workflows.database)
        self._conversations = conversations
        self._nodes = nodes
        self._gateway = gateway
        self._provider_runner = provider_runner
        self._video_skills = video_skills or VideoSkillRegistry()
        self._context_assembler = context_assembler
        self._command_compiler = command_compiler or AgentCommandPlanCompiler()
        self._command_service = command_service or AgentCanvasCommandService(
            AgentCanvasCommandRepository(
                workflows.database,
                EventRepository(workflows.database),
            ),
        )
        self._run_nodes = run_nodes
        self._resolve_asset_version = resolve_asset_version
        self._history_version_lookup = history_version_lookup
        self._asset_resolver = asset_resolver
        self._brand_interaction_resumer = brand_interaction_resumer
        self._progressive_storyboard_advance = progressive_storyboard_advance
        self._resume_codex_media = resume_codex_media
        self._session_actions = GuidanceSessionActionService()
        self._continuation_outbox = continuation_outbox or (
            AgentCanvasContinuationOutboxRepository(
                workflows.database,
                EventRepository(workflows.database),
            )
        )
        self._prompt_preparation_dispatches = AgentCanvasPromptPreparationDispatchRepository(
            workflows.database,
            EventRepository(workflows.database),
        )

        def reference_snapshot(
            workflow_id: str, reference: ProposedDraftReferenceV2
        ) -> tuple[int | None, str | None]:
            if reference.source_kind == "node":
                node = workflows.get_node(workflow_id, reference.source_id)
                return node.revision, node.output_asset_version_id
            if reference.source_kind == "image_asset" and self._asset_resolver is not None:
                return None, self._asset_resolver(reference.source_id).version_id
            return None, None

        submission_kwargs = {"reference_snapshot": reference_snapshot}
        materializations = AgentCanvasMaterializationRepository(
            workflows.database,
            EventRepository(workflows.database),
        )
        self._materializations = materializations
        self._proposal_publication_submission = ProposalPublicationSubmissionService(
            conversations,
            materializations,
            **submission_kwargs,
        )
        self._quick_media_materialization_submission = QuickMediaMaterializationSubmissionService(
            conversations,
            materializations,
            **submission_kwargs,
        )
        self._turn_intents = TurnIntentService(gateway)
        self._requirements = requirements or AgentCanvasRequirementService(
            workflows.database,
            AgentCanvasRequirementRepository(workflows.database),
            EventRepository(workflows.database),
        )
        self._duration_authority = GuidedDurationAuthorityPolicy()
        self._next_actions = NextActionExecutionService(gateway)
        self._journey = production_journey or GuidedProductionJourneyService(
            conversations, model_selection=model_selection
        )
        self._decision_bundles = DecisionBundleAuthoringService(
            AgentCanvasDecisionBundleRepository(
                workflows.database,
                EventRepository(workflows.database),
            )
        )
        self._capability_policy = CapabilityPolicyService()
        self._reference_planner = CapabilityReferencePlanner(
            connection_policy=connection_policy,
            model_selection=model_selection,
            bgm_uses_codex=self._journey.bgm_uses_codex,
        )
        self._capability_dispatch = CapabilityDispatchService(
            database=workflows.database,
            events=EventRepository(workflows.database),
        )
        self._next_action_dispatch = NextActionDispatchService(
            workflows.database,
            EventRepository(workflows.database),
        )
        self._workflow_context = AuthoritativeWorkflowContextProjector(
            workflows=workflows,
            conversations=conversations,
        )
        self._conversation_documents = ConversationQueryDocumentResolver(
            workflows=workflows,
            working_documents=AgentWorkingDocumentService(
                workflows=workflows,
                documents=AgentWorkingDocumentRepository(
                    workflows.database,
                    EventRepository(workflows.database),
                ),
                assets=V2AssetLibraryRepository(workflows.database),
                conversations=conversations,
            ),
        )
        self._product_information_reply = AgentProductInformationReplyRenderer()

    def submit_message(
        self,
        workflow_id: str,
        *,
        text: str,
        idempotency_key: str,
        mentioned_node_ids: tuple[str, ...] = (),
        mentioned_image_asset_ids: tuple[str, ...] = (),
        media_references: tuple[ChatMediaReferenceV2, ...] = (),
        video_skill_run_id: str | None = None,
        response_locale: str | None = None,
    ) -> ChatTurnAcceptedV2:
        workflow = self._workflows.get_workflow(workflow_id)
        if media_references:
            request = {
                "text": text,
                "mentioned_node_ids": list(mentioned_node_ids),
                "mentioned_image_asset_ids": list(mentioned_image_asset_ids),
                "media_references": [item.model_dump(mode="json") for item in media_references],
                "video_skill_run_id": video_skill_run_id,
                "response_locale": response_locale,
            }
            replay = self._conversations.replay_media_message(workflow_id, idempotency_key, request)
            if replay is not None:
                return replay
            validate_media_references(
                workflow, request, resolve_asset_version=self._resolve_asset_version
            )
        if self._context_assembler is not None:
            self._context_assembler.assemble_director_turn(
                workflow_id,
                conversation_id=f"pending:{idempotency_key}",
                user_input=text,
                mentioned_node_ids=mentioned_node_ids,
                mentioned_image_asset_ids=mentioned_image_asset_ids,
            )
        current_session = self._conversations.get_guidance_session_or_none(workflow_id)
        if (
            current_session is not None
            and current_session.interaction is not None
            and current_session.interaction.kind == "media_review"
            and current_session.interaction.status == "open"
            and current_session.awaiting is not None
            and current_session.awaiting.kind == "media_review"
            and current_session.awaiting.interaction_id
            == current_session.interaction.interaction_id
            and awaiting_blocks_authoring(
                current_session.awaiting,
                stage=current_session.journey.stage,
                stage_revision=current_session.journey.stage_revision,
            )
        ):
            return self._conversations.create_media_review_wait_turn(
                workflow_id,
                text=text,
                mentioned_node_ids=mentioned_node_ids,
                mentioned_image_asset_ids=mentioned_image_asset_ids,
                media_references=media_references,
                response_locale=response_locale,
                video_skill_run_id=video_skill_run_id,
                idempotency_key=idempotency_key,
                interaction=current_session.interaction,
                awaiting=current_session.awaiting,
                expected_session_revision=current_session.revision,
            )
        if video_skill_run_id is None:
            video_skill_run_id = self._conversations.get_active_style_skill_run(
                workflow_id
            ).skill_run_id
        else:
            try:
                skill_run = self._conversations.get_skill_run(video_skill_run_id)
            except V2PersistenceError as error:
                raise V2PersistenceError(
                    "style_skill_activation_conflict",
                    "Style Skill Run is not active for this Workflow.",
                    stage="agent_conversation_service",
                ) from error
            if skill_run.workflow_id != workflow_id or skill_run.status != "active":
                raise V2PersistenceError(
                    "style_skill_activation_conflict",
                    "Style Skill Run is not active for this Workflow.",
                    stage="agent_conversation_service",
                )
        return self._conversations.create_user_turn(
            workflow_id,
            text=text,
            mentioned_node_ids=mentioned_node_ids,
            mentioned_image_asset_ids=mentioned_image_asset_ids,
            media_references=media_references,
            video_skill_run_id=video_skill_run_id,
            response_locale=response_locale,
            idempotency_key=idempotency_key,
        )

    def act_on_proposal(
        self,
        workflow_id: str,
        proposal_id: str,
        request: ProposalActionRequestV2,
        *,
        idempotency_key: str,
    ) -> ChatTurnAcceptedV2:
        proposal = self._conversations.get_private_proposal(proposal_id)
        if proposal.workflow_id != workflow_id:
            raise V2PersistenceError(
                "proposal_not_found",
                "Concept proposal was not found.",
                stage="agent_conversation_service",
            )
        if request.action in {"select_option", "delegate_choice", "reuse_direction"}:
            submission = (
                self._quick_media_materialization_submission
                if proposal.capability_id == "quick_media"
                else self._proposal_publication_submission
            )
            return submission.submit_action(
                workflow_id,
                proposal_id,
                request,
                idempotency_key=idempotency_key,
            )
        existing_turn = self._conversations.get_turn_by_idempotency_key(idempotency_key)
        if existing_turn is not None:
            return self._conversations.create_action_turn(
                workflow_id,
                proposal_id=proposal_id,
                action=request,
                idempotency_key=idempotency_key,
            )
        historical_action = request.action in {"reuse_direction", "revise_direction"}
        if proposal.availability != "open" and not (
            historical_action and proposal.availability == "superseded"
        ):
            raise V2PersistenceError(
                "proposal_action_stale",
                "Concept proposal is not available for application.",
                stage="agent_conversation_service",
            )
        accepted = self._conversations.create_action_turn(
            workflow_id,
            proposal_id=proposal_id,
            action=request,
            idempotency_key=idempotency_key,
        )
        return accepted

    def act_on_command_plan(
        self,
        workflow_id: str,
        plan_id: str,
        *,
        action: str,
        expected_revision: int,
        idempotency_key: str,
    ) -> ChatTurnAcceptedV2:
        plan = self._command_service.get_plan(plan_id)
        if plan.workflow_id != workflow_id:
            raise V2PersistenceError(
                "agent_command_plan_not_found",
                "Agent command plan was not found.",
                stage="agent_conversation_service",
            )
        return self._conversations.create_command_action_turn(
            workflow_id,
            plan_id=plan_id,
            action=action,
            expected_revision=expected_revision,
            idempotency_key=idempotency_key,
        )

    def act_on_guided_action(
        self,
        workflow_id: str,
        action_id: str,
        *,
        confirmed: bool,
        action_type: str | None = None,
        authority: str | None = None,
        expected_session_revision: int | None = None,
        idempotency_key: str,
    ) -> ChatTurnAcceptedV2:
        action = self._conversations.get_guided_action(action_id)
        if action.workflow_id != workflow_id:
            raise V2PersistenceError(
                "guided_action_not_found",
                "Guided action was not found.",
                stage="agent_conversation_service",
            )
        if action.confirmation_required and not confirmed:
            raise V2PersistenceError(
                "confirmation_required",
                "Guided action requires explicit confirmation.",
                stage="agent_conversation_service",
            )
        if action_type is not None and action_type != action.action:
            raise V2PersistenceError(
                "guided_action_invalid",
                "Guided action type does not match the persisted action.",
                stage="agent_conversation_service",
            )
        if authority is not None and authority != action.authority:
            raise V2PersistenceError(
                "guided_action_invalid",
                "Creative authority does not match the persisted action.",
                stage="agent_conversation_service",
            )
        if (
            expected_session_revision is not None
            and expected_session_revision != action.expected_session_revision
        ):
            raise V2PersistenceError(
                "guidance_session_revision_conflict",
                "Guidance session revision is stale.",
                stage="agent_conversation_service",
            )
        return self._conversations.create_guided_action_turn(
            workflow_id,
            action_id=action_id,
            idempotency_key=idempotency_key,
        )

    def drain_messages(
        self, workflow_id: str, *, on_processed: Callable[[ChatTurnV2], None] | None = None
    ) -> None:
        while turn_id := self._conversations.next_queued_message(workflow_id):
            try:
                turn = self.process_turn(turn_id, on_processed=on_processed)
            except Exception:
                logger.exception("Agent Canvas message failed.", extra={"turn_id": turn_id})
                turn = self.get_turn(turn_id)
            # Another worker owns this workflow, or the head could not start.
            if turn.status == "queued":
                return

    def process_turn(
        self,
        turn_id: str,
        *,
        proposal: ConceptProposalCreateV2 | None = None,
        recovering: bool = False,
        on_processed: Callable[[ChatTurnV2], None] | None = None,
    ) -> ChatTurnV2:
        turn = self._conversations.get_turn(turn_id)
        key = turn.workflow_id if turn.turn_kind == "message" else turn_id
        with _turn_lock:
            if key in _active_turns:
                return turn
            _active_turns.add(key)
        try:
            turn = self._conversations.get_turn(turn_id)
            if turn.status == "queued":
                self._conversations.mark_turn_running(turn_id)
            elif not (recovering and turn.status == "running"):
                return turn
            result = self._process_owned_turn(turn, proposal)
            if on_processed is not None and result.status in {"completed", "failed"}:
                on_processed(result)
            return result
        finally:
            with _turn_lock:
                _active_turns.remove(key)

    def _process_owned_turn(
        self, turn: ChatTurnV2, proposal: ConceptProposalCreateV2 | None
    ) -> ChatTurnV2:
        turn_id = turn.turn_id
        try:
            if turn.turn_kind == "message":
                return self._process_message_turn(turn_id, turn, proposal)
            if turn.turn_kind == "proposal_action":
                return self._process_proposal_action(turn_id, turn)
            if turn.turn_kind == "command_action":
                return self._process_command_action(turn_id, turn)
            return self._process_guided_action(turn_id, turn)
        except (PiAgentRuntimeError, V2PersistenceError) as error:
            if error.code == "codex_executor_active":
                locale = turn.request.get("response_locale")
                if not locale:
                    session = self._conversations.get_guidance_session_or_none(turn.workflow_id)
                    locale = session.response_locale if session else "und"
                message = (
                    "项目已切换到 Codex，导演已停止回复。切回模型提供商后，可手动重试这条消息。"
                    if str(locale).lower().startswith("zh")
                    else "The director stopped because this project switched to Codex. "
                    "Switch back to the provider and retry this message."
                )
                error = PiAgentRuntimeError(
                    error.code, message, retryable=True, details=error.details
                )
            elif isinstance(error, V2PersistenceError):
                return self._conversations.fail_turn(turn_id, code=error.code, message=str(error))
            elif error.code == "agent_run_in_progress":
                return self._conversations.get_turn(turn_id)
            return self._conversations.fail_turn(
                turn_id,
                code=error.code,
                message=error.message,
                retryable=error.retryable,
                operation_stage="failed",
                operation_failure=_agent_operation_failure(error, turn),
            )
        except Exception:
            logger.exception(
                "Agent Canvas turn application failed.",
                extra={"turn_id": turn_id, "turn_kind": turn.turn_kind},
            )
            error_code = (
                "proposal_persistence_failed"
                if turn.turn_kind == "proposal_action"
                else "next_action_application_failed"
            )
            return self._conversations.fail_turn(
                turn_id,
                code=error_code,
                message="Agent turn application could not be completed.",
            )

    def _process_message_turn(
        self,
        turn_id: str,
        turn: ChatTurnV2,
        proposal: ConceptProposalCreateV2 | None,
    ) -> ChatTurnV2:
        return self._process_message_turn_lean(turn_id, turn)

    def _process_message_turn_lean(
        self,
        turn_id: str,
        turn: ChatTurnV2,
    ) -> ChatTurnV2:
        workflow = self._workflows.get_workflow(turn.workflow_id)
        # The worker may finish while the message is being classified.
        pending = self._continuation_outbox.get_active_for_workflow(turn.workflow_id)
        existing_session = self._conversations.get_guidance_session_or_none(turn.workflow_id)
        receipt_id = self._conversations.targeted_draft_receipt(turn.workflow_id, turn_id)
        if receipt_id is not None and existing_session is not None:
            self._journey.finish_targeted_action(
                existing_session, turn_id=turn_id, source_id=receipt_id
            )
            return self._complete_turn(turn_id, turn.workflow_id, _TARGETED_DRAFT_MESSAGE)
        if existing_session is not None and existing_session.journey.suspended_action is not None:
            existing_session = self._journey.recover_terminal_targeted_action(existing_session)
        validated_refs = validate_media_references(
            workflow, turn.request, resolve_asset_version=self._resolve_asset_version
        )
        mentioned_node_ids = tuple(
            str(item) for item in turn.request.get("mentioned_node_ids") or ()
        )
        mentioned_asset_ids = tuple(
            str(item) for item in turn.request.get("mentioned_image_asset_ids") or ()
        )
        requested_response_locale = str(turn.request.get("response_locale") or "").strip() or None
        current_response_locale = requested_response_locale or (
            existing_session.response_locale if existing_session is not None else "und"
        )
        # The advertised reply must also work while a continuation waits on this prompt.
        if (
            not validated_refs
            and not mentioned_node_ids
            and not mentioned_asset_ids
            and str(turn.request.get("text") or "").strip().casefold().rstrip(".!。！")
            in {"continue", "please continue", "继续", "请继续"}
        ):
            waiting = ()
            if (
                pending
                and pending.last_error_code == "prompt_preparation_pending"
                and pending.last_error_message
            ):
                waiting = (
                    latest_wait_operations(
                        self._conversations.events, turn.workflow_id, pending.last_error_message
                    )
                    or ()
                )
            reply = self._recover_failed_prompt_preparation(
                workflow, {node_id for node_id, _ in waiting}, current_response_locale
            )
            if reply:
                return self._complete_turn(turn_id, turn.workflow_id, reply)
            if (
                existing_session is not None
                and existing_session.status == "active"
                and self._resume_codex_media is not None
                and self._resume_codex_media(workflow)
            ):
                return self._complete_turn(
                    turn_id,
                    turn.workflow_id,
                    "正在使用 Codex 已完成的素材继续制作。"
                    if current_response_locale.lower().startswith("zh")
                    else "Continuing production with the media Codex already finished.",
                )
        requirements = self._requirements.get_current_revision(turn.workflow_id)
        workflow_context = self._workflow_context.project(
            turn.workflow_id,
            conversation_id=turn.conversation_id,
            response_locale=current_response_locale,
        )
        intent = self._turn_intents.decide(
            TurnIntentContextV2(
                workflow_id=workflow.workflow_id,
                workflow_revision=workflow.revision,
                conversation_id=turn.conversation_id,
                user_input=str(turn.request.get("text") or ""),
                session_exists=existing_session is not None,
                mentioned_node_ids=mentioned_node_ids,
                mentioned_image_asset_ids=mentioned_asset_ids,
                explicit_media_summaries=media_reference_summaries(workflow, validated_refs),
                requirement_revision_id=requirements.revision_id,
                requirement_revision_no=requirements.revision_no,
                requirement_digest=requirements.digest,
                current_hard_controls=requirements.ledger.hard_controls,
                editable_directives=self._requirements.editable_directives(
                    turn.workflow_id,
                    mentioned_node_ids=mentioned_node_ids,
                ),
                current_response_locale=current_response_locale,
                workflow_context=workflow_context,
                style_skill_catalog=StyleSkillConsultationResolver(
                    self._video_skills, self._conversations
                ).resolve(
                    turn.workflow_id,
                    StyleSkillConsultationQueryV1(scope="catalog"),
                ),
                recent_messages=tuple(
                    InteractionMessageSummary.model_validate(item)
                    for item in self._conversations.consultation_messages(
                        turn.turn_id, required=False
                    )
                ),
            ),
            turn_id=turn_id,
        )

        brand_journey = self._brand_journey_for_workflow(turn.workflow_id)

        def complete_message(
            message: str | None,
            *,
            metadata: Mapping[str, object] | None = None,
        ) -> ChatTurnV2:
            assistant_metadata: dict[str, object] = {}
            if intent.mode != "ordinary_conversation":
                assistant_metadata["intent_mode"] = intent.mode
                assistant_metadata["response_locale"] = intent.response_locale
            if metadata:
                assistant_metadata.update(metadata)
            if (
                brand_journey is not None
                and brand_journey.stage != "production"
                and intent.brief_effect == "none"
                and intent.mode in {"ordinary_conversation", "guided_production"}
                and intent.requirement_patch is None
                and not intent.explicit_elements
                and (intent.requested_capability is None or intent.mode == "guided_production")
                and not mentioned_node_ids
                and not mentioned_asset_ids
            ):
                assistant_metadata["brand_context_effect"] = "none"
            return self._complete_turn(
                turn_id,
                turn.workflow_id,
                message,
                assistant_metadata=assistant_metadata,
            )

        requirement_changed = False
        if intent.requirement_patch is not None or intent.explicit_elements:
            applied = self._requirements.apply_user_turn_patch(
                turn.workflow_id,
                expected_revision_no=requirements.revision_no,
                source_turn_id=turn_id,
                user_input=str(turn.request.get("text") or ""),
                patch=intent.requirement_patch or RequirementPatchV1(),
                explicit_elements=intent.explicit_elements,
                editable_directive_ids=tuple(
                    item.directive_id
                    for item in self._requirements.editable_directives(
                        turn.workflow_id,
                        mentioned_node_ids=mentioned_node_ids,
                    )
                ),
            )
            requirements = applied.revision
            requirement_changed = applied.changed
            existing_session = self._conversations.get_guidance_session_or_none(turn.workflow_id)
        elif intent.mode == "targeted_authoring":
            # A replacement question may have opened while the classifier was running.
            existing_session = self._conversations.get_guidance_session_or_none(turn.workflow_id)
            requirements = self._requirements.get_current_revision(turn.workflow_id)
        if (
            existing_session is not None
            and not isinstance(
                getattr(intent.ordinary_intent, "root", None),
                StyleSkillConsultationOrdinaryIntentV1,
            )
            and intent.response_locale != existing_session.response_locale
        ):
            existing_session = self._conversations.get_guidance_session(turn.workflow_id)
            existing_session = self._conversations.update_guidance_response_locale(
                turn.workflow_id,
                expected_revision=existing_session.revision,
                response_locale=intent.response_locale,
            )
        pending = pending or self._continuation_outbox.get_active_for_workflow(turn.workflow_id)
        if intent.mode == "guided_production" and (
            pending is not None
            or self._conversations.list_active_materialization_capability_ids(turn.workflow_id)
            or (
                existing_session is not None
                and existing_session.actionable_failure is not None
                and existing_session.interaction is None
                and self._materializations.recover_interrupted_selection(
                    turn.workflow_id, expected_session_revision=existing_session.revision
                )
            )
        ):
            return complete_message(
                "The current creative step is still processing and will continue automatically."
            )
        if intent.mode == "ordinary_conversation":
            ordinary_intent = intent.ordinary_intent
            if ordinary_intent is None:
                raise V2PersistenceError(
                    "turn_intent_contract_invalid",
                    "Ordinary conversation requires one validated intent subtype.",
                    stage="agent_conversation_service",
                )
            reply = self._answer_workflow_conversation(
                turn,
                intent,
                workflow_context=workflow_context,
            )
            return complete_message(
                reply.message,
                metadata={
                    "answer_kind": reply.answer_kind,
                    "ordinary_intent_kind": ordinary_intent.intent_kind,
                    **(
                        {
                            "style_skill_consultation": reply.style_skill_audit.model_dump(
                                mode="json"
                            )
                        }
                        if reply.style_skill_audit is not None
                        else {}
                    ),
                    "state_reference": (
                        reply.state_reference.model_dump(mode="json")
                        if reply.state_reference is not None
                        else None
                    ),
                },
            )
        if (
            intent.mode == "guided_production"
            and existing_session is None
            and not advertising_production_is_ready(intent, session_exists=False)
        ):
            return complete_message(
                intent.assistant_message
                or "Please tell me which product or service this advertisement is for and who it should reach.",
                metadata={"production_readiness": intent.production_readiness},
            )
        if intent.mode == "guided_production":
            if brand_journey is not None and brand_journey.stage != "production":
                response = complete_message(
                    self._brand_gate_message(
                        intent.response_locale,
                        workflow_id=turn.workflow_id,
                        journey=brand_journey,
                    ),
                )
                # Brand owns this gate. A generic or obsolete interaction cannot
                # suppress its durable continuation; the Brand resumer reuses a
                # current card and joins existing work without selecting for the user.
                if self._brand_interaction_resumer is not None:
                    try:
                        self._brand_interaction_resumer(
                            turn.workflow_id,
                            intent.response_locale,
                        )
                    except Exception:  # noqa: BLE001 - the gate message remains durable and retryable.
                        logger.exception(
                            "Brand guided interaction initialization failed.",
                            extra={"workflow_id": turn.workflow_id},
                        )
                return response
        session = existing_session
        if session is None:
            decisions = tuple(
                CreativeElementDecisionV2(
                    element_kind=element.element_kind,
                    presence=element.presence,
                    authority="user",
                    requirements={},
                    source="explicit_user",
                )
                for element in requirements.ledger.element_presence
            )
            session = self._conversations.create_guidance_session(
                turn.workflow_id,
                goal=CreativeGoalV2(
                    requested_output="video",
                    delivery_scope="draft",
                    summary=intent.objective,
                    explicit_constraints={
                        control.control: control.value
                        for control in requirements.ledger.hard_controls
                    },
                ),
                element_decisions=decisions,
                character_occurrences=character_occurrences_for_authoring(requirements),
                active_style_skill_run_id=(
                    str(turn.request.get("video_skill_run_id"))
                    if turn.request.get("video_skill_run_id")
                    else None
                ),
                response_locale=intent.response_locale,
                journey_policy_id="proposal_submit_auto_result_v1",
            )
        duration_questionnaire = self._duration_authority.questionnaire(
            requirements,
            response_locale=session.response_locale,
        )
        duration_interaction = (
            session.interaction
            if session.interaction is not None
            and session.interaction.content == duration_questionnaire
            else None
        )
        if (
            intent.mode == "guided_production"
            and not requirements.ledger.unresolved_conflicts
            and session.journey.stage == "intake"
            and (session.awaiting is None or duration_interaction is not None)
            and duration_questionnaire is not None
        ):
            duration_evidence = JourneyEvidenceV2(
                evidence_id=f"creative-goal-validated:{turn_id}",
                evidence_kind="creative_goal_validated",
                source_id=turn_id,
                source_revision=requirements.revision_no,
            )
            duration_journey = session.journey.model_copy(
                update={
                    "stage_status": "waiting_user",
                    "stage_revision": session.journey.stage_revision + 1,
                    "transition_evidence": (
                        *session.journey.transition_evidence,
                        duration_evidence.as_transition(
                            stage=session.journey.stage,
                            stage_revision=session.journey.stage_revision,
                        ),
                    ),
                }
            )
            return self._conversations.complete_turn_with_clarification(
                turn_id,
                expected_session_revision=session.revision,
                journey=session.journey if duration_interaction is not None else duration_journey,
                assistant_message="Choose the total advertisement duration to continue.",
                transition_key=(
                    f"intake-duration:{turn_id}:requirements:{requirements.revision_id}"
                ),
                questionnaire=duration_questionnaire,
                checkpoint_id=(
                    duration_interaction.checkpoint_id
                    if duration_interaction is not None
                    else f"duration:{turn_id}"
                ),
                interaction_title="Choose production duration",
                interaction_context=(
                    "Confirm the total duration before time-dependent authoring begins."
                ),
                assistant_metadata={
                    "intent_mode": intent.mode,
                    "response_locale": intent.response_locale,
                },
            )
        clarification_required = bool(requirements.ledger.unresolved_conflicts) or (
            intent.mode == "guided_production"
            and not requirement_changed
            and intent.assistant_message is not None
        )
        if clarification_required and session.journey.stage == "intake":
            if session.journey.stage_status == "waiting_user" and session.awaiting is not None:
                clarification_journey = session.journey
            else:
                clarification_evidence = JourneyEvidenceV2(
                    evidence_id=f"creative-goal-validated:{turn_id}",
                    evidence_kind="creative_goal_validated",
                    source_id=turn_id,
                    source_revision=requirements.revision_no,
                )
                clarification_journey = session.journey.model_copy(
                    update={
                        "stage_status": "waiting_user",
                        "stage_revision": session.journey.stage_revision + 1,
                        "transition_evidence": (
                            *session.journey.transition_evidence,
                            clarification_evidence.as_transition(
                                stage=session.journey.stage,
                                stage_revision=session.journey.stage_revision,
                            ),
                        ),
                    }
                )
            return self._conversations.complete_turn_with_clarification(
                turn_id,
                expected_session_revision=session.revision,
                journey=clarification_journey,
                assistant_message=(
                    intent.assistant_message
                    or "Please clarify the conflicting campaign requirements."
                ),
                transition_key=(
                    f"intake-clarification:{turn_id}:requirements:{requirements.revision_id}"
                ),
                assistant_metadata={
                    "intent_mode": intent.mode,
                    "response_locale": intent.response_locale,
                },
            )
        if requirements.ledger.unresolved_conflicts:
            return complete_message(
                intent.assistant_message or "Please clarify the conflicting campaign requirements.",
            )
        if (
            intent.mode == "guided_production"
            and not requirement_changed
            and intent.assistant_message is not None
            and session.journey.stage == "intake"
        ):
            return complete_message(intent.assistant_message)
        if (
            intent.mode == "guided_production"
            and session.journey.stage == "intake"
            and requirement_changed
        ):
            self._conversations.close_current_clarification(
                turn.workflow_id,
                source_turn_id=turn_id,
                expected_session_revision=session.revision,
            )
            session = self._journey.apply_evidence(
                turn.workflow_id,
                evidence=JourneyEvidenceV2(
                    evidence_id=f"clarification-completed:{turn_id}",
                    evidence_kind="clarification_completed",
                    source_id=turn_id,
                    source_revision=requirements.revision_no,
                ),
                expected_session_revision=session.revision,
                idempotency_key=(
                    f"clarification-completed:{turn_id}:requirements:{requirements.revision_id}"
                ),
            )
        if intent.mode == "guided_production" and awaiting_blocks_authoring(
            session.awaiting,
            stage=session.journey.stage,
            stage_revision=session.journey.stage_revision,
        ):
            return complete_message(
                "Please complete the current guided interaction before continuing production.",
            )
        journey_capability = None
        journey_internal_checkpoint = False
        if intent.mode == "guided_production":
            if session.journey.stage_status == "failed":
                # Any wording that asks to go on retries the draft that stopped the stage.
                reply = self._recover_failed_prompt_preparation(
                    workflow, set(), session.response_locale
                )
                if reply:
                    return complete_message(reply)
            if session.journey.stage == "intake":
                session = self._journey.apply_evidence(
                    turn.workflow_id,
                    evidence=JourneyEvidenceV2(
                        evidence_id=f"journey-goal:{turn_id}",
                        evidence_kind="creative_goal_validated",
                        source_id=turn_id,
                        source_revision=requirements.revision_no,
                    ),
                    expected_session_revision=session.revision,
                    idempotency_key=f"creative-goal:{turn_id}",
                )
            session, journey_action = self._journey.reserve_next_action(
                turn.workflow_id,
                action_id=f"journey-action:{turn_id}",
                turn_id=turn_id,
                expected_session_revision=session.revision,
                idempotency_key=f"reserve:{turn_id}",
            )
            if (
                ParentDerivedMaterializationCoordinator(
                    workflows=self._workflows,
                    conversations=self._conversations,
                    materializations=self._materializations,
                ).queue_character_turnaround(session, turn_id=turn_id, lease_guard=lambda: None)
                is not None
            ):
                return complete_message("Preparing the Turnaround from the current Character Main.")
            if journey_action.action in {"wait_for_user", "prepare_editing"}:
                if journey_action.action == "wait_for_user":
                    if session.awaiting is None:
                        if (
                            session.journey.stage == "storyboard_grids"
                            and self._progressive_storyboard_advance is not None
                        ):
                            progressed = self._progressive_storyboard_advance(turn.workflow_id)
                            if progressed:
                                return complete_message(
                                    "Storyboard progression resumed; the next Draft is being prepared."
                                )
                        if session.journey.stage == "character":
                            admitted = self._journey.ensure_character_decision_authority(
                                turn.workflow_id,
                                source_turn_id=turn_id,
                                expected_session_revision=session.revision,
                                idempotency_key=f"character-count:{turn_id}",
                            )
                            if admitted is not None:
                                return admitted
                        if session.creative_authority is None:
                            # Asynchronous materialisation or prompt progress
                            # can advance the Guidance session revision after
                            # the authority-choice actions were projected. Do
                            # not strand the user behind a stale action (or
                            # expose guidance_orphaned_stall); republish the
                            # typed authority choice against the current
                            # session revision. complete_message() also
                            # supersedes the stale pending actions atomically.
                            return complete_message(
                                "Choose who supplies the next creative direction."
                            )
                        raise V2PersistenceError(
                            "guidance_orphaned_stall",
                            "Guidance cannot wait without current typed awaiting authority.",
                            stage="agent_conversation_service",
                            details={
                                "journey_stage": session.journey.stage,
                                "stage_revision": session.journey.stage_revision,
                            },
                        )
                if journey_action.action == "prepare_editing":
                    # Editing preparation runs only inside a durable Next Action;
                    # a user message on the reserved action must queue it rather
                    # than only announce it (production incident 2026-10-27).
                    self._next_action_dispatch.dispatch(
                        turn,
                        session_id=session.session_id,
                        expected_session_revision=session.revision,
                        objective=session.goal.summary,
                    )
                    if music_fallback(session):
                        return complete_message(
                            "正在用视频准备剪辑节点。"
                            if session.response_locale.lower().startswith("zh")
                            else "Preparing the Editing node from the videos."
                        )
                    return complete_message(
                        "Preparing the Editing node from the Ready Videos and BGM."
                    )
                return complete_message(
                    "Please provide the information required for the current stage."
                )
            if journey_action.action == "complete":
                return complete_message(
                    "Guided production is complete.",
                )
            if journey_action.action not in {
                "invoke_capability",
                "invoke_internal_checkpoint",
            }:
                raise V2PersistenceError(
                    "journey_transition_invalid",
                    "The current journey action cannot be dispatched.",
                    stage="agent_conversation_service",
                )
            journey_internal_checkpoint = journey_action.action == "invoke_internal_checkpoint"
            journey_capability = journey_action.capability_id

        open_proposals = self._conversations.list_open_proposals(turn.workflow_id)
        active_capabilities = tuple(
            dict.fromkeys(
                (
                    *self._continuation_outbox.list_nonterminal_capability_ids(turn.workflow_id),
                    *self._conversations.list_active_materialization_capability_ids(
                        turn.workflow_id
                    ),
                )
            )
        )
        policy = self._capability_policy.evaluate(
            assemble_capability_policy_context(
                workflow=workflow,
                session=session,
                direct_authoring=intent.mode == "targeted_authoring",
                is_new_guided_production=(
                    existing_session is None and intent.mode == "guided_production"
                ),
                targeted_capability=(
                    intent.requested_capability
                    if intent.mode in {"targeted_authoring", "quick_media"}
                    else None
                ),
                journey_capability=journey_capability,
                open_proposal_capabilities=tuple(
                    proposal.capability_id for proposal in open_proposals
                ),
                active_materialization_capabilities=active_capabilities,
            )
        )
        if intent.mode in {"targeted_authoring", "quick_media"}:
            if intent.requested_capability is None:
                return complete_message(
                    intent.assistant_message or "Choose a creative capability to continue.",
                )
            command = self._capability_policy.validate_next_action(
                NextActionCommandV1(
                    action="invoke_capability",
                    capability_id=intent.requested_capability,
                    objective=intent.objective,
                ),
                policy,
            )
        else:
            assert journey_capability is not None
            command = self._capability_policy.validate_next_action(
                NextActionCommandV1(
                    action="invoke_capability",
                    capability_id=journey_capability,
                    objective=intent.objective,
                ),
                policy,
            )
            if journey_internal_checkpoint:
                command = command.model_copy(
                    update={
                        "definition": self._capability_policy.internal_script_checkpoint_definition()
                    }
                )
        if command.command.action in {"ask_user", "reply"}:
            return complete_message(
                command.command.message or "Please provide more direction.",
            )
        if command.command.action == "author_decision_bundle":
            context = NextActionContextV1(
                workflow_id=turn.workflow_id,
                conversation_id=turn.conversation_id,
                session_revision=session.revision,
                objective=command.command.objective or intent.objective,
                policy=policy,
                shared_summary="",
                response_locale=session.response_locale,
            )
            draft = self._gateway.author_decision_bundle(context, turn_id=turn_id)
            bundle = self._decision_bundles.author(
                workflow_id=turn.workflow_id,
                conversation_id=turn.conversation_id,
                source_turn_id=turn_id,
                draft=draft,
            )
            return complete_message(
                f"Decision Bundle ready: {bundle.title}",
            )
        if command.command.action == "finish":
            self._conversations.complete_guidance_session(
                session.session_id,
                expected_session_revision=session.revision,
                completion=GuidanceCompletionProjectionV2(
                    authoring="ready",
                    delivery="ready",
                ),
            )
            return complete_message(
                command.command.message or "Guided production is complete.",
            )
        reference_plan = self._reference_planner.plan(
            workflow=workflow,
            session=session,
            capability_id=command.command.capability_id,
            objective=command.command.objective or intent.objective,
            explicit_node_ids=mentioned_node_ids,
            explicit_image_asset_ids=mentioned_asset_ids,
            media_references=validated_refs,
            approved_node_ids=self._conversations.get_creative_memory(
                turn.workflow_id
            ).approved_node_ids,
            asset_resolver=self._asset_resolver,
        )
        context_snapshot = build_capability_context_snapshot(
            workflow=workflow,
            session=session,
            conversations=self._conversations,
            capability_id=command.command.capability_id,
            objective=command.command.objective or intent.objective,
            reference_plan=reference_plan,
            requirement_revision=requirements,
            character_target=resolve_character_proposal_target_for_dispatch(
                action=session.journey.active_action,
                capability_id=command.command.capability_id,
                publication_kind=(
                    "internal_document"
                    if journey_internal_checkpoint
                    else "proposal"
                    if intent.mode == "guided_production"
                    else "internal_document"
                ),
                requirement_revision=requirements,
            ),
            asset_resolver=self._asset_resolver,
        )
        if intent.mode == "targeted_authoring":
            return self._apply_targeted_authoring_command(
                turn=turn,
                suspend_at_revision=(
                    session.revision
                    if pending is None
                    and session.journey.active_action is not None
                    and session.journey.suspended_action is None
                    else None
                ),
                capability_id=command.command.capability_id,
                objective=command.command.objective or intent.objective,
                reference_plan=reference_plan,
                context_snapshot_id=context_snapshot.snapshot_id,
                context_snapshot_digest=context_snapshot.digest,
                source_action=command.source_action,
            )
        self._capability_dispatch.dispatch_next_action(
            turn,
            command,
            context_snapshot,
            session_id=session.session_id,
            expected_session_revision=session.revision,
            source_reply=(
                SourceTurnReplyPublicationV1(
                    content=intent.assistant_message,
                    response_locale=intent.response_locale,
                    intent_mode=intent.mode,
                )
                if intent.assistant_message is not None
                else None
            ),
            publication_kind=("internal_document" if journey_internal_checkpoint else "proposal"),
            journey_stage=(session.journey.stage if journey_internal_checkpoint else None),
        )
        return self._conversations.get_turn(turn_id)

    def _recover_failed_prompt_preparation(
        self, workflow: AgentCanvasWorkflowV2, waiting: set[str], locale: str
    ) -> str | None:
        zh = locale.lower().startswith("zh")
        if waiting.difference(node.node_id for node in workflow.nodes):
            return (
                "当前步骤需要已删除的草稿。请在画布上撤销删除。"
                if zh
                else "This step needs a deleted draft. Use Undo on the canvas to restore it."
            )
        hint = None
        recovered = False
        now = datetime.now(timezone.utc)
        for node in workflow.nodes:
            if waiting and node.node_id not in waiting:
                continue
            prompt = node.prompt_preparation
            if prompt.status != "failed" or not prompt.error:
                continue
            if waiting:
                if prompt.error.code in INTERRUPTED_PREPARATION_CODES:
                    hint = (
                        f"请切回模型服务，在「{node.title}」上继续准备提示词。"
                        if zh
                        else f"Switch back to model services and retry preparation on {node.title}."
                    )
                else:
                    hint = (
                        f"请打开「{node.title}」，修改提示词后运行。"
                        if zh
                        else f"Open {node.title}, edit the prompt and run the node."
                    )
            if (
                node.status != "draft"
                or not prompt.operation_id
                or prompt.error.code not in RECOVERABLE_PREPARATION_CODES
            ):
                continue
            dispatch = self._prompt_preparation_dispatches.get_by_node_operation(
                workflow.workflow_id, node.node_id, prompt.operation_id
            )
            if dispatch is None or dispatch.status != "failed":
                continue
            try:
                self._prompt_preparation_dispatches.requeue_failed_for_recovery(
                    dispatch.dispatch_id,
                    next_attempt_at=now,
                    now=now,
                    node_revision=dispatch.node_revision,
                    operation_id=dispatch.operation_id,
                    context_digest=dispatch.context_digest,
                    source_snapshot=dispatch.source_snapshot or None,
                )
            except V2PersistenceError as error:
                if error.code in {
                    "prompt_preparation_dispatch_stale",
                    "prompt_preparation_dispatch_state_conflict",
                }:
                    continue
                raise
            recovered = True
        if not recovered:
            return hint
        return (
            "正在重试当前草稿的提示词准备，已有内容会保留。"
            if zh
            else "Retrying prompt preparation for the current draft. Existing content will be preserved."
        )

    def _brand_journey_for_workflow(self, workflow_id: str) -> BrandJourneyStateV1 | None:
        project_id = self._brand_decisions.project_id_for_workflow(workflow_id)
        if project_id is None:
            return None
        brand_id = self._brand_decisions.get_brand_id_by_project(project_id)
        if brand_id is None:
            return None
        return self._brand_decisions.get_journey(brand_id)

    def _brand_gate_message(
        self,
        response_locale: str,
        *,
        workflow_id: str,
        journey: BrandJourneyStateV1,
    ) -> str:
        if journey.stage == "treatment" and journey.stage_status == "working":
            if response_locale.lower().startswith("zh"):
                return (
                    "正在接续当前创意步骤，保留你已选择的方案；若该步骤仍在执行，会复用现有任务。"
                )
            return "Resuming the current creative step with your selected direction preserved. Any running work will be reused."
        if journey.stage == "treatment":
            project_id = self._brand_decisions.project_id_for_workflow(workflow_id)
            brand_id = (
                self._brand_decisions.get_brand_id_by_project(project_id) if project_id else None
            )
            if brand_id is not None:
                document = BrandDecisionDocumentService(self._workflows.database).read(brand_id)
                selected = {step.step_key for step in document.treatment_steps}
                if set(TREATMENT_SUBSTEP_ORDER).issubset(selected):
                    return _treatment_review_gate_message(document, response_locale)
        if response_locale.lower().startswith("zh"):
            return "好的，我们先完成品牌信息与品牌专业模式，再开始广告创作。请先回答当前品牌问题。"
        return "Let’s complete the brand information and Brand Professional Mode before starting ad production. Please answer the current brand question first."

    def _apply_targeted_authoring_command(
        self,
        *,
        turn: ChatTurnV2,
        suspend_at_revision: int | None,
        capability_id: CapabilityIdV1,
        objective: str,
        reference_plan: CapabilityReferencePlanV1,
        context_snapshot_id: str,
        context_snapshot_digest: str,
        source_action: GuidanceSourceActionV1 | None,
    ) -> ChatTurnV2:
        definition = self._capability_policy.definition(capability_id)
        if definition.node_type is None or definition.creative_role is None:
            raise V2PersistenceError(
                "targeted_authoring_not_supported",
                "The requested capability does not support direct Draft authoring.",
                stage="agent_conversation_service",
            )
        create_operation_id = "create_targeted_draft"
        operations: list[dict[str, object]] = [
            {
                "operation_type": "create_draft_node",
                "operation_id": create_operation_id,
                "node_type": definition.node_type,
                "creative_role": definition.creative_role,
                "title": f"{definition.display_name} Draft",
                "summary_prompt": objective,
                "generation_prompt": (None if definition.node_type == "text" else objective),
                "structured_content": (
                    {"content": objective} if definition.node_type == "text" else {}
                ),
                "parameters": {
                    "direct_authoring": True,
                    "capability_id": capability_id,
                    "context_snapshot_id": context_snapshot_id,
                    "context_snapshot_digest": context_snapshot_digest,
                    "reference_plan_digest": reference_plan.digest,
                    "source_action": source_action,
                },
                "placement_hint": {"intent": "append_flow"},
            }
        ]
        binding_kind = {
            "text_context": "brief_context",
            "image_reference": "image_reference",
            "video_reference": "video_reference",
            "audio_reference": "audio_reference",
        }
        for index, reference in enumerate(reference_plan.references):
            operations.append(
                {
                    "operation_type": "create_binding",
                    "operation_id": f"bind_targeted_reference_{index}",
                    "source": (
                        {"kind": "node_id", "node_id": reference.source_id}
                        if reference.source_kind == "node"
                        else {"kind": "image_asset", "asset_id": reference.source_id}
                    ),
                    "target": {
                        "kind": "operation_result",
                        "operation_id": create_operation_id,
                    },
                    "binding_kind": binding_kind[reference.input_role],
                    "display_order": index,
                }
            )
        envelope = AgentActionEnvelopeV2(
            assistant_message=_TARGETED_DRAFT_MESSAGE,
            command_plan=AgentCommandPlanDraftV2.model_validate(
                {
                    "operations": operations,
                    "continuation_requested": True,
                }
            ),
        )
        workflow = self._workflows.get_workflow(turn.workflow_id)
        validate_media_references(
            workflow, turn.request, resolve_asset_version=self._resolve_asset_version
        )
        plan = self._command_compiler.compile(
            workflow=workflow,
            turn=turn,
            envelope=envelope,
            resolved_mentions=ResolvedAgentMentionsV2(
                explicit_node_ids=tuple(
                    item.source_id
                    for item in reference_plan.references
                    if item.source_kind == "node"
                ),
                explicit_image_asset_ids=tuple(
                    item.source_id
                    for item in reference_plan.references
                    if item.source_kind == "image_asset"
                ),
            ),
        )
        if suspend_at_revision is not None:
            self._journey.apply_evidence(
                turn.workflow_id,
                evidence=JourneyEvidenceV2(
                    evidence_id=f"targeted-start:{turn.turn_id}",
                    evidence_kind="targeted_action_started",
                    source_id=turn.turn_id,
                    action_id=turn.turn_id,
                ),
                expected_session_revision=suspend_at_revision,
                idempotency_key=f"targeted-start:{turn.turn_id}",
            )
        source_id = turn.turn_id
        try:
            submission = self._command_service.submit(
                plan=plan,
                idempotency_key=f"targeted-authoring:{turn.turn_id}",
            )
            if submission.receipt is None:
                raise V2PersistenceError(
                    "targeted_authoring_confirmation_unexpected",
                    "Direct Draft authoring unexpectedly requires confirmation.",
                    stage="agent_conversation_service",
                )
            source_id = submission.receipt.receipt_id
        finally:
            self._journey.finish_targeted_action(
                self._conversations.get_guidance_session(turn.workflow_id),
                turn_id=turn.turn_id,
                source_id=source_id,
            )
        return self._complete_turn(
            turn.turn_id,
            turn.workflow_id,
            envelope.assistant_message,
        )

    def _process_proposal_action(self, turn_id: str, turn: ChatTurnV2) -> ChatTurnV2:
        committed_receipt = self._conversations.get_publication_receipt_for_action(turn_id)
        if committed_receipt is not None:
            return self._complete_turn(turn_id, turn.workflow_id, committed_receipt.summary)
        proposal_id = str(turn.request["proposal_id"])
        action = TypeAdapter(ProposalActionRequestV2).validate_python(turn.request["action"])
        proposal = self._conversations.get_private_proposal(proposal_id)
        if (
            action.action in {"select_option", "delegate_choice", "reuse_direction"}
            and proposal.materialization is not None
            and proposal.materialization.turn_id == turn_id
            and proposal.materialization.status in {"queued", "working"}
        ):
            return self._conversations.get_turn(turn_id)
        descriptor = next(
            (
                item
                for item in proposal.actions
                if item.action_id == action.action_id and item.action == action.action
            ),
            None,
        )
        historical_action = action.action in {"reuse_direction", "revise_direction"}
        availability_valid = proposal.availability == "open" or (
            historical_action and proposal.availability == "superseded"
        )
        if (
            not availability_valid
            or descriptor is None
            or (
                historical_action
                and descriptor.option_id != getattr(action, "option_id", descriptor.option_id)
            )
        ):
            raise V2PersistenceError(
                "proposal_action_stale",
                "Proposal action is no longer available.",
                stage="agent_conversation_service",
            )
        session = self._conversations.get_guidance_session(turn.workflow_id)
        if (
            action.expected_session_revision != descriptor.expected_session_revision
            or session.revision != action.expected_session_revision
        ):
            raise V2PersistenceError(
                "guidance_revision_conflict",
                "Guidance session revision is stale.",
                stage="agent_conversation_service",
            )
        if action.action in {"select_option", "delegate_choice", "reuse_direction"}:
            raise V2PersistenceError(
                "capability_materialization_failed",
                "The selected direction has no active Materialization attempt.",
                stage="agent_conversation_service",
            )
        if action.action in {"defer_topic", "exclude_element"}:
            continuation = (
                _guidance_state_action_continuation(
                    turn,
                    action_id=action.action_id,
                )
                if proposal.target_node_id is not None or proposal.capability_id == "quick_media"
                else None
            )
            self._conversations.apply_guidance_state_action(
                proposal_id,
                source_turn_id=turn_id,
                action_id=action.action_id,
                action=action.action,
                expected_session_revision=action.expected_session_revision,
                continuation=continuation,
            )
            if continuation is None:
                session = self._conversations.get_guidance_session(turn.workflow_id)
                evidence_kind = _journey_state_action_evidence(
                    session.journey.stage,
                    action.action,
                )
                if evidence_kind is not None:
                    self._journey.apply_evidence(
                        turn.workflow_id,
                        evidence=JourneyEvidenceV2(
                            evidence_id=f"proposal-action:{action.action_id}",
                            evidence_kind=evidence_kind,
                            source_id=turn_id,
                            occurrence_id=(
                                session.journey.active_action.occurrence_id
                                if session.journey.active_action is not None
                                else None
                            ),
                        ),
                        expected_session_revision=session.revision,
                        idempotency_key=f"proposal-action:{action.action_id}",
                    )
            return self._conversations.get_turn(turn_id)
        if action.action == "revise_options":
            self._revise_capability_proposal(turn, proposal, action)
            return self._conversations.get_turn(turn_id)
        raise V2PersistenceError(
            "proposal_action_invalid",
            "This Proposal action is not implemented yet.",
            stage="agent_conversation_service",
        )

    def _dispatch_next_action_after_selection(self, turn: ChatTurnV2) -> None:
        session = self._conversations.get_guidance_session(turn.workflow_id)
        if session.status != "active":
            return
        self._next_action_dispatch.dispatch(
            turn,
            session_id=session.session_id,
            expected_session_revision=session.revision,
            objective=session.goal.summary,
        )

    def _process_command_action(self, turn_id: str, turn: ChatTurnV2) -> ChatTurnV2:
        receipt = self._command_service.act(
            plan_id=str(turn.request["plan_id"]),
            action=cast(
                Literal["confirm", "reject"],
                str(turn.request["action"]),
            ),
            expected_revision=int(turn.request["expected_revision"]),
            idempotency_key=turn_id,
        )
        # A completed turn is immutable, but the action receipt follows deferred admission.
        message = (
            "Run requested. See the action receipt for its current status."
            if receipt.error_code == "execution_cancelling"
            else receipt.summary
        )
        return self._complete_turn(turn_id, turn.workflow_id, message)

    def _process_guided_action(self, turn_id: str, turn: ChatTurnV2) -> ChatTurnV2:
        action_id = str(turn.request.get("action_id") or "")
        receipt = self._conversations.apply_guidance_session_action(
            action_id,
            source_turn_id=turn_id,
            continuation=None,
        )
        return self._complete_turn(turn_id, turn.workflow_id, receipt.summary)

    def _complete_turn(
        self,
        turn_id: str,
        workflow_id: str,
        assistant_message: str | None,
        *,
        assistant_metadata: Mapping[str, object] | None = None,
    ) -> ChatTurnV2:
        session = self._conversations.get_guidance_session_or_none(workflow_id)
        return self._conversations.complete_turn(
            turn_id,
            assistant_message=assistant_message,
            assistant_metadata=assistant_metadata,
            guided_actions=self._session_actions.project(
                session,
                creating_turn_id=turn_id,
            ),
        )

    def _answer_workflow_conversation(
        self,
        turn: ChatTurnV2,
        intent: TurnIntentDecisionV2,
        *,
        workflow_context: WorkflowStateCapsuleV1,
    ) -> WorkflowConversationReply:
        ordinary_intent = intent.ordinary_intent
        if ordinary_intent is None:
            raise V2PersistenceError(
                "turn_intent_contract_invalid",
                "Ordinary conversation requires one validated intent subtype.",
                stage="workflow_conversation",
            )
        route = ordinary_intent.root
        if workflow_context.response_locale != intent.response_locale:
            workflow_context = self._workflow_context.project(
                turn.workflow_id,
                conversation_id=turn.conversation_id,
                response_locale=intent.response_locale,
            )
        context, state_reference = self._conversation_answer_context(
            turn,
            response_locale=intent.response_locale,
            workflow_context=workflow_context,
        )
        if isinstance(route, WorkflowStatusOrdinaryIntentV1):
            current_context = self._workflow_context.project(
                turn.workflow_id,
                conversation_id=turn.conversation_id,
                response_locale=intent.response_locale,
            )
            if current_context.projection_digest != workflow_context.projection_digest:
                context, state_reference = self._conversation_answer_context(
                    turn,
                    response_locale=intent.response_locale,
                    workflow_context=current_context,
                )
            workflow_context = current_context
            context = context.model_copy(
                update={
                    "workflow_summary": context.workflow_summary
                    + " Node readiness and Editing setup do not certify review or export. "
                    "This snapshot does not include an export receipt."
                }
            )
        document_excerpt = None
        supporting_document_excerpts = ()
        consultation = None
        if isinstance(route, StyleSkillConsultationOrdinaryIntentV1):
            consultation = StyleSkillConsultationResolver(
                self._video_skills, self._conversations
            ).resolve(
                turn.workflow_id,
                route.query,
            )
            context = WorkflowConversationAgentContext.model_validate(
                context.model_dump()
                | {
                    "response_locale": intent.response_locale,
                    "style_skill_consultation": consultation,
                }
            )
        if isinstance(route, DocumentExplanationOrdinaryIntentV1):
            current_context = self._workflow_context.project(
                turn.workflow_id,
                conversation_id=turn.conversation_id,
                response_locale=intent.response_locale,
            )
            if current_context.projection_digest != workflow_context.projection_digest:
                workflow_context = current_context
            if route.requested_document_kinds:
                excerpts = self._conversation_documents.resolve_overviews(
                    workflow_context, route.to_legacy_query()
                )
                document_excerpt = excerpts[0] if excerpts else None
                supporting_document_excerpts = excerpts[1:]
            else:
                document_excerpt = self._conversation_documents.resolve(
                    workflow_context,
                    route.to_legacy_query(),
                )
            context, state_reference = self._conversation_answer_context(
                turn,
                response_locale=intent.response_locale,
                workflow_context=workflow_context,
                document_excerpt=document_excerpt,
            )
        if not isinstance(
            route,
            (
                FreeformReplyOrdinaryIntentV1,
                AgentIdentityOrdinaryIntentV1,
                AgentCapabilitiesOrdinaryIntentV1,
                WorkflowStatusOrdinaryIntentV1,
                DocumentExplanationOrdinaryIntentV1,
                StyleSkillConsultationOrdinaryIntentV1,
            ),
        ):
            raise V2PersistenceError(
                "turn_intent_contract_invalid",
                "Ordinary conversation intent subtype is not supported.",
                stage="workflow_conversation",
            )
        conversation_focus = (
            isinstance(route, FreeformReplyOrdinaryIntentV1)
            and route.context_focus == "conversation"
        )
        if (
            isinstance(route, (FreeformReplyOrdinaryIntentV1, DocumentExplanationOrdinaryIntentV1))
            and not conversation_focus
        ):
            content_explanation = isinstance(route, DocumentExplanationOrdinaryIntentV1)
            # A recap can arrive on the freeform route. Read project authority here,
            # rather than treating the classifier's draft prose as project evidence.
            if isinstance(route, FreeformReplyOrdinaryIntentV1):
                reference = next(
                    (
                        item
                        for item in workflow_context.documents
                        if item.document_kind == "storyboard_production_plan"
                    ),
                    None,
                )
                if reference is not None:
                    document_excerpt = self._conversation_documents.resolve(
                        workflow_context,
                        ConversationQueryV1(
                            query_kind="document_explanation",
                            document_kind="storyboard_production_plan",
                        ),
                    )
            context = WorkflowConversationAgentContext.model_validate(
                context.model_dump()
                | {
                    "conversation_summary": ConversationProjectSummaryBuilder(
                        self._workflows,
                        self._conversations,
                    ).build(turn.workflow_id, include_execution_state=not content_explanation),
                    "document_excerpt": document_excerpt,
                    "supporting_document_excerpts": supporting_document_excerpts,
                }
            )
            if content_explanation:
                # Keep runtime authority in state_reference for validation, not in
                # the prose context for a question about the creative content.
                context = context.model_copy(
                    update={
                        "workflow_summary": "",
                        "workflow_context": None,
                        "journey_stage": None,
                        "journey_status": None,
                        "awaiting_action": None,
                        "next_action": None,
                    }
                )
        if conversation_focus or isinstance(
            route, (AgentIdentityOrdinaryIntentV1, AgentCapabilitiesOrdinaryIntentV1)
        ):
            context = context.model_copy(
                update={
                    "workflow_summary": "",
                    "workflow_context": None,
                    "journey_stage": None,
                    "journey_status": None,
                    "awaiting_action": None,
                    "next_action": None,
                }
            )
        context = WorkflowConversationAgentContext.model_validate(
            context.model_dump()
            | {
                "agent_identity_and_capabilities": "\n".join(
                    self._product_information_reply.render(kind, response_locale="en-US")
                    for kind in ("agent_identity", "agent_capabilities")
                ),
                "recent_messages": tuple(
                    InteractionMessageSummary.model_validate(item)
                    for item in self._conversations.consultation_messages(
                        turn.turn_id,
                        include_progress=not isinstance(route, DocumentExplanationOrdinaryIntentV1),
                    )
                ),
            }
        )
        reply = self._gateway.answer_workflow_conversation(
            context,
            turn_id=turn.turn_id,
        )
        if consultation is not None:
            allowed_ids = {entry.skill_id for entry in consultation.entries}
            if (
                not set(reply.referenced_skill_ids).issubset(allowed_ids)
                or reply.answer_kind not in {"general", "clarification"}
                or reply.style_skill_audit is not None
            ):
                raise V2PersistenceError(
                    "agent_structured_output_invalid",
                    "Style Skill answer must reference only supplied public facts and preserve its consultation route.",
                    stage="workflow_conversation",
                )
            return reply.model_copy(
                update={
                    "state_reference": state_reference,
                    "style_skill_audit": StyleSkillConsultationAuditV1(
                        source_turn_id=turn.turn_id,
                        scope=consultation.query.scope,
                        catalog_version=consultation.catalog_version,
                        selected_skill_id=consultation.selected_skill_id,
                        selected_skill_version=consultation.selected_skill_version,
                        focused_skill_ids=consultation.query.skill_ids,
                        omitted_entry_count=consultation.omitted_entry_count,
                    ),
                }
            )
        if document_excerpt is not None and reply.answer_kind != "progress":
            current_context = self._workflow_context.project(
                turn.workflow_id,
                conversation_id=turn.conversation_id,
                response_locale=intent.response_locale,
            )
            if current_context.projection_digest != workflow_context.projection_digest:
                raise V2PersistenceError(
                    "agent_workflow_context_stale",
                    "Workflow context changed while the document explanation was prepared.",
                    stage="workflow_conversation",
                )
        if reply.answer_kind != "progress":
            return reply.model_copy(update={"state_reference": state_reference})
        current_context = self._workflow_context.project(
            turn.workflow_id,
            conversation_id=turn.conversation_id,
            response_locale=intent.response_locale,
        )
        _, current_reference = self._conversation_answer_context(
            turn,
            response_locale=intent.response_locale,
            workflow_context=current_context,
        )
        if (
            current_context.projection_digest != workflow_context.projection_digest
            or current_reference != state_reference
        ):
            return WorkflowConversationReply(
                message=WorkflowStatusReplyRenderer().render(current_context),
                answer_kind="progress",
                state_reference=current_reference,
            )
        return reply.model_copy(update={"state_reference": state_reference})

    def _conversation_answer_context(
        self,
        turn: ChatTurnV2,
        *,
        response_locale: str,
        workflow_context: WorkflowStateCapsuleV1,
        document_excerpt: AgentDocumentContextExcerptV2 | None = None,
    ) -> tuple[WorkflowConversationAgentContext, WorkflowConversationAnswerContextV1 | None]:
        workflow = self._workflows.get_workflow(turn.workflow_id)
        session = self._conversations.get_guidance_session_or_none(turn.workflow_id)
        references = validate_media_references(
            workflow, turn.request, resolve_asset_version=self._resolve_asset_version
        )
        summaries = media_reference_summaries(workflow, references)
        if session is None:
            return (
                WorkflowConversationAgentContext(
                    context_kind="workflow_conversation",
                    user_input=str(turn.request.get("text") or ""),
                    workflow_id=turn.workflow_id,
                    conversation_id=turn.conversation_id,
                    workflow_revision=workflow.revision,
                    workflow_summary=_workflow_conversation_summary(workflow),
                    explicit_media_summaries=summaries,
                    response_locale=response_locale,
                    workflow_context=workflow_context,
                    document_excerpt=document_excerpt,
                ),
                None,
            )
        policy = self._capability_policy.evaluate(
            assemble_capability_policy_context(
                workflow=workflow,
                session=session,
                open_proposal_capabilities=tuple(
                    proposal.capability_id
                    for proposal in self._conversations.list_open_proposals(turn.workflow_id)
                ),
                active_materialization_capabilities=tuple(
                    dict.fromkeys(
                        (
                            *self._continuation_outbox.list_nonterminal_capability_ids(
                                turn.workflow_id
                            ),
                            *self._conversations.list_active_materialization_capability_ids(
                                turn.workflow_id
                            ),
                        )
                    )
                ),
            )
        )

        def action_context(objective: str) -> NextActionContextV1:
            return NextActionContextV1(
                workflow_id=turn.workflow_id,
                conversation_id=turn.conversation_id,
                session_revision=session.revision,
                objective=objective,
                policy=policy,
                response_locale=session.response_locale,
            )

        awaiting_action = (
            action_context(
                f"Await {session.awaiting.kind} through {session.awaiting.resume_policy}."
            )
            if awaiting_blocks_authoring(
                session.awaiting,
                stage=session.journey.stage,
                stage_revision=session.journey.stage_revision,
            )
            else None
        )
        next_action = (
            action_context(
                f"Perform the current journey action {session.journey.active_action.action_kind}."
            )
            if session.journey.active_action is not None
            else None
        )
        state_reference = WorkflowConversationAnswerContextV1(
            workflow_id=turn.workflow_id,
            workflow_revision=workflow.revision,
            response_locale=session.response_locale,
            journey_stage=session.journey.stage,
            journey_status=session.journey.stage_status,
            awaiting_action=awaiting_action,
            next_action=next_action,
            source_revision=session.revision,
        )
        return (
            WorkflowConversationAgentContext(
                context_kind="workflow_conversation",
                user_input=str(turn.request.get("text") or ""),
                workflow_id=turn.workflow_id,
                conversation_id=turn.conversation_id,
                workflow_revision=workflow.revision,
                workflow_summary=_workflow_conversation_summary(workflow),
                explicit_media_summaries=summaries,
                response_locale=session.response_locale,
                journey_stage=session.journey.stage,
                journey_status=session.journey.stage_status,
                awaiting_action=awaiting_action,
                next_action=next_action,
                source_revision=session.revision,
                workflow_context=workflow_context,
                document_excerpt=document_excerpt,
            ),
            state_reference,
        )

    def get_turn(self, turn_id: str) -> ChatTurnV2:
        return self._conversations.get_turn(turn_id)

    def recover_pending_turns(
        self, *, on_processed: Callable[[ChatTurnV2], None] | None = None
    ) -> None:
        workflows = set()
        for turn_id in self._conversations.list_recoverable_turn_ids():
            try:
                turn = self.get_turn(turn_id)
                if turn.turn_kind == "message":
                    workflows.add(turn.workflow_id)
                    if turn.status == "queued":
                        continue
                self.process_turn(turn_id, recovering=True, on_processed=on_processed)
            except Exception:
                logger.exception("Agent Canvas turn recovery failed.", extra={"turn_id": turn_id})
        for workflow_id in workflows:
            try:
                self.drain_messages(workflow_id, on_processed=on_processed)
            except Exception:
                logger.exception("Agent Canvas message recovery failed workflow_id=%s", workflow_id)

    def reconcile_terminal_expert_activities(self) -> None:
        for activity, turn in self._conversations.list_working_activities_with_terminal_turns():
            error_code = (
                turn.error_code
                if turn.status == "failed" and turn.error_code
                else "expert_activity_terminal_reconciled"
            )
            error_message = (
                turn.error_message
                if turn.status == "failed" and turn.error_message
                else "Expert activity was reconciled after its owning turn terminated."
            )
            try:
                self._conversations.transition_expert_activity(
                    activity.activity_id,
                    status="failed",
                    error_code=error_code,
                    error_message=error_message,
                    event_details={"reconciled_from_turn_status": turn.status},
                )
            except V2PersistenceError as error:
                if error.code != "expert_activity_terminal":
                    raise

    def get_timeline(
        self,
        workflow_id: str,
        *,
        after_seq: int = 0,
        limit: int = 100,
    ) -> ChatTimelineListResponseV2:
        self._workflows.get_workflow(workflow_id)
        raw = self._conversations.list_timeline(
            workflow_id,
            after_seq=after_seq,
            limit=limit,
        )
        items = annotate_media_availability(raw.items, self._history_version_lookup)
        return raw.model_copy(
            update={
                "items": items,
                "presentation_items": AgentCanvasTimelinePresentation().project(items),
            }
        )

    def get_proposal(self, workflow_id: str, proposal_id: str):
        self._workflows.get_workflow(workflow_id)
        proposal = self._conversations.get_private_proposal(proposal_id)
        if proposal.workflow_id != workflow_id:
            raise V2PersistenceError(
                "proposal_not_found",
                "Concept proposal was not found.",
                stage="agent_conversation_service",
            )
        session = self._conversations.get_guidance_session(workflow_id)
        return AgentCanvasPublicConceptProjector().project_proposal(
            proposal,
            response_locale=session.response_locale,
            require_submit=(session.journey.journey_policy_id == "proposal_submit_auto_result_v1"),
        )

    def _revise_capability_proposal(
        self,
        turn: ChatTurnV2,
        proposal,
        action: ProposalActionRequestV2,
    ) -> str:
        assert action.instruction is not None
        workflow = self._workflows.get_workflow(proposal.workflow_id)
        validate_media_references(
            workflow, turn.request, resolve_asset_version=self._resolve_asset_version
        )
        source_options = tuple(proposal.options)
        operation_definition = VideoAgentOperationRegistry().for_capability(
            proposal.capability_id,
            revision=True,
        )
        candidate_count = 3
        public_direction = "\n".join(
            f"{option.title}: {option.public_summary}" for option in source_options
        )
        objective = (
            f"Revise this capability direction according to the user instruction. "
            f"Instruction: {action.instruction}\nCurrent direction:\n{public_direction}"
        )
        requirements = self._requirements.get_current_revision(proposal.workflow_id)
        session = self._conversations.get_guidance_session(proposal.workflow_id)
        character_target = None
        if proposal.capability_id == "character_design":
            character_target = self._conversations.get_proposal_character_target(
                proposal.proposal_id
            )
            if character_target is None:
                raise V2PersistenceError(
                    "character_proposal_scope_invalid",
                    "Character Proposal revision requires an occurrence target.",
                    stage="agent_conversation_service",
                )
            current_target = resolve_character_proposal_target(
                action=session.journey.active_action,
                requirement_revision=requirements,
            )
            if current_target != character_target:
                raise V2PersistenceError(
                    "character_proposal_scope_invalid",
                    "Character Proposal revision target is stale or mismatched.",
                    stage="agent_conversation_service",
                    details={
                        "proposal_target_digest": character_target.target_digest,
                        "current_target_digest": current_target.target_digest,
                    },
                )
            if (
                proposal.occurrence_id != character_target.occurrence_id
                or proposal.occurrence_index != character_target.occurrence_index
                or proposal.occurrence_count != character_target.occurrence_count
                or proposal.character_phase != character_target.character_phase
            ):
                raise V2PersistenceError(
                    "character_proposal_scope_invalid",
                    "Character Proposal public scope differs from its persisted target.",
                    stage="agent_conversation_service",
                )
        brand_document = (
            BrandProductionHandoffService(self._workflows.database).production_context(
                proposal.workflow_id
            )
            if proposal.capability_id == "world_setting"
            else None
        )
        method_facts = (
            creative_method_catalog_facts(self._workflows.database)
            if proposal.capability_id == "world_setting" and brand_document is None
            else {}
        )
        snapshot_payload = {
            **method_facts,
            "workflow_id": proposal.workflow_id,
            "proposal_id": proposal.proposal_id,
            "proposal_revision": proposal.proposal_revision,
            "capability_id": proposal.capability_id,
            "instruction": action.instruction,
            "source_option_ids": [option.option_id for option in source_options],
            "replace_source_options": action.replace_options,
            "character_target": (
                character_target.model_dump(mode="json") if character_target is not None else None
            ),
        }
        snapshot_digest = hashlib.sha256(
            json.dumps(snapshot_payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ).hexdigest()
        reference_plan = CapabilityReferencePlanV1(
            capability_id=proposal.capability_id,
            references=tuple(
                PlannedCapabilityReferenceV1(
                    source_kind=reference.source_kind,
                    source_id=reference.source_id,
                    input_role=reference.input_role,
                    required=reference.required,
                    semantic_reference_role=reference.semantic_reference_role,
                    priority=reference.display_order,
                    display_name=reference.display_name,
                    media_type=reference.media_type,
                )
                for reference in proposal.proposed_references
            ),
            digest=snapshot_digest,
        )
        projection = AgentCanvasRequirementProjectionService().project(
            requirements,
            workflow=workflow,
            capability_id=proposal.capability_id,
            goal_summary=objective,
            reference_plan=reference_plan,
        )
        capability_context = (
            {
                "brand_decisions": project_brand_production_context(
                    brand_document, role=proposal.capability_id
                ).model_dump(mode="json")
            }
            if brand_document is not None
            else {}
        )
        style_projection = {}
        if proposal.capability_id == "prop_design":
            snapshot = build_capability_context_snapshot(
                workflow=workflow,
                session=session,
                conversations=self._conversations,
                capability_id="prop_design",
                objective=objective,
                reference_plan=reference_plan,
                requirement_revision=requirements,
            )
            projection = snapshot.requirement_projection
            capability_context = snapshot.capability_context
            style_projection = snapshot.style_projection
            snapshot_payload["authoring_context_digest"] = snapshot.digest
            snapshot_digest = hashlib.sha256(
                json.dumps(snapshot_payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
            ).hexdigest()
        invocation = CapabilityInvocationContextV2(
            creative_method_catalog=method_facts.get("creative_method_catalog"),
            capability_context=capability_context,
            style_projection=style_projection,
            context_kind="capability_operation",
            workflow_id=proposal.workflow_id,
            conversation_id=turn.conversation_id,
            capability_id=proposal.capability_id,
            candidate_count=candidate_count,
            objective=objective,
            context_snapshot_id=f"snapshot_{snapshot_digest[:32]}",
            context_snapshot_digest=snapshot_digest,
            requirement_projection=projection,
            approved_reference_ids=tuple(
                reference.source_id for reference in proposal.proposed_references
            ),
            response_locale=session.response_locale,
            character_target=character_target,
        )
        request_identity = f"proposal-revision:{snapshot_digest}"
        activity = self._conversations.start_expert_activity(
            turn.turn_id,
            capability_id=proposal.capability_id,
            operation=operation_definition.operation,
            display_name=CAPABILITY_DISPLAY_NAMES[proposal.capability_id],
        )
        contract = CAPABILITY_RESULT_CONTRACTS[proposal.capability_id]
        try:
            raw = self._gateway.run_capability(
                request_identity=request_identity,
                capability_id=proposal.capability_id,
                operation=operation_definition.operation,
                result_contract_name=operation_definition.result_contract_name,
                candidate_count=candidate_count,
                context=invocation.model_dump(mode="json"),
                repair_error=None,
            )
            try:
                result = _validate_capability_revision_result(contract, raw, invocation)
            except (ValidationError, ValueError):
                repaired = self._gateway.run_capability(
                    request_identity=request_identity,
                    capability_id=proposal.capability_id,
                    operation=operation_definition.operation,
                    result_contract_name=operation_definition.result_contract_name,
                    candidate_count=candidate_count,
                    context=invocation.model_dump(mode="json"),
                    repair_error="capability_contract_invalid",
                )
                result = _validate_capability_revision_result(contract, repaired, invocation)
        except PiAgentRuntimeError as error:
            self._conversations.transition_expert_activity(
                activity.activity_id,
                status="failed",
                error_code=error.code,
                error_message=error.message,
            )
            raise
        except (ValidationError, TypeError, ValueError) as error:
            self._conversations.transition_expert_activity(
                activity.activity_id,
                status="failed",
                error_code="capability_contract_invalid",
                error_message="Capability revision result is invalid.",
            )
            raise V2PersistenceError(
                "capability_contract_invalid",
                "Capability revision result is invalid.",
                stage="agent_conversation_service",
            ) from error
        envelope = CapabilityCommandEnvelopeV2(
            envelope_id=f"envelope_{snapshot_digest[:32]}",
            workflow_id=proposal.workflow_id,
            conversation_id=turn.conversation_id,
            source_turn_id=turn.turn_id,
            capability_turn_id=turn.turn_id,
            source_proposal_id=proposal.proposal_id,
            replace_source_options=action.replace_options,
            capability_context={**method_facts, **capability_context},
            style_projection=style_projection,
            session_id=session.session_id,
            expected_session_revision=action.expected_session_revision,
            capability_id=proposal.capability_id,
            objective=objective,
            context_snapshot_id=invocation.context_snapshot_id,
            context_snapshot_digest=invocation.context_snapshot_digest,
            requirement_revision_id=projection.ledger_revision_id,
            requirement_revision_no=projection.ledger_revision_no,
            requirement_digest=projection.ledger_digest,
            requirement_projection_digest=requirement_projection_digest(projection),
            requirement_projection=projection,
            result_contract_name=operation_definition.result_contract_name,
            candidate_count=3,
            reference_allowlist=reference_plan.approved_reference_ids,
            reference_plan=reference_plan,
            agent_request_identity=request_identity,
            created_at=datetime.now(timezone.utc),
            response_locale=session.response_locale,
            character_target=character_target,
        )
        return AgentCanvasCapabilityProposalRepository(
            self._workflows.database,
            EventRepository(self._workflows.database),
        ).publish(envelope, result)


def _validate_capability_revision_result(
    contract: type[BaseModel],
    raw: Mapping[str, object] | BaseModel,
    context: CapabilityInvocationContextV2,
) -> BaseModel:
    result = contract.model_validate(raw)
    violations = creative_method_option_violations(
        context.model_dump(mode="json"), result.model_dump(mode="json", exclude_unset=True)
    )
    if violations:
        raise ValueError(violations[0].message)
    return result


def _treatment_review_gate_message(document: BrandTreatmentDocumentV1, response_locale: str) -> str:
    if not document.complete:
        if response_locale.lower().startswith("zh"):
            return (
                "八项创意方案已全部选择，但最终方案仍缺少必填内容。请点击输入框上方的"
                "“打开最终审阅”，查看缺失项并补齐后再确认。已选方案会保留；"
                "发送“继续”不会自动补写或锁定方案。"
            )
        return (
            "All eight Treatment choices are saved, but the document is missing required content. "
            'Open "Review treatment" above the message box to inspect and complete the missing '
            "sections before confirming. Your choices are preserved; a continuation message does "
            "not fill in or lock the Treatment."
        )
    if document.review is None:
        if response_locale.lower().startswith("zh"):
            return (
                "八项创意方案已全部选择，但最终评估结果尚不可用。请点击输入框上方的"
                "“打开最终审阅”，查看已保存的方案及评估状态。无需重复回答声音问题；"
                "发送“继续”不会自动重试评估或锁定方案。"
            )
        return (
            "All eight Treatment choices are saved, but the final assessment is not available. "
            'Open "Review treatment" above the message box to inspect the saved document and '
            "assessment status. You do not need to answer the sound question again. A continuation "
            "message does not retry the assessment or lock the Treatment."
        )
    if response_locale.lower().startswith("zh"):
        return (
            "八项创意方案已全部选择，最终审阅已完成。请点击输入框上方的“打开最终审阅”，"
            "查看完整方案和执行限制，再点击“确认并锁定创意方案”。锁定后才会进入节点创作；"
            "发送“继续”不会代替你确认或重新生成方案。"
        )
    return (
        'All eight Treatment choices and the final assessment are complete. Open "Review treatment" '
        "above the message box, review the full document and execution limitations, then explicitly "
        "confirm and lock the Treatment to begin node authoring. A continuation message does not "
        "confirm or regenerate the Treatment."
    )


def _guidance_state_action_continuation(
    turn: ChatTurnV2,
    *,
    action_id: str,
) -> ContinuationCommitV2:
    digest = hashlib.sha256(
        f"guidance-state-next-action:{turn.turn_id}:{action_id}".encode("utf-8")
    ).hexdigest()
    return ContinuationCommitV2(
        continuation_id=f"continuation_{digest[:24]}",
        continuation_turn_id=f"turn_{digest[24:56]}",
        source_turn_id=turn.turn_id,
        source_action_id=action_id,
        idempotency_key=f"guidance-state-next-action:{turn.turn_id}",
    )


def _agent_operation_failure(
    error: PiAgentRuntimeError,
    turn: ChatTurnV2,
) -> AgentOperationFailureV2:
    audit = error.details.get("audit")
    safe_audit = audit if isinstance(audit, dict) else error.details
    attempt_stage = str(safe_audit.get("attempt_stage") or "initial")
    if attempt_stage not in {"initial", "transport_retry", "structured_repair", "fallback"}:
        attempt_stage = "initial"
    elapsed_ms = safe_audit.get("elapsed_ms", error.details.get("elapsed_ms", 0))
    validation_paths = ordered_validation_path_union(
        safe_audit.get("structured_validation_attempts")
    )
    if not validation_paths:
        validation_paths = tuple(
            str(item) for item in safe_audit.get("validation_paths", ()) if str(item)
        )[:32]
    return AgentOperationFailureV2(
        code=error.code,
        message=error.message,
        operation=turn.turn_kind,
        attempt_stage=cast(
            Literal["initial", "transport_retry", "structured_repair", "fallback"],
            attempt_stage,
        ),
        failure_stage="provider",
        elapsed_ms=max(0, int(elapsed_ms)) if isinstance(elapsed_ms, (int, float)) else 0,
        retryable=error.retryable,
        actionable_failure=ActionableFailureV1(
            failure_class=("transient" if error.retryable else "external"),
            retry_scope=("turn" if error.retryable else "none"),
            user_action=("retry" if error.retryable else "none"),
        ),
        validation_paths=validation_paths,
        occurred_at=datetime.now(timezone.utc),
    )


def _node_type_for_proposal(proposal_kind: str) -> str:
    if proposal_kind == "script":
        return "script"
    if proposal_kind == "video":
        return "video"
    if proposal_kind == "bgm":
        return "audio"
    return "image"


def _semantic_role_for_proposal(proposal_kind: str) -> str:
    return {
        "script": "script",
        "product": "product",
        "prop": "prop",
        "character": "character",
        "scene": "scene",
        "storyboard": "storyboard_sequence",
        "video": "storyboard_video",
        "bgm": "bgm",
    }[proposal_kind]


def _structured_content_for_proposal(
    proposal_kind: str,
    description: str,
) -> dict[str, object]:
    style = {
        "style_prompt": SELECTED_SEQUENCE_VISUAL_STYLE,
        "source": "platform_default",
        "negative_style_constraints": [],
    }
    if proposal_kind == "script":
        return {"content": description}
    if proposal_kind in {"product", "prop", "character"}:
        return {
            "subject_identity": description,
            "design_summary": description,
            "style": style,
            "explicit_inclusions": [],
            "negative_constraints": [],
        }
    if proposal_kind == "scene":
        return {
            "scene_identity": description,
            "environment_summary": description,
            "layout": "One coherent advertising environment",
            "lighting": "Consistent commercial lighting",
            "materials": "Consistent materials across every panel",
            "time_of_day": "Day",
            "style": style,
            "panels": [
                {
                    "panel_index": index,
                    "view_or_zone": f"Spatial view {index}",
                    "spatial_description": description,
                    "lighting_material_detail": "Preserve the same lighting and materials.",
                }
                for index in range(1, 10)
            ],
            "explicit_entity_reference_ids": [],
            "exclude_unreferenced_entities": True,
            "no_narrative_progression": True,
        }
    if proposal_kind == "storyboard":
        return {
            "sequence_summary": description,
            "narrative_goal": description,
            "style": style,
            "panels": [
                {
                    "panel_index": index,
                    "beat": f"Beat {index}: {description}",
                    "composition": "Advertising composition",
                    "camera": "Intentional cinematic framing",
                    "subject_action": description,
                    "continuity_from_previous": (
                        "Opening frame" if index == 1 else "Continue from the previous panel"
                    ),
                }
                for index in range(1, 10)
            ],
            "no_generated_text": True,
        }
    if proposal_kind == "video":
        return {
            "segment_summary": description,
            "duration_seconds": 8,
            "storyboard_content": description,
            "dialogue": "",
            "voice_style": "",
            "environment_sound": "",
            "action_effects": "",
            "negative_constraints": "",
            "background_music": False,
        }
    if proposal_kind == "bgm":
        return {
            "music_summary": description,
            "duration_seconds": 30,
            "pace": "Medium",
            "energy_curve": "Build and resolve",
            "instrumentation": "Instrumental ensemble",
            "mood": "Confident",
            "instrumental_only": True,
            "no_vocals": True,
        }
    raise ValueError(f"Unsupported proposal kind: {proposal_kind}")
