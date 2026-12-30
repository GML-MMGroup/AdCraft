"""Read-only Brand Professional Mode decision and inspection APIs."""

from __future__ import annotations

from collections.abc import Iterator
import json

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import select

from app.api.v2.endpoints.codex_boundary import require_director
from app.core.config import Settings, get_settings
from app.persistence.database import V2Database, create_v2_database
from app.persistence.errors import V2PersistenceError
from app.persistence.brand_decision_repository import BrandDecisionRepository
from app.persistence.models import (
    AgentCanvasChatEntryRow,
    AgentCanvasChatTurnRow,
    AgentCanvasGuidedInteractionRow,
)
from app.schemas.brand_professional_mode import (
    BrandDecisionPanelV1,
    BrandContinuationRequestV1,
    BrandFormV1,
    BrandHypothesisActionRequestV1,
    BrandJourneyStateV1,
    BrandLockActionRequestV1,
    BrandOptionCardV1,
    BrandSlotActionRequestV1,
    BrandTreatmentActionRequestV1,
    BrandTreatmentEditRequestV1,
    BrandTreatmentSubstep,
    BrandCreativeMethodCatalogV1,
    BrandSkillSelectionRequestV1,
)
from app.services.agent_canvas_outside_calls import CodexExecutorActive
from app.services.brand_capability_invocation import (
    BrandCapabilityInvocationService,
)
from app.services.brand_guided_interaction_bridge import (
    BrandGuidedInteractionBridge,
)
from app.services.brand_treatment_edit import edit_treatment_step
from app.services.brand_continuation import BrandContinuationWorker
from app.persistence.brand_continuation_repository import BrandContinuationRepository
from app.services.brand_question_state import BrandQuestionState
from app.services.brand_decision_document import BrandDecisionDocumentService
from app.services.v2_structured_generation_runtime import StructuredGenerationRuntimeError

router = APIRouter()


def _brand_database(settings: Settings = Depends(get_settings)) -> Iterator[V2Database]:
    database = create_v2_database(settings.media_data_dir)
    try:
        yield database
    finally:
        database.dispose()


_STATUS_BY_CODE = {
    "requirement_ledger_not_found": 409,
    "requirement_revision_conflict": 409,
    "requirement_persistence_failed": 503,
    "brand_handoff_persistence_failed": 503,
    "brand_handoff_conflict": 409,
    "brand_review_invalid": 422,
    "brand_context_stale": 409,
    "brand_treatment_incomplete": 409,
    "brand_treatment_expansion_retry_required": 503,
    "brand_treatment_review_required": 409,
    "brand_slot_evidence_invalid": 422,
    "brand_question_target_invalid": 422,
    "brand_guided_production_required": 409,
    "brand_slot_unknown": 422,
    "brand_slot_required_missing": 409,
    "brand_option_card_invalid": 409,
    "brand_form_invalid": 422,
    "brand_form_generation_invalid": 503,
    "brand_form_generation_in_progress": 503,
    "brand_stage_action_mismatch": 409,
    "brand_skill_selection_required": 409,
    "brand_skill_selection_invalid": 422,
    "brand_skill_recommendation_unavailable": 503,
    "brand_treatment_confirmation_required": 409,
    "brand_journey_terminal_conflict": 409,
    "brand_decision_not_found": 404,
    "brand_decisions_not_found": 404,
    "brand_decision_persistence_failed": 503,
}


def _brand_runtime(
    database: V2Database = Depends(_brand_database), settings: Settings = Depends(get_settings)
) -> BrandCapabilityInvocationService:
    return BrandCapabilityInvocationService(database, settings=settings)


def _map_brand_error(error: V2PersistenceError) -> HTTPException:
    if isinstance(error, CodexExecutorActive):
        return HTTPException(
            status_code=409,
            detail={"code": error.code, "message": str(error), "details": error.details},
        )
    return HTTPException(
        status_code=_STATUS_BY_CODE.get(error.code, 422),
        detail={"code": error.code, "message": str(error)},
    )


def _map_brand_runtime_error(error: StructuredGenerationRuntimeError) -> HTTPException:
    """Expose model failures as a bounded, retryable API error."""

    retryable = error.code in {
        "agent_provider_timeout",
        "agent_provider_transport_failed",
        "agent_runtime_unavailable",
        "structured_generation_unavailable",
        "agent_structured_output_invalid",
        "structured_generation_schema_failed",
    }
    return HTTPException(
        status_code=503 if retryable else 422,
        detail={
            "code": error.code,
            "message": str(error),
            "retryable": retryable,
        },
    )


def _brand_id_for_workflow(database: V2Database, workflow_id: str) -> str:
    repository = BrandDecisionRepository(database)
    project_id = repository.project_id_for_workflow(workflow_id)
    if project_id is None:
        raise _not_found()
    brand_id = repository.get_brand_id_by_project(project_id)
    if brand_id is None:
        raise _not_found()
    return brand_id


def _raise_not_found() -> None:
    raise HTTPException(
        status_code=404,
        detail={
            "code": "brand_decisions_not_found",
            "message": "Brand decisions not found for this workflow.",
        },
    )


@router.get("/brand/creative-method-skills", response_model=BrandCreativeMethodCatalogV1)
def get_creative_method_skills(
    service: BrandCapabilityInvocationService = Depends(_brand_runtime),
) -> BrandCreativeMethodCatalogV1:
    """Reuse /video-skills separately for the existing audiovisual selector."""
    return service.creative_method_catalog()


@router.post("/brand/decisions/{workflow_id}/select-skills", response_model=BrandDecisionPanelV1)
def post_skill_selection(
    workflow_id: str,
    request: BrandSkillSelectionRequestV1,
    database: V2Database = Depends(_brand_database),
    service: BrandCapabilityInvocationService = Depends(_brand_runtime),
) -> BrandDecisionPanelV1:
    if request.confirm:
        require_director(database, workflow_id, "brand_select_skills")
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
        service.select_skills(brand_id, request)
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error
    bridge = BrandGuidedInteractionBridge(database)
    bridge.close_current_interaction(workflow_id, status="superseded")
    card = service._repository.get_open_card(brand_id)
    if card is not None and not request.confirm:
        bridge.publish_card_interaction(
            workflow_id, card, service._workflow_response_locale(brand_id)
        )
    return get_brand_decisions(workflow_id, database)


@router.post(
    "/brand/decisions/{workflow_id}/next-question",
    response_model=BrandOptionCardV1 | BrandFormV1,
    responses={
        204: {"description": "Treatment is complete and awaits explicit lock confirmation."}
    },
)
def post_next_question(
    workflow_id: str,
    database: V2Database = Depends(_brand_database),
    request: BrandContinuationRequestV1 | None = None,
    settings: Settings = Depends(get_settings),
) -> BrandOptionCardV1 | BrandFormV1 | Response:
    # Reject unadmitted requests before publishing durable background work.
    require_director(database, workflow_id, "brand_next_question")
    try:
        _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    if not _has_guided_production_turn(database, workflow_id):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "brand_guided_production_required",
                "message": "Brand Professional questions require a guided production request.",
            },
        )
    try:
        return BrandContinuationWorker(
            database,
            publish=lambda identity: _prepare_next_question(
                identity, database, admission_checked=True, settings=settings
            ),
        ).run_workflow(
            workflow_id, retry_failed=bool(request and request.retry_failed), join_running=True
        )
    except V2PersistenceError as error:
        if error.code == "brand_form_generation_in_progress":
            return Response(
                status_code=204, headers={"Retry-After": "2", "X-Brand-Continuation": "running"}
            )
        raise _map_brand_error(error) from error


def _prepare_next_question(
    workflow_id: str,
    database: V2Database,
    *,
    admission_checked: bool = False,
    settings: Settings | None = None,
) -> BrandOptionCardV1 | BrandFormV1 | Response:
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    service = BrandCapabilityInvocationService(database, settings=settings)
    journey = service._repository.get_journey(brand_id)
    if journey is not None and journey.stage == "production":
        from app.services.brand_script_route import BrandScriptRouteService

        with database.engine.connect() as connection:
            if BrandScriptRouteService.full_script_selected(connection, brand_id):
                return Response(status_code=status.HTTP_204_NO_CONTENT)
    if journey is None or journey.stage == "production":
        _raise_not_found()
    if not admission_checked and not _has_guided_production_turn(database, workflow_id):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "brand_guided_production_required",
                "message": "Brand Professional questions require a guided production request.",
            },
        )
    bridge = BrandGuidedInteractionBridge(database)
    locale = service._workflow_response_locale(brand_id) or "und"
    try:
        card: BrandOptionCardV1
        # At most two intake stages can complete without a user-facing card.
        for _ in range(2):
            if journey.stage not in {"brand-memory", "campaign"}:
                break
            existing_form = bridge.get_open_form(workflow_id, journey.stage)
            if existing_form is not None:
                return existing_form

            claim = bridge.claim_form_generation(
                workflow_id,
                journey.stage,
                journey.stage_revision,
            )
            if claim.role == "ready":
                try:
                    return BrandFormV1.model_validate_json(claim.form_json or "")
                except ValueError as error:
                    raise V2PersistenceError(
                        "brand_form_generation_invalid",
                        "Published Brand foundation form could not be read.",
                    ) from error
            if claim.role == "wait":
                waited = bridge.wait_for_form_generation(
                    workflow_id,
                    journey.stage,
                    journey.stage_revision,
                )
                if waited is not None:
                    return waited
                # The previous owner failed or its lease expired.  Reclaim
                # before considering another model call.
                claim = bridge.claim_form_generation(
                    workflow_id,
                    journey.stage,
                    journey.stage_revision,
                )
                if claim.role == "ready":
                    try:
                        return BrandFormV1.model_validate_json(claim.form_json or "")
                    except ValueError as error:
                        raise V2PersistenceError(
                            "brand_form_generation_invalid",
                            "Published Brand foundation form could not be read.",
                        ) from error
                if claim.role != "owner":
                    raise V2PersistenceError(
                        "brand_form_generation_in_progress",
                        "Brand foundation form generation is still in progress.",
                    )
            try:
                form = service.run_slot_form(brand_id, journey.stage)
                bridge.publish_form_interaction(workflow_id, form)
                authoritative = bridge.get_open_form(workflow_id, journey.stage) or form
                bridge.publish_form_generation(claim, authoritative)
                return authoritative
            except Exception:
                bridge.release_form_generation(claim)
                raise
        from app.services.brand_full_script import BrandFullScriptService

        if BrandFullScriptService(service).complete(brand_id):
            return Response(status_code=status.HTTP_204_NO_CONTENT)
        service.complete_pending_treatment(brand_id)
        journey = service._repository.get_journey(brand_id)
        if service.prepare_treatment_confirmation(brand_id):
            bridge.close_current_interaction(workflow_id, status="superseded")
            return Response(status_code=status.HTTP_204_NO_CONTENT)
        existing_card = BrandQuestionState(database).current_card(brand_id)
        card = (
            existing_card
            if existing_card is not None and existing_card.stage == journey.stage
            else None
        )
        card_claim = None
        if card is None and journey.stage in {
            "hypothesis",
            "creative-route",
            "adspec",
            "skill-stack",
            "skill-stack-early",
            "treatment",
        }:
            card_claim = bridge.claim_card_generation(
                workflow_id,
                journey.stage,
                journey.stage_revision,
                lease_seconds=600 if journey.stage == "treatment" else 300,
            )
            if card_claim.role == "ready":
                try:
                    card = BrandOptionCardV1.model_validate_json(card_claim.card_json or "")
                except ValueError as error:
                    raise V2PersistenceError(
                        "brand_option_card_invalid",
                        "Published Brand option card could not be read.",
                    ) from error
            elif card_claim.role == "wait":
                card = bridge.wait_for_card_generation(card_claim)
                if card is None:
                    # The previous owner failed or its lease expired. Reclaim
                    # before considering another model call.
                    card_claim = bridge.claim_card_generation(
                        workflow_id,
                        journey.stage,
                        journey.stage_revision,
                        lease_seconds=600 if journey.stage == "treatment" else 300,
                    )
                    if card_claim.role == "ready":
                        try:
                            card = BrandOptionCardV1.model_validate_json(card_claim.card_json or "")
                        except ValueError as error:
                            raise V2PersistenceError(
                                "brand_option_card_invalid",
                                "Published Brand option card could not be read.",
                            ) from error
                    elif card_claim.role != "owner":
                        raise V2PersistenceError(
                            "brand_form_generation_in_progress",
                            "Brand option card generation is still in progress.",
                        )
        if card is None:
            try:
                if journey.stage == "creative-route":
                    from app.services.brand_script_route import BrandScriptRouteService

                    card = BrandScriptRouteService(database).question(brand_id, locale)
                elif journey.stage == "hypothesis":
                    card = service.run_hypothesis_question(brand_id)
                elif journey.stage == "treatment":
                    service.run_treatment_step(brand_id)
                    # ``run_treatment_step`` persists the authoritative option card
                    # (including its collision-safe ID). Reuse that card for the
                    # guided interaction so submitting the interaction resolves
                    # the same card instead of a transient projection ID.
                    card = service._repository.get_open_card(brand_id)
                    if card is None:
                        raise V2PersistenceError(
                            "brand_option_card_invalid",
                            "Treatment step did not persist an option card.",
                        )
                elif journey.stage == "adspec":
                    card = service.run_adspec_question(brand_id)
                elif journey.stage in {"skill-stack", "skill-stack-early"}:
                    card = service.run_skill_stack_question(brand_id)
                else:
                    raise V2PersistenceError(
                        "brand_stage_action_mismatch", "No question is available for this stage."
                    )
                if card_claim is not None and card_claim.role == "owner":
                    bridge.publish_card_generation(card_claim, card)
            except Exception:
                if card_claim is not None and card_claim.role == "owner":
                    bridge.release_card_generation(card_claim)
                raise
        bridge.publish_card_interaction(workflow_id, card, locale)
        return card
    except StructuredGenerationRuntimeError as error:
        raise _map_brand_runtime_error(error) from error
    except CodexExecutorActive:
        raise
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error


@router.post(
    "/brand/decisions/{workflow_id}/select-slot",
    response_model=BrandJourneyStateV1,
)
def post_slot_selection(
    workflow_id: str,
    request: BrandSlotActionRequestV1,
    database: V2Database = Depends(_brand_database),
    service: BrandCapabilityInvocationService = Depends(_brand_runtime),
) -> BrandJourneyStateV1:
    require_director(database, workflow_id, "brand_select_slot")
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    try:
        service.apply_slot_selection(
            brand_id,
            card_id=request.card_id,
            option_id=request.option_id,
            value_text=request.value_text,
            provenance=request.provenance,
        )
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error
    journey = service._repository.get_journey(brand_id)
    if journey is None:
        _raise_not_found()
    return journey


@router.post(
    "/brand/decisions/{workflow_id}/select-hypothesis",
    response_model=BrandJourneyStateV1,
)
def post_hypothesis_selection(
    workflow_id: str,
    request: BrandHypothesisActionRequestV1,
    database: V2Database = Depends(_brand_database),
    service: BrandCapabilityInvocationService = Depends(_brand_runtime),
) -> BrandJourneyStateV1:
    require_director(database, workflow_id, "brand_select_hypothesis")
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    try:
        service.apply_hypothesis_selection(brand_id, request.hypothesis_id)
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error
    journey = service._repository.get_journey(brand_id)
    if journey is None:
        _raise_not_found()
    return journey


@router.post(
    "/brand/decisions/{workflow_id}/select-treatment",
    response_model=BrandJourneyStateV1,
)
def post_treatment_selection(
    workflow_id: str,
    request: BrandTreatmentActionRequestV1,
    database: V2Database = Depends(_brand_database),
    service: BrandCapabilityInvocationService = Depends(_brand_runtime),
) -> BrandJourneyStateV1:
    require_director(database, workflow_id, "brand_select_treatment")
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    try:
        service.apply_treatment_selection(
            brand_id,
            card_id=request.card_id,
            option_id=request.option_id,
            selected_label=request.selected_label,
            detail=request.detail,
        )
        service.complete_pending_treatment(brand_id)
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error
    journey = service._repository.get_journey(brand_id)
    if journey is None:
        _raise_not_found()
    return journey


@router.post(
    "/brand/decisions/{workflow_id}/lock-treatment",
    response_model=BrandJourneyStateV1,
)
def post_lock_treatment(
    workflow_id: str,
    request: BrandLockActionRequestV1,
    database: V2Database = Depends(_brand_database),
    service: BrandCapabilityInvocationService = Depends(_brand_runtime),
) -> BrandJourneyStateV1:
    require_director(database, workflow_id, "brand_lock_treatment")
    if not request.confirm:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"code": "brand_lock_confirm_required", "message": "confirm must be true."},
        )
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    try:
        locked = service.lock_treatment(brand_id, content_digest=request.content_digest)
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error
    return locked


@router.put(
    "/brand/decisions/{workflow_id}/treatment-steps/{step_key}", response_model=BrandDecisionPanelV1
)
def put_treatment_step(
    workflow_id: str,
    step_key: BrandTreatmentSubstep,
    request: BrandTreatmentEditRequestV1,
    database: V2Database = Depends(_brand_database),
) -> BrandDecisionPanelV1:
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
        edit_treatment_step(database, brand_id, step_key, request)
    except V2PersistenceError as error:
        raise _map_brand_error(error) from error
    return get_brand_decisions(workflow_id, database)


@router.get("/brand/decisions", response_model=BrandDecisionPanelV1)
def get_brand_decisions(
    workflow_id: str = Query(min_length=1),
    database: V2Database = Depends(_brand_database),
) -> BrandDecisionPanelV1:
    repository = BrandDecisionRepository(database)
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    journey = repository.get_journey(brand_id)
    if journey is None:
        raise _not_found()
    project_id = repository.project_id_for_workflow(workflow_id)
    with database.engine.connect() as connection:
        brand_name = repository.get_brand_name_in_transaction(connection, brand_id)
        open_card = repository.get_open_card_in_transaction(connection, brand_id)
        if open_card and not BrandQuestionState(database).card_is_current(
            connection, brand_id, open_card
        ):
            open_card = None
        hypotheses = repository.get_hypotheses_in_transaction(connection, brand_id)
        selected = repository.get_selected_hypothesis_id_in_transaction(connection, brand_id)
        adspec = repository.get_adspec_in_transaction(connection, brand_id)
        skill_stack = repository.get_skill_stack_in_transaction(connection, brand_id)
        steps = repository.get_treatment_steps_in_transaction(connection, brand_id)
        script_route_enabled = repository.script_route_enabled_in_transaction(connection, brand_id)
        early_skills_confirmed = repository.early_skills_confirmed_in_transaction(
            connection, brand_id
        )
        document = BrandDecisionDocumentService(database).read_in_transaction(connection, brand_id)
        open_form = None
        interaction_row = connection.execute(
            select(AgentCanvasGuidedInteractionRow.content_json)
            .where(
                AgentCanvasGuidedInteractionRow.workflow_id == workflow_id,
                AgentCanvasGuidedInteractionRow.status == "open",
                AgentCanvasGuidedInteractionRow.kind == "brand_form",
            )
            .order_by(AgentCanvasGuidedInteractionRow.created_at.desc())
            .limit(1)
        ).scalar_one_or_none()
        if interaction_row:
            try:
                open_form = BrandFormV1.model_validate_json(interaction_row)
            except ValueError:
                open_form = None
    treatment_locked = journey.stage == "production"
    if not _has_guided_production_turn(database, workflow_id):
        open_card = None
        open_form = None
    continuation = BrandContinuationRepository(database).current(brand_id, journey.stage_revision)
    # Delivery status is an operational projection, never a creative-context mutation.
    if continuation and continuation["status"] == "failed":
        journey = journey.model_copy(update={"stage_status": "ready"})
    return BrandDecisionPanelV1(
        project_id=project_id or "",
        workflow_id=workflow_id,
        mode="brand",
        journey=journey,
        brand_name=brand_name,
        slot_values=repository.get_slot_values(brand_id),
        open_card=open_card,
        open_form=open_form,
        hypotheses=hypotheses,
        selected_hypothesis_id=selected,
        adspec=adspec,
        skill_stack=skill_stack,
        script_route_enabled=script_route_enabled,
        early_skills_confirmed=early_skills_confirmed,
        continuation=(
            {
                "status": continuation["status"],
                "attempt_count": continuation["attempt_count"],
                "error_code": continuation["error_code"],
                "retryable": continuation["status"] == "failed"
                and continuation["error_code"] != "brand_context_stale",
            }
            if continuation
            else None
        ),
        treatment_steps=steps,
        treatment_locked=treatment_locked,
        brand_profile=document.brand_profile,
        campaign_brief=document.campaign_brief,
        treatment_document=document,
    )


@router.get("/brand/inspection/conversation")
def inspect_conversation(
    workflow_id: str = Query(min_length=1),
    database: V2Database = Depends(_brand_database),
) -> dict:
    try:
        _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    with database.engine.connect() as connection:
        rows = connection.execute(
            select(AgentCanvasChatTurnRow)
            .where(AgentCanvasChatTurnRow.workflow_id == workflow_id)
            .order_by(AgentCanvasChatTurnRow.created_at)
        ).all()
    turns = []
    for row in rows:
        text_value = _turn_text(row.request_json)
        role = "user" if row.turn_kind in {"user", "media_review"} else "assistant"
        turns.append(
            {
                "turn_id": row.turn_id,
                "role": role,
                "text": text_value,
                "status": row.status,
                "error_code": row.error_code,
                "created_at": row.created_at,
            }
        )
    return {"workflow_id": workflow_id, "turns": turns}


@router.get("/brand/inspection/decision-log")
def inspect_decision_log(
    workflow_id: str = Query(min_length=1),
    database: V2Database = Depends(_brand_database),
) -> dict:
    try:
        brand_id = _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    entries = BrandDecisionRepository(database).list_decision_log(brand_id)
    return {
        "workflow_id": workflow_id,
        "entries": [entry.model_dump(mode="json") for entry in entries],
    }


@router.get("/brand/inspection/traces")
def inspect_traces(
    workflow_id: str = Query(min_length=1),
    database: V2Database = Depends(_brand_database),
    settings: Settings = Depends(get_settings),
) -> dict:
    try:
        _brand_id_for_workflow(database, workflow_id)
    except V2PersistenceError:
        _raise_not_found()
    trace_path = settings.media_data_dir / "v2" / "runs" / workflow_id / "trace.json"
    if not trace_path.exists():
        return {"workflow_id": workflow_id, "traces": []}
    try:
        payload = json.loads(trace_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"workflow_id": workflow_id, "traces": []}
    return {"workflow_id": workflow_id, "traces": payload}


def _turn_text(request_json: str) -> str:
    try:
        payload = json.loads(request_json)
    except json.JSONDecodeError:
        return ""
    if isinstance(payload, dict):
        text_value = payload.get("text")
        if isinstance(text_value, str):
            return text_value
    return ""


def _has_guided_production_turn(database: V2Database, workflow_id: str) -> bool:
    with database.engine.connect() as connection:
        rows = connection.execute(
            select(AgentCanvasChatEntryRow.metadata_json)
            .where(
                AgentCanvasChatEntryRow.workflow_id == workflow_id,
                AgentCanvasChatEntryRow.entry_type == "message",
                AgentCanvasChatEntryRow.speaker == "adcraft_video_agent",
            )
            .order_by(AgentCanvasChatEntryRow.sequence_no.desc())
            .limit(32)
        ).scalars()
        for metadata_json in rows:
            try:
                metadata = json.loads(str(metadata_json))
            except json.JSONDecodeError:
                continue
            if (
                isinstance(metadata, dict)
                and metadata.get("intent_mode") == "guided_production"
                and metadata.get("production_readiness") != "not_ready"
            ):
                return True
    return False


def _not_found() -> V2PersistenceError:
    return V2PersistenceError(
        "brand_decisions_not_found",
        "Brand decisions not found for this workflow.",
        stage="brand_mode_api",
    )
