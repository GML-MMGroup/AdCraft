"""Content-free decisions at the canvas provider boundary."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime

from sqlalchemy import and_, case, func, insert, or_, select
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.sql.elements import ColumnElement

from app.persistence.agent_canvas_executor_repository import live_node
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasExecutionSettingsRow,
    AgentCanvasNodeExecutorRow,
    AgentCanvasNodeRow,
    AgentCanvasOutsideCallRow,
    AgentCanvasWorkflowRow,
    WorkflowEventRow,
)
from app.schemas.agent_canvas_codex import OutsideCallListV1, OutsideCallV1


def provider_workflow(workflow_id, node_id=None) -> ColumnElement[bool]:
    """Exclude paused queues before ordering, limiting or claiming their work."""
    settings = AgentCanvasExecutionSettingsRow
    project = select(settings.generation_executor).where(settings.workflow_id == workflow_id)
    if node_id is None:
        return func.coalesce(project.scalar_subquery(), "provider") == "provider"
    choices = AgentCanvasNodeExecutorRow
    choice = select(choices.executor).where(
        choices.workflow_id == workflow_id, choices.node_id == node_id
    )
    return (
        func.coalesce(choice.scalar_subquery(), project.scalar_subquery(), "provider") == "provider"
    )


def _executor_history(
    connection: Connection, workflow_id: str
) -> dict[str | None, list[tuple[int, datetime, str]]]:
    """Recorded choices per node, newest first. The project's own choices have no node."""
    event = WorkflowEventRow
    choice = case(
        (event.node_id.is_(None), func.json_extract(event.payload_json, "$.generation_executor")),
        else_=func.json_extract(event.payload_json, "$.node_executor"),
    )
    history: dict[str | None, list[tuple[int, datetime, str]]] = {}
    for sequence, changed_at, node_id, value in connection.execute(
        select(event.seq, event.created_at, event.node_id, choice)
        .where(
            event.workflow_id == workflow_id,
            or_(
                and_(event.event_type == "agent_settings_updated", event.node_id.is_(None)),
                and_(event.event_type == "codex_state_updated", event.node_id.is_not(None)),
            ),
            choice.is_not(None),
        )
        .order_by(event.seq.desc())
    ):
        history.setdefault(node_id, []).append((sequence, _time(changed_at), value))
    return history


def _sent_under_codex(connection: Connection, workflow_id: str) -> int:
    """Replay the choices behind every sent call independently of the guard's own label."""
    history = _executor_history(connection, workflow_id)
    call = AgentCanvasOutsideCallRow
    count = 0
    for node_id, sequence, sent_at in connection.execute(
        select(call.node_id, call.event_seq, call.created_at).where(
            call.workflow_id == workflow_id, call.decision == "sent"
        )
    ):

        def latest(key: str | None) -> str | None:
            # Event order resolves equal timestamps and clock adjustments. Older records
            # without a cursor only have their time.
            return next(
                (
                    value
                    for number, changed_at, value in history.get(key, ())
                    if (
                        number <= sequence if sequence is not None else changed_at <= _time(sent_at)
                    )
                ),
                None,
            )

        own = latest(node_id) if node_id else None
        count += (latest(None) if own in (None, "inherit") else own) == "codex"
    return count


def _time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class AgentCanvasOutsideCallRepository:
    def __init__(self, database: V2Database) -> None:
        self._database = database

    @contextmanager
    def decision(self) -> Iterator[Connection]:
        # Serialize the executor read and audit insert with both kinds of settings changes.
        # Release this reservation before any network I/O.
        try:
            with self._database.engine.begin() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                yield connection
        except SQLAlchemyError as error:
            raise _unavailable() from error

    @staticmethod
    def live_revision(connection: Connection, workflow_id: str, node_id: str) -> int | None:
        return connection.scalar(
            select(AgentCanvasNodeRow.revision).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == node_id,
                live_node(),
            )
        )

    @staticmethod
    def append(connection: Connection, workflow_id: str, call: OutsideCallV1) -> None:
        connection.execute(
            insert(AgentCanvasOutsideCallRow).values(
                workflow_id=workflow_id,
                event_seq=select(func.coalesce(func.max(WorkflowEventRow.seq), 0))
                .where(WorkflowEventRow.workflow_id == workflow_id)
                .scalar_subquery(),
                **call.model_dump(mode="json"),
            )
        )

    def list_calls(self, workflow_id: str, *, limit: int) -> OutsideCallListV1:
        row = AgentCanvasOutsideCallRow
        sent = row.decision == "sent"
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN")
                if (
                    connection.scalar(
                        select(AgentCanvasWorkflowRow.workflow_id).where(
                            AgentCanvasWorkflowRow.workflow_id == workflow_id
                        )
                    )
                    is None
                ):
                    raise V2PersistenceError("workflow_not_found", "Workflow was not found.")
                counts = connection.execute(
                    select(
                        func.count(case((sent, 1))),
                        func.count(case((row.decision == "refused", 1))),
                    ).where(row.workflow_id == workflow_id)
                ).one()
                rows = connection.execute(
                    select(row)
                    .where(row.workflow_id == workflow_id)
                    .order_by(row.created_at.desc(), row.call_id.desc())
                    .limit(limit)
                ).mappings()
                return OutsideCallListV1(
                    workflow_id=workflow_id,
                    sent_count=counts[0],
                    refused_count=counts[1],
                    sent_under_codex_count=_sent_under_codex(connection, workflow_id),
                    calls=tuple(
                        OutsideCallV1.model_validate(
                            {k: v for k, v in item.items() if k in OutsideCallV1.model_fields}
                        )
                        for item in rows
                    ),
                )
        except SQLAlchemyError as error:
            raise _unavailable() from error


def _unavailable() -> V2PersistenceError:
    return V2PersistenceError(
        "outside_calls_unavailable",
        "Outside call history is unavailable.",
        stage="agent_canvas_outside_calls",
    )
