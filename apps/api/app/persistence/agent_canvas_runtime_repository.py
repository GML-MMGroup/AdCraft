"""SQLite ownership and compare-and-set operations for Agent Canvas runtime."""

from __future__ import annotations

import json
import hashlib
from collections.abc import Callable
from contextlib import nullcontext
from datetime import datetime, timedelta
from typing import cast
from uuid import uuid4

from sqlalchemy import Update, func, insert, select, update
from sqlalchemy.engine import Connection, RowMapping
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.agent_canvas_executor_repository import (
    check_required_executor,
    executor_in_transaction,
    live_node_choices,
)
from app.persistence.agent_canvas_codex_tasks import cancel_tasks, open_task
from app.persistence.agent_canvas_codex_text import text_identity
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.agent_canvas_generation_capacity import (
    dispatches_to_codex,
    has_generation_capacity,
)
from app.persistence.models import (
    AgentCanvasAutomaticRunCommandRow,
    AgentCanvasBindingRow,
    AgentCanvasExecutionAdmissionRow,
    AgentCanvasExecutionMemberRow,
    AgentCanvasExecutionRow,
    AgentCanvasNodeRow,
    AgentCanvasNodeLeaseRow,
    AgentCanvasProviderTaskRow,
    AgentCanvasProviderSubmissionIntentRow,
    AgentCanvasVideoParameterCompilationSnapshotRow,
    AgentCanvasWorkflowRow,
    AssetVersionRow,
    ProjectRow,
)
from app.schemas.agent_canvas import CanvasNodeErrorV2
from app.schemas.agent_canvas_codex import CodexTaskBriefV1
from app.schemas.agent_canvas_execution_settings import GenerationExecutorV1
from app.schemas.agent_canvas_runtime import (
    CanvasExecutionMembershipV2,
    CanvasExecutionRecordV2,
    CanvasProviderTaskV2,
    EffectiveMediaParameterSnapshotV2,
    NodeRunIntentSnapshotV2,
    NodeExecutionLeaseV2,
    ResolvedModelExecutionV2,
)
from app.schemas.v2_persistence import V2EventInsert
from app.schemas.agent_canvas_video_parameters import VideoParameterCompilationSnapshotV2
from app.schemas.agent_canvas_runtime_authority import (
    CanvasExecutionMemberIntentV2,
    CanvasExecutionStartCommandV2,
    CanvasExecutionStartResultV2,
    ProviderSubmissionIntentV2,
)


_ACTIVE_EXECUTION_STATES = ("queued", "running", "waiting")
_TERMINAL_EXECUTION_STATES = ("completed", "partial_completed", "failed", "cancelled")
_TERMINAL_MEMBER_STATES = ("succeeded", "failed", "skipped_dependency", "cancelled")


class AgentCanvasRuntimeRepository:
    """Persist executions and leases without process-local ownership state."""

    def __init__(self, database: V2Database, events: EventRepository) -> None:
        if events.database is not database:
            raise ValueError("Runtime and event repositories must share one database.")
        self._database = database
        self._events = events

    @property
    def database(self) -> V2Database:
        return self._database

    def event_cursor(self, workflow_id: str) -> int:
        return self._events.max_seq(workflow_id)

    def uses_codex(self, workflow_id: str, node_id: str | None = None) -> bool:
        with self._database.engine.connect() as connection:
            return executor_in_transaction(connection, workflow_id, node_id) == "codex"

    def executor_choices(
        self, workflow_id: str
    ) -> tuple[GenerationExecutorV1, dict[str, GenerationExecutorV1]]:
        """The project's executor and the nodes that differ, read at once for many nodes."""
        with self._database.engine.connect() as connection:
            return executor_in_transaction(connection, workflow_id), live_node_choices(
                connection, workflow_id
            )

    def record_provider_task_event(
        self,
        task: CanvasProviderTaskV2,
        *,
        event_type: str,
        now: datetime,
        payload: dict[str, object] | None = None,
    ) -> None:
        self._events.append(
            V2EventInsert(
                workflow_id=task.workflow_id,
                execution_id=task.execution_id,
                node_id=task.node_id,
                event_type=event_type,
                created_at=now.isoformat(),
                payload={
                    "provider_task_id": task.task_id,
                    "remote_task_id": task.remote_task_id,
                    **(payload or {}),
                },
            )
        )

    def put_parameter_compilation_snapshot(
        self,
        snapshot: VideoParameterCompilationSnapshotV2,
    ) -> VideoParameterCompilationSnapshotV2:
        try:
            with self._database.engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                existing = (
                    connection.execute(
                        select(AgentCanvasVideoParameterCompilationSnapshotRow).where(
                            AgentCanvasVideoParameterCompilationSnapshotRow.snapshot_id
                            == snapshot.snapshot_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if existing is not None:
                    if str(existing["snapshot_digest"]) != snapshot.snapshot_digest:
                        raise _error(
                            "parameter_compilation_snapshot_conflict",
                            "Parameter compilation snapshot content is immutable.",
                        )
                    return VideoParameterCompilationSnapshotV2.model_validate_json(
                        str(existing["snapshot_json"])
                    )
                owned = (
                    connection.execute(
                        select(AgentCanvasVideoParameterCompilationSnapshotRow).where(
                            AgentCanvasVideoParameterCompilationSnapshotRow.member_id
                            == snapshot.member_id,
                            AgentCanvasVideoParameterCompilationSnapshotRow.preparation_scope
                            == (snapshot.run_intent_snapshot_id or "legacy"),
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if owned is not None:
                    # One immutable compilation owns each preparation scope. A
                    # retry that recompiles the same frozen Node revision must
                    # reuse that authority instead of failing the Node.
                    if not _owns_same_compilation(owned, snapshot):
                        raise _error(
                            "parameter_compilation_snapshot_conflict",
                            "Parameter compilation snapshot content is immutable.",
                        )
                    return VideoParameterCompilationSnapshotV2.model_validate_json(
                        str(owned["snapshot_json"])
                    )
                connection.execute(
                    insert(AgentCanvasVideoParameterCompilationSnapshotRow).values(
                        snapshot_id=snapshot.snapshot_id,
                        preparation_scope=snapshot.run_intent_snapshot_id or "legacy",
                        workflow_id=snapshot.workflow_id,
                        execution_id=snapshot.execution_id,
                        member_id=snapshot.member_id,
                        node_id=snapshot.node_id,
                        snapshot_digest=snapshot.snapshot_digest,
                        snapshot_json=snapshot.model_dump_json(),
                        created_at=snapshot.created_at.isoformat(),
                    )
                )
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _error(
                "parameter_compilation_snapshot_conflict",
                "Parameter compilation snapshot content is immutable.",
            ) from error
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Execution storage is unavailable.",
            ) from error
        return snapshot

    def find_execution_admission(
        self, workflow_id: str, idempotency_key: str, request_digest: str
    ) -> CanvasExecutionStartResultV2 | None:
        """Replay accepted work, then check cancellation before mutable node eligibility."""
        with self._database.engine.connect() as connection:
            replay = self._read_admission(connection, workflow_id, idempotency_key, request_digest)
            if replay is None:
                self._active_execution_in_transaction(connection, workflow_id)
            return replay

    def admission_node_ids(self, execution_id: str, node_id: str) -> set[str]:
        """Return only members inserted by the request that admitted this node."""
        with self._database.engine.connect() as connection:
            results = connection.scalars(
                select(AgentCanvasExecutionAdmissionRow.result_json).where(
                    AgentCanvasExecutionAdmissionRow.execution_id == execution_id
                )
            )
            for payload in results:
                # The keys exclude skipped members. Snapshot IDs can change between waves.
                snapshots = json.loads(payload).get("snapshot_ids")
                if isinstance(snapshots, dict) and node_id in snapshots:
                    return set(snapshots)
        return set()

    def get_parameter_compilation_snapshot(
        self,
        snapshot_id: str,
    ) -> VideoParameterCompilationSnapshotV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasVideoParameterCompilationSnapshotRow).where(
                            AgentCanvasVideoParameterCompilationSnapshotRow.snapshot_id
                            == snapshot_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Execution storage is unavailable.",
            ) from error
        if row is None:
            raise _error(
                "parameter_compilation_snapshot_not_found",
                "Parameter compilation snapshot was not found.",
            )
        return VideoParameterCompilationSnapshotV2.model_validate_json(str(row["snapshot_json"]))

    def find_parameter_compilation_snapshot(
        self, member_id: str, run_intent_snapshot_id: str
    ) -> VideoParameterCompilationSnapshotV2 | None:
        with self._database.engine.connect() as connection:
            payload = connection.execute(
                select(AgentCanvasVideoParameterCompilationSnapshotRow.snapshot_json).where(
                    AgentCanvasVideoParameterCompilationSnapshotRow.member_id == member_id,
                    AgentCanvasVideoParameterCompilationSnapshotRow.preparation_scope
                    == run_intent_snapshot_id,
                )
            ).scalar_one_or_none()
        return VideoParameterCompilationSnapshotV2.model_validate_json(payload) if payload else None

    def create_execution(
        self,
        *,
        workflow_id: str,
        scope: str,
        node_ids: tuple[str, ...],
        idempotency_key: str,
        request_fingerprint: str,
        now: datetime,
    ) -> CanvasExecutionRecordV2:
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    existing = (
                        connection.execute(
                            select(AgentCanvasExecutionRow).where(
                                AgentCanvasExecutionRow.idempotency_key == idempotency_key
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is not None:
                        if (
                            str(existing["workflow_id"]) != workflow_id
                            or str(existing["request_fingerprint"]) != request_fingerprint
                        ):
                            raise _error(
                                "idempotency_conflict",
                                "Idempotency key was reused with another run request.",
                            )
                        connection.commit()
                        return _execution(existing)
                    active = self._active_execution_in_transaction(connection, workflow_id)
                    if active is not None:
                        next_member_order = self._next_member_order(connection, active.execution_id)
                        for node_id in node_ids:
                            if (
                                self._member_state(connection, active.execution_id, node_id)
                                is not None
                            ):
                                continue
                            self._insert_member(
                                connection,
                                execution_id=active.execution_id,
                                workflow_id=workflow_id,
                                node_id=node_id,
                                member_order=next_member_order,
                                now=now.isoformat(),
                            )
                            next_member_order += 1
                        connection.commit()
                        return self.get_execution(active.execution_id)
                    execution_id = f"exec_{uuid4().hex}"
                    timestamp = now.isoformat()
                    connection.execute(
                        insert(AgentCanvasExecutionRow).values(
                            execution_id=execution_id,
                            workflow_id=workflow_id,
                            scope=scope,
                            status="queued",
                            cancel_requested=False,
                            idempotency_key=idempotency_key,
                            request_fingerprint=request_fingerprint,
                            created_at=timestamp,
                            updated_at=timestamp,
                        )
                    )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=workflow_id,
                            execution_id=execution_id,
                            event_type="execution_queued",
                            created_at=timestamp,
                            payload={"scope": scope, "node_ids": list(node_ids)},
                        ),
                    )
                    for member_order, node_id in enumerate(node_ids):
                        self._insert_member(
                            connection,
                            execution_id=execution_id,
                            workflow_id=workflow_id,
                            node_id=node_id,
                            member_order=member_order,
                            now=timestamp,
                        )
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _error(
                "execution_persistence_failed",
                "Execution membership could not be persisted.",
            ) from error
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Execution storage is unavailable.",
            ) from error
        return self.get_execution(execution_id)

    def start_or_join_execution(
        self,
        command: CanvasExecutionStartCommandV2,
        *,
        transaction: Connection | None = None,
    ) -> CanvasExecutionStartResultV2:
        """Atomically replay, join, or create one Workflow execution."""

        timestamp = command.created_at.isoformat()
        try:
            with (
                nullcontext(transaction)
                if transaction is not None
                else self._database.engine.connect()
            ) as connection:
                if transaction is None:
                    connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    replay = self._load_admission(connection, command)
                    if replay is not None:
                        if transaction is None:
                            connection.commit()
                        return replay
                    active = self._active_execution_in_transaction(connection, command.workflow_id)
                    executors = self._validate_start_intent(connection, command)
                    created = active is None
                    if active is None:
                        execution_id = f"exec_{uuid4().hex}"
                        connection.execute(
                            insert(AgentCanvasExecutionRow).values(
                                execution_id=execution_id,
                                workflow_id=command.workflow_id,
                                scope=command.scope,
                                status="queued",
                                cancel_requested=False,
                                idempotency_key=command.idempotency_key,
                                request_fingerprint=command.request_digest,
                                created_at=timestamp,
                                updated_at=timestamp,
                            )
                        )
                        self._events.append_in_transaction(
                            connection,
                            V2EventInsert(
                                workflow_id=command.workflow_id,
                                execution_id=execution_id,
                                event_type="execution_queued",
                                created_at=timestamp,
                                payload={
                                    "scope": command.scope,
                                    "node_ids": [
                                        intent.node_id for intent in command.member_intents
                                    ],
                                },
                            ),
                        )
                    else:
                        execution_id = active.execution_id
                    next_order = self._next_member_order(connection, execution_id)
                    inserted: list[str] = []
                    snapshot_ids: dict[str, str] = {}
                    for intent in command.member_intents:
                        executor = executors[intent.node_id]
                        member_state = self._member_state(connection, execution_id, intent.node_id)
                        rearm = executor == "codex" and member_state in (
                            *_TERMINAL_MEMBER_STATES,
                            "blocked",
                        )
                        if member_state is not None and not rearm:
                            if (
                                command.scope == "selected_nodes"
                                and len(command.member_intents) == 1
                            ):
                                if member_state in _TERMINAL_MEMBER_STATES:
                                    raise _error(
                                        "node_already_ran_in_execution",
                                        "This node has finished its part of the active run. "
                                        "You can run it again when the other nodes finish.",
                                    )
                                raise _error(
                                    "node_already_working",
                                    "This node already has a task in the active run.",
                                )
                            continue
                        member_id = (
                            connection.execute(
                                select(AgentCanvasExecutionMemberRow.member_id).where(
                                    AgentCanvasExecutionMemberRow.execution_id == execution_id,
                                    AgentCanvasExecutionMemberRow.node_id == intent.node_id,
                                )
                            ).scalar_one()
                            if rearm
                            else f"member_{uuid4().hex}"
                        )
                        snapshot = self.snapshot_for_intent(
                            intent,
                            workflow_id=command.workflow_id,
                            created_at=command.created_at,
                            execution_id=execution_id,
                            member_id=member_id,
                        )
                        # Dependency refresh may replace the frozen node before dispatch.
                        metadata = {
                            "generation_executor": executor,
                            "frozen_node": intent.frozen_node,
                        }
                        if executor == "provider":
                            metadata["admitted_output"] = (
                                text_identity(
                                    connection,
                                    intent.node_id,
                                    intent.frozen_node.get("structured_content", {}),
                                )
                                if snapshot.node_type in {"text", "script"}
                                else intent.frozen_node.get("output_asset_version_id")
                            )
                        if intent.parameter_normalizations:
                            metadata["execution_parameter_normalizations"] = list(
                                intent.parameter_normalizations
                            )
                        self._insert_member(
                            connection,
                            execution_id=execution_id,
                            workflow_id=command.workflow_id,
                            node_id=intent.node_id,
                            member_order=next_order,
                            now=timestamp,
                            member_id=member_id,
                            rearm=rearm,
                            run_intent_snapshot=snapshot,
                            prompt_metadata=metadata,
                        )
                        inserted.append(intent.node_id)
                        snapshot_ids[intent.node_id] = snapshot.snapshot_id
                        next_order += 1
                    execution = self._execution_in_transaction(connection, execution_id)
                    result = CanvasExecutionStartResultV2(
                        execution=execution,
                        accepted_node_ids=tuple(inserted) if created else (),
                        joined_node_ids=() if created else tuple(inserted),
                        snapshot_ids=snapshot_ids,
                    )
                    connection.execute(
                        insert(AgentCanvasExecutionAdmissionRow).values(
                            admission_id=f"admission_{uuid4().hex}",
                            idempotency_key=command.idempotency_key,
                            request_digest=command.request_digest,
                            workflow_id=command.workflow_id,
                            execution_id=execution_id,
                            result_json=result.model_dump_json(),
                            created_at=timestamp,
                        )
                    )
                    if transaction is None:
                        connection.commit()
                    return result
                except BaseException:
                    if transaction is None:
                        connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            raise _error(
                "execution_admission_conflict",
                "Execution admission conflicted with current durable state.",
            ) from error
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Execution storage is unavailable.",
            ) from error

    def add_members(
        self,
        execution_id: str,
        node_ids: tuple[str, ...],
        *,
        now: datetime,
    ) -> tuple[str, ...]:
        if not node_ids:
            return ()
        inserted: list[str] = []
        timestamp = now.isoformat()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    execution = self._execution_in_transaction(connection, execution_id)
                    if execution.cancel_requested or execution.status == "cancelled":
                        return ()
                    next_member_order = self._next_member_order(connection, execution_id)
                    for node_id in node_ids:
                        exists = connection.execute(
                            select(AgentCanvasExecutionMemberRow.member_id).where(
                                AgentCanvasExecutionMemberRow.execution_id == execution_id,
                                AgentCanvasExecutionMemberRow.node_id == node_id,
                            )
                        ).scalar_one_or_none()
                        if exists is not None:
                            continue
                        self._insert_member(
                            connection,
                            execution_id=execution_id,
                            workflow_id=execution.workflow_id,
                            node_id=node_id,
                            member_order=next_member_order,
                            now=timestamp,
                        )
                        inserted.append(node_id)
                        next_member_order += 1
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Execution membership could not be extended.",
            ) from error
        return tuple(inserted)

    def get_execution(self, execution_id: str) -> CanvasExecutionRecordV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasExecutionRow).where(
                            AgentCanvasExecutionRow.execution_id == execution_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error
        if row is None:
            raise _error("execution_not_found", "Execution was not found.")
        return _execution(row)

    def get_active_execution(self, workflow_id: str) -> CanvasExecutionRecordV2 | None:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasExecutionRow)
                        .where(
                            AgentCanvasExecutionRow.workflow_id == workflow_id,
                            AgentCanvasExecutionRow.status.in_(_ACTIVE_EXECUTION_STATES),
                        )
                        .order_by(AgentCanvasExecutionRow.created_at.desc())
                        .limit(1)
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error
        return _execution(row) if row is not None else None

    def list_latest_members_for_workflow(
        self,
        workflow_id: str,
    ) -> tuple[CanvasExecutionMembershipV2, ...]:
        """Return the newest durable member facts for each Node in a Workflow."""

        try:
            with self._database.engine.connect() as connection:
                rows = (
                    connection.execute(
                        select(AgentCanvasExecutionMemberRow)
                        .join(
                            AgentCanvasExecutionRow,
                            AgentCanvasExecutionRow.execution_id
                            == AgentCanvasExecutionMemberRow.execution_id,
                        )
                        .where(AgentCanvasExecutionRow.workflow_id == workflow_id)
                        .order_by(
                            AgentCanvasExecutionRow.updated_at.desc(),
                            AgentCanvasExecutionRow.created_at.desc(),
                            AgentCanvasExecutionMemberRow.member_order.asc(),
                        )
                    )
                    .mappings()
                    .all()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error

        latest: dict[str, CanvasExecutionMembershipV2] = {}
        for row in rows:
            member = _member(row)
            latest.setdefault(member.node_id, member)
        return tuple(latest.values())

    def list_active_executions(self) -> tuple[CanvasExecutionRecordV2, ...]:
        try:
            with self._database.engine.connect() as connection:
                rows = (
                    connection.execute(
                        select(AgentCanvasExecutionRow)
                        .where(AgentCanvasExecutionRow.status.in_(_ACTIVE_EXECUTION_STATES))
                        .order_by(AgentCanvasExecutionRow.created_at.asc())
                    )
                    .mappings()
                    .all()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error
        return tuple(_execution(row) for row in rows)

    def list_executions(self) -> tuple[CanvasExecutionRecordV2, ...]:
        """List durable executions for bounded startup reconciliation."""

        try:
            with self._database.engine.connect() as connection:
                rows = (
                    connection.execute(
                        select(AgentCanvasExecutionRow).order_by(
                            AgentCanvasExecutionRow.created_at.asc()
                        )
                    )
                    .mappings()
                    .all()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error
        return tuple(_execution(row) for row in rows)

    def list_members(self, execution_id: str) -> tuple[CanvasExecutionMembershipV2, ...]:
        try:
            with self._database.engine.connect() as connection:
                return self._members_in_transaction(connection, execution_id)
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error

    @staticmethod
    def _members_in_transaction(
        connection: Connection, execution_id: str
    ) -> tuple[CanvasExecutionMembershipV2, ...]:
        rows = connection.execute(
            select(AgentCanvasExecutionMemberRow)
            .where(AgentCanvasExecutionMemberRow.execution_id == execution_id)
            .order_by(AgentCanvasExecutionMemberRow.member_order.asc())
        ).mappings()
        return tuple(_member(row) for row in rows)

    def update_member(
        self,
        execution_id: str,
        node_id: str,
        *,
        state: str,
        phase: str | None,
        now: datetime,
        waiting_for_node_ids: tuple[str, ...] = (),
        provider_task_id: str | None = None,
        prompt_metadata: dict[str, object] | None = None,
        run_intent_snapshot: NodeRunIntentSnapshotV2 | None = None,
        resolved_input_manifest: dict[str, object] | None = None,
        resolved_input_manifest_id: str | None = None,
        resolved_input_manifest_digest: str | None = None,
        effective_parameters: EffectiveMediaParameterSnapshotV2 | None = None,
        parameter_compilation_snapshot: VideoParameterCompilationSnapshotV2 | None = None,
        omitted_optional_inputs: tuple[dict[str, object], ...] | None = None,
        error: CanvasNodeErrorV2 | None = None,
        event_type: str | None = None,
        event_payload: dict[str, object] | None = None,
        expected_state: str | None = None,
        expected_phase: str | None = None,
        expected_lease_generation: int | None = None,
        expected_provider_task_id: str | None = None,
        validate_expected_phase: bool = False,
        validate_expected_provider_task_id: bool = False,
    ) -> bool:
        timestamp = now.isoformat()
        try:
            with self._database.engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                current = (
                    connection.execute(
                        select(AgentCanvasExecutionMemberRow).where(
                            AgentCanvasExecutionMemberRow.execution_id == execution_id,
                            AgentCanvasExecutionMemberRow.node_id == node_id,
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if current is None:
                    raise _error("execution_member_not_found", "Execution member was not found.")
                if state == "cancelled" and current["state"] in (
                    *_TERMINAL_MEMBER_STATES,
                    "blocked",
                ):
                    return False
                if (
                    expected_state is not None
                    and str(current["state"]) != expected_state
                    or validate_expected_phase
                    and cast(str | None, current["phase"]) != expected_phase
                    or validate_expected_provider_task_id
                    and cast(str | None, current["provider_task_id"]) != expected_provider_task_id
                ):
                    return False
                if expected_lease_generation is not None:
                    lease = (
                        connection.execute(
                            select(AgentCanvasNodeLeaseRow).where(
                                AgentCanvasNodeLeaseRow.execution_id == execution_id,
                                AgentCanvasNodeLeaseRow.node_id == node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if lease is None or int(lease["generation"]) != expected_lease_generation:
                        return False
                reset_preparation = (
                    run_intent_snapshot is not None
                    and current["run_intent_snapshot_id"] is not None
                    and current["run_intent_snapshot_id"] != run_intent_snapshot.snapshot_id
                )
                reset_values: dict[str, object] = {}
                if reset_preparation:
                    submission = connection.execute(
                        select(AgentCanvasProviderSubmissionIntentRow.intent_id)
                        .where(
                            AgentCanvasProviderSubmissionIntentRow.member_id == current["member_id"]
                        )
                        .limit(1)
                    ).scalar_one_or_none()
                    # A rearmed Codex attempt can share a member with a past provider
                    # submission. That historical intent belongs to the old snapshot.
                    codex = (
                        current["state"] in ("queued", "waiting")
                        and json.loads(current["prompt_metadata_json"]).get("dispatch_executor")
                        == "codex"
                    )
                    if current["provider_task_id"] is not None or (
                        submission is not None and not codex
                    ):
                        raise _error(
                            "execution_snapshot_frozen",
                            "Submitted provider work cannot change its preparation intent.",
                        )
                    # Keep historical snapshots; invalidate only the active preparation projections.
                    metadata = dict(
                        prompt_metadata
                        if prompt_metadata is not None
                        else json.loads(str(current["prompt_metadata_json"] or "{}"))
                    )
                    for key in (
                        "resolved_input_manifest",
                        "version_inputs",
                        "parameter_compilation_snapshot_id",
                        "model_resolution",
                        "execution_parameter_normalizations",
                    ):
                        metadata.pop(key, None)
                    prompt_metadata = metadata
                    reset_values = {
                        "resolved_input_manifest_id": None,
                        "resolved_input_manifest_json": None,
                        "resolved_input_manifest_digest": None,
                        "effective_parameters_json": None,
                        "parameter_compilation_snapshot_id": None,
                        "omitted_optional_inputs_json": "[]",
                    }
                if resolved_input_manifest is not None:
                    for key in (
                        "resolved_input_manifest_id",
                        "resolved_input_manifest_json",
                        "resolved_input_manifest_digest",
                    ):
                        reset_values.pop(key, None)
                if effective_parameters is not None:
                    reset_values.pop("effective_parameters_json", None)
                if parameter_compilation_snapshot is not None:
                    reset_values.pop("parameter_compilation_snapshot_id", None)
                    scope = (
                        run_intent_snapshot.snapshot_id
                        if run_intent_snapshot is not None
                        else current["run_intent_snapshot_id"]
                    )
                    if parameter_compilation_snapshot.run_intent_snapshot_id not in (None, scope):
                        raise _error(
                            "parameter_compilation_snapshot_conflict",
                            "Parameters belong to another preparation intent.",
                        )
                if omitted_optional_inputs is not None:
                    reset_values.pop("omitted_optional_inputs_json", None)
                row = connection.execute(
                    update(AgentCanvasExecutionMemberRow)
                    .where(
                        AgentCanvasExecutionMemberRow.execution_id == execution_id,
                        AgentCanvasExecutionMemberRow.node_id == node_id,
                    )
                    .values(
                        **reset_values,
                        state=state,
                        phase=phase,
                        waiting_for_node_ids_json=json.dumps(list(waiting_for_node_ids)),
                        provider_task_id=provider_task_id,
                        **(
                            {"prompt_metadata_json": json.dumps(prompt_metadata, sort_keys=True)}
                            if prompt_metadata is not None
                            else {}
                        ),
                        **(
                            {
                                "run_intent_snapshot_id": run_intent_snapshot.snapshot_id,
                                "run_intent_snapshot_json": run_intent_snapshot.model_dump_json(),
                                "run_intent_snapshot_digest": run_intent_snapshot.snapshot_digest,
                            }
                            if run_intent_snapshot is not None
                            else {}
                        ),
                        **(
                            {
                                "resolved_input_manifest_id": resolved_input_manifest_id,
                                "resolved_input_manifest_json": json.dumps(
                                    resolved_input_manifest,
                                    sort_keys=True,
                                ),
                                "resolved_input_manifest_digest": resolved_input_manifest_digest,
                            }
                            if resolved_input_manifest is not None
                            else {}
                        ),
                        **(
                            {
                                "effective_parameters_json": effective_parameters.model_dump_json(),
                            }
                            if effective_parameters is not None
                            else {}
                        ),
                        **(
                            {
                                "parameter_compilation_snapshot_id": (
                                    parameter_compilation_snapshot.snapshot_id
                                )
                            }
                            if parameter_compilation_snapshot is not None
                            else {}
                        ),
                        **(
                            {
                                "omitted_optional_inputs_json": json.dumps(
                                    omitted_optional_inputs,
                                    sort_keys=True,
                                ),
                            }
                            if omitted_optional_inputs is not None
                            else {}
                        ),
                        error_json=error.model_dump_json() if error else None,
                        updated_at=timestamp,
                    )
                )
                if row.rowcount != 1:
                    raise _error("execution_member_not_found", "Execution member was not found.")
                if state == "cancelled":
                    connection.execute(
                        _cancelled_node_update(timestamp).where(
                            AgentCanvasNodeRow.node_id == node_id
                        )
                    )
                if event_type:
                    execution = self._execution_in_transaction(connection, execution_id)
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=execution.workflow_id,
                            execution_id=execution_id,
                            node_id=node_id,
                            event_type=event_type,
                            created_at=timestamp,
                            payload=event_payload or {},
                        ),
                    )
                if state in {"failed", "cancelled"}:
                    self._reconcile_terminal_leases_in_transaction(
                        connection,
                        execution_id,
                        now=now,
                    )
                return True
        except V2PersistenceError:
            raise
        except SQLAlchemyError as exc:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from exc

    def set_execution_status(
        self,
        execution_id: str,
        status: str | Callable[[tuple[CanvasExecutionMembershipV2, ...]], str],
        *,
        now: datetime,
        event_type: str = "execution_reconciled",
        payload: dict[str, object] | None = None,
    ) -> CanvasExecutionRecordV2:
        timestamp = now.isoformat()
        try:
            with self._database.engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                execution = self._execution_in_transaction(connection, execution_id)
                if execution.status in _TERMINAL_EXECUTION_STATES:
                    return execution
                if callable(status):
                    if execution.cancel_requested:
                        return execution
                    # A member can be rearmed between the idle check and this write.
                    status = status(self._members_in_transaction(connection, execution_id))
                    event_type = {
                        "completed": "execution_completed",
                        "partial_completed": "execution_partial_completed",
                        "failed": "execution_failed",
                    }.get(status, event_type)
                    payload = {"before_status": execution.status, "after_status": status}
                if execution.status == status:
                    return execution
                connection.execute(
                    update(AgentCanvasExecutionRow)
                    .where(AgentCanvasExecutionRow.execution_id == execution_id)
                    .values(status=status, updated_at=timestamp)
                )
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=execution.workflow_id,
                        execution_id=execution_id,
                        event_type=event_type,
                        created_at=timestamp,
                        payload=payload or {},
                    ),
                )
                if status in _TERMINAL_EXECUTION_STATES:
                    self._reconcile_terminal_leases_in_transaction(
                        connection,
                        execution_id,
                        now=now,
                    )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error
        return self.get_execution(execution_id)

    def reconcile_terminal_leases(self, execution_id: str, *, now: datetime) -> int:
        """Close current claimed leases that no longer have runnable work."""

        try:
            with self._database.engine.begin() as connection:
                return self._reconcile_terminal_leases_in_transaction(
                    connection,
                    execution_id,
                    now=now,
                )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Lease storage is unavailable.") from error

    def _reconcile_terminal_leases_in_transaction(
        self,
        connection: Connection,
        execution_id: str,
        *,
        now: datetime,
    ) -> int:
        execution = self._execution_in_transaction(connection, execution_id)
        members = {
            str(row["node_id"]): str(row["state"])
            for row in connection.execute(
                select(AgentCanvasExecutionMemberRow).where(
                    AgentCanvasExecutionMemberRow.execution_id == execution_id
                )
            ).mappings()
        }
        leases = connection.execute(
            select(AgentCanvasNodeLeaseRow).where(
                AgentCanvasNodeLeaseRow.execution_id == execution_id,
                AgentCanvasNodeLeaseRow.state == "claimed",
            )
        ).mappings()
        timestamp = now.isoformat()
        reconciled = 0
        for lease in leases:
            if (
                execution.status not in _TERMINAL_EXECUTION_STATES
                and members.get(str(lease["node_id"])) not in _TERMINAL_MEMBER_STATES
            ):
                continue
            expired = datetime.fromisoformat(str(lease["expires_at"])) <= now
            next_state = "expired" if expired else "released"
            changed = connection.execute(
                update(AgentCanvasNodeLeaseRow)
                .where(
                    AgentCanvasNodeLeaseRow.lease_id == lease["lease_id"],
                    AgentCanvasNodeLeaseRow.execution_id == execution_id,
                    AgentCanvasNodeLeaseRow.node_id == lease["node_id"],
                    AgentCanvasNodeLeaseRow.owner_id == lease["owner_id"],
                    AgentCanvasNodeLeaseRow.generation == lease["generation"],
                    AgentCanvasNodeLeaseRow.state == "claimed",
                )
                .values(state=next_state, heartbeat_at=timestamp)
            )
            if changed.rowcount != 1:
                continue
            reconciled += 1
            self._events.append_in_transaction(
                connection,
                V2EventInsert(
                    workflow_id=execution.workflow_id,
                    execution_id=execution_id,
                    node_id=str(lease["node_id"]),
                    event_type="node_lease_reconciled",
                    created_at=timestamp,
                    payload={
                        "lease_id": str(lease["lease_id"]),
                        "owner_id": str(lease["owner_id"]),
                        "generation": int(lease["generation"]),
                        "before_state": "claimed",
                        "after_state": next_state,
                        "execution_status": execution.status,
                        "member_state": members.get(str(lease["node_id"])),
                    },
                ),
            )
        return reconciled

    def reconcile_cancelled_nodes(self, *, now: datetime) -> None:
        """Repair older cancellations interrupted between the member and node commits."""
        node = AgentCanvasNodeRow
        member = AgentCanvasExecutionMemberRow
        run = AgentCanvasExecutionRow
        latest_cancelled = (
            select((member.state == "cancelled") & run.cancel_requested)
            .join_from(member, run, member.execution_id == run.execution_id)
            .where(member.node_id == node.node_id)
            .order_by(run.status.in_(_ACTIVE_EXECUTION_STATES).desc(), run.created_at.desc())
            .limit(1)
            .scalar_subquery()
        )
        try:
            with self._database.engine.begin() as connection:
                connection.execute(
                    _cancelled_node_update(now.isoformat()).where(
                        node.status == "working", latest_cancelled
                    )
                )
        except SQLAlchemyError as error:
            raise _error("execution_cancel_failed", "Execution cancellation failed.") from error

    def request_cancel(self, execution_id: str, *, now: datetime) -> CanvasExecutionRecordV2:
        execution = self.get_execution(execution_id)
        if execution.status not in _ACTIVE_EXECUTION_STATES:
            raise _error("execution_already_terminal", "Execution is already terminal.")
        try:
            with self._database.engine.begin() as connection:
                connection.execute(
                    update(AgentCanvasExecutionRow)
                    .where(AgentCanvasExecutionRow.execution_id == execution_id)
                    .values(cancel_requested=True, updated_at=now.isoformat())
                )
                cancel_tasks(connection, self._events, execution_id=execution_id, now=now)
        except SQLAlchemyError as error:
            raise _error("execution_cancel_failed", "Execution cancellation failed.") from error
        return self.get_execution(execution_id)

    def claim_lease(
        self,
        execution_id: str,
        node_id: str,
        *,
        owner_id: str,
        now: datetime,
        ttl: timedelta,
        generation_limits: dict[str, int] | None = None,
        total_limit: int | None = None,
        connection: Connection | None = None,
    ) -> NodeExecutionLeaseV2 | None:
        if (generation_limits is None) != (total_limit is None):
            raise ValueError("Generation limits and total capacity must be supplied together.")
        timestamp = now.isoformat()
        expires_at = (now + ttl).isoformat()
        try:
            with (
                nullcontext(connection) if connection is not None else self._database.engine.begin()
            ) as writer:
                if connection is None:
                    writer.exec_driver_sql("BEGIN IMMEDIATE")
                connection = writer
                execution = self._execution_in_transaction(connection, execution_id)
                codex = generation_limits is not None and dispatches_to_codex(
                    connection, execution.workflow_id, execution_id, node_id
                )
                if generation_limits is not None and (
                    execution.status not in _ACTIVE_EXECUTION_STATES
                    or execution.cancel_requested
                    or not has_generation_capacity(
                        connection,
                        execution_id=execution_id,
                        node_id=node_id,
                        now=now,
                        limits=generation_limits,
                        total_limit=cast(int, total_limit),
                        codex=codex,
                    )
                ):
                    return None
                row = (
                    connection.execute(
                        select(AgentCanvasNodeLeaseRow).where(
                            AgentCanvasNodeLeaseRow.execution_id == execution_id,
                            AgentCanvasNodeLeaseRow.node_id == node_id,
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if (
                    row is not None
                    and str(row["state"]) == "claimed"
                    and datetime.fromisoformat(str(row["expires_at"])) > now
                ):
                    return None
                generation = int(row["generation"]) + 1 if row is not None else 1
                if codex:
                    member = AgentCanvasExecutionMemberRow
                    connection.execute(
                        update(member)
                        .where(member.execution_id == execution_id, member.node_id == node_id)
                        .values(
                            prompt_metadata_json=func.json_set(
                                member.prompt_metadata_json, "$.dispatch_executor", "codex"
                            )
                        )
                    )
                values = {
                    "workflow_id": execution.workflow_id,
                    "execution_id": execution_id,
                    "node_id": node_id,
                    "owner_id": owner_id,
                    "generation": generation,
                    "state": "claimed",
                    "heartbeat_at": timestamp,
                    "expires_at": expires_at,
                }
                if row is None:
                    connection.execute(
                        insert(AgentCanvasNodeLeaseRow).values(
                            lease_id=f"lease_{uuid4().hex}",
                            **values,
                        )
                    )
                else:
                    connection.execute(
                        update(AgentCanvasNodeLeaseRow)
                        .where(
                            AgentCanvasNodeLeaseRow.execution_id == execution_id,
                            AgentCanvasNodeLeaseRow.node_id == node_id,
                            AgentCanvasNodeLeaseRow.generation == int(row["generation"]),
                        )
                        .values(**values)
                    )
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Lease storage is unavailable.") from error
        return NodeExecutionLeaseV2(
            **values,
        )

    def complete_lease(self, lease: NodeExecutionLeaseV2, *, now: datetime) -> bool:
        try:
            with self._database.engine.begin() as connection:
                result = connection.execute(
                    update(AgentCanvasNodeLeaseRow)
                    .where(
                        AgentCanvasNodeLeaseRow.execution_id == lease.execution_id,
                        AgentCanvasNodeLeaseRow.node_id == lease.node_id,
                        AgentCanvasNodeLeaseRow.owner_id == lease.owner_id,
                        AgentCanvasNodeLeaseRow.generation == lease.generation,
                        AgentCanvasNodeLeaseRow.state == "claimed",
                    )
                    .values(
                        state="completed",
                        heartbeat_at=now.isoformat(),
                    )
                )
                return result.rowcount == 1
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Lease storage is unavailable.") from error

    def renew_lease(
        self,
        lease: NodeExecutionLeaseV2,
        *,
        now: datetime,
        ttl: timedelta,
    ) -> NodeExecutionLeaseV2:
        expires_at = now + ttl
        try:
            with self._database.engine.begin() as connection:
                result = connection.execute(
                    update(AgentCanvasNodeLeaseRow)
                    .where(
                        AgentCanvasNodeLeaseRow.execution_id == lease.execution_id,
                        AgentCanvasNodeLeaseRow.node_id == lease.node_id,
                        AgentCanvasNodeLeaseRow.owner_id == lease.owner_id,
                        AgentCanvasNodeLeaseRow.generation == lease.generation,
                        AgentCanvasNodeLeaseRow.state == "claimed",
                        AgentCanvasNodeLeaseRow.expires_at > now.isoformat(),
                    )
                    .values(
                        heartbeat_at=now.isoformat(),
                        expires_at=expires_at.isoformat(),
                    )
                )
                if result.rowcount != 1:
                    raise _error(
                        "stale_execution_lease",
                        "Execution lease ownership was lost.",
                    )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Lease storage is unavailable.") from error
        return lease.model_copy(update={"heartbeat_at": now, "expires_at": expires_at})

    def assert_current_lease(
        self,
        lease: NodeExecutionLeaseV2,
        *,
        now: datetime,
    ) -> None:
        try:
            with self._database.engine.connect() as connection:
                exists = connection.execute(
                    select(AgentCanvasNodeLeaseRow.lease_id).where(
                        AgentCanvasNodeLeaseRow.execution_id == lease.execution_id,
                        AgentCanvasNodeLeaseRow.node_id == lease.node_id,
                        AgentCanvasNodeLeaseRow.owner_id == lease.owner_id,
                        AgentCanvasNodeLeaseRow.generation == lease.generation,
                        AgentCanvasNodeLeaseRow.state == "claimed",
                        AgentCanvasNodeLeaseRow.expires_at > now.isoformat(),
                    )
                ).scalar_one_or_none()
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Lease storage is unavailable.") from error
        if exists is None:
            raise _error("stale_execution_lease", "Execution lease ownership was lost.")

    def park_codex_task(
        self,
        connection: Connection,
        lease: NodeExecutionLeaseV2,
        *,
        build_brief: Callable[[Connection], CodexTaskBriefV1],
        now: datetime,
    ) -> None:
        """Publish a pull-only task and release its scheduler lease atomically."""

        member = AgentCanvasExecutionMemberRow
        node = AgentCanvasNodeRow
        timestamp = now.isoformat()
        try:
            # Keep a failed member's lease available for the normal failure commit.
            with connection.begin_nested():
                execution = self._execution_in_transaction(connection, lease.execution_id)
                if execution.cancel_requested or execution.status not in _ACTIVE_EXECUTION_STATES:
                    return
                released = connection.execute(
                    update(AgentCanvasNodeLeaseRow)
                    .where(
                        AgentCanvasNodeLeaseRow.execution_id == lease.execution_id,
                        AgentCanvasNodeLeaseRow.node_id == lease.node_id,
                        AgentCanvasNodeLeaseRow.owner_id == lease.owner_id,
                        AgentCanvasNodeLeaseRow.generation == lease.generation,
                        AgentCanvasNodeLeaseRow.state == "claimed",
                        AgentCanvasNodeLeaseRow.expires_at > timestamp,
                    )
                    .values(state="completed", heartbeat_at=timestamp)
                )
                if released.rowcount != 1:
                    raise _error("stale_execution_lease", "Execution lease ownership was lost.")
                member_id = connection.execute(
                    select(member.member_id).where(
                        member.execution_id == lease.execution_id,
                        member.node_id == lease.node_id,
                        member.state.in_(("queued", "waiting")),
                        member.provider_task_id.is_(None),
                    )
                ).scalar_one_or_none()
                if member_id is None:
                    return
                brief = build_brief(connection)
                AgentCanvasPromptPreparationDispatchRepository(
                    self._database, self._events
                ).interrupt_for_codex(connection, execution.workflow_id, lease.node_id, now)
                task_id = open_task(
                    connection,
                    self._events,
                    workflow_id=execution.workflow_id,
                    execution_id=execution.execution_id,
                    member_id=member_id,
                    node_id=lease.node_id,
                    kind=brief.output.media_type,
                    brief=brief,
                    now=now,
                )
                connection.execute(
                    update(member)
                    .where(member.member_id == member_id)
                    .values(
                        state="running",
                        phase="waiting_provider",
                        provider_task_id=task_id,
                        waiting_for_node_ids_json="[]",
                        attempt_no=member.attempt_no + 1,
                        updated_at=timestamp,
                    )
                )
                connection.execute(
                    update(node)
                    .where(node.workflow_id == execution.workflow_id, node.node_id == lease.node_id)
                    .values(
                        status="ready" if brief.scope.replaces_current_result else "working",
                        error_json=None,
                        updated_at=timestamp,
                    )
                )
                self._events.append_in_transaction(
                    connection,
                    V2EventInsert(
                        workflow_id=execution.workflow_id,
                        execution_id=execution.execution_id,
                        node_id=lease.node_id,
                        event_type="node_generation_started",
                        created_at=timestamp,
                        payload={"task_id": task_id, "executor": "codex"},
                    ),
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Execution storage is unavailable."
            ) from error

    def put_provider_task(self, task: CanvasProviderTaskV2, *, now: datetime) -> bool:
        """Persist one provider transition unless a newer terminal lease won."""

        values = _provider_task_values(task, now=now)
        try:
            with self._database.engine.begin() as connection:
                existing = (
                    connection.execute(
                        select(AgentCanvasProviderTaskRow).where(
                            AgentCanvasProviderTaskRow.task_id == task.task_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if existing is None:
                    connection.execute(insert(AgentCanvasProviderTaskRow).values(**values))
                else:
                    existing_generation = int(existing["lease_generation"])
                    existing_status = str(existing["status"])
                    if existing_generation > task.lease_generation or (
                        existing_status == "succeeded" and task.status != "succeeded"
                    ):
                        return False
                    values.pop("created_at")
                    connection.execute(
                        update(AgentCanvasProviderTaskRow)
                        .where(AgentCanvasProviderTaskRow.task_id == task.task_id)
                        .values(**values)
                    )
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Provider task storage failed.") from error
        return True

    def checkpoint_provider_submission(
        self,
        intent: ProviderSubmissionIntentV2,
        task: CanvasProviderTaskV2,
        lease: NodeExecutionLeaseV2,
        *,
        now: datetime,
    ) -> ProviderSubmissionIntentV2:
        """Record a paid remote result even when its submitting worker lost ownership.

        Only a current lease can change the member. An expired lease without a
        successor may hand its task to recovery; cancellation or a newer owner
        retains a cancelled task as evidence without scheduling publication.
        """

        if (
            task.status != "submitted"
            or not task.remote_task_id
            or task.submission_intent_id != intent.intent_id
            or (task.workflow_id, task.execution_id, task.node_id)
            != (intent.workflow_id, intent.execution_id, intent.node_id)
            or (lease.workflow_id, lease.execution_id, lease.node_id, lease.generation)
            != (task.workflow_id, task.execution_id, task.node_id, task.lease_generation)
        ):
            raise _error(
                "provider_submission_checkpoint_invalid", "Submission identity is invalid."
            )
        timestamp = now.isoformat()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    intent_row = (
                        connection.execute(
                            select(AgentCanvasProviderSubmissionIntentRow).where(
                                AgentCanvasProviderSubmissionIntentRow.intent_id == intent.intent_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if intent_row is None:
                        raise _error(
                            "provider_submission_intent_not_found",
                            "Submission intent was not found.",
                        )
                    stored = _submission_intent(intent_row)
                    if (
                        stored.request_digest != intent.request_digest
                        or stored.member_id != intent.member_id
                        or (stored.workflow_id, stored.execution_id, stored.node_id)
                        != (task.workflow_id, task.execution_id, task.node_id)
                    ):
                        raise _error(
                            "provider_submission_intent_conflict",
                            "Submission identity is immutable.",
                        )
                    existing = (
                        connection.execute(
                            select(AgentCanvasProviderTaskRow).where(
                                AgentCanvasProviderTaskRow.task_id == task.task_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    recorded = None
                    if existing is not None:
                        recorded = _provider_task(existing)
                        if (
                            recorded.submission_intent_id != intent.intent_id
                            or recorded.remote_task_id != task.remote_task_id
                            or (recorded.workflow_id, recorded.execution_id, recorded.node_id)
                            != (task.workflow_id, task.execution_id, task.node_id)
                        ):
                            raise _error(
                                "provider_submission_intent_conflict",
                                "Provider task identity is immutable.",
                            )
                    execution = self._execution_in_transaction(connection, task.execution_id)
                    member_row = (
                        connection.execute(
                            select(AgentCanvasExecutionMemberRow).where(
                                AgentCanvasExecutionMemberRow.member_id == stored.member_id,
                                AgentCanvasExecutionMemberRow.execution_id == task.execution_id,
                                AgentCanvasExecutionMemberRow.node_id == task.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if member_row is None:
                        raise _error(
                            "execution_member_not_found", "Execution member was not found."
                        )
                    member = _member(member_row)
                    current = (
                        connection.execute(
                            select(AgentCanvasNodeLeaseRow).where(
                                AgentCanvasNodeLeaseRow.execution_id == task.execution_id,
                                AgentCanvasNodeLeaseRow.node_id == task.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    same_owner = (
                        current is not None
                        and int(current["generation"]) == lease.generation
                        and str(current["owner_id"]) == lease.owner_id
                    )
                    current_lease = (
                        same_owner
                        and current["state"] == "claimed"
                        and datetime.fromisoformat(str(current["expires_at"])) > now
                    )
                    expired_lease = (
                        same_owner
                        and current["state"] in {"claimed", "expired"}
                        and datetime.fromisoformat(str(current["expires_at"])) <= now
                    )
                    remote_conflict = (
                        stored.remote_task_id is not None
                        and stored.remote_task_id != task.remote_task_id
                        or stored.provider_task_id is not None
                        and stored.provider_task_id != task.task_id
                    )
                    inactive = (
                        execution.cancel_requested
                        or execution.status in _TERMINAL_EXECUTION_STATES
                        or member.state not in {"queued", "waiting", "running"}
                        or member.attempt_no + 1 != stored.attempt_no
                        or stored.state == "completed"
                    )
                    superseded = (
                        remote_conflict
                        or not (current_lease or expired_lease)
                        or member.provider_task_id not in {None, task.task_id}
                    )
                    recoverable = not inactive and not superseded
                    if recorded is not None:
                        adopt_superseded = (
                            recoverable
                            and current_lease
                            and recorded.status == "cancelled"
                            and recorded.error is not None
                            and recorded.error.code == "provider_submission_superseded"
                            and lease.generation > recorded.lease_generation
                        )
                        if not adopt_superseded:
                            # Preserve polled/terminal tasks. Only the actual
                            # newer owner can adopt a superseded-response record
                            # when provider idempotency returns the same task ID.
                            connection.commit()
                            return stored
                    recorded = task
                    if not recoverable:
                        recorded = task.model_copy(
                            update={
                                "status": "cancelled",
                                "next_poll_at": None,
                                "error": CanvasNodeErrorV2(
                                    code="provider_submission_cancelled"
                                    if inactive
                                    else "provider_submission_superseded",
                                    message=(
                                        "The remote submission was recorded "
                                        "without scheduling publication."
                                    ),
                                    retryable=False,
                                ),
                            }
                        )
                    values = _provider_task_values(recorded, now=now)
                    if existing is None:
                        connection.execute(insert(AgentCanvasProviderTaskRow).values(**values))
                    else:
                        values.pop("created_at")
                        values.pop("task_id")
                        connection.execute(
                            update(AgentCanvasProviderTaskRow)
                            .where(AgentCanvasProviderTaskRow.task_id == task.task_id)
                            .values(**values)
                        )
                    confirmed = stored
                    if recoverable:
                        confirmed = stored.model_copy(
                            update={
                                "provider_task_id": task.task_id,
                                "remote_task_id": task.remote_task_id,
                                "state": "submitted",
                                "updated_at": now,
                            }
                        )
                        connection.execute(
                            update(AgentCanvasProviderSubmissionIntentRow)
                            .where(
                                AgentCanvasProviderSubmissionIntentRow.intent_id == stored.intent_id
                            )
                            .values(
                                provider_task_id=task.task_id,
                                remote_task_id=task.remote_task_id,
                                state="submitted",
                                updated_at=timestamp,
                            )
                        )
                    if recoverable and current_lease:
                        connection.execute(
                            update(AgentCanvasExecutionMemberRow)
                            .where(AgentCanvasExecutionMemberRow.member_id == member.member_id)
                            .values(
                                state="running",
                                phase="waiting_provider",
                                provider_task_id=task.task_id,
                                error_json=None,
                                updated_at=timestamp,
                            )
                        )
                    self._events.append_in_transaction(
                        connection,
                        V2EventInsert(
                            workflow_id=task.workflow_id,
                            execution_id=task.execution_id,
                            node_id=task.node_id,
                            transition_key=f"provider-submission:{task.task_id}:{lease.generation}",
                            event_type="provider_task_submitted"
                            if recoverable and current_lease
                            else "provider_submission_recorded",
                            created_at=timestamp,
                            payload={
                                "provider_task_id": task.task_id,
                                "remote_task_id": task.remote_task_id,
                                "status": recorded.status,
                                "lease_generation": lease.generation,
                                "model_resolution": task.result_descriptor.get("model_resolution"),
                                "parameter_compilation_snapshot_id": task.result_descriptor.get(
                                    "parameter_compilation_snapshot_id"
                                ),
                            },
                        ),
                    )
                    connection.commit()
                    return confirmed
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed", "Submission checkpoint storage failed."
            ) from error

    def put_submission_intent(
        self,
        intent: ProviderSubmissionIntentV2,
    ) -> ProviderSubmissionIntentV2:
        values = _submission_intent_values(intent)
        try:
            with self._database.engine.begin() as connection:
                existing = (
                    connection.execute(
                        select(AgentCanvasProviderSubmissionIntentRow).where(
                            AgentCanvasProviderSubmissionIntentRow.logical_operation_key
                            == intent.logical_operation_key
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if existing is not None:
                    stored = _submission_intent(existing)
                    if (
                        stored.request_digest != intent.request_digest
                        or stored.frozen_model_resolution != intent.frozen_model_resolution
                    ):
                        raise _error(
                            "provider_submission_intent_conflict",
                            "Provider submission intent content is immutable.",
                        )
                    return stored
                connection.execute(insert(AgentCanvasProviderSubmissionIntentRow).values(**values))
        except V2PersistenceError:
            raise
        except IntegrityError as error:
            # Another runtime may win the unique logical-operation insert after
            # this transaction's read.  Re-read that winner and return the
            # canonical immutable intent instead of surfacing a transient
            # persistence failure.
            try:
                with self._database.engine.connect() as connection:
                    raced = (
                        connection.execute(
                            select(AgentCanvasProviderSubmissionIntentRow).where(
                                AgentCanvasProviderSubmissionIntentRow.logical_operation_key
                                == intent.logical_operation_key
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
            except SQLAlchemyError as reread_error:
                raise _error(
                    "execution_persistence_failed",
                    "Provider submission intent storage failed.",
                ) from reread_error
            if raced is not None:
                stored = _submission_intent(raced)
                if (
                    stored.request_digest != intent.request_digest
                    or stored.frozen_model_resolution != intent.frozen_model_resolution
                ):
                    raise _error(
                        "provider_submission_intent_conflict",
                        "Provider submission intent content is immutable.",
                    ) from error
                return stored
            raise _error(
                "execution_persistence_failed",
                "Provider submission intent storage failed.",
            ) from error
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Provider submission intent storage failed.",
            ) from error
        return intent

    def get_submission_intent(self, intent_id: str) -> ProviderSubmissionIntentV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasProviderSubmissionIntentRow).where(
                            AgentCanvasProviderSubmissionIntentRow.intent_id == intent_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Provider submission intent storage failed.",
            ) from error
        if row is None:
            raise _error(
                "provider_submission_intent_not_found",
                "Provider submission intent was not found.",
            )
        return _submission_intent(row)

    def list_submission_intents(
        self,
        *,
        execution_id: str | None = None,
    ) -> tuple[ProviderSubmissionIntentV2, ...]:
        try:
            with self._database.engine.connect() as connection:
                statement = select(AgentCanvasProviderSubmissionIntentRow)
                if execution_id is not None:
                    statement = statement.where(
                        AgentCanvasProviderSubmissionIntentRow.execution_id == execution_id
                    )
                rows = (
                    connection.execute(
                        statement.order_by(AgentCanvasProviderSubmissionIntentRow.created_at.asc())
                    )
                    .mappings()
                    .all()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Provider submission intent storage failed.",
            ) from error
        return tuple(_submission_intent(row) for row in rows)

    def update_submission_intent(
        self,
        intent: ProviderSubmissionIntentV2,
        *,
        expected_state: str,
    ) -> ProviderSubmissionIntentV2:
        values = _submission_intent_values(intent)
        values.pop("intent_id")
        try:
            with self._database.engine.begin() as connection:
                result = connection.execute(
                    update(AgentCanvasProviderSubmissionIntentRow)
                    .where(
                        AgentCanvasProviderSubmissionIntentRow.intent_id == intent.intent_id,
                        AgentCanvasProviderSubmissionIntentRow.state == expected_state,
                    )
                    .values(**values)
                )
                if result.rowcount != 1:
                    row = (
                        connection.execute(
                            select(AgentCanvasProviderSubmissionIntentRow).where(
                                AgentCanvasProviderSubmissionIntentRow.intent_id == intent.intent_id
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if row is None:
                        raise _error(
                            "provider_submission_intent_not_found",
                            "Provider submission intent was not found.",
                        )
                    current = _submission_intent(row)
                    if current.request_digest == intent.request_digest and current == intent:
                        return current
                    raise _error(
                        "provider_submission_intent_transition_conflict",
                        "Provider submission intent is no longer in the expected state.",
                    )
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Provider submission intent storage failed.",
            ) from error
        return intent

    def list_recoverable_tasks(self) -> tuple[CanvasProviderTaskV2, ...]:
        return self.list_provider_tasks(
            statuses=("submitted", "waiting", "recovering"),
        )

    def list_provider_tasks(
        self,
        *,
        execution_id: str | None = None,
        statuses: tuple[str, ...] | None = None,
    ) -> tuple[CanvasProviderTaskV2, ...]:
        try:
            with self._database.engine.connect() as connection:
                statement = select(AgentCanvasProviderTaskRow)
                if execution_id is not None:
                    statement = statement.where(
                        AgentCanvasProviderTaskRow.execution_id == execution_id
                    )
                if statuses is not None:
                    statement = statement.where(AgentCanvasProviderTaskRow.status.in_(statuses))
                rows = (
                    connection.execute(
                        statement.order_by(AgentCanvasProviderTaskRow.created_at.asc())
                    )
                    .mappings()
                    .all()
                )
        except SQLAlchemyError as error:
            raise _error("execution_persistence_failed", "Provider task storage failed.") from error
        return tuple(_provider_task(row) for row in rows)

    def get_provider_task(self, task_id: str) -> CanvasProviderTaskV2:
        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasProviderTaskRow).where(
                            AgentCanvasProviderTaskRow.task_id == task_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_persistence_failed",
                "Provider task storage failed.",
            ) from error
        if row is None:
            raise _error("provider_task_not_found", "Provider task was not found.")
        return _provider_task(row)

    def _insert_member(
        self,
        connection: Connection,
        *,
        execution_id: str,
        workflow_id: str,
        node_id: str,
        member_order: int,
        now: str,
        member_id: str | None = None,
        rearm: bool = False,
        run_intent_snapshot: NodeRunIntentSnapshotV2 | None = None,
        prompt_metadata: dict[str, object] | None = None,
    ) -> None:
        member = AgentCanvasExecutionMemberRow
        statement = update(member).where(member.member_id == member_id) if rearm else insert(member)
        connection.execute(
            statement.values(
                member_id=member_id or f"member_{uuid4().hex}",
                execution_id=execution_id,
                workflow_id=workflow_id,
                node_id=node_id,
                member_order=member.member_order if rearm else member_order,
                state="queued",
                phase="queued",
                attempt_no=member.attempt_no if rearm else 0,
                waiting_for_node_ids_json="[]",
                provider_task_id=None,
                run_intent_snapshot_id=(
                    run_intent_snapshot.snapshot_id if run_intent_snapshot else None
                ),
                run_intent_snapshot_json=(
                    run_intent_snapshot.model_dump_json() if run_intent_snapshot else None
                ),
                run_intent_snapshot_digest=(
                    run_intent_snapshot.snapshot_digest if run_intent_snapshot else None
                ),
                resolved_input_manifest_id=None,
                resolved_input_manifest_json=None,
                resolved_input_manifest_digest=None,
                effective_parameters_json=None,
                parameter_compilation_snapshot_id=None,
                omitted_optional_inputs_json="[]",
                prompt_metadata_json=json.dumps(prompt_metadata or {}, sort_keys=True),
                error_json=None,
                updated_at=now,
            )
        )
        self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=workflow_id,
                execution_id=execution_id,
                node_id=node_id,
                event_type="node_run_queued",
                created_at=now,
                payload={},
            ),
        )

    @staticmethod
    def _next_member_order(connection: Connection, execution_id: str) -> int:
        return (
            int(
                connection.execute(
                    select(
                        func.coalesce(func.max(AgentCanvasExecutionMemberRow.member_order), -1)
                    ).where(AgentCanvasExecutionMemberRow.execution_id == execution_id)
                ).scalar_one()
            )
            + 1
        )

    @staticmethod
    def _member_state(connection: Connection, execution_id: str, node_id: str) -> str | None:
        return connection.execute(
            select(AgentCanvasExecutionMemberRow.state).where(
                AgentCanvasExecutionMemberRow.execution_id == execution_id,
                AgentCanvasExecutionMemberRow.node_id == node_id,
            )
        ).scalar_one_or_none()

    @staticmethod
    def _active_execution_in_transaction(
        connection: Connection,
        workflow_id: str,
    ) -> CanvasExecutionRecordV2 | None:
        row = (
            connection.execute(
                select(AgentCanvasExecutionRow)
                .where(
                    AgentCanvasExecutionRow.workflow_id == workflow_id,
                    AgentCanvasExecutionRow.status.in_(_ACTIVE_EXECUTION_STATES),
                )
                .order_by(AgentCanvasExecutionRow.created_at.asc())
                .limit(1)
            )
            .mappings()
            .one_or_none()
        )
        if row is not None and row["cancel_requested"]:
            raise V2PersistenceError(
                "execution_cancelling",
                "The current run is being cancelled. Retry when cancellation finishes.",
                stage="agent_canvas_runtime_repository",
                details={"execution_id": row["execution_id"], "retryable": True},
            )
        return _execution(row) if row is not None else None

    @staticmethod
    def _load_admission(
        connection: Connection,
        command: CanvasExecutionStartCommandV2,
    ) -> CanvasExecutionStartResultV2 | None:
        return AgentCanvasRuntimeRepository._read_admission(
            connection, command.workflow_id, command.idempotency_key, command.request_digest
        )

    @staticmethod
    def _read_admission(
        connection: Connection, workflow_id: str, idempotency_key: str, request_digest: str
    ) -> CanvasExecutionStartResultV2 | None:
        row = (
            connection.execute(
                select(AgentCanvasExecutionAdmissionRow).where(
                    AgentCanvasExecutionAdmissionRow.idempotency_key == idempotency_key
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            return None
        if str(row["workflow_id"]) != workflow_id or str(row["request_digest"]) != request_digest:
            raise _error(
                "idempotency_conflict",
                "Idempotency key was reused with another run request.",
            )
        return CanvasExecutionStartResultV2.model_validate_json(str(row["result_json"]))

    @staticmethod
    def _validate_start_intent(
        connection: Connection,
        command: CanvasExecutionStartCommandV2,
    ) -> dict[str, GenerationExecutorV1]:
        workflow = connection.execute(
            select(AgentCanvasWorkflowRow.revision, ProjectRow.status)
            .outerjoin(ProjectRow, ProjectRow.project_id == AgentCanvasWorkflowRow.project_id)
            .where(AgentCanvasWorkflowRow.workflow_id == command.workflow_id)
        ).one_or_none()
        # Work that was waiting must not start, and cost, in a project the user threw away.
        if workflow is None or workflow.status == "trashed":
            raise _error("workflow_not_found", "Workflow was not found.")
        # A Codex publication can satisfy a claimed automatic command while
        # its worker is preparing Run. Fence that worker under the admission lock.
        if command.idempotency_key.startswith("auto_run_") and connection.scalar(
            select(AgentCanvasAutomaticRunCommandRow.command_id).where(
                AgentCanvasAutomaticRunCommandRow.command_id == command.idempotency_key,
                AgentCanvasAutomaticRunCommandRow.workflow_id == command.workflow_id,
                AgentCanvasAutomaticRunCommandRow.state == "submitted",
            )
        ):
            raise _error("agent_auto_run_claim_stale", "Automatic Run command claim is stale.")
        if not command.node_scoped and workflow.revision != command.expected_workflow_revision:
            raise _error(
                "run_intent_stale",
                "Workflow authoring changed before Run admission.",
            )
        executors = {
            intent.node_id: executor_in_transaction(connection, command.workflow_id, intent.node_id)
            for intent in command.member_intents
        }
        check_required_executor(
            command.require_executor,
            executors,
            project_uses_codex=executor_in_transaction(connection, command.workflow_id) == "codex",
            confirm_provider_billing=command.confirm_provider_billing,
        )
        for intent in command.member_intents:
            node_revision = connection.execute(
                select(AgentCanvasNodeRow.revision).where(
                    AgentCanvasNodeRow.workflow_id == command.workflow_id,
                    AgentCanvasNodeRow.node_id == intent.node_id,
                )
            ).scalar_one_or_none()
            if node_revision is None or int(node_revision) != intent.node_revision:
                raise _error("run_intent_stale", "Node authoring changed before Run admission.")
            current_bindings = (
                connection.execute(
                    select(AgentCanvasBindingRow).where(
                        AgentCanvasBindingRow.workflow_id == command.workflow_id,
                        AgentCanvasBindingRow.target_node_id == intent.node_id,
                        AgentCanvasBindingRow.enabled.is_(True),
                    )
                )
                .mappings()
                .all()
            )
            current_ids = {str(row["binding_id"]) for row in current_bindings}
            expected_ids = {binding.binding_id for binding in intent.binding_snapshots}
            if current_ids != expected_ids:
                raise _error("run_intent_stale", "Bindings changed before Run admission.")
            expected_bindings = {
                binding.binding_id: binding for binding in intent.binding_snapshots
            }
            for row in current_bindings:
                binding = expected_bindings[str(row["binding_id"])]
                source_id = (
                    row["source_node_id"]
                    if row["source_kind"] == "node_output"
                    else row["source_asset_id"]
                )
                if (
                    row["source_kind"] != binding.source_kind
                    or source_id != binding.source_id
                    or row["input_role"] != binding.input_role
                    or int(row["order_index"]) != binding.order
                    or json.loads(str(row["metadata_json"])) != binding.binding_metadata
                    or (
                        binding.source_kind == "image_asset"
                        and row["source_asset_version_id"] != binding.source_asset_version_id
                    )
                ):
                    raise _error(
                        "run_intent_stale", "Binding authoring changed before Run admission."
                    )
                if binding.source_kind == "node_output":
                    source = (
                        connection.execute(
                            select(
                                AgentCanvasNodeRow.revision, AgentCanvasNodeRow.output_asset_id
                            ).where(
                                AgentCanvasNodeRow.workflow_id == command.workflow_id,
                                AgentCanvasNodeRow.node_id == binding.source_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if (
                        source is None
                        or source["revision"] != binding.source_node_revision
                        or source["output_asset_id"] != binding.source_asset_id
                    ):
                        raise _error(
                            "run_intent_stale", "Source Node changed before Run admission."
                        )
            # Direct Codex references may intentionally pin an older immutable version.
            pins = {
                binding.source_id: binding.source_asset_version_id
                for binding in intent.binding_snapshots
                if binding.source_kind == "image_asset"
            }
            if executors[intent.node_id] != "codex":
                pins.clear()
            for asset_id, expected_digest in intent.expected_source_asset_digests.items():
                query = select(AssetVersionRow.sha256).where(AssetVersionRow.asset_id == asset_id)
                if asset_id in pins:
                    query = query.where(AssetVersionRow.version_id == pins[asset_id])
                else:
                    query = query.order_by(AssetVersionRow.version_no.desc()).limit(1)
                digest = connection.scalar(query)
                if digest is None or str(digest) != expected_digest:
                    raise _error("run_intent_stale", "Source Asset changed before Run admission.")
        return executors

    @staticmethod
    def snapshot_for_intent(
        intent: CanvasExecutionMemberIntentV2,
        *,
        workflow_id: str,
        created_at: datetime,
        execution_id: str,
        member_id: str,
    ) -> NodeRunIntentSnapshotV2:
        node = intent.frozen_node
        return NodeRunIntentSnapshotV2(
            snapshot_id=intent.snapshot_id,
            workflow_id=workflow_id,
            execution_id=execution_id,
            member_id=member_id,
            node_id=intent.node_id,
            node_revision=intent.node_revision,
            node_type=cast(str, node["node_type"]),
            creative_role=cast(str, node["creative_role"]),
            role_contract_version=cast(str, node["role_contract_version"]),
            summary_prompt=cast(str | None, node.get("summary_prompt")),
            generation_prompt=cast(str | None, node.get("generation_prompt")),
            prompt_presentation=node.get("prompt_presentation"),
            structured_content_digest=_json_digest(node.get("structured_content", {})),
            model_selection_mode=cast(str, node["model_selection_mode"]),
            model_ref=cast(str | None, node.get("model_ref")),
            requested_parameters=cast(dict[str, object], node.get("parameters", {})),
            binding_snapshots=intent.binding_snapshots,
            snapshot_digest=intent.snapshot_digest,
            created_at=created_at,
            execution_mode=intent.execution_mode,
            semantic_extraction=intent.semantic_extraction,
        )

    @staticmethod
    def _execution_in_transaction(
        connection: Connection,
        execution_id: str,
    ) -> CanvasExecutionRecordV2:
        row = (
            connection.execute(
                select(AgentCanvasExecutionRow).where(
                    AgentCanvasExecutionRow.execution_id == execution_id
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise _error("execution_not_found", "Execution was not found.")
        return _execution(row)


def _cancelled_node_update(timestamp: str) -> Update:
    node = AgentCanvasNodeRow
    return (
        update(node)
        .where(
            node.status != "ready", func.json_extract(node.metadata_json, "$._deleted_at").is_(None)
        )
        .values(status="draft", error_json=None, updated_at=timestamp)
    )


def _execution(row: RowMapping) -> CanvasExecutionRecordV2:
    return CanvasExecutionRecordV2(
        execution_id=str(row["execution_id"]),
        workflow_id=str(row["workflow_id"]),
        status=cast(str, row["status"]),
        scope=cast(str, row["scope"]),
        cancel_requested=bool(row["cancel_requested"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _member(row: RowMapping) -> CanvasExecutionMembershipV2:
    error_json = cast(str | None, row["error_json"])
    return CanvasExecutionMembershipV2(
        member_id=str(row["member_id"]),
        execution_id=str(row["execution_id"]),
        workflow_id=str(row["workflow_id"]),
        node_id=str(row["node_id"]),
        state=cast(str, row["state"]),
        phase=cast(str | None, row["phase"]),
        attempt_no=int(row["attempt_no"]),
        waiting_for_node_ids=tuple(json.loads(str(row["waiting_for_node_ids_json"]))),
        provider_task_id=cast(str | None, row["provider_task_id"]),
        run_intent_snapshot_id=cast(str | None, row["run_intent_snapshot_id"]),
        run_intent_snapshot=(
            NodeRunIntentSnapshotV2.model_validate_json(str(row["run_intent_snapshot_json"]))
            if row["run_intent_snapshot_json"]
            else None
        ),
        run_intent_snapshot_digest=cast(str | None, row["run_intent_snapshot_digest"]),
        resolved_input_manifest_id=cast(str | None, row["resolved_input_manifest_id"]),
        resolved_input_manifest=(
            json.loads(str(row["resolved_input_manifest_json"]))
            if row["resolved_input_manifest_json"]
            else None
        ),
        resolved_input_manifest_digest=cast(
            str | None,
            row["resolved_input_manifest_digest"],
        ),
        effective_parameters=(
            EffectiveMediaParameterSnapshotV2.model_validate_json(
                str(row["effective_parameters_json"])
            )
            if row["effective_parameters_json"]
            else None
        ),
        parameter_compilation_snapshot_id=cast(
            str | None, row["parameter_compilation_snapshot_id"]
        ),
        omitted_optional_inputs=tuple(json.loads(str(row["omitted_optional_inputs_json"]))),
        prompt_metadata=json.loads(str(row["prompt_metadata_json"])),
        error=CanvasNodeErrorV2.model_validate_json(error_json) if error_json else None,
        updated_at=str(row["updated_at"]),
    )


def _provider_task_values(task: CanvasProviderTaskV2, *, now: datetime) -> dict[str, object]:
    values = {
        **task.model_dump(mode="json"),
        "result_descriptor_json": json.dumps(task.result_descriptor, sort_keys=True),
        "error_json": task.error.model_dump_json() if task.error else None,
        "created_at": now.isoformat(),
        "updated_at": now.isoformat(),
    }
    values.pop("result_descriptor")
    values.pop("error")
    return values


def _provider_task(row: RowMapping) -> CanvasProviderTaskV2:
    error_json = cast(str | None, row["error_json"])
    return CanvasProviderTaskV2(
        task_id=str(row["task_id"]),
        workflow_id=str(row["workflow_id"]),
        execution_id=str(row["execution_id"]),
        node_id=str(row["node_id"]),
        submission_intent_id=cast(str | None, row["submission_intent_id"]),
        provider=str(row["provider"]),
        remote_task_id=cast(str | None, row["remote_task_id"]),
        status=cast(str, row["status"]),
        lease_generation=int(row["lease_generation"]),
        next_poll_at=cast(str | None, row["next_poll_at"]),
        recovery_deadline=str(row["recovery_deadline"]),
        result_descriptor=json.loads(str(row["result_descriptor_json"])),
        error=CanvasNodeErrorV2.model_validate_json(error_json) if error_json else None,
    )


def _submission_intent(row: RowMapping) -> ProviderSubmissionIntentV2:
    frozen_model_resolution_json = cast(str | None, row.get("frozen_model_resolution_json"))
    return ProviderSubmissionIntentV2(
        intent_id=str(row["intent_id"]),
        logical_operation_key=str(row["logical_operation_key"]),
        request_digest=str(row["request_digest"]),
        workflow_id=str(row["workflow_id"]),
        execution_id=str(row["execution_id"]),
        member_id=str(row["member_id"]),
        node_id=str(row["node_id"]),
        provider=str(row["provider"]),
        model_id=str(row["model_id"]),
        attempt_no=int(row["attempt_no"]),
        supports_idempotency_token=bool(row["supports_idempotency_token"]),
        supports_remote_task_lookup=bool(row["supports_remote_task_lookup"]),
        frozen_model_resolution=(
            ResolvedModelExecutionV2.model_validate_json(frozen_model_resolution_json)
            if frozen_model_resolution_json
            else None
        ),
        provider_idempotency_token=cast(str | None, row["provider_idempotency_token"]),
        remote_task_id=cast(str | None, row["remote_task_id"]),
        provider_task_id=cast(str | None, row["provider_task_id"]),
        state=cast(str, row["state"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _submission_intent_values(intent: ProviderSubmissionIntentV2) -> dict[str, object]:
    values = intent.model_dump(mode="json")
    frozen_model_resolution = values.pop("frozen_model_resolution")
    values["frozen_model_resolution_json"] = (
        json.dumps(frozen_model_resolution, sort_keys=True)
        if frozen_model_resolution is not None
        else None
    )
    return values


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_runtime_repository")


def _owns_same_compilation(
    row: RowMapping,
    snapshot: VideoParameterCompilationSnapshotV2,
) -> bool:
    """Report whether one stored member compilation freezes the same Node revision."""

    return (
        str(row["workflow_id"]) == snapshot.workflow_id
        and str(row["execution_id"]) == snapshot.execution_id
        and str(row["member_id"]) == snapshot.member_id
        and str(row["node_id"]) == snapshot.node_id
        and _snapshot_node_revision(row) == snapshot.node_revision
    )


def _snapshot_node_revision(row: RowMapping) -> int:
    payload = json.loads(str(row["snapshot_json"]))
    return int(payload["node_revision"])


def _json_digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    ).hexdigest()
