"""The single permission check for starting a canvas model request."""

from __future__ import annotations

from datetime import datetime, timezone
import re
from typing import Literal
from uuid import uuid4

from app.persistence.agent_canvas_executor_repository import (
    AgentCanvasExecutorRepository,
    executor_in_transaction,
    has_open_codex_task,
)
from app.persistence.agent_canvas_outside_call_repository import AgentCanvasOutsideCallRepository
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.schemas.agent_canvas_codex import OutsideCallV1

OutsideCallKind = Literal["text", "image", "video", "audio", "analysis"]
# These operations are outside the scope of a confirmed generation run.
_REQUIRE_PROJECT_PROVIDER = {"author_role_brief", "remake_vision", "retry_prompt_preparation"}
_CODEX = "This work is carried out by Codex."
_UNDECIDED = "Permission to use a model provider could not be verified."


class CodexExecutorActive(V2PersistenceError):
    def __init__(self, message: str = _CODEX, *, code: str = "codex_executor_active") -> None:
        super().__init__(code, message, stage="agent_canvas_outside_calls")


class OutsideCallUndecided(CodexExecutorActive):
    """Nothing was sent, as after a refusal. But nobody knows that the work belongs to Codex."""

    def __init__(self) -> None:
        super().__init__(
            f"{_UNDECIDED} Nothing was sent. Try again.", code="outside_calls_unavailable"
        )


def provider_enabled(database: V2Database, workflow_id: str, node_id: str | None = None) -> bool:
    """Read-only scheduling hint. Skipped jobs never produce call records."""
    return (
        AgentCanvasExecutorRepository(database, EventRepository(database)).resolve(
            workflow_id, node_id
        )
        == "provider"
    )


def _identifier(value: str | None, limit: int) -> str | None:
    if (
        not value
        or len(value) > limit
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:/-]*", value)
        or "//" in value
        or value.lower().startswith(("sk-", "bearer", "http:", "https:"))
    ):
        return None
    return value


class OutsideCallGuard:
    def __init__(self, database: V2Database) -> None:
        self._executors = AgentCanvasExecutorRepository(database, EventRepository(database))
        self._calls = AgentCanvasOutsideCallRepository(database)

    def check(
        self,
        workflow_id: str | None,
        *,
        operation: str,
        kind: OutsideCallKind = "text",
        node_id: str | None = None,
        node_revision: int | None = None,
        provider: str | None = None,
        model_id: str | None = None,
        preflight: bool = False,
        require_node: bool = False,
    ) -> None:
        """Authorize one submission. Endpoint preflights only record refusals."""
        if not workflow_id:
            raise OutsideCallUndecided()
        try:
            with self._calls.decision() as connection:
                try:
                    executor = self._executors.resolve(workflow_id, node_id)
                    reason = None if executor == "provider" else _CODEX
                    if (
                        operation in _REQUIRE_PROJECT_PROVIDER
                        and executor_in_transaction(connection, workflow_id) == "codex"
                    ):
                        reason = _CODEX
                except V2PersistenceError:
                    executor, reason = "codex", _UNDECIDED
                if node_id is not None:
                    revision = self._calls.live_revision(connection, workflow_id, node_id)
                    if revision is None:
                        node_id, reason = None, _UNDECIDED
                    elif operation == "author_role_brief" and (
                        node_revision != revision
                        or has_open_codex_task(connection, workflow_id, node_id)
                    ):
                        # Returning to providers cannot revive a replaced prompt worker.
                        reason = "This prompt preparation is no longer current."
                if require_node and not node_id:
                    reason = _UNDECIDED
                if preflight and reason is None:
                    return
                call = OutsideCallV1(
                    call_id=f"call_{uuid4().hex}",
                    node_id=node_id,
                    kind=kind,
                    operation=operation,
                    provider=_identifier(provider, 160),
                    model_id=_identifier(model_id, 320),
                    decision="refused" if reason else "sent",
                    reason=reason,
                    executor=executor,
                    created_at=datetime.now(timezone.utc),
                )
                self._calls.append(connection, workflow_id, call)
        except V2PersistenceError as error:
            # A missing or unwritable audit store can never grant permission.
            raise OutsideCallUndecided() from error
        if reason == _UNDECIDED:
            raise OutsideCallUndecided()
        if reason is not None:
            raise CodexExecutorActive(reason)
