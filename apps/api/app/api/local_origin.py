"""Gate browser access before parsing a request or opening a response stream."""

from starlette._utils import get_route_path
from starlette.datastructures import Headers
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.services.provider_credentials import LocalSettingsAccessPolicy


class LocalOriginMiddleware:
    def __init__(self, app: ASGIApp, allowed_origins: tuple[str, ...]) -> None:
        self.app = app
        self.policy = LocalSettingsAccessPolicy(allowed_origins)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = get_route_path(scope)
        if path not in {"/api", "/media"} and not path.startswith(("/api/", "/media/")):
            return await self.app(scope, receive, send)
        headers = Headers(scope=scope)
        origins = headers.getlist("origin")
        if not origins:
            return await self.app(scope, receive, send)
        if len(origins) != 1 or not self.policy.accepts_origin(origins[0], headers.get("host")):
            response = JSONResponse(
                {"detail": {"code": "origin_not_allowed", "message": "Origin is not allowed."}},
                status_code=403,
            )
            return await response(scope, receive, send)
        cors = CORSMiddleware(
            self.app,
            allow_origins=origins,
            allow_methods=["*"],
            allow_headers=["*"],
            expose_headers=["ETag"],
        )
        await cors(scope, receive, send)
