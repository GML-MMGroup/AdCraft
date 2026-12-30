"""Project briefs, storyboard authoring, version history and film checks."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute

from app.api.v2.endpoints.agent_canvas import (
    AgentCanvasRuntime,
    _http_error,
    _persistence_http_error,
    get_agent_canvas_runtime,
)
from app.core.config import Settings, get_settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_codex import (
    CodexPlanRequestV1,
    CodexPlanResultV1,
    CodexProjectBriefV1,
    FilmAssembleRequestV1,
    FilmAssembleResultV1,
    FilmCheckV1,
    NodeVersionListV1,
    NodeVersionRestoreRequestV1,
    NodeVersionRestoreResultV1,
)
from app.services.agent_canvas_codex_brief import project_brief
from app.services.agent_canvas_codex_plan import apply_plan
from app.services.agent_canvas_film import AgentCanvasFilmService
from app.services.agent_canvas_node_versions import AgentCanvasNodeVersionService


_ERRORS = {
    "node_version_not_found": 404,
    "node_version_changed": 409,
    "film_shots_missing": 409,
    "codex_plan_invalid": 422,
    "node_type_mismatch": 422,
}


class _ProjectRoute(APIRoute):
    """Keep request schema errors and plan graph errors in the same API envelope."""

    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        handler = super().get_route_handler()

        async def handle(request: Request) -> Response:
            try:
                return await handler(request)
            except RequestValidationError as error:
                if self.response_model is not CodexPlanResultV1:
                    raise
                problems = [
                    {"field": issue["loc"], "message": issue["msg"]} for issue in error.errors()
                ]
                raise _http_error(
                    "codex_plan_invalid",
                    422,
                    "Invalid storyboard plan.",
                    details={"problems": problems},
                ) from error
            except V2PersistenceError as error:
                if error.code in _ERRORS:
                    raise _http_error(
                        error.code, _ERRORS[error.code], str(error), details=error.details
                    ) from error
                raise _persistence_http_error(error) from error

        return handle


router = APIRouter(tags=["v2-codex-projects"], route_class=_ProjectRoute)
Runtime = Annotated[AgentCanvasRuntime, Depends(get_agent_canvas_runtime)]
Configuration = Annotated[Settings, Depends(get_settings)]


def _versions(runtime: Runtime, settings: Configuration) -> AgentCanvasNodeVersionService:
    return AgentCanvasNodeVersionService(
        runtime.database, runtime.event_repository, settings.media_data_dir
    )


Versions = Annotated[AgentCanvasNodeVersionService, Depends(_versions)]


@router.get("/workflows/{workflow_id}/codex/brief", response_model=CodexProjectBriefV1)
def get_codex_brief(workflow_id: str, runtime: Runtime) -> CodexProjectBriefV1:
    return project_brief(runtime, workflow_id)


@router.post("/workflows/{workflow_id}/codex/plan", response_model=CodexPlanResultV1)
def post_codex_plan(
    workflow_id: str, body: CodexPlanRequestV1, runtime: Runtime
) -> CodexPlanResultV1:
    return apply_plan(runtime, workflow_id, body)


@router.get("/workflows/{workflow_id}/nodes/{node_id}/versions", response_model=NodeVersionListV1)
def get_node_versions(workflow_id: str, node_id: str, versions: Versions) -> NodeVersionListV1:
    return versions.list_versions(workflow_id, node_id)


@router.post(
    "/workflows/{workflow_id}/nodes/{node_id}/versions/{version_id}/restore",
    response_model=NodeVersionRestoreResultV1,
)
def restore_node_version(
    workflow_id: str,
    node_id: str,
    version_id: str,
    body: NodeVersionRestoreRequestV1,
    versions: Versions,
) -> NodeVersionRestoreResultV1:
    return versions.restore(workflow_id, node_id, version_id, body)


@router.get("/workflows/{workflow_id}/film", response_model=FilmCheckV1)
def get_film(
    workflow_id: str,
    runtime: Runtime,
    settings: Configuration,
    editing_node_id: str | None = None,
) -> FilmCheckV1:
    return AgentCanvasFilmService(runtime, settings).check(workflow_id, editing_node_id)


@router.post("/workflows/{workflow_id}/film/assemble", response_model=FilmAssembleResultV1)
def assemble_film(
    workflow_id: str, body: FilmAssembleRequestV1, runtime: Runtime, settings: Configuration
) -> FilmAssembleResultV1:
    return AgentCanvasFilmService(runtime, settings).assemble(workflow_id, body)
