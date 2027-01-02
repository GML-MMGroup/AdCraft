"""Read-only checks for a local installation before maintenance."""

from __future__ import annotations

from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import shutil
import sqlite3

from sqlalchemy import Table, and_, exists, func, or_, select
from sqlalchemy.dialects import sqlite
from sqlalchemy.sql.elements import ColumnElement

from app.persistence.agent_canvas_outside_call_repository import provider_workflow
from app.persistence.agent_canvas_post_ready_repository import provider_effect
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    prompt_needs_repair,
)
from app.persistence.database import resolve_v2_database_path
from app.persistence.models import (
    AgentCanvasCodexTaskRow as CodexTask,
    AgentCanvasExecutionMemberRow as Member,
    Base,
)
from app.persistence.schema import v2_schema_head_revision
from app.services.agent_canvas_auto_run import WAITING_CODES


_ACTIVE_STATES = {
    "agent_canvas_executions": ("queued", "running", "waiting"),
    "agent_canvas_provider_tasks": ("submitted", "waiting", "recovering"),
    "agent_canvas_editing_exports": ("queued", "exporting"),
    "agent_runs": ("queued", "running"),
    "agent_canvas_continuation_outbox": ("queued", "leased", "retry_wait"),
    "agent_canvas_prompt_preparation_outbox": ("queued", "leased"),
    "brand_continuations": ("queued", "running"),
    "brand_form_generation_leases": ("generating",),
    "agent_canvas_post_ready_effects": ("queued", "running"),
}
_ACTIVE_STATE_COLUMNS = {
    "agent_canvas_automatic_run_commands": ("pending", "claimed"),
    "agent_canvas_result_publication_intents": ("preparing", "prepared"),
}
# Jobs in these states start only while the providers own their project and, for some, their node.
_HELD_FOR_PROVIDERS = {
    "agent_canvas_continuation_outbox": (("queued", "retry_wait"), ("project",)),
    "agent_canvas_prompt_preparation_outbox": (("queued",), ("node",)),
    "agent_canvas_automatic_run_commands": (("pending",), ("node",)),
    "brand_continuations": (("queued",), ("project",)),
}


def inspect_local_installation(data_dir: Path) -> dict[str, object]:
    """Inspect without initializing a database, loading credentials, or starting workers."""

    path = resolve_v2_database_path(data_dir)
    report: dict[str, object] = {
        "database_exists": path.is_file(),
        "schema_revision": None,
        "target_revision": v2_schema_head_revision(),
        "integrity": "not_initialized",
        "idle": True,
        "active_records": {},
        "tools": {name: shutil.which(name) is not None for name in ("node", "ffmpeg", "ffprobe")},
    }
    if not path.is_file():
        return report
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as connection:
        report["integrity"] = str(connection.execute("PRAGMA quick_check").fetchone()[0])
        tables = {
            str(row[0])
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if "alembic_version" in tables:
            revision = connection.execute("SELECT version_num FROM alembic_version").fetchone()
            report["schema_revision"] = str(revision[0]) if revision else None
        active = {}
        for name, states in {**_ACTIVE_STATES, **_ACTIVE_STATE_COLUMNS}.items():
            if name not in tables:
                continue
            table = Base.metadata.tables[name]
            state = table.c["state" if name in _ACTIVE_STATE_COLUMNS else "status"]
            condition = state.in_(states)
            # A database from before Codex support has nothing that could wait like this.
            if CodexTask.__tablename__ in tables:
                condition = and_(condition, ~_nobody_works_on(table, state))
            statement = select(func.count()).select_from(table).where(condition)
            sql = statement.compile(
                dialect=sqlite.dialect(), compile_kwargs={"render_postcompile": True}
            )
            values = [sql.params[key] for key in sql.positiontup]
            active[name] = int(connection.execute(str(sql), values).fetchone()[0])
        report["active_records"] = active
        report["idle"] = not any(active.values())
    return report


def _nobody_works_on(table: Table, state: ColumnElement[str]) -> ColumnElement[bool]:
    """It waits for Codex or a person, perhaps for weeks. An update does not disturb it."""

    now = datetime.now(timezone.utc).isoformat()
    if table.name == "agent_canvas_executions":
        unattended = or_(
            CodexTask.status == "waiting",
            and_(CodexTask.status == "claimed", CodexTask.claim_expires_at <= now),
        )
        running = Member.state == "running"
        its_task = and_(CodexTask.task_id == Member.provider_task_id, unattended)
        same_run = Member.execution_id == table.c.execution_id
        return and_(
            exists().where(same_run, running, exists().where(its_task)),
            ~exists().where(same_run, running, ~exists().where(its_task)),
        )
    if table.name == "agent_canvas_post_ready_effects":
        return and_(state == "queued", ~provider_effect())
    states, owners = _HELD_FOR_PROVIDERS.get(table.name, ((), ()))
    columns = {"project": ("workflow_id",), "node": ("workflow_id", "node_id")}
    allowed = (provider_workflow(*(table.c[name] for name in columns[owner])) for owner in owners)
    held = and_(state.in_(states), ~and_(True, *allowed))
    if table.name == "agent_canvas_prompt_preparation_outbox":
        unclaimed = or_(state == "queued", table.c.lease_expires_at <= now)
        return or_(held, and_(unclaimed, prompt_needs_repair()))
    if table.name == "agent_canvas_automatic_run_commands":
        # What it waits for has its own record while somebody works on that.
        refusal = func.coalesce(table.c.last_error_code, "")
        return or_(held, and_(state == "pending", refusal.in_(WAITING_CODES)))
    if table.name == "agent_canvas_continuation_outbox":
        # It resumes with its prompt, and a prompt in progress has its own record.
        pending = table.c.last_error_code.is_not_distinct_from("prompt_preparation_pending")
        return or_(held, pending)
    return held
