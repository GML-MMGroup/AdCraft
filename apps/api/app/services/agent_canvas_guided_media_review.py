"""Typed media-review orchestration for guided production."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256

from sqlalchemy import Connection

from app.persistence.errors import V2PersistenceError
from app.persistence.agent_canvas_guided_media_resume_repository import (
    queued_guided_media_resume_delivery,
)
from app.schemas.agent_canvas_guided_interactions import (
    GuidanceAwaitingResumeProofV2,
    GuidedInteractionAcceptedV1,
    GuidedInteractionV1,
    GuidedMediaReviewSubmitV1,
    GuidedMediaReviewV1,
    GuidanceAwaitingV2,
)
from app.schemas.agent_canvas_media_review_authority import (
    CanvasPostReadyEffectDispositionV1,
    CanvasExecutionResultLineageV2,
    GuidedMediaReviewPublicationCommandV1,
)
from app.schemas.agent_canvas_guided_authoring_policy import GuidedMediaResultEvidenceV2
from app.schemas.agent_canvas_guided_authoring_policy import (
    GuidedMediaResultPublicationContextV1,
)
from app.schemas.agent_canvas_runtime_authority import CanvasPostReadyEffectV2
from app.schemas.agent_canvas import CanvasNodePatchRequestV2
from app.schemas.agent_canvas_runtime import CanvasRunRequestV2
from app.schemas.agent_working_documents import (
    StoryboardExcludedMediaV3,
    StoryboardPlannedNodeV3,
    StoryboardProductionPlanContentV3,
)
from app.schemas.v2_persistence import V2EventInsert
from app.services.agent_canvas_guided_media_confirmation import (
    GuidedMediaConfirmationService,
)


@dataclass(frozen=True)
class GuidedMediaActionOutcome:
    receipt_id: str
    created_node_ids: tuple[str, ...] = ()
    created_binding_ids: tuple[str, ...] = ()
    automatic_run_command_ids: tuple[str, ...] = ()


MediaAction = Callable[
    [GuidedInteractionV1, GuidedMediaReviewSubmitV1, str, Connection | None],
    GuidedMediaActionOutcome,
]

_STORYBOARD_PLAN_CREATIVE_ROLES = frozenset({"storyboard_sequence", "storyboard_video", "bgm"})


class GuidedMediaResultPublicationContextResolver:
    """Resolve current proposal-authorized publication identity without mutation."""

    def __init__(self, *, conversations, plans) -> None:
        self._conversations = conversations
        self._plans = plans

    def resolve(
        self,
        context,
        source_generation: int,
        operation_id: str,
    ) -> GuidedMediaResultPublicationContextV1 | None:
        session = self._conversations.get_guidance_session_or_none(context.node.workflow_id)
        journey = getattr(session, "journey", None)
        if (
            session is None
            or getattr(journey, "journey_policy_id", None) != "proposal_submit_auto_result_v1"
        ):
            return None
        # Nodes outside the Storyboard plan (manual or design media) publish
        # normally, even before the guided journey has a planning wave.
        creative_role = getattr(context.node, "creative_role", None)
        if creative_role is not None and creative_role not in _STORYBOARD_PLAN_CREATIVE_ROLES:
            return None
        planning_wave_id = getattr(journey, "planning_wave_id", None)
        if not planning_wave_id:
            raise _error(
                "guided_planning_wave_missing",
                "Guided result publication requires a persisted planning wave.",
            )
        plan, record = _find_plan_record(
            self._plans,
            context.node.workflow_id,
            context.node.node_id,
        )
        if plan is None or record is None:
            raise _error(
                "guided_media_result_plan_stale",
                "Guided result publication requires the current owning Plan.",
            )
        return GuidedMediaResultPublicationContextV1(
            planning_wave_id=planning_wave_id,
            plan_document_id=plan.document_id,
            plan_revision=plan.revision,
            operation_id=operation_id,
            source_generation=source_generation,
        )


class GuidedMediaReviewCoordinator:
    """Open user review or apply delegated structural acceptance for Ready media."""

    def __init__(
        self,
        *,
        interactions,
        conversations,
        plans,
        assets,
        confirmations: GuidedMediaConfirmationService,
        result_commits=None,
        receipts=None,
        events=None,
        resume_media_confirmation: Callable[[str], None] | None = None,
        node_resolver: Callable[[str, str], object] | None = None,
        execution_settings: Callable[[str], object] | None = None,
        prompt_ready_activation: Callable[..., object] | None = None,
        media_complete: Callable[[str], object] | None = None,
    ) -> None:
        self._interactions = interactions
        self._conversations = conversations
        self._plans = plans
        self._assets = assets
        self._confirmations = confirmations
        self._result_commits = result_commits
        self._receipts = receipts
        self._events = events
        self._resume_media_confirmation = resume_media_confirmation
        self._node_resolver = node_resolver
        self._execution_settings = execution_settings
        self._prompt_ready_activation = prompt_ready_activation
        self._media_complete = media_complete

    def on_node_ready(self, node) -> tuple[str, ...]:
        return self._on_node_ready(
            node,
            reconcile_current=True,
            require_terminal_wait=True,
        )

    def publish_from_effect(
        self,
        effect: CanvasPostReadyEffectV2,
    ) -> CanvasPostReadyEffectDispositionV1:
        """Publish review authority from one immutable terminal result effect."""

        if self._result_commits is None:
            raise _error(
                "guided_media_result_lineage_invalid",
                "Result lineage repository is not configured.",
            )
        lineage = self._result_commits.get_lineage(effect.source_commit_id)
        if (
            lineage.workflow_id != effect.workflow_id
            or lineage.node_id != effect.node_id
            or lineage.outcome != "succeeded"
            or lineage.asset_id is None
            or lineage.asset_version_id is None
        ):
            raise _error(
                "guided_media_result_lineage_invalid",
                "Post-Ready result lineage does not match the effect.",
            )
        node = (
            self._node_resolver(effect.workflow_id, effect.node_id) if self._node_resolver else None
        )
        session = self._conversations.get_guidance_session_or_none(effect.workflow_id)
        plan, record = _find_plan_record(self._plans, effect.workflow_id, effect.node_id)
        if node is None or session is None:
            return CanvasPostReadyEffectDispositionV1(
                outcome="superseded",
                reason_code="not_current_guided_media",
            )
        automatic_result_policy = (
            getattr(getattr(session, "journey", None), "journey_policy_id", None)
            == "proposal_submit_auto_result_v1"
        )
        if plan is None or record is None:
            resumed = (
                automatic_result_policy
                and node.status == "ready"
                and node.output_asset_id == lineage.asset_id
                and self._resume_ready_manual_node_wait(
                    workflow_id=effect.workflow_id,
                    session=session,
                    node_id=lineage.node_id,
                )
            )
            return CanvasPostReadyEffectDispositionV1(
                outcome="applied" if resumed else "superseded",
                reason_code="guided_manual_node_wait_resumed"
                if resumed
                else "not_current_guided_media",
            )
        if automatic_result_policy:
            return self._publish_automatic_result_evidence(
                effect=effect,
                lineage=lineage,
                node=node,
                session=session,
                plan=plan,
                record=record,
            )
        review_id, checkpoint_id, awaiting_id = _review_identity(
            effect.source_commit_id,
            plan.document_id,
            plan.revision,
            node.node_id,
            lineage.asset_version_id,
        )
        node_review_id = "interaction_media_" + _node_review_digest(
            plan.document_id, plan.revision, node.node_id, node.revision, lineage.asset_version_id
        )
        awaiting = (
            self._interactions.get_awaiting(effect.workflow_id, interaction_id=review_id)
            or self._interactions.get_awaiting(effect.workflow_id, interaction_id=node_review_id)
            or self._interactions.get_awaiting(effect.workflow_id, node_id=effect.node_id)
        )
        reconcile_grid = (
            (
                awaiting is None
                or (
                    awaiting.kind == "media_review"
                    and awaiting.interaction_id in {review_id, node_review_id}
                )
            )
            and record.node_role == "storyboard_grid"
            and not self._is_automatic_mode(effect.workflow_id)
        )
        if not reconcile_grid and (
            awaiting is None
            or awaiting.kind != "manual_node_run"
            or awaiting.resume_policy != "node_terminal"
            or effect.node_id not in awaiting.node_ids
        ):
            if (
                awaiting is not None
                and awaiting.kind == "media_review"
                and awaiting.interaction_id in {review_id, node_review_id}
            ):
                return CanvasPostReadyEffectDispositionV1(
                    outcome="already_applied",
                    reason_code="media_review_already_published",
                    interaction_id=awaiting.interaction_id,
                )
            if awaiting is None:
                if node.output_asset_id != lineage.asset_id or node.status != "ready":
                    return CanvasPostReadyEffectDispositionV1(
                        outcome="superseded",
                        reason_code="current_output_replaced",
                    )
                automatic = self._is_automatic_mode(effect.workflow_id)
                current_wait = getattr(session, "awaiting", None)
                if (
                    automatic
                    and record.node_role == "storyboard_grid"
                    and (
                        current_wait is not None
                        or session.status != "active"
                        or session.journey.active_action is not None
                    )
                ):
                    return CanvasPostReadyEffectDispositionV1(
                        outcome="deferred", reason_code="guided_interaction_conflict"
                    )
                if automatic and current_wait is None:
                    return self._delegate_result_confirmation(
                        effect=effect,
                        lineage=lineage,
                        node=node,
                        session=session,
                        plan=plan,
                        record=record,
                    )
                completion = getattr(session, "completion", None)
                if (
                    getattr(completion, "editing_preparation", None) == "prepared"
                    and record.node_role in {"video_segment", "bgm"}
                    and not automatic
                ):
                    if current_wait is None:
                        self.reconcile_current_plan(effect.workflow_id)
                        review = self._interactions.get_awaiting(effect.workflow_id)
                    elif (
                        current_wait.kind not in {"manual_node_run", "media_review"}
                        and getattr(getattr(session, "creative_authority", None), "authority", None)
                        != "director"
                    ):
                        try:
                            self._on_node_ready(
                                node,
                                reconcile_current=False,
                                require_terminal_wait=False,
                                allow_result_revision_advance=True,
                            )
                        except V2PersistenceError as error:
                            if error.code not in {
                                "guided_interaction_conflict",
                                "guidance_revision_conflict",
                            }:
                                raise
                            return CanvasPostReadyEffectDispositionV1(
                                outcome="deferred", reason_code="guided_interaction_conflict"
                            )
                        review = self._interactions.get_awaiting(
                            effect.workflow_id, interaction_id=node_review_id
                        )
                    else:
                        review = None
                    if review is not None and review.kind == "media_review":
                        return CanvasPostReadyEffectDispositionV1(
                            outcome="applied",
                            reason_code="current_plan_media_review_published",
                            interaction_id=review.interaction_id,
                        )
            return CanvasPostReadyEffectDispositionV1(
                outcome="superseded",
                reason_code="current_wait_replaced",
            )
        if node.output_asset_id != lineage.asset_id or node.status != "ready":
            return CanvasPostReadyEffectDispositionV1(
                outcome="superseded",
                reason_code="current_output_replaced",
            )
        actions = (
            ("accept", "retry", "replace")
            if record.node_role == "storyboard_grid"
            else ("accept", "retry", "replace", "exclude")
        )
        command = GuidedMediaReviewPublicationCommandV1(
            publication_scope="current_result" if reconcile_grid else "terminal_wait",
            lineage=lineage,
            session_id=session.session_id,
            plan_document_id=plan.document_id,
            plan_revision=plan.revision,
            planned_node_role=record.node_role,
            planned_sequence_id=record.sequence_id,
            planned_node_revision=record.node_revision,
            current_node_revision=node.revision,
            asset_id=lineage.asset_id,
            asset_version_id=lineage.asset_version_id,
            expected_awaiting_id=awaiting.awaiting_id if awaiting and not reconcile_grid else None,
            expected_awaiting_node_ids=awaiting.node_ids if awaiting and not reconcile_grid else (),
            expected_session_revision=session.revision,
            expected_stage=awaiting.stage if awaiting else session.journey.stage,
            expected_stage_revision=awaiting.stage_revision
            if awaiting
            else session.journey.stage_revision,
            interaction_id=awaiting.interaction_id if reconcile_grid and awaiting else review_id,
            checkpoint_id=checkpoint_id,
            review_awaiting_id=awaiting_id,
            response_locale=session.response_locale,
            title=node.title,
            summary=node.title,
            allowed_actions=actions,
        )
        try:
            return self._interactions.publish_media_review_from_result(command)
        except V2PersistenceError as error:
            if error.code == "guidance_revision_conflict":
                return CanvasPostReadyEffectDispositionV1(
                    outcome="deferred",
                    reason_code="guided_interaction_conflict",
                )
            if error.code in {
                "execution_result_lineage_not_found",
                "execution_result_lineage_unavailable",
            }:
                raise _error(
                    "guided_media_result_lineage_invalid",
                    "Current Guided media result lineage could not be resolved.",
                ) from error
            raise

    def _publish_automatic_result_evidence(
        self,
        *,
        effect: CanvasPostReadyEffectV2,
        lineage: CanvasExecutionResultLineageV2,
        node,
        session,
        plan,
        record,
    ) -> CanvasPostReadyEffectDispositionV1:
        """Keep new-policy publication free of a synthetic user review."""

        planning_wave_id = getattr(getattr(session, "journey", None), "planning_wave_id", None)
        if not planning_wave_id:
            raise _error(
                "guided_planning_wave_missing",
                "Guided result publication requires a persisted planning wave.",
            )
        evidence = GuidedMediaResultEvidenceV2(
            evidence_id=f"guided-result:{lineage.commit_id}",
            planning_wave_id=planning_wave_id,
            workflow_id=lineage.workflow_id,
            node_id=lineage.node_id,
            node_revision=getattr(node, "revision", 1),
            operation_id=lineage.commit_id,
            asset_id=lineage.asset_id or "",
            asset_version_id=lineage.asset_version_id or "",
            publication_digest=f"sha256:{effect.payload_digest}",
            plan_document_id=plan.document_id,
            plan_revision=plan.revision,
            publication_receipt_id=lineage.commit_id,
            source_generation=effect.attempt_no,
            recorded_at=lineage.committed_at,
        )
        if self._events is not None:
            self._events.append(
                V2EventInsert(
                    workflow_id=lineage.workflow_id,
                    node_id=lineage.node_id,
                    event_type="guided_media_result_published",
                    transition_key=f"guided-media-result:{lineage.commit_id}",
                    created_at=lineage.committed_at.isoformat(),
                    payload=evidence.model_dump(mode="json"),
                )
            )
        self._resume_ready_manual_node_wait(
            workflow_id=effect.workflow_id,
            session=session,
            node_id=lineage.node_id,
        )
        if self._prompt_ready_activation is not None:
            planned_node_ids = tuple(
                record.node_id
                for record in (
                    getattr(plan.content, "planned_nodes", None)
                    or getattr(plan.content, "node_records", ())
                )
                if getattr(record, "node_role", None) in {"storyboard_grid", "video_segment", "bgm"}
            )
            self._prompt_ready_activation(
                effect.workflow_id,
                planned_node_ids,
                source_id=f"guided-result:{lineage.commit_id}",
            )
        if self._media_complete is not None and record.node_role in {"video_segment", "bgm"}:
            # The last Ready Video or BGM starts Editing in every media mode.
            self._media_complete(effect.workflow_id)
        return CanvasPostReadyEffectDispositionV1(
            outcome="applied",
            reason_code="guided_media_result_published",
        )

    def _resume_ready_manual_node_wait(self, *, workflow_id: str, session, node_id: str) -> bool:
        awaiting = self._interactions.get_awaiting(workflow_id, node_id=node_id)
        if (
            awaiting is None
            or awaiting.kind != "manual_node_run"
            or awaiting.resume_policy != "node_terminal"
            or not self._manual_wait_is_ready(workflow_id, tuple(awaiting.node_ids))
        ):
            return False
        self._interactions.resume_awaiting(
            workflow_id,
            GuidanceAwaitingResumeProofV2(
                awaiting_id=awaiting.awaiting_id,
                expected_session_revision=session.revision,
                evidence_kind="node_terminal",
                node_ids=tuple(awaiting.node_ids),
            ),
        )
        return True

    def _is_automatic_mode(self, workflow_id: str) -> bool:
        if self._execution_settings is None:
            return False
        setting = self._execution_settings(workflow_id)
        return getattr(setting, "media_execution_mode", None) == "automatic"

    def _delegate_result_confirmation(
        self,
        *,
        effect: CanvasPostReadyEffectV2,
        lineage: CanvasExecutionResultLineageV2,
        node,
        session,
        plan,
        record,
    ) -> CanvasPostReadyEffectDispositionV1:
        review_id, _checkpoint_id, _awaiting_id = _review_identity(
            effect.source_commit_id,
            plan.document_id,
            plan.revision,
            node.node_id,
            lineage.asset_version_id,
        )
        result = self._confirmations.confirm_result(
            workflow_id=effect.workflow_id,
            plan_document_id=plan.document_id,
            expected_plan_revision=plan.revision,
            node_id=node.node_id,
            expected_node_revision=node.revision,
            asset_id=lineage.asset_id,
            asset_version_id=lineage.asset_version_id,
            accepted_by="agent",
            action_id=f"delegated-media-review:{review_id}",
            decision_id="accept",
        )
        if self._resume_media_confirmation is not None:
            self._resume_media_confirmation(result.confirmation.confirmation_id)
        return CanvasPostReadyEffectDispositionV1(
            outcome="applied",
            reason_code="automatic_media_result_confirmed",
        )

    def _on_node_ready(
        self,
        node,
        *,
        reconcile_current: bool,
        require_terminal_wait: bool,
        allow_result_revision_advance: bool = False,
    ) -> tuple[str, ...]:
        session = self._conversations.get_guidance_session_or_none(node.workflow_id)
        if session is None or node.output_asset_id is None:
            return ()
        if (
            getattr(getattr(session, "journey", None), "journey_policy_id", None)
            == "proposal_submit_auto_result_v1"
        ):
            # New-policy publication is driven by the typed post-ready evidence
            # effect. A node-ready projection must never recreate legacy review.
            return ()
        plan, record = _find_plan_record(self._plans, node.workflow_id, node.node_id)
        if plan is None or record.node_role not in {
            "storyboard_grid",
            "video_segment",
            "bgm",
        }:
            return ()
        review_revision = getattr(node, "metadata", {}).get("guided_review_node_revision")
        if allow_result_revision_advance:
            review_revision = node.revision
        elif review_revision is None:
            if record.node_revision != node.revision:
                return ()
        elif review_revision != node.revision:
            return ()
        current_awaiting = getattr(session, "awaiting", None)
        if require_terminal_wait:
            if (
                current_awaiting is None
                or current_awaiting.kind != "manual_node_run"
                or current_awaiting.resume_policy != "node_terminal"
                or node.node_id not in current_awaiting.node_ids
                or not self._manual_wait_is_ready(
                    node.workflow_id,
                    current_awaiting.node_ids,
                )
            ):
                return ()
            self._interactions.resume_awaiting(
                node.workflow_id,
                GuidanceAwaitingResumeProofV2(
                    awaiting_id=current_awaiting.awaiting_id,
                    expected_session_revision=session.revision,
                    evidence_kind="node_terminal",
                    node_ids=current_awaiting.node_ids,
                ),
            )
            session = self._conversations.get_guidance_session(node.workflow_id)
        asset = self._assets(node.output_asset_id)
        review_id = _node_review_digest(
            plan.document_id, plan.revision, node.node_id, node.revision, asset.version_id or ""
        )
        if (
            session.creative_authority is not None
            and session.creative_authority.authority == "director"
        ):
            result = self._confirmations.confirm_result(
                workflow_id=node.workflow_id,
                plan_document_id=plan.document_id,
                expected_plan_revision=plan.revision,
                node_id=node.node_id,
                expected_node_revision=node.revision,
                asset_id=asset.asset_id,
                asset_version_id=asset.version_id or "",
                accepted_by="agent",
                action_id=f"delegated-media-review:{review_id}",
                decision_id="accept",
            )
            if self._resume_media_confirmation is not None:
                self._resume_media_confirmation(result.confirmation.confirmation_id)
            created_node_ids = result.created_node_ids
            if reconcile_current:
                created_node_ids = tuple(
                    dict.fromkeys(
                        (
                            *created_node_ids,
                            *self.reconcile_current_plan(node.workflow_id),
                        )
                    )
                )
            return created_node_ids

        interaction_id = f"interaction_media_{review_id}"
        now = datetime.now(timezone.utc)
        actions = (
            ("accept", "retry", "replace")
            if record.node_role == "storyboard_grid"
            else ("accept", "retry", "replace", "exclude")
        )
        interaction = GuidedInteractionV1(
            interaction_id=interaction_id,
            workflow_id=node.workflow_id,
            session_id=session.session_id,
            checkpoint_id=f"checkpoint_media_{review_id}",
            kind="media_review",
            status="open",
            response_locale=session.response_locale,
            expected_session_revision=session.revision,
            revision=1,
            title=node.title,
            context=node.title,
            content=GuidedMediaReviewV1(
                node_id=node.node_id,
                node_revision=node.revision,
                asset_id=asset.asset_id,
                asset_version_id=asset.version_id or "",
                summary=node.title,
            ),
            allowed_actions=actions,
            submit_path=(
                f"/api/v2/workflows/{node.workflow_id}/chat/interactions/{interaction_id}/submit"
            ),
            created_at=now,
            updated_at=now,
        )
        self._interactions.open_with_awaiting(
            interaction,
            GuidanceAwaitingV2(
                awaiting_id=f"awaiting_media_{review_id}",
                workflow_id=node.workflow_id,
                session_id=session.session_id,
                checkpoint_id=interaction.checkpoint_id,
                kind="media_review",
                requires_user_action=True,
                resume_policy="submit_interaction",
                interaction_id=interaction_id,
                stage=session.journey.stage,
                stage_revision=session.journey.stage_revision,
                created_at=now,
            ),
        )
        if self._events is not None:
            self._events.append(
                V2EventInsert(
                    workflow_id=node.workflow_id,
                    node_id=node.node_id,
                    event_type="guided_media_review_required",
                    transition_key=f"guided-media-review-required:{interaction_id}",
                    created_at=now.isoformat(),
                    payload={
                        "interaction_id": interaction_id,
                        "plan_document_id": plan.document_id,
                        "plan_revision": plan.revision,
                        "node_revision": node.revision,
                        "asset_id": asset.asset_id,
                        "asset_version_id": asset.version_id,
                        "allowed_actions": list(actions),
                    },
                )
            )
        return ()

    def reconcile_current_plan(self, workflow_id: str) -> tuple[str, ...]:
        """Publish the next exact review missing from the current Plan revision."""

        if self._receipts is None or self._node_resolver is None:
            return ()
        session = self._conversations.get_guidance_session_or_none(workflow_id)
        if session is None:
            return ()
        confirmations = self._receipts.list_confirmations(workflow_id)
        created_node_ids: list[str] = []
        for plan in self._plans.list_plans(workflow_id).items:
            records = tuple(
                getattr(plan.content, "planned_nodes", None)
                or getattr(plan.content, "node_records", ())
            )
            for record in records:
                if record.node_role == "storyboard_grid" and self._result_commits is not None:
                    if self._is_automatic_mode(workflow_id):
                        node = self._node_resolver(workflow_id, record.node_id)
                        if node.status == "ready" and node.output_asset_id is not None:
                            asset = self._assets(node.output_asset_id)
                            if _has_current_confirmation(
                                confirmations, plan=plan, record=record, node=node, asset=asset
                            ):
                                continue
                    effect = self._result_commits.find_latest_post_ready_effect(
                        workflow_id=workflow_id, node_id=record.node_id
                    )
                    if effect is not None:
                        outcome = self.publish_from_effect(effect)
                        if outcome.outcome in {"applied", "deferred"}:
                            return tuple(created_node_ids)
                    continue
                if session.awaiting is not None or record.node_role not in {"video_segment", "bgm"}:
                    continue
                node = self._node_resolver(workflow_id, record.node_id)
                if node.status != "ready" or node.output_asset_id is None:
                    continue
                asset = self._assets(node.output_asset_id)
                if _has_current_confirmation(
                    confirmations,
                    plan=plan,
                    record=record,
                    node=node,
                    asset=asset,
                ):
                    continue
                if self._result_commits is not None:
                    effect = self._result_commits.find_latest_post_ready_effect(
                        workflow_id=workflow_id,
                        node_id=record.node_id,
                    )
                    if (
                        effect is not None
                        and self._is_automatic_mode(workflow_id)
                        and record.node_role in {"video_segment", "bgm"}
                    ):
                        if (
                            getattr(getattr(session, "journey", None), "journey_policy_id", None)
                            == "proposal_submit_auto_result_v1"
                        ):
                            self.publish_from_effect(effect)
                            continue
                        self._confirmations.confirm_result(
                            workflow_id=workflow_id,
                            plan_document_id=plan.document_id,
                            expected_plan_revision=plan.revision,
                            node_id=node.node_id,
                            expected_node_revision=node.revision,
                            asset_id=asset.asset_id,
                            asset_version_id=asset.version_id or "",
                            accepted_by="agent",
                            action_id=(
                                "automatic-media-reconciliation:"
                                f"{plan.document_id}:{plan.revision}:"
                                f"{node.node_id}:{asset.version_id}"
                            ),
                            decision_id="accept",
                        )
                        confirmations = self._receipts.list_confirmations(workflow_id)
                        continue
                    if effect is not None and session.awaiting is not None:
                        self.publish_from_effect(effect)
                    elif effect is not None:
                        created_node_ids.extend(
                            self._on_node_ready(
                                node,
                                reconcile_current=False,
                                require_terminal_wait=False,
                                allow_result_revision_advance=True,
                            )
                        )
                if not (
                    session.creative_authority is not None
                    and session.creative_authority.authority == "director"
                ):
                    return tuple(dict.fromkeys(created_node_ids))
                session = self._conversations.get_guidance_session_or_none(workflow_id)
                if session is None or getattr(session, "awaiting", None) is not None:
                    return tuple(dict.fromkeys(created_node_ids))
        return tuple(dict.fromkeys(created_node_ids))

    def _manual_wait_is_ready(
        self,
        workflow_id: str,
        node_ids: tuple[str, ...],
    ) -> bool:
        if node_ids == ():
            return False
        if self._node_resolver is None:
            return len(node_ids) == 1
        return all(
            getattr(self._node_resolver(workflow_id, node_id), "status", None) == "ready"
            for node_id in node_ids
        )


class GuidedMediaReviewActionService:
    """Execute one declared media-review action without semantic reinterpretation."""

    def __init__(
        self,
        *,
        interactions,
        conversations,
        plans,
        confirmations: GuidedMediaConfirmationService,
        retry: MediaAction,
        replace: MediaAction,
        exclude: MediaAction,
    ) -> None:
        self._interactions = interactions
        self._conversations = conversations
        self._plans = plans
        self._confirmations = confirmations
        self._actions = {
            "retry": retry,
            "replace": replace,
            "exclude": exclude,
        }

    def submit(
        self,
        interaction: GuidedInteractionV1,
        request: GuidedMediaReviewSubmitV1,
        *,
        submission_id: str,
        idempotency_key: str,
    ) -> GuidedInteractionAcceptedV1:
        if not isinstance(interaction.content, GuidedMediaReviewV1) or (
            request.action not in interaction.allowed_actions
        ):
            raise _error(
                "guided_interaction_action_not_allowed",
                "This media review action is not available.",
            )
        with (
            self._interactions.database.engine.begin()
            if request.action in {"retry", "replace"}
            else nullcontext(None)
        ) as connection:
            if request.action == "accept":
                outcome = self._accept(interaction, submission_id)
            else:
                outcome = self._actions[request.action](
                    interaction, request, idempotency_key, connection
                )
            # Only acceptance can advance the session before the review is closed.
            revision = (
                self._conversations.get_guidance_session(interaction.workflow_id).revision
                if request.action == "accept"
                else request.expected_session_revision
            )
            return self._interactions.submit_media_review(
                interaction,
                request,
                submission_id=submission_id,
                idempotency_key=idempotency_key,
                receipt_id=outcome.receipt_id,
                transaction=connection,
                post_action_session_revision=revision,
                created_node_ids=outcome.created_node_ids,
                created_binding_ids=outcome.created_binding_ids,
                automatic_run_command_ids=outcome.automatic_run_command_ids,
                resume_delivery=(
                    queued_guided_media_resume_delivery(
                        workflow_id=interaction.workflow_id,
                        submission_id=submission_id,
                        confirmation_id=outcome.receipt_id,
                        now=datetime.now(timezone.utc),
                    )
                    if request.action == "accept"
                    else None
                ),
            )

    def _accept(
        self,
        interaction: GuidedInteractionV1,
        submission_id: str,
    ) -> GuidedMediaActionOutcome:
        content = interaction.content
        plans = self._plans.list_plans(interaction.workflow_id).items
        plan = next(
            (
                item
                for item in plans
                if any(
                    record.node_id == content.node_id
                    for record in (
                        getattr(item.content, "planned_nodes", None)
                        or getattr(item.content, "node_records", ())
                    )
                )
            ),
            None,
        )
        if plan is None:
            raise _error(
                "guided_media_confirmation_stale",
                "Media review no longer belongs to the current Storyboard Plan.",
            )
        confirmation = self._confirmations.confirm_result(
            workflow_id=interaction.workflow_id,
            plan_document_id=plan.document_id,
            expected_plan_revision=plan.revision,
            node_id=content.node_id,
            expected_node_revision=content.node_revision,
            asset_id=content.asset_id,
            asset_version_id=content.asset_version_id,
            accepted_by="user",
            action_id=submission_id,
            decision_id="accept",
        )
        return GuidedMediaActionOutcome(
            receipt_id=confirmation.confirmation.confirmation_id,
            created_node_ids=confirmation.created_node_ids,
        )


class GuidedMediaPlanActionService:
    """Apply retry, replacement, and exclusion to current Plan authority."""

    def __init__(self, *, workflows, plan_reader, plan_writer, nodes, run_service) -> None:
        self._workflows = workflows
        self._plan_reader = plan_reader
        self._plan_writer = plan_writer
        self._nodes = nodes
        self._run_service = run_service

    def retry(
        self,
        interaction: GuidedInteractionV1,
        request: GuidedMediaReviewSubmitV1,
        idempotency_key: str,
        transaction: Connection | None = None,
    ) -> GuidedMediaActionOutcome:
        return self._replace(
            interaction,
            transaction=transaction,
            instruction="Regenerate this media while preserving the accepted direction.",
            idempotency_key=idempotency_key,
        )

    def replace(
        self,
        interaction: GuidedInteractionV1,
        request: GuidedMediaReviewSubmitV1,
        idempotency_key: str,
        transaction: Connection | None = None,
    ) -> GuidedMediaActionOutcome:
        if request.instruction is None:
            raise _error(
                "guided_media_replacement_instruction_required",
                "A media replacement requires an explicit instruction.",
            )
        return self._replace(
            interaction,
            transaction=transaction,
            instruction=request.instruction,
            idempotency_key=idempotency_key,
        )

    def exclude(
        self,
        interaction: GuidedInteractionV1,
        request: GuidedMediaReviewSubmitV1,
        idempotency_key: str,
        transaction: Connection | None = None,
    ) -> GuidedMediaActionOutcome:
        receipt_id = action_receipt_id("exclude", interaction.interaction_id, idempotency_key)
        replay = self._exclusion_replay(interaction.workflow_id, receipt_id)
        if replay is not None:
            return replay
        plan, record = self._current_plan_record(interaction)
        content = _v3_plan(plan.content)
        exclusion = StoryboardExcludedMediaV3(
            sequence_id=record.sequence_id,
            node_role=record.node_role,
            node_id=record.node_id,
            node_revision=record.node_revision,
            action_id=receipt_id,
        )
        next_content = content.model_copy(
            update={
                "planned_nodes": tuple(
                    item
                    for item in content.planned_nodes
                    if item.node_role != "editing"
                    and (item.sequence_id, item.node_role) != (record.sequence_id, record.node_role)
                ),
                "excluded_media": content.excluded_media + (exclusion,),
            }
        )
        updated = self._plan_writer.commit_content_mutation(
            workflow_id=interaction.workflow_id,
            agent_run_id=f"guided-media-review:{interaction.interaction_id}",
            document_id=plan.document_id,
            expected_revision=plan.revision,
            operation="exclude_planned_media",
            idempotency_key=idempotency_key,
            next_content=next_content,
        )
        return GuidedMediaActionOutcome(
            receipt_id=exclusion.action_id,
            automatic_run_command_ids=(f"plan-revision:{updated.revision}",),
        )

    def _replace(
        self,
        interaction: GuidedInteractionV1,
        *,
        transaction: Connection | None,
        instruction: str,
        idempotency_key: str,
    ) -> GuidedMediaActionOutcome:
        receipt_id = action_receipt_id("replace", interaction.interaction_id, idempotency_key)
        plan, record = self._current_plan_record(interaction)
        wf = interaction.workflow_id
        source = self._workflows.get_node(wf, record.node_id)
        workflow = self._workflows.get_workflow(wf)
        with (
            nullcontext(transaction)
            if transaction is not None
            else self._workflows.database.engine.begin()
        ) as connection:
            updated = None

            def prepare() -> Connection:
                nonlocal updated
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                updated = self._nodes.patch(
                    wf,
                    source.node_id,
                    CanvasNodePatchRequestV2(
                        generation_prompt=f"{source.generation_prompt or ''}\n\nRevision direction: {instruction}",
                    ),
                    expected_revision=workflow.revision,
                    expected_node_revision=interaction.content.node_revision,
                    transaction=connection,
                )
                return connection

            accepted = self._run_service.start_or_extend(
                wf,
                CanvasRunRequestV2(
                    scope="selected_nodes",
                    node_ids=(source.node_id,),
                    source_action="agent_command",
                ),
                idempotency_key=f"guided-media-replace:{receipt_id}",
                expected_revision=workflow.revision + 1,
                prepare=prepare,
            )
            if updated is not None:
                content = _v3_plan(plan.content)
                replacement = StoryboardPlannedNodeV3(
                    sequence_id=record.sequence_id,
                    node_role=record.node_role,
                    node_id=updated.node_id,
                    node_revision=updated.revision,
                    materialization_id=receipt_id,
                )
                key = (record.sequence_id, record.node_role)
                next_content = content.model_copy(
                    update={
                        "planned_nodes": tuple(
                            replacement if (item.sequence_id, item.node_role) == key else item
                            for item in content.planned_nodes
                            if item.node_role != "editing"
                        ),
                        "excluded_media": tuple(
                            item
                            for item in content.excluded_media
                            if (item.sequence_id, item.node_role) != key
                        ),
                    }
                )
                self._plan_writer.commit_content_mutation_in_transaction(
                    connection,
                    workflow_id=interaction.workflow_id,
                    agent_run_id=f"guided-media-review:{interaction.interaction_id}",
                    document_id=plan.document_id,
                    expected_revision=plan.revision,
                    operation="replace_planned_media",
                    idempotency_key=receipt_id,
                    next_content=next_content,
                )
        return GuidedMediaActionOutcome(
            receipt_id=receipt_id,
            automatic_run_command_ids=(accepted.execution_id,),
        )

    def _current_plan_record(self, interaction: GuidedInteractionV1):
        content = interaction.content
        plan, record = _find_plan_record(
            self._plan_reader, interaction.workflow_id, content.node_id
        )
        if plan is None:
            raise _error(
                "guided_media_confirmation_stale",
                "Media review no longer belongs to the current Storyboard Plan.",
            )
        return plan, record

    def _exclusion_replay(
        self,
        workflow_id: str,
        receipt_id: str,
    ) -> GuidedMediaActionOutcome | None:
        for plan in self._plan_reader.list_plans(workflow_id).items:
            exclusions = tuple(getattr(plan.content, "excluded_media", ()))
            if any(item.action_id == receipt_id for item in exclusions):
                return GuidedMediaActionOutcome(
                    receipt_id=receipt_id,
                    automatic_run_command_ids=(f"plan-revision:{plan.revision}",),
                )
        return None


def action_receipt_id(action: str, interaction_id: str, idempotency_key: str) -> str:
    value = f"{action}:{interaction_id}:{idempotency_key}"
    return f"media_action_{sha256(value.encode()).hexdigest()[:32]}"


def _review_identity(
    source_commit_id: str,
    plan_document_id: str,
    plan_revision: int,
    node_id: str,
    version_id: str,
) -> tuple[str, str, str]:
    logical_identity = ":".join(
        (plan_document_id, str(plan_revision), node_id, version_id, source_commit_id)
    )
    digest = sha256(logical_identity.encode()).hexdigest()[:32]
    return (
        f"interaction_media_{digest}",
        f"checkpoint_media_{digest}",
        f"awaiting_media_{digest}",
    )


def _node_review_digest(
    plan_document_id: str,
    plan_revision: int,
    node_id: str,
    node_revision: int,
    asset_version_id: str,
) -> str:
    identity = f"{plan_document_id}:{plan_revision}:{node_id}:{node_revision}:{asset_version_id}"
    return sha256(identity.encode()).hexdigest()[:32]


def _v3_plan(content) -> StoryboardProductionPlanContentV3:
    if not isinstance(content, StoryboardProductionPlanContentV3):
        raise _error(
            "guided_media_confirmation_stale",
            "Media review requires the current authoritative Storyboard Plan.",
        )
    return content


def _find_plan_record(plans, workflow_id: str, node_id: str):
    for plan in plans.list_plans(workflow_id).items:
        records = tuple(
            getattr(plan.content, "planned_nodes", None)
            or getattr(plan.content, "node_records", ())
        )
        record = next((item for item in records if item.node_id == node_id), None)
        if record is not None:
            return plan, record
    return None, None


def _has_current_confirmation(confirmations, *, plan, record, node, asset) -> bool:
    media_role = {"bgm": "audio", "video_segment": "video", "storyboard_grid": "image"}[
        record.node_role
    ]
    return any(
        confirmation.plan_document_id == plan.document_id
        and confirmation.plan_revision <= plan.revision
        and confirmation.media_role == media_role
        and confirmation.sequence_id == record.sequence_id
        and confirmation.node_id == node.node_id
        and confirmation.node_revision == node.revision
        and confirmation.asset_id == asset.asset_id
        and confirmation.asset_version_id == asset.version_id
        and confirmation.asset_digest == asset.checksum
        for confirmation in confirmations
    )


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="guided_media_review")
