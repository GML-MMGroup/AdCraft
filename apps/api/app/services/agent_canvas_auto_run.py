"""Post-commit dispatcher for durable Agent Canvas automatic Run commands."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Protocol

from app.persistence.agent_canvas_auto_run_repository import (
    PROMPT_INCOMPLETE,
    AgentCanvasAutomaticRunRepository,
    ClaimedAutomaticRun,
)
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeErrorV2
from app.schemas.agent_canvas_runtime import CanvasRunRequestV2


class _AcceptedRun(Protocol):
    execution_id: str


StartOrExtend = Callable[..., _AcceptedRun]
TerminalFailurePublisher = Callable[[str, str, CanvasNodeErrorV2, str], object]

# These refusals end by themselves and never use up an attempt.
WAITING_CODES = (
    "upstream_inputs_not_ready",
    "prompt_preparation_in_progress",
    "execution_cancelling",
)


@dataclass(frozen=True)
class AutoRunDispatcherCycle:
    claimed: int
    submitted: int
    retried: int
    failed: int


class AgentCanvasAutoRunDispatcher:
    """Claim commands and submit them through canonical selected-node Run."""

    def __init__(
        self,
        commands: AgentCanvasAutomaticRunRepository,
        *,
        start_or_extend: StartOrExtend,
        resume_execution: Callable[[str], object],
        worker_id: str,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        batch_limit: int = 8,
        lease_duration: timedelta = timedelta(seconds=90),
        base_backoff: timedelta = timedelta(seconds=5),
        maximum_backoff: timedelta = timedelta(minutes=5),
        terminal_failure_publisher: TerminalFailurePublisher | None = None,
    ) -> None:
        self._commands = commands
        self._start_or_extend = start_or_extend
        self._resume_execution = resume_execution
        self._worker_id = worker_id
        self._clock = clock
        self._batch_limit = batch_limit
        self._lease_duration = lease_duration
        self._base_backoff = base_backoff
        self._maximum_backoff = maximum_backoff
        self._terminal_failure_publisher = terminal_failure_publisher

    def run_once(self) -> AutoRunDispatcherCycle:
        submitted = 0
        retried = 0
        failed = 0
        claimed_count = 0
        # Claim only when ready to start. An earlier job may outlive an executor change.
        for _ in range(self._batch_limit):
            claimed = self._commands.claim_due(
                worker_id=self._worker_id,
                now=self._clock(),
                batch_limit=1,
                lease_duration=self._lease_duration,
            )
            if not claimed:
                break
            claim = claimed[0]
            claimed_count += 1
            outcome = self._dispatch_one(claim)
            submitted += outcome == "submitted"
            retried += outcome == "retried"
            failed += outcome == "failed"
        return AutoRunDispatcherCycle(
            claimed=claimed_count,
            submitted=submitted,
            retried=retried,
            failed=failed,
        )

    def _dispatch_one(self, claim: ClaimedAutomaticRun) -> str:
        command = claim.command
        try:
            accepted = self._start_or_extend(
                command.workflow_id,
                CanvasRunRequestV2(
                    scope="selected_nodes",
                    node_ids=(command.node_id,),
                    source_action="agent_auto_generate",
                ),
                idempotency_key=command.command_id,
            )
        except Exception as exception:  # noqa: BLE001 - isolate each durable command.
            error = _dispatch_error(exception)
            if error.code == "agent_auto_run_claim_stale":
                return "superseded"
            delay = min(
                self._base_backoff * (2**command.attempt_count),
                self._maximum_backoff,
            )
            persist_failure = (
                self._commands.defer
                if error.code in WAITING_CODES
                else self._commands.record_failure
            )
            updated = persist_failure(
                command.command_id,
                worker_id=self._worker_id,
                lease_generation=claim.lease_generation,
                error=error,
                retry_at=self._clock() + delay,
                now=self._clock(),
            )
            # A failed prompt speaks for itself, and only a draft can have it repaired.
            if (
                updated.state == "failed"
                and error.code != PROMPT_INCOMPLETE
                and self._terminal_failure_publisher is not None
            ):
                self._terminal_failure_publisher(
                    command.workflow_id,
                    command.node_id,
                    error,
                    command.command_id,
                )
            return "retried" if updated.state == "pending" else "failed"
        self._commands.mark_submitted(
            command.command_id,
            worker_id=self._worker_id,
            lease_generation=claim.lease_generation,
            execution_id=accepted.execution_id,
            now=self._clock(),
        )
        try:
            self._resume_execution(accepted.execution_id)
        except Exception:  # noqa: BLE001 - durable execution recovery owns resumption.
            pass
        return "submitted"


def _dispatch_error(exception: Exception) -> CanvasNodeErrorV2:
    if isinstance(exception, V2PersistenceError):
        code = exception.code
        message = str(exception)
        retryable = code.endswith(("_unavailable", "_busy", "_timeout")) or code in {
            "runtime_persistence_unavailable",
            "event_store_unavailable",
            "upstream_inputs_not_ready",
            "execution_cancelling",
        }
    else:
        code = "agent_auto_run_submission_failed"
        message = str(exception) or "Automatic Run submission failed."
        retryable = True
    return CanvasNodeErrorV2(
        code=code,
        message=message[:1_024],
        retryable=retryable,
    )
