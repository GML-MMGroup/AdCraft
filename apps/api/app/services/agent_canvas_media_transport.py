"""Bind the target of synchronous media preparation to its final transport."""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, TypeVar

import httpx

from app.services.agent_canvas_outside_calls import OutsideCallGuard, OutsideCallKind

_Result = TypeVar("_Result")
# The same transports also serve non-canvas workflows and settings probes.
_admit: ContextVar[Callable[[str], None] | None] = ContextVar(
    "canvas_media_admission", default=None
)


@contextmanager
def canvas_media(
    guard: OutsideCallGuard,
    workflow_id: str | None,
    *,
    node_id: str | None,
    kind: OutsideCallKind,
    provider: str | None,
    model_id: str | None = None,
) -> Iterator[None]:
    def check(operation: str) -> None:
        guard.check(
            workflow_id,
            node_id=node_id,
            require_node=True,
            kind=kind,
            operation=operation,
            provider=provider,
            model_id=model_id,
        )

    token = _admit.set(check)
    try:
        yield
    finally:
        _admit.reset(token)


def send_prepared(
    send: Callable[..., _Result], *args: Any, operation: str = "generate", **kwargs: Any
) -> _Result:
    """Admit a fully prepared request immediately before invoking its transport.

    The database serializes the admission transaction with executor changes. A request
    admitted before a switch belongs to the earlier executor even if the transport
    finishes later. No new admission succeeds under Codex. Paid result polling stays
    outside the submission scope. Every retry must call this helper again.
    """
    admit = _admit.get()
    if admit is not None:
        admit(operation)
    return send(*args, **kwargs)


def send_httpx(
    client: httpx.Client, method: str, url: str, *, operation: str = "generate", **kwargs: Any
) -> httpx.Response:
    request = client.build_request(method, url, **kwargs)
    # Multipart encoding otherwise reads the reference file lazily in the transport.
    request.read()
    return send_prepared(client.send, request, operation=operation)
