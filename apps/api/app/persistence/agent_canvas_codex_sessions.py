"""Connection reports and task ownership, serialized against competing claims."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from uuid import uuid4
from collections.abc import Callable

from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.engine import Connection, RowMapping

from app.persistence.agent_canvas_codex_tasks import (
    change_task,
    digest,
    get_row,
    require_claim,
    require_open,
    task_view,
    transaction,
)
from app.persistence.agent_canvas_codex_text import assignment_text_versions, save_text_version
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasCodexSessionRow as Session,
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasNodeRow as Node,
)
from app.schemas.agent_canvas_codex import (
    CODEX_CLAIM_TTL_SECONDS,
    CODEX_OPEN_TASK_STATUSES,
    CODEX_SESSION_TTL_SECONDS,
    CodexSessionReportV1,
    CodexSessionV1,
    CodexTaskBriefV1,
    CodexTaskClaimRequestV1,
    CodexTaskClaimResultV1,
    CodexTaskErrorV1,
    CodexTaskFailRequestV1,
    CodexTaskProgressRequestV1,
    CodexTaskReleaseRequestV1,
    CodexTaskV1,
)

_CLAIM_TTL = timedelta(seconds=CODEX_CLAIM_TTL_SECONDS)
_SESSION_TTL = timedelta(seconds=CODEX_SESSION_TTL_SECONDS)


def _session(row: RowMapping, now: datetime) -> CodexSessionV1:
    last = datetime.fromisoformat(row["last_seen_at"])
    return CodexSessionV1(
        **CodexSessionReportV1.model_validate_json(row["report_json"]).model_dump(),
        connected=row["ended_at"] is None and last + _SESSION_TTL > now,
        created_at=row["created_at"],
        last_seen_at=last,
        ended_at=row["ended_at"],
    )


def project_session(connection: Connection, workflow_id: str) -> CodexSessionV1 | None:
    """Prefer a connected owner, retaining the last known one beyond the recent list."""
    now = datetime.now(timezone.utc)
    connected = Session.ended_at.is_(None) & (
        Session.last_seen_at > (now - _SESSION_TTL).isoformat()
    )
    projects = func.json_each(Session.workflow_ids_json).table_valued("value")
    claims = select(Task.session_id).where(
        Task.workflow_id == workflow_id, Task.status.in_(CODEX_OPEN_TASK_STATUSES)
    )
    row = (
        connection.execute(
            select(Session)
            .where(
                or_(
                    func.json_extract(Session.report_json, "$.workflow_id").is_(None),
                    select(projects.c.value).where(projects.c.value == workflow_id).exists(),
                    Session.session_id.in_(claims),
                )
            )
            .order_by(connected.desc(), Session.last_seen_at.desc(), Session.session_id)
            .limit(1)
        )
        .mappings()
        .first()
    )
    return _session(row, now) if row else None


def _lookup(connection: Connection, session_id: str, now: datetime) -> CodexSessionV1:
    row = (
        connection.execute(
            select(Session).where(Session.session_id == session_id, Session.ended_at.is_(None))
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise V2PersistenceError("codex_session_not_found", "Codex session was not found.")
    return _session(row, now)


def mark_seen(connection: Connection, session_id: str, now: datetime) -> None:
    connection.execute(
        update(Session).where(Session.session_id == session_id).values(last_seen_at=now.isoformat())
    )


def _release(
    connection: Connection,
    events: EventRepository,
    task_id: str,
    now: datetime,
    note: str | None = None,
) -> None:
    change_task(
        connection,
        events,
        task_id,
        now,
        status="waiting",
        stage=None,
        stage_note=note,
        claim_id=None,
        own_file=False,
        claim_tool=None,
        claimed_at=None,
        claim_expires_at=None,
        session_id=None,
        agent_json=None,
        error_json=None,
    )


def _check_abilities(
    session: CodexSessionV1, task: CodexTaskV1, brief: CodexTaskBriefV1, *, own_file: bool
) -> CodexTaskErrorV1 | None:
    required = [] if own_file else [task.kind]
    if not own_file and any(item.media_type != "text" for item in brief.inputs):
        required.append("reference_input")
    if own_file or task.kind != "text":
        required.append("file_return")
    for state in ("unknown", "unavailable"):
        for name in required:
            ability = session.abilities[name]
            if ability.state != state:
                continue
            details = {"task_id": task.task_id, "ability": name, "reason": ability.reason}
            if state == "unknown":
                raise V2PersistenceError(
                    "codex_ability_unchecked",
                    "Check this ability before claiming the task.",
                    details=details,
                )
            return CodexTaskErrorV1(
                code="codex_ability_missing", message=ability.reason, details=details
            )
    return None


class CodexSessions:
    def __init__(self, events: EventRepository):
        self.events = events
        self.database = events.database

    def report(self, request: CodexSessionReportV1) -> CodexSessionV1:
        with transaction(self.database) as conn:
            now = datetime.now(timezone.utc)
            values = dict(
                report_json=request.model_dump_json(), last_seen_at=now.isoformat(), ended_at=None
            )
            if request.workflow_id:
                stored = conn.scalar(
                    select(Session.workflow_ids_json).where(
                        Session.session_id == request.session_id
                    )
                )
                projects = set(json.loads(stored or "[]"))
                projects.add(request.workflow_id)
                values["workflow_ids_json"] = json.dumps(sorted(projects))
            conn.execute(
                insert(Session)
                .values(session_id=request.session_id, created_at=now.isoformat(), **values)
                .on_conflict_do_update(index_elements=["session_id"], set_=values)
            )
            return _lookup(conn, request.session_id, now)

    def recent(self) -> tuple[CodexSessionV1, ...]:
        now = datetime.now(timezone.utc)
        with transaction(self.database, write=False) as conn:
            rows = conn.execute(
                select(Session)
                .where(Session.last_seen_at >= (now - timedelta(days=1)).isoformat())
                .order_by(Session.last_seen_at.desc(), Session.session_id)
            ).mappings()
            return tuple(_session(row, now) for row in rows)

    def heartbeat(self, session_id: str) -> CodexSessionV1:
        with transaction(self.database) as conn:
            now = datetime.now(timezone.utc)
            mark_seen(conn, session_id, now)
            return _lookup(conn, session_id, now)

    def end(self, session_id: str) -> None:
        with transaction(self.database) as conn:
            now = datetime.now(timezone.utc)
            conn.execute(
                update(Session)
                .where(Session.session_id == session_id, Session.ended_at.is_(None))
                .values(ended_at=now.isoformat())
            )
            ids = conn.scalars(
                select(Task.task_id).where(Task.session_id == session_id, Task.status == "claimed")
            ).all()
            for task_id in ids:
                _release(conn, self.events, task_id, now)

    def claim(
        self,
        workflow_id: str,
        task_id: str,
        request: CodexTaskClaimRequestV1,
        refresh: Callable[[Connection, CodexTaskV1, datetime], CodexTaskBriefV1],
    ) -> CodexTaskClaimResultV1 | CodexTaskErrorV1:
        with transaction(self.database) as conn:
            now = datetime.now(timezone.utc)
            session = _lookup(conn, request.session_id, now)
            row = get_row(conn, workflow_id, task_id)
            require_open(row)
            task = task_view(row)
            claim = task.claim
            if claim and claim.session_id == session.session_id:
                mark_seen(conn, session.session_id, now)
                return CodexTaskClaimResultV1(task=task, claim_id=row["claim_id"], replayed=True)
            if (
                claim
                and not request.take_over
                and not claim.expired
                and _lookup(conn, claim.session_id, now).connected
            ):
                raise V2PersistenceError(
                    "codex_task_claimed",
                    "Another session holds the claim.",
                    details={"claimed_by": claim.session_id, "expires_at": row["claim_expires_at"]},
                )
            brief = task.brief
            frozen = {}
            if not row["claim_count"]:
                brief = refresh(conn, task, now)
                frozen = dict(
                    brief_json=brief.model_dump_json(),
                    input_version=digest(brief.model_dump(mode="json")),
                )
            assert brief is not None
            error = _check_abilities(session, task, brief, own_file=request.own_file)
            mark_seen(conn, session.session_id, now)
            if error:
                change_task(
                    conn,
                    self.events,
                    task_id,
                    now,
                    status="blocked",
                    error_json=error.model_dump_json(),
                    **frozen,
                )
                return error
            if not row["claim_count"] and (versions := assignment_text_versions(brief)):
                documents = conn.execute(
                    select(Node.node_id, Node.structured_content_json, Node.updated_at).where(
                        Node.workflow_id == workflow_id, Node.node_id.in_(versions)
                    )
                )
                for node_id, content, updated_at in documents:
                    save_text_version(conn, workflow_id, node_id, json.loads(content), updated_at)
            claim_id = f"cxc_{uuid4().hex}"
            change_task(
                conn,
                self.events,
                task_id,
                now,
                status="claimed",
                stage="preparing",
                stage_note=None,
                session_id=request.session_id,
                claim_id=claim_id,
                own_file=request.own_file,
                claim_tool=session.abilities[task.kind].tool,
                claim_count=row["claim_count"] + 1,
                claimed_at=now.isoformat(),
                claim_expires_at=(now + _CLAIM_TTL).isoformat(),
                agent_json=request.agent.model_dump_json(),
                error_json=None,
                **frozen,
            )
            return CodexTaskClaimResultV1(
                task=task_view(get_row(conn, workflow_id, task_id)), claim_id=claim_id
            )

    def update_claim(
        self,
        workflow_id: str,
        task_id: str,
        request: CodexTaskProgressRequestV1 | CodexTaskReleaseRequestV1,
    ) -> CodexTaskV1:
        with transaction(self.database) as conn:
            now = datetime.now(timezone.utc)
            row = get_row(conn, workflow_id, task_id)
            require_claim(row, request.claim_id)
            require_open(row)
            mark_seen(conn, row["session_id"], now)
            if isinstance(request, CodexTaskReleaseRequestV1):
                _release(conn, self.events, task_id, now, request.note)
            else:
                change_task(
                    conn,
                    self.events,
                    task_id,
                    now,
                    stage=request.stage,
                    stage_note=request.note,
                    error_json=None,
                    claim_expires_at=(now + _CLAIM_TTL).isoformat(),
                    agent_json=request.agent.model_dump_json()
                    if request.agent
                    else row["agent_json"],
                )
            return task_view(get_row(conn, workflow_id, task_id))

    def finish(
        self, workflow_id: str, task_id: str, request: CodexTaskFailRequestV1 | None
    ) -> CodexTaskV1:
        with transaction(self.database) as conn:
            now = datetime.now(timezone.utc)
            row = get_row(conn, workflow_id, task_id)
            if request:
                if request.claim_id is not None or row["claim_id"] is not None:
                    require_claim(row, request.claim_id or "")
                    if request.session_id != row["session_id"]:
                        raise V2PersistenceError(
                            "codex_claim_lost", "The claim belongs to another session."
                        )
                require_open(row)
                _lookup(conn, request.session_id, now)
                mark_seen(conn, request.session_id, now)
                error = CodexTaskErrorV1(
                    code=f"codex_{request.problem}",
                    message=request.message,
                    retryable=request.retryable,
                )
                change_task(
                    conn,
                    self.events,
                    task_id,
                    now,
                    status=request.outcome,
                    error_json=error.model_dump_json(),
                )
            else:
                if row["status"] != "publishing":
                    require_open(row)
                change_task(
                    conn,
                    self.events,
                    task_id,
                    now,
                    status="cancelled",
                    error_json=None,
                )
            return task_view(get_row(conn, workflow_id, task_id))
