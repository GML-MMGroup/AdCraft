"""Who carries out a node: the configured providers or the user's Codex conversation."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime, timezone

from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasExecutionSettingsRow,
    AgentCanvasNodeExecutorRow,
    AgentCanvasNodeRow,
    WorkflowEventRow,
)
from app.schemas.agent_canvas_codex import NodeExecutorChoiceV1, NodeExecutorV1
from app.schemas.agent_canvas_execution_settings import GenerationExecutorV1
from app.schemas.v2_persistence import V2EventInsert


def executor_in_transaction(
    connection: Connection, workflow_id: str, node_id: str | None = None
) -> GenerationExecutorV1:
    """Return the effective executor. Reading never creates a settings row."""

    if node_id is not None:
        override = connection.execute(
            select(AgentCanvasNodeExecutorRow.executor).where(
                AgentCanvasNodeExecutorRow.workflow_id == workflow_id,
                AgentCanvasNodeExecutorRow.node_id == node_id,
            )
        ).scalar_one_or_none()
        if override is not None:
            return _executor(override)
    project = connection.execute(
        select(AgentCanvasExecutionSettingsRow.generation_executor).where(
            AgentCanvasExecutionSettingsRow.workflow_id == workflow_id
        )
    ).scalar_one_or_none()
    return _executor(project)


def check_required_executor(
    required: GenerationExecutorV1 | None, executors: Mapping[str, GenerationExecutorV1]
) -> None:
    if required is None:
        return
    mismatched = [node_id for node_id, executor in executors.items() if executor != required]
    if mismatched:
        raise V2PersistenceError(
            "node_executor_changed",
            "The selected nodes no longer match the requested executor.",
            stage="agent_canvas_executor",
            details={
                "node_ids": mismatched,
                "required": required,
                "executor": executors[mismatched[0]],
            },
        )


def _confirmed_in_codex(connection: Connection, workflow_id: str, node_id: str) -> bool:
    """Only a pin made while Codex was active proves prior billing consent."""
    event = WorkflowEventRow
    return (
        connection.scalar(
            select(func.json_extract(event.payload_json, "$.project_executor"))
            .where(
                event.workflow_id == workflow_id,
                event.node_id == node_id,
                event.event_type == "codex_state_updated",
                func.json_extract(event.payload_json, "$.node_executor").is_not(None),
            )
            .order_by(event.seq.desc())
            .limit(1)
        )
        == "codex"
    )


class AgentCanvasExecutorRepository:
    """Read the project's executor and own the per-node exceptions."""

    def __init__(self, database: V2Database, events: EventRepository) -> None:
        if events.database is not database:
            raise ValueError("Executor choices and events must use the same database.")
        self._database = database
        self._events = events

    def resolve(self, workflow_id: str, node_id: str | None = None) -> GenerationExecutorV1:
        try:
            with self._database.engine.connect() as connection:
                return executor_in_transaction(connection, workflow_id, node_id)
        except SQLAlchemyError as error:
            raise _unavailable() from error

    def node_choices(self, workflow_id: str) -> dict[str, GenerationExecutorV1]:
        """Return only the nodes that differ from inheriting the project's choice."""

        try:
            with self._database.engine.connect() as connection:
                rows = connection.execute(
                    select(
                        AgentCanvasNodeExecutorRow.node_id, AgentCanvasNodeExecutorRow.executor
                    ).where(AgentCanvasNodeExecutorRow.workflow_id == workflow_id)
                ).all()
        except SQLAlchemyError as error:
            raise _unavailable() from error
        return {str(row.node_id): _executor(row.executor) for row in rows}

    def set_node_choice(
        self,
        workflow_id: str,
        node_id: str,
        choice: NodeExecutorChoiceV1,
        *,
        confirm_provider_billing: bool,
        now: datetime | None = None,
    ) -> NodeExecutorV1:
        """Store one exception. Leaving Codex for a paid provider needs explicit consent."""

        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    timestamp = (
                        (now or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat()
                    )
                    known = connection.execute(
                        select(AgentCanvasNodeRow.node_id).where(
                            AgentCanvasNodeRow.workflow_id == workflow_id,
                            AgentCanvasNodeRow.node_id == node_id,
                        )
                    ).scalar_one_or_none()
                    if known is None:
                        raise V2PersistenceError(
                            "node_not_found", "Node was not found.", stage="agent_canvas_executor"
                        )
                    before = executor_in_transaction(connection, workflow_id, node_id)
                    project = executor_in_transaction(connection, workflow_id)
                    after = project if choice == "inherit" else _executor(choice)
                    retained_pin = (
                        choice == "provider"
                        and project == "codex"
                        and before == "provider"
                        and not _confirmed_in_codex(connection, workflow_id, node_id)
                    )
                    if (
                        after == "provider"
                        and (before == "codex" or retained_pin)
                        and not confirm_provider_billing
                    ):
                        raise V2PersistenceError(
                            "provider_billing_confirmation_required",
                            "Model providers charge for each result. "
                            "Confirm this before leaving Codex.",
                            stage="agent_canvas_executor",
                        )
                    if choice == "inherit":
                        changed = connection.execute(
                            delete(AgentCanvasNodeExecutorRow).where(
                                AgentCanvasNodeExecutorRow.node_id == node_id
                            )
                        ).rowcount
                    else:
                        changed = connection.execute(
                            update(AgentCanvasNodeExecutorRow)
                            .where(
                                AgentCanvasNodeExecutorRow.node_id == node_id,
                                AgentCanvasNodeExecutorRow.executor != choice,
                            )
                            .values(executor=choice, updated_at=timestamp)
                        ).rowcount
                        changed += connection.execute(
                            sqlite_insert(AgentCanvasNodeExecutorRow)
                            .values(
                                node_id=node_id,
                                workflow_id=workflow_id,
                                executor=choice,
                                updated_at=timestamp,
                            )
                            .on_conflict_do_nothing(index_elements=["node_id"])
                        ).rowcount
                    if changed or retained_pin:
                        self._events.append_in_transaction(
                            connection,
                            V2EventInsert(
                                workflow_id=workflow_id,
                                node_id=node_id,
                                event_type="codex_state_updated",
                                created_at=timestamp,
                                payload={
                                    "node_executor": choice,
                                    "executor": after,
                                    "project_executor": project,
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
            raise _unavailable() from error
        return NodeExecutorV1(
            workflow_id=workflow_id, node_id=node_id, choice=choice, executor=after
        )


def _executor(value: object) -> GenerationExecutorV1:
    return "codex" if value == "codex" else "provider"


def _unavailable() -> V2PersistenceError:
    return V2PersistenceError(
        "agent_settings_unavailable",
        "Agent execution settings storage is unavailable.",
        stage="agent_canvas_executor",
    )
