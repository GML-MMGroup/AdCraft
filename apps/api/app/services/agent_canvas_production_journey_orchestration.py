"""Repository-backed orchestration for deterministic production journeys."""

from __future__ import annotations

from typing import Literal

from app.persistence.agent_canvas_conversation_repository import (
    AgentCanvasConversationRepository,
)
from app.persistence.agent_canvas_guided_interaction_repository import (
    AgentCanvasGuidedInteractionRepository,
)
from app.persistence.agent_canvas_continuation_repository import (
    AgentCanvasContinuationOutboxRepository,
)
from app.persistence.agent_canvas_requirement_repository import (
    AgentCanvasRequirementRepository,
)
from app.schemas.agent_canvas_creative_session import GuidedSessionStateV2
from app.schemas.agent_canvas_production_journey import (
    GuidedProductionJourneyV2,
    JourneyActionProjectionV2,
    JourneyEvidenceV2,
    JourneyPolicyContextV2,
    JourneyPolicyResultV2,
)
from app.schemas.agent_canvas_conversation import ChatTurnV2
from app.persistence.errors import V2PersistenceError
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.services.agent_canvas_guided_bgm import bgm_questionnaire
from app.services.model_selection import ModelSelectionService
from app.services.agent_canvas_guidance_awaiting import GuidanceAwaitingService
from app.schemas.agent_canvas_guided_interactions import (
    GuidedQuestionnaireV1,
    awaiting_blocks_authoring,
)
from app.schemas.agent_canvas_requirements import RequirementLedgerRevisionV1
from app.services.agent_canvas_guided_duration import GuidedDurationAuthorityPolicy
from app.services.agent_canvas_guided_character import GuidedCharacterAuthorityPolicy
from app.services.agent_canvas_production_journey import (
    GuidedProductionJourneyPolicyService,
    reconcile_character_occurrences,
)
from app.services.agent_canvas_requirements import (
    character_occurrence_authority_for_authoring,
)


def _character_checkpoint_matches_source(checkpoint_id: str, source_turn_id: str) -> bool:
    """Match the persisted Character checkpoint to its exact source Turn."""

    parts = checkpoint_id.split(":")
    return len(parts) >= 2 and parts[0] == "character-count" and parts[-1] == source_turn_id


class GuidedProductionJourneyService:
    """Persist one evidence transition and project the next deterministic action."""

    def __init__(
        self,
        conversations: AgentCanvasConversationRepository,
        policy: GuidedProductionJourneyPolicyService | None = None,
        awaiting: GuidanceAwaitingService | None = None,
        model_selection: ModelSelectionService | None = None,
    ) -> None:
        self._conversations = conversations
        self._policy = policy or GuidedProductionJourneyPolicyService()
        self._awaiting = awaiting
        self._model_selection = model_selection
        self._executors = AgentCanvasExecutorRepository(
            conversations.database, conversations.events
        )
        self._requirements = AgentCanvasRequirementRepository(conversations.database)
        self._continuations = AgentCanvasContinuationOutboxRepository(
            conversations.database,
            conversations.events,
        )
        self._duration_authority = GuidedDurationAuthorityPolicy()
        self._character_authority = GuidedCharacterAuthorityPolicy()

    def ensure_character_decision_authority(
        self,
        workflow_id: str,
        *,
        source_turn_id: str,
        expected_session_revision: int,
        idempotency_key: str,
    ) -> ChatTurnV2 | None:
        """Publish the typed Character wait before a mutating caller waits."""

        del idempotency_key
        session = self._conversations.get_guidance_session(workflow_id)
        if session.journey.stage != "character":
            return None
        if (
            session.journey.active_action is not None
            or session.journey.suspended_action is not None
        ):
            return None
        requirements = self._requirements.get_current(workflow_id)
        questionnaire = self._character_authority.questionnaire(
            requirements,
            response_locale=session.response_locale,
        )
        if questionnaire is None:
            return None
        if (
            session.journey.stage_status == "waiting_user"
            and session.interaction is not None
            and session.awaiting is not None
            and session.awaiting.kind == "clarification"
            and session.awaiting.interaction_id == session.interaction.interaction_id
            and _character_checkpoint_matches_source(
                session.interaction.checkpoint_id,
                source_turn_id,
            )
        ):
            existing_turn = self._conversations.get_turn(source_turn_id)
            if existing_turn.status == "completed":
                return existing_turn
        if session.journey.stage_status == "waiting_user" and session.awaiting is not None:
            target = session.journey
        else:
            evidence = JourneyEvidenceV2(
                evidence_id=f"character-count-required:{source_turn_id}",
                evidence_kind="clarification_completed",
                source_id=source_turn_id,
                source_revision=requirements.revision_no,
            )
            target = session.journey.model_copy(
                update={
                    "stage_status": "waiting_user",
                    "stage_revision": session.journey.stage_revision + 1,
                    "transition_evidence": (
                        *session.journey.transition_evidence,
                        evidence.as_transition(
                            stage=session.journey.stage,
                            stage_revision=session.journey.stage_revision,
                        ),
                    ),
                }
            )
        return self._conversations.complete_turn_with_clarification(
            source_turn_id,
            expected_session_revision=expected_session_revision,
            journey=target,
            assistant_message="How many characters should appear in the advertisement?",
            transition_key=(
                f"character-count:{workflow_id}:{session.session_id}:"
                f"{session.journey.stage_revision}:{source_turn_id}"
            ),
            questionnaire=questionnaire,
            checkpoint_id=(
                f"character-count:{workflow_id}:{session.session_id}:"
                f"{session.journey.stage_revision}:{source_turn_id}"
            ),
            interaction_title="Choose the character count",
            interaction_context=(
                "Confirm the number of characters before Character authoring begins."
            ),
            expected_requirement_revision=requirements.revision_no,
        )

    def next_action(
        self,
        workflow_id: str,
        *,
        clarification_required: bool = False,
    ) -> JourneyPolicyResultV2:
        session = self._conversations.get_guidance_session(workflow_id)
        self._require_stage_duration(workflow_id, session.journey.stage)
        return self._policy.evaluate(
            self._context(session, clarification_required=clarification_required)
        )

    def reserve_next_action(
        self,
        workflow_id: str,
        *,
        action_id: str,
        turn_id: str,
        expected_session_revision: int,
        idempotency_key: str,
    ) -> tuple[GuidedSessionStateV2, JourneyPolicyResultV2]:
        session = self._conversations.get_guidance_session(workflow_id)
        duration_wait = self._ensure_stage_duration(
            session, turn_id=turn_id, expected_session_revision=expected_session_revision
        )
        if duration_wait is not None:
            return duration_wait
        if session.journey.stage == "editing" and session.journey.stage_status == "failed":
            raise V2PersistenceError(
                "guided_editing_not_retryable",
                "Editing preparation is terminally failed and cannot be requeued.",
                stage="guided_production_journey_service",
                details={"retryable": False, "user_action": "none"},
            )
        active_action = session.journey.active_action
        released_failed_action = False
        if (
            active_action is not None
            and active_action.status == "reserved"
            and active_action.turn_id is not None
        ):
            prior_turn = None
            try:
                prior_turn = self._conversations.get_turn(active_action.turn_id)
            except V2PersistenceError as error:
                # A reserved editing action can predate its typed source turn
                # (for example after a process crash).  In that case the
                # action is still replayable; only a persisted failed source
                # turn should release it.
                if error.code != "chat_turn_not_found":
                    raise
            continuation = self._continuations.get_for_source_turn(active_action.turn_id)
            capability_failed = continuation is not None and continuation.status == "failed"
            if (prior_turn is not None and prior_turn.status == "failed") or capability_failed:
                session = self._conversations.replace_guidance_journey(
                    session.session_id,
                    journey=session.journey.model_copy(
                        update={
                            # A failed capability has already passed the
                            # Product source checkpoint.  Keep the stage
                            # working so a subsequent continuation retries the
                            # capability instead of reopening the closed
                            # source interaction.  A failed source/next-action
                            # turn still returns to ready and may be replayed.
                            "stage_status": "working" if capability_failed else "ready",
                            "active_action": None,
                        }
                    ),
                    expected_session_revision=expected_session_revision,
                    idempotency_key=f"{idempotency_key}:release-failed-action",
                    event_type="journey_action_released",
                    event_payload={
                        "action_id": active_action.action_id,
                        "turn_id": active_action.turn_id,
                        "reason": "source_turn_failed",
                        "continuation_status": continuation.status if continuation else None,
                    },
                )
                expected_session_revision = session.revision
                active_action = None
                released_failed_action = True
        if (
            session.journey.stage == "editing"
            and active_action is not None
            and active_action.action_kind == "prepare_editing"
            and active_action.status == "reserved"
        ):
            return session, JourneyPolicyResultV2(
                action="prepare_editing",
                expected_stage_revision=active_action.stage_revision,
                requires_model_call=False,
            )
        if session.journey.stage == "product" and not released_failed_action:
            entered = self._ensure_product_source_stage_entry(
                session,
                turn_id=turn_id,
                expected_session_revision=expected_session_revision,
                idempotency_key=idempotency_key,
            )
            if entered is not None:
                return entered, JourneyPolicyResultV2(
                    action="wait_for_user",
                    expected_stage_revision=entered.journey.stage_revision,
                    requires_model_call=False,
                )
        context = self._context(session)
        result = self._policy.evaluate(context)
        notice = None
        if result.capability_id == "bgm_direction" and not self._can_generate_music(workflow_id):
            requirements = self._requirements.get_current(workflow_id)
            zh = session.response_locale.lower().startswith("zh")
            if context.bgm_presence == "include" or any(
                item.control == "audio_mode" and item.value in {"bgm_only", "full"}
                for item in requirements.ledger.hard_controls
            ):
                return self._ask_stage_question(
                    session,
                    requirements,
                    turn_id=turn_id,
                    expected_session_revision=expected_session_revision,
                    kind="bgm",
                    message=(
                        "没有可用的默认音频模型。请设置音频模型后重试，或在剪辑时连接自己的音乐，也可以不加配乐继续。"
                        if zh
                        else "No default audio model is available. Set up an audio model and retry, "
                        "connect your own track in Editing, or continue without music."
                    ),
                    questionnaire=bgm_questionnaire(session.response_locale),
                    title="选择配乐来源" if zh else "Choose a music source",
                    description="请选择下一步。" if zh else "Choose how to continue.",
                )
            context = context.model_copy(update={"bgm_presence": "exclude"})
            result = self._policy.evaluate(context)
            notice = (
                turn_id,
                "没有可用的默认音频模型，本次将不加配乐，直接进入剪辑。"
                if zh
                else "No default audio model is available. Continuing to Editing without music.",
            )
        if result.action == "advance_stage":
            evidence_kind = f"{session.journey.stage}_excluded"
            next_journey = self._policy.apply_evidence(
                context,
                JourneyEvidenceV2.model_validate(
                    {
                        "evidence_id": (
                            f"missing_audio:{session.journey.stage_revision}"
                            if notice
                            else f"auto-skip:{session.journey.stage}:{session.journey.stage_revision}"
                        ),
                        "evidence_kind": evidence_kind,
                        "source_id": action_id,
                        "stage": session.journey.stage,
                        "stage_revision": session.journey.stage_revision,
                    }
                ),
            )
            session = self._conversations.replace_guidance_journey(
                session.session_id,
                journey=next_journey,
                expected_session_revision=expected_session_revision,
                idempotency_key=(
                    f"{idempotency_key}:auto-skip:{session.journey.stage}:"
                    f"{session.journey.stage_revision}"
                ),
                event_type="journey_stage_changed",
                notice=notice,
                event_payload={
                    "previous_stage": session.journey.stage,
                    "next_stage": next_journey.stage,
                    "evidence_kind": evidence_kind,
                    "action_owner": "system",
                },
            )
            expected_session_revision = session.revision
            duration_wait = self._ensure_stage_duration(
                session, turn_id=turn_id, expected_session_revision=expected_session_revision
            )
            if duration_wait is not None:
                return duration_wait
            result = self._policy.evaluate(self._context(session))
        entered = self._ensure_asset_source_stage_entry(
            session,
            result=result,
            turn_id=turn_id,
            expected_session_revision=expected_session_revision,
            idempotency_key=idempotency_key,
        )
        if entered is not None:
            return entered, JourneyPolicyResultV2(
                action="wait_for_user",
                expected_stage_revision=entered.journey.stage_revision,
                requires_model_call=False,
            )
        if result.action not in {
            "invoke_capability",
            "invoke_internal_checkpoint",
            "prepare_editing",
        }:
            return session, result
        projection = JourneyActionProjectionV2(
            action_id=action_id,
            action_kind=(
                f"{result.action}:{result.capability_id}"
                if result.capability_id is not None
                else result.action
            ),
            stage=session.journey.stage,
            stage_revision=session.journey.stage_revision,
            status="reserved",
            turn_id=turn_id,
            occurrence_id=result.occurrence_id,
            character_phase=result.character_phase,
        )
        journey = session.journey.model_copy(
            update={
                "active_action": projection,
                "active_occurrence_id": (
                    result.occurrence_id
                    if result.occurrence_id is not None
                    else session.journey.active_occurrence_id
                ),
            }
        )
        updated = self._conversations.replace_guidance_journey(
            session.session_id,
            journey=journey,
            expected_session_revision=expected_session_revision,
            idempotency_key=idempotency_key,
            event_type="journey_stage_started",
            event_payload={
                "action_id": action_id,
                "action_kind": projection.action_kind,
                "occurrence_id": result.occurrence_id,
                "character_phase": result.character_phase,
            },
        )
        return updated, result

    def bgm_uses_codex(self, workflow_id: str) -> bool:
        return self._executors.bgm_uses_codex(workflow_id)

    def _can_generate_music(self, workflow_id: str) -> bool:
        if self._model_selection is None or self.bgm_uses_codex(workflow_id):
            return True
        try:
            self._model_selection.validate_selection(
                node_type="audio", model_selection_mode="default", model_ref=None
            )
        except V2PersistenceError as error:
            if error.code not in {
                "model_default_not_configured",
                "model_unavailable",
                "model_not_found",
            }:
                raise
            return False
        return True

    def _ensure_product_source_stage_entry(
        self,
        session: GuidedSessionStateV2,
        *,
        turn_id: str,
        expected_session_revision: int,
        idempotency_key: str,
    ) -> GuidedSessionStateV2 | None:
        """Open the existing typed Product source wait at first Product entry."""

        if session.journey.stage != "product":
            return None
        # A resolved source branch leaves the Product stage working while its
        # existing continuation reserves Product Designer.  Only the initial
        # ready Product checkpoint may publish the source question; reopening
        # it during a continuation would create a duplicate interaction.
        if session.journey.stage_status != "ready":
            return None
        if awaiting_blocks_authoring(
            session.awaiting,
            stage=session.journey.stage,
            stage_revision=session.journey.stage_revision,
        ) or (session.interaction is not None and session.interaction.kind != "media_review"):
            return None
        interactions = AgentCanvasGuidedInteractionRepository(
            self._conversations.database,
            self._conversations.events,
        )
        if interactions.has_product_source_submission(session.workflow_id, input_kind="main"):
            # The source choice is immutable and has already been applied.
            # Capability recovery must resume Product authoring directly.
            return None
        interactions.open_product_source_with_journey(
            session.workflow_id,
            source_turn_id=turn_id,
            expected_session_revision=expected_session_revision,
            idempotency_key=f"{idempotency_key}:product-source-stage-entry",
            input_kind="main",
        )
        return self._conversations.get_guidance_session(session.workflow_id)

    def _ensure_asset_source_stage_entry(
        self,
        session: GuidedSessionStateV2,
        *,
        result: JourneyPolicyResultV2,
        turn_id: str,
        expected_session_revision: int,
        idempotency_key: str,
    ) -> GuidedSessionStateV2 | None:
        """Ask once per unstarted asset, preserving in-flight legacy authoring."""
        role = session.journey.stage
        if role not in {"character", "scene"} or result.action != "invoke_capability":
            return None
        if role == "character" and result.character_phase != "main":
            return None
        if session.interaction is not None or awaiting_blocks_authoring(
            session.awaiting,
            stage=role,
            stage_revision=session.journey.stage_revision,
        ):
            return None
        interactions = AgentCanvasGuidedInteractionRepository(
            self._conversations.database,
            self._conversations.events,
        )
        occurrence_id = result.occurrence_id if role == "character" else None
        if interactions.has_product_source_submission(
            session.workflow_id,
            input_kind="multiview",
            source_role=role,
            occurrence_id=occurrence_id,
        ) or interactions.has_started_asset_design(
            session.workflow_id, source_role=role, occurrence_id=occurrence_id
        ):
            return None
        source_label = None
        if role == "character":
            authority = character_occurrence_authority_for_authoring(
                self._requirements.get_current(session.workflow_id)
            )
            source_label = next(
                (
                    item.role
                    for item in authority.occurrences
                    if item.occurrence_id == occurrence_id
                ),
                None,
            )
        interactions.open_product_source_with_journey(
            session.workflow_id,
            source_turn_id=turn_id,
            expected_session_revision=expected_session_revision,
            idempotency_key=f"{idempotency_key}:asset-source-stage-entry",
            input_kind="multiview",
            source_role=role,
            occurrence_id=occurrence_id,
            source_label=source_label,
        )
        return self._conversations.get_guidance_session(session.workflow_id)

    def _ensure_stage_duration(
        self,
        session: GuidedSessionStateV2,
        *,
        turn_id: str,
        expected_session_revision: int,
    ) -> tuple[GuidedSessionStateV2, JourneyPolicyResultV2] | None:
        """Recover a historical missing duration before reserving any timed work."""

        requirements = self._requirements.get_current(session.workflow_id)
        try:
            self._duration_authority.require_for_stage(requirements, session.journey.stage)
            return None
        except V2PersistenceError as error:
            if (
                error.code != "production_duration_required"
                or session.journey.active_action is not None
                or session.journey.suspended_action is not None
            ):
                raise
        return self._ask_stage_question(
            session,
            requirements,
            turn_id=turn_id,
            expected_session_revision=expected_session_revision,
            kind="duration",
            message="Choose the total advertisement duration to continue.",
            questionnaire=self._duration_authority.questionnaire(
                requirements, response_locale=session.response_locale
            ),
            title="Choose production duration",
            description="Confirm the screenplay duration to resume this creative step.",
        )

    def _ask_stage_question(
        self,
        session: GuidedSessionStateV2,
        requirements: RequirementLedgerRevisionV1,
        *,
        turn_id: str,
        expected_session_revision: int,
        kind: Literal["duration", "bgm"],
        message: str,
        questionnaire: GuidedQuestionnaireV1 | None,
        title: str,
        description: str,
    ) -> tuple[GuidedSessionStateV2, JourneyPolicyResultV2]:
        if (session.awaiting is None and session.interaction is None) or (
            kind == "bgm"
            and session.awaiting is not None
            and session.awaiting.kind in {"media_review", "manual_node_run"}
        ):
            evidence = JourneyEvidenceV2(
                evidence_id=f"{kind}-required:{turn_id}",
                evidence_kind="clarification_completed",
                source_id=turn_id,
                source_revision=requirements.revision_no,
            )
            journey = session.journey.model_copy(
                update={
                    "stage_status": "waiting_user",
                    "stage_revision": session.journey.stage_revision + 1,
                    "transition_evidence": (
                        *session.journey.transition_evidence,
                        evidence.as_transition(
                            stage=session.journey.stage,
                            stage_revision=session.journey.stage_revision,
                        ),
                    ),
                }
            )
            self._conversations.complete_turn_with_clarification(
                turn_id,
                expected_session_revision=expected_session_revision,
                journey=journey,
                assistant_message=message,
                transition_key=f"stage-{kind}:{turn_id}:requirements:{requirements.revision_id}",
                questionnaire=questionnaire,
                checkpoint_id=f"{kind}:{turn_id}",
                interaction_title=title,
                interaction_context=description,
                expected_requirement_revision=requirements.revision_no,
            )
            session = self._conversations.get_guidance_session(session.workflow_id)
        return session, JourneyPolicyResultV2(
            action="wait_for_user",
            expected_stage_revision=session.journey.stage_revision,
            requires_model_call=False,
        )

    def _require_stage_duration(self, workflow_id: str, stage) -> None:
        self._duration_authority.require_for_stage(
            self._requirements.get_current(workflow_id),
            stage,
        )

    def _context(
        self,
        session: GuidedSessionStateV2,
        *,
        clarification_required: bool = False,
    ) -> JourneyPolicyContextV2:
        revision = self._requirements.get_current(session.workflow_id)
        authority = character_occurrence_authority_for_authoring(revision)
        context = _context(
            session,
            clarification_required=clarification_required,
            included_character_occurrence_ids=(
                tuple(item.occurrence_id for item in authority.occurrences)
                if authority.status != "unresolved"
                else None
            ),
        )
        controls = {item.control: item.value for item in revision.ledger.hard_controls}
        bgm_presence = (
            "exclude"
            if controls.get("audio_mode") == "none"
            else next(
                (
                    item.presence
                    for item in revision.ledger.element_presence
                    if item.element_kind == "audio"
                ),
                "unspecified",
            )
        )
        return context.model_copy(update={"bgm_presence": bgm_presence})

    def sync_character_occurrences(
        self,
        session: GuidedSessionStateV2,
    ) -> GuidedSessionStateV2:
        """Project the latest canonical Ledger roster into the persisted Journey."""

        revision = self._requirements.get_current(session.workflow_id)
        authority = character_occurrence_authority_for_authoring(revision)
        occurrences = authority.occurrences
        journey = reconcile_character_occurrences(session.journey, occurrences)
        if journey == session.journey:
            return session
        return self._conversations.replace_guidance_journey(
            session.session_id,
            journey=journey,
            expected_session_revision=session.revision,
            idempotency_key=f"sync-character-roster:{revision.revision_id}:{session.revision}",
            event_type="journey_character_roster_changed",
            event_payload={
                "requirement_revision_id": revision.revision_id,
                "requirement_revision_no": revision.revision_no,
                "character_occurrence_ids": [item.occurrence_id for item in occurrences],
                "included_character_occurrence_count": sum(
                    item.presence == "include" for item in occurrences
                ),
                "action_owner": "system",
            },
        )

    def require_current_awaiting(self, workflow_id: str) -> None:
        """Require typed waiting authority for the current Journey revision."""

        session = self._conversations.get_guidance_session(workflow_id)
        awaiting = session.awaiting
        if (
            awaiting is None
            or awaiting.stage != session.journey.stage
            or awaiting.stage_revision != session.journey.stage_revision
        ):
            raise V2PersistenceError(
                "guidance_orphaned_stall",
                "Guidance cannot wait without current typed awaiting authority.",
                stage="guided_production_journey_service",
                details={
                    "journey_stage": session.journey.stage,
                    "stage_revision": session.journey.stage_revision,
                },
            )

    def recover_terminal_targeted_action(
        self, session: GuidedSessionStateV2
    ) -> GuidedSessionStateV2:
        """Old refusals and clarification replies can leave a suspension without a receipt."""
        action = session.journey.active_action
        if action is None or action.action_kind != "targeted_authoring":
            return session
        turn = self._conversations.get_turn(action.action_id)
        if (
            turn.workflow_id != session.workflow_id
            or turn.turn_kind != "message"
            or turn.status not in {"failed", "completed"}
        ):
            return session
        receipt_id = self._conversations.targeted_draft_receipt(session.workflow_id, turn.turn_id)
        return self.finish_targeted_action(
            session, turn_id=turn.turn_id, source_id=receipt_id or turn.turn_id
        )

    def finish_targeted_action(
        self, session: GuidedSessionStateV2, *, turn_id: str, source_id: str
    ) -> GuidedSessionStateV2:
        if session.journey.suspended_action is None:
            return session
        active = session.journey.active_action
        if (
            active is None
            or active.action_kind != "targeted_authoring"
            or active.action_id != turn_id
        ):
            raise V2PersistenceError(
                "targeted_authoring_authority_missing",
                "Direct Draft authoring lost its targeted journey authority.",
                stage="guided_production_journey_service",
            )
        return self.apply_evidence(
            session.workflow_id,
            evidence=JourneyEvidenceV2(
                evidence_id=f"targeted-finish:{source_id}",
                evidence_kind="targeted_action_finished",
                source_id=source_id,
                action_id=turn_id,
            ),
            expected_session_revision=session.revision,
            idempotency_key=f"targeted-finish:{turn_id}",
        )

    def apply_evidence(
        self,
        workflow_id: str,
        *,
        evidence: JourneyEvidenceV2,
        expected_session_revision: int,
        idempotency_key: str,
        clarification_required: bool = False,
    ) -> GuidedSessionStateV2:
        session = self._conversations.get_guidance_session(workflow_id)
        next_journey = self.project_evidence(
            session,
            evidence=evidence,
            clarification_required=clarification_required,
        )
        event_type = (
            "journey_stage_failed"
            if next_journey.stage_status == "failed"
            else (
                "journey_stage_changed"
                if next_journey.stage != session.journey.stage
                else "journey_stage_started"
            )
        )
        return self._conversations.replace_guidance_journey(
            session.session_id,
            journey=next_journey,
            expected_session_revision=expected_session_revision,
            idempotency_key=idempotency_key,
            event_type=event_type,
            event_payload={
                "previous_stage": session.journey.stage,
                "next_stage": next_journey.stage,
                "evidence_id": evidence.evidence_id,
                "evidence_kind": evidence.evidence_kind,
                "action_id": evidence.action_id,
                "occurrence_id": evidence.occurrence_id,
                "character_phase": evidence.character_phase,
            },
        )

    def project_evidence(
        self,
        session: GuidedSessionStateV2,
        *,
        evidence: JourneyEvidenceV2,
        clarification_required: bool = False,
    ) -> GuidedProductionJourneyV2:
        """Project deterministic journey evidence without persisting it."""

        if evidence.stage is None or evidence.stage_revision is None:
            evidence = evidence.model_copy(
                update={
                    "stage": session.journey.stage,
                    "stage_revision": session.journey.stage_revision,
                }
            )
        return self._policy.apply_evidence(
            self._context(session, clarification_required=clarification_required),
            evidence,
        )

    def record_storyboard_pipeline_prepared(
        self,
        workflow_id: str,
        *,
        source_id: str,
    ) -> GuidedSessionStateV2 | None:
        """Advance runtime-owned storyboard stages after the complete Draft fan-out."""

        session = self._conversations.get_guidance_session_or_none(workflow_id)
        if session is None:
            return None
        if session.status != "active":
            return session
        if session.awaiting is not None and session.awaiting.kind not in {
            "manual_node_run",
            "media_review",
        }:
            return session
        # Draft topology advances authorship, not the media wait's completion.
        evidence_by_stage = {
            "storyboard_grids": "storyboard_grids_prepared",
            "videos": "videos_prepared",
        }
        while session.journey.stage in evidence_by_stage:
            evidence_kind = evidence_by_stage[session.journey.stage]
            session = self.apply_evidence(
                workflow_id,
                evidence=JourneyEvidenceV2(
                    evidence_id=f"{evidence_kind}:{source_id}",
                    evidence_kind=evidence_kind,
                    source_id=source_id,
                ),
                expected_session_revision=session.revision,
                idempotency_key=f"{evidence_kind}:{source_id}",
            )
        return session


def _context(
    session: GuidedSessionStateV2,
    *,
    clarification_required: bool = False,
    included_character_occurrence_ids: tuple[str, ...] | None = None,
) -> JourneyPolicyContextV2:
    return JourneyPolicyContextV2(
        journey=session.journey,
        clarification_required=clarification_required,
        included_character_occurrence_ids=included_character_occurrence_ids,
    )
