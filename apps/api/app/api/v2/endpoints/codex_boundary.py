"""Who may call outside model providers: node choices and the record of such calls."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Body, Depends, Query

from app.core.config import Settings, get_settings
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.persistence.agent_canvas_outside_call_repository import AgentCanvasOutsideCallRepository
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.database import V2Database, create_v2_database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.schemas.agent_canvas_codex import NodeExecutorRequestV1, NodeExecutorV1, OutsideCallListV1
from app.services.agent_canvas_outside_calls import OutsideCallGuard, OutsideCallKind


router = APIRouter(tags=["v2-codex-boundary"])


def _database(settings: Annotated[Settings, Depends(get_settings)]) -> Iterator[V2Database]:
    database = create_v2_database(settings.media_data_dir)
    try:
        yield database
    finally:
        database.dispose()


def require_director(
    database: V2Database,
    workflow_id: str,
    operation: str,
    *,
    kind: OutsideCallKind = "text",
    node_id: str | None = None,
) -> None:
    from app.api.v2.endpoints.agent_canvas import _persistence_http_error

    try:
        OutsideCallGuard(database).check(
            workflow_id, operation=operation, kind=kind, node_id=node_id, preflight=True
        )
    except V2PersistenceError as error:
        raise _persistence_http_error(error) from error


@router.put("/workflows/{workflow_id}/nodes/{node_id}/executor")
def set_node_executor(
    workflow_id: str,
    node_id: str,
    request: NodeExecutorRequestV1,
    database: Annotated[V2Database, Depends(_database)],
) -> NodeExecutorV1:
    from app.api.v2.endpoints.agent_canvas import _persistence_http_error

    try:
        return AgentCanvasExecutorRepository(database, EventRepository(database)).set_node_choice(
            workflow_id,
            node_id,
            request.executor,
            confirm_provider_billing=request.confirm_provider_billing,
        )
    except V2PersistenceError as error:
        raise _persistence_http_error(error) from error


@router.post("/workflows/{workflow_id}/nodes/{node_id}/prompt-preparation/retry", status_code=202)
def retry_interrupted_prompt(
    workflow_id: str,
    node_id: str,
    operation_id: Annotated[str, Body(embed=True, min_length=1, max_length=160)],
    database: Annotated[V2Database, Depends(_database)],
) -> dict[str, str]:
    from app.api.v2.endpoints.agent_canvas import _persistence_http_error

    require_director(database, workflow_id, "retry_prompt_preparation", node_id=node_id)
    dispatches = AgentCanvasPromptPreparationDispatchRepository(database, EventRepository(database))
    try:
        dispatch = dispatches.get_current_for_node(workflow_id, node_id)
        if dispatch is None or dispatch.operation_id != operation_id:
            raise V2PersistenceError(
                "prompt_preparation_revision_conflict", "The current prompt operation has changed."
            )
        now = datetime.now(timezone.utc)
        queued = dispatches.requeue_failed_for_recovery(
            dispatch.dispatch_id,
            next_attempt_at=now,
            now=now,
            operation_id=operation_id,
            context_digest=dispatch.context_digest,
            source_snapshot=dispatch.source_snapshot or None,
            interrupted_only=True,
        )
        return {"operation_id": operation_id, "status": queued.status}
    except V2PersistenceError as error:
        raise _persistence_http_error(error) from error


@router.get("/workflows/{workflow_id}/outside-calls")
def list_outside_calls(
    workflow_id: str,
    database: Annotated[V2Database, Depends(_database)],
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> OutsideCallListV1:
    from app.api.v2.endpoints.agent_canvas import _persistence_http_error

    try:
        return AgentCanvasOutsideCallRepository(database).list_calls(workflow_id, limit=limit)
    except V2PersistenceError as error:
        raise _persistence_http_error(error) from error
