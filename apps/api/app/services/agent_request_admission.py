"""Resolve the scope of a physical Agent request from its server-owned run."""

from datetime import datetime, timedelta, timezone
import json
from typing import Any, Literal
from uuid import uuid4

import httpx
from sqlalchemy import delete, insert, select

from app.core.config import Settings
from app.persistence.agent_run_repository import (
    AgentRunRecord,
    AgentRunRepository,
    AgentRunRepositoryError,
)
from app.persistence.database import V2Database, create_v2_database
from app.persistence.models import AgentCanvasWorkflowRow, AgentRunRow
from app.services.agent_canvas_outside_calls import CodexExecutorActive, OutsideCallGuard

_NODE_OPERATIONS = {
    "execute_canvas_text",
    "execute_canvas_script",
    "author_role_brief",
    "compile_video_parameters",
    "remake_vision",
}
_REMAKE = {"remake_script", "remake_vision"}


def check_agent_request(database: V2Database, run: AgentRunRecord, *, preflight: bool) -> None:
    scope = run.audit_metadata.get("invocation_scope")
    if (
        scope is None
        and run.operation not in _NODE_OPERATIONS | _REMAKE
        and not run.operation.startswith("brand_")
    ):
        # The same sidecar also serves legacy structured workflows.
        with database.engine.connect() as connection:
            if not connection.scalar(
                select(AgentCanvasWorkflowRow.workflow_id).where(
                    AgentCanvasWorkflowRow.workflow_id == run.workflow_id
                )
            ):
                return
    node_id = scope.get("node_id") if isinstance(scope, dict) else None
    model = run.audit_metadata.get("model_ref")
    provider = run.audit_metadata.get("provider")
    if not provider and model and ":" in model:
        provider = model.partition(":")[0]
    OutsideCallGuard(database).check(
        run.workflow_id,
        operation=run.operation,
        kind="analysis" if run.operation in _REMAKE else "text",
        node_id=node_id if isinstance(node_id, str) else None,
        node_revision=scope.get("node_revision") if isinstance(scope, dict) else None,
        require_node=run.operation in _NODE_OPERATIONS,
        provider=provider,
        model_id=model,
        preflight=preflight,
    )


def admit_live_run(settings: Settings, run_id: str, *, preflight: bool) -> AgentRunRecord:
    database = create_v2_database(settings.media_data_dir)
    try:
        run = AgentRunRepository(database).load(run_id)
        now = datetime.now(timezone.utc)
        if (
            run.status != "running"
            or run.completed_result_identity is not None
            or not run.lease_owner_id
            or not run.lease_expires_at
            or run.lease_expires_at <= now
            or not run.deadline_at
            or run.deadline_at <= now
        ):
            raise AgentRunRepositoryError(
                "agent_run_inactive", "Agent operation is no longer active."
            )
        check_agent_request(database, run, preflight=preflight)
        return run
    finally:
        database.dispose()


def drop_abandoned_remakes(database: V2Database) -> None:
    """Remove identities of a stopped API. They would keep their project busy forever."""
    abandoned = (
        AgentRunRow.operation.in_(_REMAKE),
        AgentRunRow.lease_expires_at <= datetime.now(timezone.utc).isoformat(),
    )
    with database.engine.connect() as connection:
        if not connection.scalar(select(AgentRunRow.run_id).where(*abandoned).limit(1)):
            return
    with database.engine.begin() as connection:
        connection.execute(delete(AgentRunRow).where(*abandoned))


def post_remake(
    settings: Settings,
    operation: Literal["remake_script", "remake_vision"],
    workflow_id: str,
    *,
    node_id: str | None = None,
    provider: str,
    model_id: str,
    payload: dict[str, Any],
) -> httpx.Response:
    """Give the sidecar an expiring run identity without persisting its inputs."""
    run_id = f"remake_{uuid4().hex}"
    now = datetime.now(timezone.utc)
    deadline = (now + timedelta(seconds=120)).isoformat()
    database = create_v2_database(settings.media_data_dir)
    try:
        with database.engine.begin() as connection:
            connection.execute(
                insert(AgentRunRow).values(
                    run_id=run_id,
                    request_id=run_id,
                    workflow_id=workflow_id,
                    agent_name="video_agent",
                    operation=operation,
                    status="running",
                    deadline_at=deadline,
                    lease_owner_id=run_id,
                    lease_expires_at=deadline,
                    created_at=now.isoformat(),
                    updated_at=now.isoformat(),
                    audit_metadata_json=json.dumps(
                        {
                            "model_ref": model_id,
                            "provider": provider,
                            "invocation_scope": {"node_id": node_id},
                        }
                    ),
                )
            )
        try:
            with httpx.Client(timeout=120, trust_env=False) as client:
                request = client.build_request(
                    "POST",
                    settings.agent_runtime_base_url.rstrip("/")
                    + "/internal/v1/"
                    + operation.replace("_", "-"),
                    headers={"Authorization": f"Bearer {settings.agent_runtime_internal_token}"},
                    json={**payload, "runId": run_id},
                )
                check_agent_request(
                    database, AgentRunRepository(database).load(run_id), preflight=True
                )
                response = client.send(request)
        finally:
            with database.engine.begin() as connection:
                connection.execute(delete(AgentRunRow).where(AgentRunRow.run_id == run_id))
    finally:
        database.dispose()
    if response.status_code == 409 and response.json().get("code") == "codex_executor_active":
        raise CodexExecutorActive()
    response.raise_for_status()
    return response
