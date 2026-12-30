"""Content-free decisions at the canvas provider boundary."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import case, func, insert, select
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.sql.elements import ColumnElement

from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasExecutionSettingsRow,
    AgentCanvasNodeExecutorRow,
    AgentCanvasNodeRow,
    AgentCanvasOutsideCallRow,
    AgentCanvasWorkflowRow,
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
    def known_node(connection: Connection, workflow_id: str, node_id: str) -> bool:
        return (
            connection.scalar(
                select(AgentCanvasNodeRow.node_id).where(
                    AgentCanvasNodeRow.workflow_id == workflow_id,
                    AgentCanvasNodeRow.node_id == node_id,
                )
            )
            is not None
        )

    @staticmethod
    def append(connection: Connection, workflow_id: str, call: OutsideCallV1) -> None:
        connection.execute(
            insert(AgentCanvasOutsideCallRow).values(
                workflow_id=workflow_id, **call.model_dump(mode="json")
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
                        func.count(case((sent & (row.executor == "codex"), 1))),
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
                    sent_under_codex_count=counts[2],
                    calls=tuple(
                        OutsideCallV1.model_validate(
                            {k: v for k, v in item.items() if k != "workflow_id"}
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
