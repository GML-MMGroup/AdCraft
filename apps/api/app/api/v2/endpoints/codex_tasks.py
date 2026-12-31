"""Tasks and sessions of Codex conversations that carry out AdCraft projects."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request
from starlette.concurrency import run_in_threadpool

from app.api.v2.codex_upload import SUBMISSION_BODY, read_submission
from app.api.v2.endpoints.agent_canvas import (
    AgentCanvasRuntime,
    _http_error,
    _persistence_http_error,
    get_agent_canvas_runtime,
)
from app.core.config import Settings, get_settings
from app.persistence.agent_canvas_codex_sessions import CodexSessions
from app.persistence.agent_canvas_codex_tasks import get_row, task_view, transaction
from app.persistence.agent_canvas_codex_views import list_tasks, project_state, visible_tasks
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_codex import (
    CodexProjectStateV1,
    CodexSessionListV1,
    CodexSessionReportV1,
    CodexSessionV1,
    CodexSubmissionReceiptV1,
    CodexTaskClaimRequestV1,
    CodexTaskClaimResultV1,
    CodexTaskErrorV1,
    CodexTaskFailRequestV1,
    CodexTaskListV1,
    CodexTaskProgressRequestV1,
    CodexTaskReleaseRequestV1,
    CodexTaskV1,
)
from app.services.agent_canvas_codex_refresh import refresh_brief
from app.services.agent_canvas_codex_submission import submit_result


router = APIRouter(tags=["v2-codex-tasks"])
_PROJECT = "/workflows/{workflow_id}/codex"
_TASK = _PROJECT + "/tasks/{task_id}"
_ERRORS = {
    "binding_source_not_ready": 409,
    "codex_session_not_found": 404,
    "codex_task_not_found": 404,
    "codex_ability_unchecked": 409,
    "codex_ability_missing": 409,
    "codex_task_claimed": 409,
    "codex_claim_lost": 409,
    "codex_task_closed": 409,
    "codex_task_already_finished": 409,
    "codex_input_version_mismatch": 409,
    "codex_result_invalid": 422,
    "node_version_changed": 409,
}


def _runtime(
    runtime: Annotated[AgentCanvasRuntime, Depends(get_agent_canvas_runtime)],
) -> Iterator[AgentCanvasRuntime]:
    try:
        yield runtime
    except V2PersistenceError as error:
        if error.code in _ERRORS:
            raise _http_error(
                error.code, _ERRORS[error.code], str(error), details=error.details
            ) from error
        raise _persistence_http_error(error) from error


Runtime = Annotated[AgentCanvasRuntime, Depends(_runtime)]


@router.post("/codex/sessions")
def report_session(request: CodexSessionReportV1, runtime: Runtime) -> CodexSessionV1:
    return CodexSessions(runtime.event_repository).report(request)


@router.get("/codex/sessions")
def recent_sessions(runtime: Runtime) -> CodexSessionListV1:
    return CodexSessionListV1(sessions=CodexSessions(runtime.event_repository).recent())


@router.post("/codex/sessions/{session_id}/heartbeat")
def heartbeat(session_id: str, runtime: Runtime) -> CodexSessionV1:
    return CodexSessions(runtime.event_repository).heartbeat(session_id)


@router.delete("/codex/sessions/{session_id}", status_code=204)
def end_session(session_id: str, runtime: Runtime) -> None:
    CodexSessions(runtime.event_repository).end(session_id)


@router.get(_PROJECT)
def get_project_state(workflow_id: str, runtime: Runtime) -> CodexProjectStateV1:
    return project_state(runtime.workflows, workflow_id)


@router.get(_PROJECT + "/tasks")
def tasks(
    workflow_id: str,
    runtime: Runtime,
    status: Literal["open", "all"] = "open",
    node_id: str | None = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
) -> CodexTaskListV1:
    return list_tasks(runtime.workflows, workflow_id, status=status, node_id=node_id, limit=limit)


@router.get(_TASK)
def task(workflow_id: str, task_id: str, runtime: Runtime) -> CodexTaskV1:
    with transaction(runtime.database, write=False) as conn:
        row = get_row(conn, workflow_id, task_id)
        if row["status"] != "waiting" or row["claim_count"]:
            return task_view(row)
        workflow = runtime.workflows.get_workflow(workflow_id, connection=conn)
        return visible_tasks(workflow, [row])[0]


@router.post(_TASK + "/claim")
def claim(
    workflow_id: str, task_id: str, request: CodexTaskClaimRequestV1, runtime: Runtime
) -> CodexTaskClaimResultV1:
    result = CodexSessions(runtime.event_repository).claim(
        workflow_id,
        task_id,
        request,
        lambda conn, current, now: refresh_brief(conn, current, runtime, now),
    )
    if isinstance(result, CodexTaskErrorV1):
        runtime.provider_recovery.codex.recover(workflow_id, task_id)
        raise V2PersistenceError(result.code, result.message, details=result.details)
    return result


@router.post(_TASK + "/progress")
def progress(
    workflow_id: str, task_id: str, request: CodexTaskProgressRequestV1, runtime: Runtime
) -> CodexTaskV1:
    return CodexSessions(runtime.event_repository).update_claim(workflow_id, task_id, request)


@router.post(_TASK + "/release")
def release(
    workflow_id: str, task_id: str, request: CodexTaskReleaseRequestV1, runtime: Runtime
) -> CodexTaskV1:
    return CodexSessions(runtime.event_repository).update_claim(workflow_id, task_id, request)


@router.post(_TASK + "/fail")
def fail(
    workflow_id: str, task_id: str, request: CodexTaskFailRequestV1, runtime: Runtime
) -> CodexTaskV1:
    result = CodexSessions(runtime.event_repository).finish(workflow_id, task_id, request)
    runtime.provider_recovery.codex.recover(workflow_id, task_id)
    return result


@router.post(_TASK + "/cancel")
def cancel(workflow_id: str, task_id: str, runtime: Runtime) -> CodexTaskV1:
    result = CodexSessions(runtime.event_repository).finish(workflow_id, task_id, None)
    runtime.provider_recovery.codex.recover(workflow_id, task_id)
    return result


@router.post(_TASK + "/submit", openapi_extra=SUBMISSION_BODY)
async def submit(
    workflow_id: str,
    task_id: str,
    runtime: Runtime,
    settings: Annotated[Settings, Depends(get_settings)],
    request: Request,
) -> CodexSubmissionReceiptV1:
    async with read_submission(request, runtime.event_repository, workflow_id, task_id) as payload:
        return await run_in_threadpool(
            submit_result,
            workflow_id,
            task_id,
            *payload,
            settings=settings,
            events=runtime.event_repository,
            recovery=runtime.provider_recovery.codex,
        )
