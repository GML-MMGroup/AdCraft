"""Codex task transitions and their events share the caller's SQLite transaction."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
from uuid import uuid4

from sqlalchemy import func, insert, select, update
from sqlalchemy.engine import Connection, RowMapping
from sqlalchemy.exc import SQLAlchemyError

from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasNodeLeaseRow as Lease,
    AgentCanvasNodeRow as Node,
    AgentCanvasWorkflowRow as Workflow,
)
from app.schemas.agent_canvas_codex import (
    CODEX_OPEN_TASK_STATUSES,
    CodexTaskBriefV1,
    CodexTaskClaimV1,
    CodexTaskErrorV1,
    CodexTaskResultV1,
    CodexTaskV1,
)
from app.schemas.v2_persistence import V2EventInsert


@contextmanager
def transaction(database: V2Database, *, write: bool = True) -> Iterator[Connection]:
    try:
        with database.engine.connect() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE" if write else "BEGIN")
            yield connection
            connection.commit()
    except SQLAlchemyError as error:
        raise V2PersistenceError(
            "execution_persistence_failed", "Codex task storage is unavailable."
        ) from error


def digest(value: object) -> str:
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def publication_owner(task_id: str) -> str:
    return f"codex:{task_id}"


def _notify(connection: Connection, events: EventRepository, task_id: str) -> None:
    row = connection.execute(
        select(
            Task.node_id,
            Task.workflow_id,
            Task.execution_id,
            Task.status,
            Task.stage,
            Task.revision,
            Task.updated_at,
        ).where(Task.task_id == task_id)
    ).one()
    events.append_in_transaction(
        connection,
        V2EventInsert(
            workflow_id=row.workflow_id,
            execution_id=row.execution_id,
            node_id=row.node_id,
            event_type="codex_task_updated",
            created_at=row.updated_at,
            payload={
                "task_id": task_id,
                "status": row.status,
                "stage": row.stage,
                "revision": row.revision,
            },
        ),
    )


def open_task(
    connection: Connection,
    events: EventRepository,
    *,
    workflow_id: str,
    execution_id: str,
    member_id: str,
    node_id: str,
    kind: str,
    brief: CodexTaskBriefV1,
    now: datetime,
) -> str:
    attempt = connection.scalar(select(func.max(Task.attempt_no)).where(Task.node_id == node_id))
    task_id = f"cxt_{uuid4().hex}"
    connection.execute(
        insert(Task).values(
            task_id=task_id,
            workflow_id=workflow_id,
            execution_id=execution_id,
            member_id=member_id,
            node_id=node_id,
            attempt_no=(attempt or 0) + 1,
            kind=kind,
            status="waiting",
            input_version=digest(brief.model_dump(mode="json")),
            brief_json=brief.model_dump_json(),
            revision=1,
            created_at=now.isoformat(),
            updated_at=now.isoformat(),
        )
    )
    _notify(connection, events, task_id)
    return task_id


def change_task(
    connection: Connection, events: EventRepository, task_id: str, now: datetime, **changes: object
) -> None:
    if changes.get("status") in {"blocked", "failed", "cancelled", "succeeded", "superseded"}:
        changes.update(stage=None, stage_note=None, finished_at=now.isoformat())
    if changes.get("status") == "cancelled":
        # Fence an in-flight publication so cancellation can commit immediately.
        # The next attempt on this same member has a different lease owner.
        connection.execute(
            update(Lease)
            .where(Lease.owner_id == publication_owner(task_id), Lease.state == "claimed")
            .values(state="completed", heartbeat_at=now.isoformat())
        )
    connection.execute(
        update(Task)
        .where(Task.task_id == task_id)
        .values(
            revision=Task.revision + 1,
            updated_at=now.isoformat(),
            **changes,
        )
    )
    _notify(connection, events, task_id)


def cancel_tasks(
    connection: Connection, events: EventRepository, *, execution_id: str, now: datetime
) -> None:
    ids = connection.scalars(
        select(Task.task_id).where(
            Task.execution_id == execution_id, Task.status.in_(CODEX_OPEN_TASK_STATUSES)
        )
    ).all()
    for task_id in ids:
        change_task(
            connection,
            events,
            task_id,
            now,
            status="cancelled",
            error_json=None,
        )


def task_query(workflow_id: str):
    return (
        select(Task, Workflow.project_id, Node.title, Node.creative_role, Node.node_type)
        .join(Workflow, Workflow.workflow_id == Task.workflow_id)
        .join(Node, Node.node_id == Task.node_id)
        .where(Task.workflow_id == workflow_id)
    )


def get_row(connection: Connection, workflow_id: str, task_id: str) -> RowMapping:
    successor = Task.__table__.alias("successor")
    next_id = (
        select(successor.c.task_id)
        .where(successor.c.node_id == Task.node_id, successor.c.attempt_no == Task.attempt_no + 1)
        .scalar_subquery()
    )
    row = (
        connection.execute(
            task_query(workflow_id)
            .add_columns(next_id.label("replacement_task_id"))
            .where(Task.task_id == task_id)
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise V2PersistenceError("codex_task_not_found", "Codex task was not found.")
    return row


def require_open(row: RowMapping) -> None:
    if row["status"] not in {"waiting", "claimed"}:
        details = {"status": row["status"]}
        if row.get("replacement_task_id"):
            details["replacement_task_id"] = row["replacement_task_id"]
        raise V2PersistenceError(
            "codex_task_closed",
            "This task no longer accepts work.",
            details=details,
        )


def require_claim(row: RowMapping, claim_id: str) -> None:
    # Expiration gives another session permission to take over. Only replacement
    # or release revokes the current claim.
    if row["claim_id"] != claim_id:
        raise V2PersistenceError("codex_claim_lost", "This task claim is no longer current.")


def task_view(row: RowMapping, *, include_brief: bool = True) -> CodexTaskV1:
    claim = None
    if row["claim_id"]:
        expires = datetime.fromisoformat(row["claim_expires_at"])
        as_of = (
            datetime.fromisoformat(row["finished_at"] or row["updated_at"])
            if row["finished_at"] or row["status"] == "publishing"
            else datetime.now(timezone.utc)
        )
        claim = CodexTaskClaimV1(
            session_id=row["session_id"],
            agent=json.loads(row["agent_json"]),
            claimed_at=row["claimed_at"],
            expires_at=expires,
            count=row["claim_count"],
            expired=expires <= as_of,
            own_file=row["own_file"],
        )
    brief = CodexTaskBriefV1.model_validate_json(row["brief_json"])
    if include_brief and claim and claim.own_file:
        # Keep claimant-specific instructions out of the frozen assignment.
        instruction = (
            "请使用 user_file 提交用户自己的文件，无需生成新文件。"
            if brief.language == "zh"
            else "Return the user's own file using user_file. No generation is needed."
        )
        brief = brief.model_copy(update={"full_prompt": instruction})
    return CodexTaskV1(
        **{
            key: row[key]
            for key in (
                "task_id",
                "project_id",
                "workflow_id",
                "execution_id",
                "node_id",
                "attempt_no",
                "kind",
                "node_type",
                "creative_role",
                "status",
                "stage",
                "stage_note",
                "revision",
                "created_at",
                "updated_at",
                "finished_at",
                "input_version",
            )
        },
        title=row["title"][:400],
        shot_number=brief.shot.number if brief.shot else None,
        claim=claim,
        brief=brief if include_brief else None,
        result=CodexTaskResultV1.model_validate_json(row["result_json"])
        if row["result_json"] and row["status"] in {"publishing", "succeeded"}
        else None,
        error=CodexTaskErrorV1.model_validate_json(row["error_json"])
        if row["error_json"]
        else None,
    )
