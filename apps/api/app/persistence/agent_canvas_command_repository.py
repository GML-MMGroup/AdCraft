"""Atomic SQLite persistence for Agent Canvas command control."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any, Callable, cast
from uuid import uuid4

from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.engine import Connection, RowMapping
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.persistence.agent_canvas_codex_text import edit_text_document
from app.persistence.agent_canvas_executor_repository import (
    RUN_BILLING_MESSAGE,
    RUN_BILLING_REQUIRED,
)
from app.persistence.agent_canvas_node_revision_write import node_revision_values
from app.persistence.agent_canvas_repository import _binding_from_row, reconcile_editing_manifests
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasActionReceiptRow,
    AgentCanvasBindingRow,
    AgentCanvasChatEntryRow,
    AgentCanvasChatTurnRow,
    AgentCanvasCommandOperationResultRow,
    AgentCanvasCommandPlanRow,
    AgentCanvasGuidedActionRow,
    AgentCanvasIdempotencyRow,
    AgentCanvasNodeRow,
    AgentCanvasWorkflowRow,
)
from app.schemas.agent_canvas_commands import AgentPlacementHintV2
from app.schemas.agent_canvas_conversation import AgentActionReceiptV2
from app.schemas.agent_runtime import (
    AgentCommandPlanCreateV2,
    AgentCommandPlanV2,
    AgentOperationResultV2,
)
from app.schemas.v2_persistence import V2EventInsert
from app.services.agent_canvas_authoring_validation import (
    BindingValidationState,
    validate_node_binding,
    validate_node_patch,
)


ModelSelectionValidator = Callable[[str, str, str | None], object]
PENDING_COMMAND_RUN = {"run_admission_pending", "execution_cancelling"}
CANVAS_CHANGED = "The canvas changed after you confirmed. Check the nodes and run them again."


class AgentCanvasCommandRepository:
    """Own immutable command plans and all-or-nothing semantic application."""

    def __init__(
        self,
        database: V2Database,
        events: EventRepository,
        *,
        model_selection_validator: ModelSelectionValidator | None = None,
    ) -> None:
        if events.database is not database:
            raise ValueError("Command and event repositories must share one database.")
        self._database = database
        self._events = events
        self._model_selection_validator = model_selection_validator

    @property
    def database(self) -> V2Database:
        return self._database

    def _validate_model_selection(
        self,
        node_type: str,
        model_selection_mode: str,
        model_ref: str | None,
    ) -> None:
        if self._model_selection_validator is not None:
            self._model_selection_validator(node_type, model_selection_mode, model_ref)

    def create_or_get_plan(
        self,
        plan: AgentCommandPlanCreateV2,
        *,
        idempotency_key: str,
    ) -> tuple[AgentCommandPlanV2, bool]:
        if not idempotency_key:
            raise _error("idempotency_key_required", "Idempotency-Key is required.")
        request_json = _dump(plan.model_dump(mode="json"))
        request_fingerprint = _digest(request_json)
        operation_fingerprint = _digest(
            _dump([operation.model_dump(mode="json") for operation in plan.operations])
        )
        now = _now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    existing = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.workflow_id == plan.workflow_id,
                                AgentCanvasCommandPlanRow.idempotency_key == idempotency_key,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is not None:
                        if str(existing["request_fingerprint"]) != request_fingerprint:
                            raise _error(
                                "idempotency_conflict",
                                "Idempotency key was reused with a different plan.",
                            )
                        connection.commit()
                        return _plan_from_row(existing), False
                    _require_workflow_revision(
                        connection,
                        plan.workflow_id,
                        plan.base_workflow_revision,
                    )
                    plan_id = f"plan_{uuid4().hex}"
                    status = "pending_confirmation" if plan.confirmation_required else "applying"
                    values = {
                        "plan_id": plan_id,
                        "workflow_id": plan.workflow_id,
                        "conversation_id": plan.conversation_id,
                        "source_turn_id": plan.source_turn_id,
                        "context_snapshot_id": plan.context_snapshot_id,
                        "base_workflow_revision": plan.base_workflow_revision,
                        "expires_at": plan.expires_at.isoformat(),
                        "operations_json": _dump(
                            [
                                operation.model_dump(mode="json", exclude_unset=True)
                                for operation in plan.operations
                            ]
                        ),
                        "operation_fingerprint": operation_fingerprint,
                        "risk": plan.risk,
                        "confirmation_required": plan.confirmation_required,
                        "status": status,
                        "continuation_requested": plan.continuation_requested,
                        "target_summary": plan.target_summary,
                        "supersedes_plan_id": None,
                        "replacement_plan_id": None,
                        "actor": "agent",
                        "idempotency_key": idempotency_key,
                        "request_fingerprint": request_fingerprint,
                        "created_at": now,
                        "updated_at": now,
                    }
                    connection.execute(insert(AgentCanvasCommandPlanRow).values(**values))
                    stored = _plan_from_mapping(values)
                    self._append_timeline(
                        connection,
                        conversation_id=plan.conversation_id,
                        workflow_id=plan.workflow_id,
                        entry_type="command_plan",
                        content=plan.target_summary or "Agent command plan",
                        metadata={"command_plan": stored.model_dump(mode="json")},
                        created_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=plan.workflow_id,
                            event_type="agent_command_plan_created",
                            created_at=now,
                            payload={
                                "plan_id": plan_id,
                                "risk": plan.risk,
                                "status": status,
                            },
                        ),
                    )
                    connection.commit()
                    return stored, True
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except (IntegrityError, SQLAlchemyError) as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error

    def get_plan(self, plan_id: str) -> AgentCommandPlanV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasCommandPlanRow).where(
                            AgentCanvasCommandPlanRow.plan_id == plan_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error
        if row is None:
            raise _error(
                "agent_command_plan_not_found",
                "Agent command plan was not found.",
            )
        return _plan_from_row(row)

    def list_plans_by_status(
        self,
        status: str,
    ) -> tuple[AgentCommandPlanV2, ...]:
        try:
            with self._database.engine.connect() as connection:
                rows = (
                    connection.execute(
                        select(AgentCanvasCommandPlanRow)
                        .where(AgentCanvasCommandPlanRow.status == status)
                        .order_by(
                            AgentCanvasCommandPlanRow.created_at.asc(),
                            AgentCanvasCommandPlanRow.plan_id.asc(),
                        )
                    )
                    .mappings()
                    .all()
                )
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error
        return tuple(_plan_from_row(row) for row in rows)

    def fail_applying_plan(
        self,
        plan_id: str,
        *,
        error_code: str,
        error_message: str,
    ) -> AgentActionReceiptV2:
        now = _now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    plan_row = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.plan_id == plan_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if plan_row is None:
                        raise _error(
                            "agent_command_plan_not_found",
                            "Agent command plan was not found.",
                        )
                    existing_payload = connection.execute(
                        select(AgentCanvasActionReceiptRow.receipt_json).where(
                            AgentCanvasActionReceiptRow.plan_id == plan_id
                        )
                    ).scalar_one_or_none()
                    if existing_payload is not None:
                        connection.commit()
                        return AgentActionReceiptV2.model_validate_json(str(existing_payload))
                    if str(plan_row["status"]) != "applying":
                        raise _error(
                            "agent_command_plan_already_resolved",
                            "Agent command plan is already resolved.",
                        )
                    workflow_revision = connection.execute(
                        select(AgentCanvasWorkflowRow.revision).where(
                            AgentCanvasWorkflowRow.workflow_id == plan_row["workflow_id"]
                        )
                    ).scalar_one_or_none()
                    if workflow_revision is None:
                        raise _error("workflow_not_found", "Workflow was not found.")
                    receipt = AgentActionReceiptV2(
                        receipt_id=f"receipt_{uuid4().hex}",
                        workflow_id=str(plan_row["workflow_id"]),
                        plan_id=plan_id,
                        status="failed",
                        summary="The requested canvas changes could not be recovered.",
                        workflow_revision=int(workflow_revision),
                        error_code=error_code,
                        error_message=error_message,
                    )
                    connection.execute(
                        update(AgentCanvasCommandPlanRow)
                        .where(AgentCanvasCommandPlanRow.plan_id == plan_id)
                        .values(status="failed", updated_at=now)
                    )
                    connection.execute(
                        insert(AgentCanvasActionReceiptRow).values(
                            receipt_id=receipt.receipt_id,
                            workflow_id=receipt.workflow_id,
                            plan_id=receipt.plan_id,
                            action_id=None,
                            receipt_json=receipt.model_dump_json(),
                            created_at=now,
                        )
                    )
                    self._append_timeline(
                        connection,
                        conversation_id=str(plan_row["conversation_id"]),
                        workflow_id=receipt.workflow_id,
                        entry_type="action_receipt",
                        content=receipt.summary,
                        metadata={"action_receipt": receipt.model_dump(mode="json")},
                        created_at=now,
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=receipt.workflow_id,
                            event_type="agent_command_plan_failed",
                            created_at=now,
                            payload={
                                "plan_id": plan_id,
                                "error_code": error_code,
                            },
                        ),
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=receipt.workflow_id,
                            event_type="agent_action_receipt_created",
                            created_at=now,
                            payload={
                                "receipt_id": receipt.receipt_id,
                                "plan_id": plan_id,
                                "revision": receipt.workflow_revision,
                            },
                        ),
                    )
                    connection.commit()
                    return receipt
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except (IntegrityError, SQLAlchemyError) as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command recovery failure could not be stored.",
            ) from error

    def begin_confirmed_plan(
        self,
        plan_id: str,
        *,
        expected_revision: int,
    ) -> AgentCommandPlanV2:
        now = _now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    row = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.plan_id == plan_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _error(
                            "agent_command_plan_not_found",
                            "Agent command plan was not found.",
                        )
                    plan = _plan_from_row(row)
                    if plan.status == "applied" or (
                        plan.actor == "user" and plan.status in {"applying", "failed"}
                    ):
                        connection.commit()
                        return plan
                    if plan.status != "pending_confirmation":
                        raise _error(
                            "agent_command_plan_already_resolved",
                            "Agent command plan is already resolved.",
                        )
                    if plan.expires_at <= datetime.now(timezone.utc):
                        raise _error(
                            "agent_command_plan_expired",
                            "Agent command plan has expired.",
                        )
                    _require_workflow_revision(
                        connection,
                        plan.workflow_id,
                        expected_revision,
                    )
                    connection.execute(
                        update(AgentCanvasCommandPlanRow)
                        .where(AgentCanvasCommandPlanRow.plan_id == plan_id)
                        .values(status="applying", actor="user", updated_at=now)
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error
        return self.get_plan(plan_id)

    def reject_plan(
        self,
        plan_id: str,
        *,
        expected_revision: int,
    ) -> AgentCommandPlanV2:
        now = _now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    row = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.plan_id == plan_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _error(
                            "agent_command_plan_not_found",
                            "Agent command plan was not found.",
                        )
                    plan = _plan_from_row(row)
                    if plan.status == "rejected":
                        connection.commit()
                        return plan
                    if plan.status != "pending_confirmation":
                        raise _error(
                            "agent_command_plan_already_resolved",
                            "Agent command plan is already resolved.",
                        )
                    _require_workflow_revision(
                        connection,
                        plan.workflow_id,
                        expected_revision,
                    )
                    connection.execute(
                        update(AgentCanvasCommandPlanRow)
                        .where(AgentCanvasCommandPlanRow.plan_id == plan_id)
                        .values(status="rejected", actor="user", updated_at=now)
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=plan.workflow_id,
                            event_type="agent_command_plan_rejected",
                            created_at=now,
                            payload={"plan_id": plan_id},
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error
        return self.get_plan(plan_id)

    def link_replacement_plan(
        self,
        original_plan_id: str,
        replacement_plan_id: str,
        *,
        transfer_confirmation: bool,
    ) -> AgentCommandPlanV2:
        now = _now()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    original = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.plan_id == original_plan_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    replacement = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.plan_id == replacement_plan_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if original is None or replacement is None:
                        raise _error(
                            "agent_command_plan_not_found",
                            "Agent command plan was not found.",
                        )
                    existing_replacement = original["replacement_plan_id"]
                    if (
                        existing_replacement is not None
                        and str(existing_replacement) != replacement_plan_id
                    ):
                        raise _error(
                            "agent_command_replan_exhausted",
                            "Agent command conflict replan was already used.",
                        )
                    connection.execute(
                        update(AgentCanvasCommandPlanRow)
                        .where(AgentCanvasCommandPlanRow.plan_id == original_plan_id)
                        .values(
                            status="superseded",
                            replacement_plan_id=replacement_plan_id,
                            updated_at=now,
                        )
                    )
                    replacement_status = (
                        "applying" if transfer_confirmation else str(replacement["status"])
                    )
                    connection.execute(
                        update(AgentCanvasCommandPlanRow)
                        .where(AgentCanvasCommandPlanRow.plan_id == replacement_plan_id)
                        .values(
                            status=replacement_status,
                            supersedes_plan_id=original_plan_id,
                            actor="user" if transfer_confirmation else "agent",
                            updated_at=now,
                        )
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=str(original["workflow_id"]),
                            event_type=(
                                "agent_command_plan_replanned"
                                if transfer_confirmation
                                else "agent_command_confirmation_invalidated"
                            ),
                            created_at=now,
                            payload={
                                "original_plan_id": original_plan_id,
                                "replacement_plan_id": replacement_plan_id,
                                "confirmation_transferred": transfer_confirmation,
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error
        return self.get_plan(replacement_plan_id)

    def get_receipt_for_plan(
        self,
        plan_id: str,
        *,
        required: bool = True,
    ) -> AgentActionReceiptV2 | None:
        try:
            with self._database.engine.connect() as connection:
                payload = connection.execute(
                    select(AgentCanvasActionReceiptRow.receipt_json).where(
                        AgentCanvasActionReceiptRow.plan_id == plan_id
                    )
                ).scalar_one_or_none()
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Agent command storage failed.",
            ) from error
        if payload is None:
            if required:
                raise _error(
                    "agent_action_receipt_not_found",
                    "Agent action receipt was not found.",
                )
            return None
        return AgentActionReceiptV2.model_validate_json(str(payload))

    def apply_plan_transaction(
        self,
        plan: AgentCommandPlanV2,
        *,
        expected_revision: int,
    ) -> AgentActionReceiptV2:
        now = _now()
        operation_results: list[AgentOperationResultV2] = []
        created_node_ids: list[str] = []
        updated_node_ids: list[str] = []
        deleted_node_ids: list[str] = []
        removed_assets: set[str] = set()
        removed_bindings = []
        created_binding_ids: list[str] = []
        deleted_binding_ids: list[str] = []
        run_node_ids: list[str] = []
        resolved_nodes: dict[str, str] = {}
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    plans = AgentCanvasCommandPlanRow
                    receipts = AgentCanvasActionReceiptRow
                    stored = connection.execute(
                        select(plans.status, receipts.receipt_json)
                        .outerjoin(receipts, plans.plan_id == receipts.plan_id)
                        .where(plans.plan_id == plan.plan_id)
                    ).one_or_none()
                    if stored is None:
                        raise _error(
                            "agent_command_plan_not_found",
                            "Agent command plan was not found.",
                        )
                    if stored.receipt_json:
                        connection.commit()
                        return AgentActionReceiptV2.model_validate_json(stored.receipt_json)
                    if stored.status != "applying":
                        raise _error(
                            "agent_command_plan_already_resolved",
                            "Agent command plan is already resolved.",
                        )
                    current_revision = _require_workflow_revision(
                        connection,
                        plan.workflow_id,
                        expected_revision,
                    )
                    # Read pins from the accepted turn, never from model-authored operations.
                    request_json = connection.execute(
                        select(AgentCanvasChatTurnRow.request_json).where(
                            AgentCanvasChatTurnRow.turn_id == plan.source_turn_id,
                            AgentCanvasChatTurnRow.workflow_id == plan.workflow_id,
                        )
                    ).scalar_one_or_none()
                    pins = {
                        item["node_id"]: item["version_id"]
                        for item in json.loads(request_json or "{}").get("media_references") or ()
                        if item["node_id"] is not None
                    }
                    for operation in plan.operations:
                        operation_type = operation.operation_type
                        if operation_type == "create_draft_node":
                            self._validate_model_selection(
                                operation.node_type,
                                operation.model_selection_mode,
                                operation.model_ref,
                            )
                            node_id = f"node_{uuid4().hex}"
                            connection.execute(
                                insert(AgentCanvasNodeRow).values(
                                    node_id=node_id,
                                    workflow_id=plan.workflow_id,
                                    node_type=operation.node_type,
                                    creative_role=operation.creative_role,
                                    role_contract_version="ad-media-role-v1",
                                    execution_mode="generative",
                                    title=operation.title,
                                    status=("ready" if operation.node_type == "text" else "draft"),
                                    summary_prompt=operation.summary_prompt,
                                    generation_prompt=operation.generation_prompt,
                                    structured_content_json=_dump(operation.structured_content),
                                    model_selection_mode=operation.model_selection_mode,
                                    model_ref=operation.model_ref,
                                    parameters_json=_dump(operation.parameters),
                                    prompt_context_snapshot_id=None,
                                    output_asset_id=None,
                                    position_x=0.0,
                                    position_y=0.0,
                                    revision=1,
                                    error_json=None,
                                    created_at=now,
                                    updated_at=now,
                                )
                            )
                            resolved_nodes[operation.operation_id] = node_id
                            created_node_ids.append(node_id)
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                node_id=node_id,
                                status="applied",
                            )
                        elif operation_type == "patch_editable_node":
                            node_id = _resolve_node_ref(
                                connection,
                                plan.workflow_id,
                                operation.node,
                                resolved_nodes,
                            )
                            current = _require_node(
                                connection,
                                plan.workflow_id,
                                node_id,
                            )
                            changes = operation.model_dump(
                                mode="python",
                                exclude_unset=True,
                                exclude={"operation_id", "operation_type", "node"},
                            )
                            current_values = {
                                "title": current["title"],
                                "summary_prompt": current["summary_prompt"],
                                "generation_prompt": current["generation_prompt"],
                                "structured_content": json.loads(
                                    str(current["structured_content_json"])
                                ),
                                "model_selection_mode": current["model_selection_mode"],
                                "model_ref": current["model_ref"],
                                "parameters": json.loads(str(current["parameters_json"])),
                            }
                            next_status = validate_node_patch(
                                status=str(current["status"]),
                                node_type=str(current["node_type"]),
                                current=current_values,
                                changes=changes,
                            )
                            values = {
                                **{
                                    field: value
                                    for field, value in changes.items()
                                    if field
                                    in {
                                        "title",
                                        "summary_prompt",
                                        "generation_prompt",
                                        "model_selection_mode",
                                        "model_ref",
                                    }
                                },
                                "status": next_status,
                                "revision": int(current["revision"]) + 1,
                                "updated_at": now,
                            }
                            if "structured_content" in changes:
                                edit_text_document(
                                    connection,
                                    current,
                                    changes["structured_content"],
                                    values["revision"],
                                    now,
                                )
                                values["structured_content_json"] = _dump(
                                    changes["structured_content"]
                                )
                            if "parameters" in changes:
                                values["parameters_json"] = _dump(changes["parameters"])
                            self._validate_model_selection(
                                str(current["node_type"]),
                                cast(
                                    str,
                                    values.get(
                                        "model_selection_mode",
                                        current["model_selection_mode"],
                                    ),
                                ),
                                cast(
                                    str | None,
                                    values.get("model_ref", current["model_ref"]),
                                ),
                            )
                            if "generation_prompt" in changes:
                                metadata = json.loads(str(current["metadata_json"]))
                                prompt = changes["generation_prompt"]
                                if prompt:
                                    from app.schemas.agent_canvas_role_prompt_preparation import (
                                        EditablePromptProjectionV1,
                                    )

                                    prior = metadata.get("editable_prompt_projection", {})
                                    metadata["editable_prompt_projection"] = (
                                        EditablePromptProjectionV1(
                                            text=prompt,
                                            locale=prior.get("locale", "und"),
                                            source="agent_authored",
                                            revision=int(current["revision"]) + 1,
                                            prompt_digest="sha256:"
                                            + hashlib.sha256(prompt.encode()).hexdigest(),
                                        ).model_dump(mode="json")
                                    )
                                else:
                                    metadata.pop("editable_prompt_projection", None)
                                metadata.pop("guided_review_node_revision", None)
                                values["metadata_json"] = _dump(metadata)
                            values = node_revision_values(
                                current,
                                values,
                                intent="author" if "generation_prompt" in changes else "carry",
                            )
                            connection.execute(
                                update(AgentCanvasNodeRow)
                                .where(
                                    AgentCanvasNodeRow.workflow_id == plan.workflow_id,
                                    AgentCanvasNodeRow.node_id == node_id,
                                )
                                .values(**values)
                            )
                            updated_node_ids.append(node_id)
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                node_id=node_id,
                                status="applied",
                            )
                        elif operation_type == "create_binding":
                            (
                                source_kind,
                                source_node_id,
                                source_asset_id,
                                source_asset_version_id,
                            ) = _resolve_binding_source(
                                connection,
                                plan.workflow_id,
                                operation.source,
                                resolved_nodes,
                            )
                            target_node_id = _resolve_node_ref(
                                connection,
                                plan.workflow_id,
                                operation.target,
                                resolved_nodes,
                            )
                            target_node = _require_node(
                                connection,
                                plan.workflow_id,
                                target_node_id,
                            )
                            if source_kind == "image_asset":
                                if operation.binding_kind != "image_reference":
                                    raise _error(
                                        "binding_media_incompatible",
                                        "Binding kind is incompatible with the source media.",
                                    )
                            else:
                                source_node = _require_node(
                                    connection,
                                    plan.workflow_id,
                                    cast(str, source_node_id),
                                )
                                binding_rows = connection.execute(
                                    select(AgentCanvasBindingRow).where(
                                        AgentCanvasBindingRow.workflow_id == plan.workflow_id
                                    )
                                ).mappings()
                                validate_node_binding(
                                    bindings=tuple(
                                        BindingValidationState(
                                            source_node_id=cast(
                                                str | None,
                                                row["source_node_id"],
                                            ),
                                            target_node_id=str(row["target_node_id"]),
                                            binding_kind=str(row["input_role"]),
                                        )
                                        for row in binding_rows
                                    ),
                                    source_node_id=cast(str, source_node_id),
                                    source_node_type=str(source_node["node_type"]),
                                    source_semantic_role=str(source_node["creative_role"]),
                                    target_node_id=target_node_id,
                                    target_node_type=str(target_node["node_type"]),
                                    binding_kind=_input_role_for_binding_kind(
                                        operation.binding_kind
                                    ),
                                )
                            self._validate_model_selection(
                                str(target_node["node_type"]),
                                str(target_node["model_selection_mode"]),
                                cast(str | None, target_node["model_ref"]),
                            )
                            binding_id = f"binding_{uuid4().hex}"
                            metadata = (
                                {"chat_media_version_id": pins[source_node_id]}
                                if source_node_id in pins
                                else {}
                            )
                            connection.execute(
                                insert(AgentCanvasBindingRow).values(
                                    binding_id=binding_id,
                                    workflow_id=plan.workflow_id,
                                    source_kind=source_kind,
                                    source_node_id=source_node_id,
                                    source_asset_id=source_asset_id,
                                    source_asset_version_id=source_asset_version_id,
                                    target_node_id=target_node_id,
                                    input_role=_input_role_for_binding_kind(operation.binding_kind),
                                    enabled=True,
                                    order_index=operation.display_order,
                                    label=None,
                                    metadata_json=_dump(metadata),
                                    created_at=now,
                                    updated_at=now,
                                )
                            )
                            created_binding_ids.append(binding_id)
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                binding_id=binding_id,
                                status="applied",
                            )
                        elif operation_type == "patch_binding":
                            current = (
                                connection.execute(
                                    select(AgentCanvasBindingRow).where(
                                        AgentCanvasBindingRow.workflow_id == plan.workflow_id,
                                        AgentCanvasBindingRow.binding_id == operation.binding_id,
                                    )
                                )
                                .mappings()
                                .one_or_none()
                            )
                            if current is None:
                                raise _error(
                                    "canvas_binding_not_found",
                                    "Canvas binding was not found.",
                                )
                            values: dict[str, object] = {"updated_at": now}
                            if operation.enabled is not None:
                                values["enabled"] = operation.enabled
                            if operation.display_order is not None:
                                values["order_index"] = operation.display_order
                            connection.execute(
                                update(AgentCanvasBindingRow)
                                .where(
                                    AgentCanvasBindingRow.workflow_id == plan.workflow_id,
                                    AgentCanvasBindingRow.binding_id == operation.binding_id,
                                )
                                .values(**values)
                            )
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                binding_id=operation.binding_id,
                                status="applied",
                            )
                        elif operation_type == "delete_binding":
                            deleted = (
                                connection.execute(
                                    delete(AgentCanvasBindingRow)
                                    .where(
                                        AgentCanvasBindingRow.workflow_id == plan.workflow_id,
                                        AgentCanvasBindingRow.binding_id == operation.binding_id,
                                    )
                                    .returning(AgentCanvasBindingRow)
                                )
                                .mappings()
                                .one_or_none()
                            )
                            if deleted is None:
                                raise _error(
                                    "canvas_binding_not_found",
                                    "Canvas binding was not found.",
                                )
                            removed_bindings.append(_binding_from_row(deleted))
                            deleted_binding_ids.append(operation.binding_id)
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                binding_id=operation.binding_id,
                                status="applied",
                            )
                        elif operation_type == "delete_node":
                            node_id = _resolve_node_ref(
                                connection,
                                plan.workflow_id,
                                operation.node,
                                resolved_nodes,
                            )
                            connection.execute(
                                delete(AgentCanvasBindingRow).where(
                                    AgentCanvasBindingRow.workflow_id == plan.workflow_id,
                                    (AgentCanvasBindingRow.source_node_id == node_id)
                                    | (AgentCanvasBindingRow.target_node_id == node_id),
                                )
                            )
                            asset_id = connection.scalar(
                                select(AgentCanvasNodeRow.output_asset_id).where(
                                    AgentCanvasNodeRow.node_id == node_id
                                )
                            )
                            if asset_id:
                                removed_assets.add(asset_id)
                            deleted = connection.execute(
                                delete(AgentCanvasNodeRow).where(
                                    AgentCanvasNodeRow.workflow_id == plan.workflow_id,
                                    AgentCanvasNodeRow.node_id == node_id,
                                )
                            )
                            if deleted.rowcount != 1:
                                raise _error(
                                    "canvas_node_not_found",
                                    "Canvas node was not found.",
                                )
                            deleted_node_ids.append(node_id)
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                node_id=node_id,
                                status="applied",
                            )
                        elif operation_type == "request_node_run":
                            node_id = _resolve_node_ref(
                                connection,
                                plan.workflow_id,
                                operation.node,
                                resolved_nodes,
                            )
                            run_node_ids.append(node_id)
                            result = AgentOperationResultV2(
                                operation_id=operation.operation_id,
                                node_id=node_id,
                                status="failed",
                                error_code="run_admission_pending",
                            )
                        else:
                            raise _error(
                                "agent_command_operation_not_supported",
                                f"Operation {operation_type} is not implemented.",
                            )
                        operation_results.append(result)
                    if deleted_node_ids or deleted_binding_ids or created_binding_ids:
                        reconcile_editing_manifests(
                            connection,
                            plan.workflow_id,
                            now,
                            removed_assets=removed_assets,
                            removed=tuple(removed_bindings),
                        )
                    # A run-only command advances the revision only on admission.
                    next_revision = current_revision
                    if len(run_node_ids) != len(plan.operations):
                        next_revision = _advance_revision(connection, plan.workflow_id, now)
                    for result in operation_results:
                        connection.execute(
                            insert(AgentCanvasCommandOperationResultRow).values(
                                plan_id=plan.plan_id,
                                operation_id=result.operation_id,
                                result_json=result.model_dump_json(),
                                created_at=now,
                            )
                        )
                    receipt = AgentActionReceiptV2(
                        receipt_id=f"receipt_{plan.plan_id}",
                        workflow_id=plan.workflow_id,
                        plan_id=plan.plan_id,
                        actor_kind=plan.actor,
                        idempotency_key=plan.idempotency_key,
                        status="applied",
                        summary=_receipt_summary(tuple(created_node_ids)),
                        created_node_ids=tuple(created_node_ids),
                        updated_node_ids=tuple(updated_node_ids),
                        deleted_node_ids=tuple(deleted_node_ids),
                        created_binding_ids=tuple(created_binding_ids),
                        deleted_binding_ids=tuple(deleted_binding_ids),
                        operation_results=tuple(operation_results),
                        workflow_revision=next_revision,
                        before_workflow_revision=current_revision,
                        placement_hints=_placement_hints_for(
                            plan.operations,
                            operation_results,
                        ),
                    )
                    if run_node_ids:
                        receipt = _run_receipt(receipt, (), "run_admission_pending")
                    connection.execute(
                        insert(AgentCanvasActionReceiptRow).values(
                            receipt_id=receipt.receipt_id,
                            workflow_id=receipt.workflow_id,
                            plan_id=receipt.plan_id,
                            action_id=None,
                            receipt_json=receipt.model_dump_json(),
                            created_at=now,
                        )
                    )
                    self._append_timeline(
                        connection,
                        conversation_id=plan.conversation_id,
                        workflow_id=plan.workflow_id,
                        entry_type="action_receipt",
                        content=receipt.summary,
                        metadata={"action_receipt": receipt.model_dump(mode="json")},
                        created_at=now,
                    )
                    if not run_node_ids:
                        self._finish_plan(connection, receipt, now)
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=plan.workflow_id,
                            event_type="agent_action_receipt_created",
                            created_at=now,
                            payload={
                                "receipt_id": receipt.receipt_id,
                                "plan_id": plan.plan_id,
                                "revision": next_revision,
                            },
                        ),
                    )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except (IntegrityError, SQLAlchemyError) as error:
            raise _error(
                "agent_command_transaction_failed",
                "Agent command transaction failed.",
            ) from error
        return receipt

    def _finish_plan(self, connection: Connection, receipt: AgentActionReceiptV2, now: str) -> None:
        failed = receipt.status == "not_applied"
        connection.execute(
            update(AgentCanvasCommandPlanRow)
            .where(AgentCanvasCommandPlanRow.plan_id == receipt.plan_id)
            .values(status="failed" if failed else "applied", updated_at=now)
        )
        self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=receipt.workflow_id,
                event_type="agent_command_plan_failed" if failed else "agent_command_plan_applied",
                created_at=now,
                payload={
                    "plan_id": receipt.plan_id,
                    "revision": receipt.workflow_revision,
                    **({"error_code": receipt.error_code} if receipt.error_code else {}),
                },
            ),
        )

    def update_receipt_run_outcome(
        self,
        plan_id: str,
        *,
        queued_execution_ids: tuple[str, ...],
        error_code: str | None,
    ) -> AgentActionReceiptV2:
        try:
            with self._database.engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                receipts = AgentCanvasActionReceiptRow
                payload = connection.scalar(
                    select(receipts.receipt_json).where(receipts.plan_id == plan_id)
                )
                if not payload:
                    raise _error(
                        "agent_action_receipt_not_found",
                        "Agent action receipt was not found.",
                    )
                receipt = AgentActionReceiptV2.model_validate_json(payload)
                if (
                    receipt.error_code not in PENDING_COMMAND_RUN
                    or receipt.error_code == error_code
                ):
                    return receipt
                now = _now()
                if (
                    queued_execution_ids
                    and receipt.before_workflow_revision == receipt.workflow_revision
                ):
                    receipt.workflow_revision = _advance_revision(
                        connection, receipt.workflow_id, now
                    )
                updated = _run_receipt(receipt, queued_execution_ids, error_code)
                if error_code not in PENDING_COMMAND_RUN:
                    self._finish_plan(connection, updated, now)
                results = AgentCanvasCommandOperationResultRow
                for item in updated.operation_results:
                    if item.status != "applied":
                        connection.execute(
                            update(results)
                            .where(
                                results.plan_id == plan_id,
                                results.operation_id == item.operation_id,
                            )
                            .values(result_json=item.model_dump_json())
                        )
                connection.execute(
                    update(receipts)
                    .where(receipts.plan_id == plan_id)
                    .values(receipt_json=updated.model_dump_json())
                )
                entry = AgentCanvasChatEntryRow
                connection.execute(
                    update(entry)
                    .where(
                        entry.workflow_id == updated.workflow_id,
                        entry.entry_type == "action_receipt",
                        func.json_extract(entry.metadata_json, "$.action_receipt.receipt_id")
                        == updated.receipt_id,
                    )
                    .values(
                        content=updated.summary,
                        metadata_json=func.json_set(
                            entry.metadata_json,
                            "$.action_receipt",
                            func.json(updated.model_dump_json()),
                        ),
                    )
                )
                return updated
        except SQLAlchemyError as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Receipt storage failed.",
            ) from error

    def store_receipt(self, receipt: AgentActionReceiptV2) -> AgentActionReceiptV2:
        now = _now()
        payload = receipt.model_dump_json()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    existing = (
                        connection.execute(
                            select(AgentCanvasActionReceiptRow).where(
                                AgentCanvasActionReceiptRow.receipt_id == receipt.receipt_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is not None:
                        stored = AgentActionReceiptV2.model_validate_json(
                            str(existing["receipt_json"])
                        )
                        if stored != receipt:
                            raise _error(
                                "idempotency_conflict",
                                "Receipt identifier was reused.",
                            )
                        connection.commit()
                        return stored
                    connection.execute(
                        insert(AgentCanvasActionReceiptRow).values(
                            receipt_id=receipt.receipt_id,
                            workflow_id=receipt.workflow_id,
                            plan_id=receipt.plan_id,
                            action_id=receipt.action_id,
                            receipt_json=payload,
                            created_at=now,
                        )
                    )
                    plan_row = (
                        connection.execute(
                            select(AgentCanvasCommandPlanRow).where(
                                AgentCanvasCommandPlanRow.plan_id == receipt.plan_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                        if receipt.plan_id is not None
                        else None
                    )
                    conversation_id = (
                        str(plan_row["conversation_id"]) if plan_row is not None else None
                    )
                    if conversation_id is None and receipt.action_id is not None:
                        conversation_id = connection.execute(
                            select(AgentCanvasChatTurnRow.conversation_id).where(
                                AgentCanvasChatTurnRow.turn_id == receipt.action_id
                            )
                        ).scalar_one_or_none()
                    if conversation_id is None and receipt.action_id is not None:
                        conversation_id = connection.execute(
                            select(AgentCanvasChatTurnRow.conversation_id)
                            .join(
                                AgentCanvasGuidedActionRow,
                                AgentCanvasGuidedActionRow.creating_turn_id
                                == AgentCanvasChatTurnRow.turn_id,
                            )
                            .where(AgentCanvasGuidedActionRow.action_id == receipt.action_id)
                        ).scalar_one_or_none()
                    if conversation_id is not None:
                        self._append_timeline(
                            connection,
                            conversation_id=str(conversation_id),
                            workflow_id=receipt.workflow_id,
                            entry_type="action_receipt",
                            content=receipt.summary,
                            metadata={"action_receipt": receipt.model_dump(mode="json")},
                            created_at=now,
                        )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=receipt.workflow_id,
                            event_type="agent_action_receipt_created",
                            created_at=now,
                            payload={
                                "receipt_id": receipt.receipt_id,
                                "plan_id": receipt.plan_id,
                                "revision": receipt.workflow_revision,
                            },
                        ),
                    )
                    connection.commit()
                    return receipt
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except (IntegrityError, SQLAlchemyError) as error:
            raise _error(
                "agent_command_storage_unavailable",
                "Receipt storage failed.",
            ) from error

    @staticmethod
    def _append_timeline(
        connection: Connection,
        *,
        conversation_id: str,
        workflow_id: str,
        entry_type: str,
        content: str,
        metadata: dict[str, Any],
        created_at: str,
    ) -> None:
        next_sequence = (
            int(
                connection.execute(
                    select(func.coalesce(func.max(AgentCanvasChatEntryRow.sequence_no), 0)).where(
                        AgentCanvasChatEntryRow.conversation_id == conversation_id
                    )
                ).scalar_one()
            )
            + 1
        )
        connection.execute(
            insert(AgentCanvasChatEntryRow).values(
                entry_id=f"entry_{uuid4().hex}",
                conversation_id=conversation_id,
                workflow_id=workflow_id,
                sequence_no=next_sequence,
                entry_type=entry_type,
                speaker=None,
                content=content,
                metadata_json=_dump(metadata),
                created_at=created_at,
            )
        )


def _resolve_node_ref(
    connection: Connection,
    workflow_id: str,
    reference: Any,
    operation_results: dict[str, str],
) -> str:
    if reference.kind == "operation_result":
        node_id = operation_results.get(reference.operation_id)
        if node_id is None:
            raise _error(
                "agent_command_operation_reference_invalid",
                "Operation result does not resolve to a node.",
            )
        return node_id
    _require_node(connection, workflow_id, reference.node_id)
    return str(reference.node_id)


def _input_role_for_binding_kind(binding_kind: object) -> str:
    return {
        "brief_context": "text_context",
        "script_context": "text_context",
        "text_context": "text_context",
        "image_reference": "image_reference",
        "video_reference": "video_reference",
        "audio_reference": "audio_reference",
    }.get(str(binding_kind), "text_context")


def _resolve_binding_source(
    connection: Connection,
    workflow_id: str,
    reference: Any,
    operation_results: dict[str, str],
) -> tuple[str, str | None, str | None, str | None]:
    if reference.kind == "image_asset":
        if not reference.version_id:
            raise _error(
                "canvas_asset_reference_version_required",
                "Direct asset bindings require an immutable asset version.",
            )
        return "image_asset", None, str(reference.asset_id), reference.version_id
    return (
        "node_output",
        _resolve_node_ref(connection, workflow_id, reference, operation_results),
        None,
        None,
    )


def _creative_role(value: object) -> str:
    return {
        "generation_brief": "creative_brief",
        "generic_text": "general_text",
        "advertising_script": "script",
        "generic_image": "general_image",
        "uploaded_image": "general_image",
        "product_main": "product",
        "product_view_board": "product",
        "prop_main": "prop",
        "character_main": "character",
        "character_turnaround": "character",
        "scene_design_board": "scene",
        "storyboard_grid": "storyboard_sequence",
        "generic_video": "general_video",
        "uploaded_video": "general_video",
        "storyboard_video_segment": "storyboard_video",
        "generic_audio": "general_audio",
        "uploaded_audio": "general_audio",
        "final_composition": "editing",
    }.get(str(value), str(value))


def _require_node(
    connection: Connection,
    workflow_id: str,
    node_id: str,
) -> RowMapping:
    row = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise _error("canvas_node_not_found", "Canvas node was not found.")
    return row


def _require_workflow_revision(
    connection: Connection,
    workflow_id: str,
    expected_revision: int,
) -> int:
    revision = connection.execute(
        select(AgentCanvasWorkflowRow.revision).where(
            AgentCanvasWorkflowRow.workflow_id == workflow_id
        )
    ).scalar_one_or_none()
    if revision is None:
        raise _error("workflow_not_found", "Workflow was not found.")
    if int(revision) != expected_revision:
        raise _error(
            "workflow_revision_conflict",
            "Workflow revision does not match the current revision.",
        )
    return int(revision)


def _advance_revision(connection: Connection, workflow_id: str, now: str) -> int:
    workflow = AgentCanvasWorkflowRow
    return connection.execute(
        update(workflow)
        .where(workflow.workflow_id == workflow_id)
        .values(revision=workflow.revision + 1, updated_at=now)
        .returning(workflow.revision)
    ).scalar_one()


def _run_receipt(
    receipt: AgentActionReceiptV2,
    executions: tuple[str, ...],
    error_code: str | None,
) -> AgentActionReceiptV2:
    status = "applied"
    summary = _receipt_summary(receipt.created_node_ids)
    reason = None
    if error_code:
        local_edits = any(item.status == "applied" for item in receipt.operation_results)
        status = "applied_with_run_error" if local_edits else "not_applied"
        reason = {
            "run_admission_pending": "Checking whether the run can start.",
            "execution_cancelling": "Will retry after cancellation finishes.",
            RUN_BILLING_REQUIRED: RUN_BILLING_MESSAGE,
            "node_prompt_empty": "Add a prompt and run the node again.",
            "workflow_state_conflict": CANVAS_CHANGED,
            "run_intent_stale": CANVAS_CHANGED,
            "workflow_not_found": "The project was in the trash. Run the nodes again if needed.",
        }.get(error_code, f"Review the selected nodes and try again ({error_code}).")
        summary = (summary + " " if local_edits else "") + "Run not started. " + reason
    return receipt.model_copy(
        update={
            "status": status,
            "summary": summary,
            "error_code": error_code,
            "error_message": reason,
            "queued_execution_ids": executions,
            "run_queue_errors": (error_code,) if error_code else (),
            "operation_results": tuple(
                item
                if item.status == "applied"
                else item.model_copy(
                    update={
                        "status": "queued" if executions else "failed",
                        "error_code": error_code,
                        "execution_id": executions[0] if executions else None,
                    }
                )
                for item in receipt.operation_results
            ),
        }
    )


def _plan_from_row(row: RowMapping) -> AgentCommandPlanV2:
    return _plan_from_mapping(cast(dict[str, Any], row))


def _plan_from_mapping(row: dict[str, Any] | RowMapping) -> AgentCommandPlanV2:
    return AgentCommandPlanV2(
        plan_id=str(row["plan_id"]),
        workflow_id=str(row["workflow_id"]),
        conversation_id=str(row["conversation_id"]),
        source_turn_id=str(row["source_turn_id"]),
        context_snapshot_id=str(row["context_snapshot_id"]),
        base_workflow_revision=int(row["base_workflow_revision"]),
        expires_at=str(row["expires_at"]),
        operations=tuple(json.loads(str(row["operations_json"]))),
        operation_fingerprint=str(row["operation_fingerprint"]),
        idempotency_key=str(row["idempotency_key"]),
        risk=cast(str, row["risk"]),
        confirmation_required=bool(row["confirmation_required"]),
        status=cast(str, row["status"]),
        continuation_requested=bool(row["continuation_requested"]),
        target_summary=str(row["target_summary"]),
        supersedes_plan_id=(str(row["supersedes_plan_id"]) if row["supersedes_plan_id"] else None),
        replacement_plan_id=(
            str(row["replacement_plan_id"]) if row["replacement_plan_id"] else None
        ),
        actor=cast(str, row["actor"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _receipt_summary(created_node_ids: tuple[str, ...]) -> str:
    if created_node_ids:
        return f"Created {len(created_node_ids)} canvas node(s)."
    return "Applied the requested canvas changes."


def _placement_hints_for(
    operations: tuple[Any, ...],
    results: list[AgentOperationResultV2],
) -> tuple[AgentPlacementHintV2, ...]:
    node_operations = {result.operation_id for result in results if result.node_id is not None}
    return tuple(
        placement_hint
        for operation in operations
        if operation.operation_id in node_operations
        and (placement_hint := getattr(operation, "placement_hint", None)) is not None
    )


def _load_idempotency_response(
    connection: Connection,
    *,
    operation: str,
    idempotency_key: str,
    request_fingerprint: str,
) -> str | None:
    row = (
        connection.execute(
            select(
                AgentCanvasIdempotencyRow.request_fingerprint,
                AgentCanvasIdempotencyRow.response_json,
            ).where(
                AgentCanvasIdempotencyRow.operation == operation,
                AgentCanvasIdempotencyRow.idempotency_key == idempotency_key,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        return None
    if str(row["request_fingerprint"]) != request_fingerprint:
        raise _error(
            "idempotency_conflict",
            "Idempotency key was reused with a different request.",
        )
    return str(row["response_json"])


def _store_idempotency_response(
    connection: Connection,
    *,
    operation: str,
    idempotency_key: str,
    request_fingerprint: str,
    response_json: str,
    created_at: str,
) -> None:
    connection.execute(
        insert(AgentCanvasIdempotencyRow).values(
            record_id=f"idem_{uuid4().hex}",
            operation=operation,
            idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint,
            response_json=response_json,
            created_at=created_at,
        )
    )


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_command_repository")
