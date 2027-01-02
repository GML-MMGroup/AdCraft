"""Bounded internal NDJSON client for the private Pi Agent runtime."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
import json
import ssl
from typing import Any, Callable

import httpx
from pydantic import ValidationError

from app.schemas.agent_runtime import (
    AgentPresentationDeltaV1,
    AgentRunRequest,
    AgentRuntimeEvent,
    AgentRuntimeHealth,
)
from app.services.v2_agent_runtime_manifest import V2AgentRuntimeManifestService


_TERMINAL_EVENTS = {"run_completed", "run_failed", "run_cancelled"}


@lru_cache(maxsize=1)
def _certificates() -> ssl.SSLContext:
    """Every canvas request makes new clients. Loading the certificates is their main cost."""

    return httpx.create_ssl_context()


class PiAgentRuntimeError(RuntimeError):
    """Stable internal Agent runtime client failure."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details or {}


@dataclass(frozen=True, slots=True)
class PiAgentRunOutcome:
    """Bounded result retained after an incrementally consumed Agent stream."""

    terminal_event: AgentRuntimeEvent
    last_seq: int


class PiAgentRuntimeClient:
    """Validate the complete internal protocol before returning Agent events."""

    def __init__(
        self,
        *,
        base_url: str,
        internal_token: str,
        protocol_version: str = "1",
        connect_timeout_seconds: float = 5.0,
        read_timeout_seconds: float = 30.0,
        run_timeout_seconds: float = 120.0,
        max_event_bytes: int = 65_536,
        max_stream_bytes: int = 1_048_576,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._internal_token = internal_token
        self._protocol_version = protocol_version
        self._run_timeout_seconds = run_timeout_seconds
        self._max_event_bytes = max_event_bytes
        self._max_stream_bytes = max_stream_bytes
        self._client = httpx.Client(
            timeout=httpx.Timeout(
                connect=connect_timeout_seconds,
                read=read_timeout_seconds,
                write=read_timeout_seconds,
                pool=connect_timeout_seconds,
            ),
            verify=_certificates(),
            transport=transport,
        )

    def health(self) -> AgentRuntimeHealth:
        try:
            response = self._client.get(
                f"{self._base_url}/internal/v1/health",
                headers={"authorization": f"Bearer {self._internal_token}"},
            )
            response.raise_for_status()
            health = AgentRuntimeHealth.model_validate(response.json())
        except (httpx.HTTPError, OSError, ValueError, ValidationError) as error:
            raise PiAgentRuntimeError(
                "agent_runtime_unavailable",
                "Agent runtime health is unavailable.",
                retryable=True,
            ) from error
        expected = V2AgentRuntimeManifestService().expected()
        actual = {field: getattr(health, field) for field in type(expected).model_fields}
        if actual != expected.model_dump(mode="python"):
            raise _protocol_error()
        return health

    def run(
        self,
        request: AgentRunRequest,
        *,
        on_event: Callable[[AgentRuntimeEvent], None] | None = None,
        on_presentation: Callable[[AgentPresentationDeltaV1], None] | None = None,
    ) -> PiAgentRunOutcome:
        if request.protocol_version != self._protocol_version:
            raise _protocol_error()
        payload = request.model_dump_json().encode("utf-8")
        total_bytes = 0
        terminal_count = 0
        last_seq = 0
        terminal: AgentRuntimeEvent | None = None
        runtime_response_received = False
        runtime_stream_accepted = False
        runtime_error_body: bytes | None = None
        try:
            timeout_seconds = self._request_timeout_seconds(request)
            with self._client.stream(
                "POST",
                f"{self._base_url}/internal/v1/agent-runs",
                content=payload,
                headers={
                    "authorization": f"Bearer {self._internal_token}",
                    "content-type": "application/json",
                    "accept": "application/x-ndjson",
                },
                timeout=timeout_seconds,
            ) as response:
                runtime_response_received = True
                if response.is_error:
                    # A streamed error response is closed by HTTPX when the
                    # status exception is raised. Read its bounded body first
                    # so the safe error code remains available to the audit.
                    try:
                        response.read()
                        runtime_error_body = response.content[:4_096]
                    except httpx.HTTPError:
                        pass
                response.raise_for_status()
                runtime_stream_accepted = True
                for line in response.iter_lines():
                    line_bytes = line.encode("utf-8")
                    total_bytes += len(line_bytes) + 1
                    if (
                        len(line_bytes) > self._max_event_bytes
                        or total_bytes > self._max_stream_bytes
                    ):
                        raise PiAgentRuntimeError(
                            "agent_stream_backpressure_exceeded",
                            "Agent runtime stream exceeded its byte budget.",
                        )
                    if not line:
                        continue
                    event = _parse_event(line)
                    expected_seq = last_seq + 1
                    if (
                        event.protocol_version != self._protocol_version
                        or event.run_id != request.run_id
                        or event.agent_name != request.agent_name
                        or event.seq != expected_seq
                    ):
                        raise _protocol_error()
                    if event.event_type in _TERMINAL_EVENTS:
                        terminal_count += 1
                        terminal = event
                    elif terminal_count:
                        raise _protocol_error()
                    last_seq = event.seq
                    if on_event is not None:
                        on_event(event)
                    if event.event_type == "presentation_delta" and on_presentation is not None:
                        presentation = AgentPresentationDeltaV1.model_validate(event.payload)
                        if request.presentation_channel == presentation.channel:
                            on_presentation(presentation)
        except PiAgentRuntimeError:
            raise
        except httpx.HTTPStatusError as error:
            if terminal_count == 1 and terminal is not None:
                return PiAgentRunOutcome(terminal_event=terminal, last_seq=last_seq)
            response_code = _safe_runtime_response_code(error.response, body=runtime_error_body)
            details = _runtime_unavailable_details(
                request,
                response_received=runtime_response_received,
                stream_accepted=runtime_stream_accepted,
                last_event_seq=last_seq,
                http_status=error.response.status_code,
                response_code=response_code,
            )
            if error.response.status_code == 422 and response_code in {
                "agent_run_budget_exceeded",
                "agent_deadline_exceeded",
            }:
                expired = response_code == "agent_deadline_exceeded"
                raise PiAgentRuntimeError(
                    response_code,
                    "Agent run deadline exceeded. Retry the current step with a fresh attempt."
                    if expired
                    else "Agent request exceeds the configured input or execution budget.",
                    retryable=expired,
                    details={**details, "retryable": expired, "terminal_code": response_code},
                ) from error
            raise PiAgentRuntimeError(
                "agent_runtime_unavailable",
                "Agent runtime is unavailable.",
                retryable=True,
                details=details,
            ) from error
        except (httpx.HTTPError, OSError) as error:
            if terminal_count == 1 and terminal is not None:
                return PiAgentRunOutcome(terminal_event=terminal, last_seq=last_seq)
            details = _runtime_unavailable_details(
                request,
                response_received=runtime_response_received,
                stream_accepted=runtime_stream_accepted,
                last_event_seq=last_seq,
            )
            if not runtime_response_received and isinstance(
                error, (httpx.ConnectError, httpx.ConnectTimeout)
            ):
                details["failure_boundary"] = "runtime_unreachable"
            raise PiAgentRuntimeError(
                "agent_runtime_unavailable",
                "Agent runtime is unavailable.",
                retryable=True,
                details=details,
            ) from error
        if terminal_count != 1 or terminal is None:
            raise _protocol_error()
        return PiAgentRunOutcome(terminal_event=terminal, last_seq=last_seq)

    def _request_timeout_seconds(self, request: AgentRunRequest) -> float:
        """Give the HTTP stream enough time to reach the request deadline."""

        remaining = (request.deadline_at - datetime.now(timezone.utc)).total_seconds()
        if remaining <= self._run_timeout_seconds:
            return self._run_timeout_seconds
        # Keep a small transport margin so the runtime can publish its terminal
        # event before the caller's durable deadline expires.
        return remaining + 5.0

    def cancel(self, run_id: str, *, reason: str = "client_cancelled") -> dict[str, Any]:
        try:
            response = self._client.post(
                f"{self._base_url}/internal/v1/agent-runs/{run_id}/cancel",
                json={"reason": reason},
                headers={"authorization": f"Bearer {self._internal_token}"},
            )
            response.raise_for_status()
            result = response.json()
        except (httpx.HTTPError, json.JSONDecodeError) as error:
            raise PiAgentRuntimeError(
                "agent_runtime_unavailable",
                "Agent runtime cancellation failed.",
                retryable=True,
            ) from error
        if not isinstance(result, dict):
            raise _protocol_error()
        return result

    def close(self) -> None:
        self._client.close()


def _parse_event(line: str) -> AgentRuntimeEvent:
    try:
        return AgentRuntimeEvent.model_validate_json(line)
    except ValidationError as error:
        raise _protocol_error() from error


def _protocol_error() -> PiAgentRuntimeError:
    return PiAgentRuntimeError(
        "agent_protocol_mismatch",
        "Agent runtime protocol validation failed.",
    )


def _runtime_unavailable_details(
    request: AgentRunRequest,
    *,
    response_received: bool,
    stream_accepted: bool,
    last_event_seq: int,
    http_status: int | None = None,
    response_code: str | None = None,
) -> dict[str, Any]:
    if not response_received:
        failure_boundary = "runtime_process"
    elif not stream_accepted:
        failure_boundary = "runtime_http"
    else:
        failure_boundary = "runtime_stream"
    details: dict[str, Any] = {
        "attempt_stage": "runtime_request",
        "failure_boundary": failure_boundary,
        "operation": request.operation,
        "retryable": True,
        "terminal_code": "agent_runtime_unavailable",
    }
    if not stream_accepted or last_event_seq == 0:
        details.update(
            {
                "model_submission_count": 0,
                "response_activity_observed": False,
            }
        )
    if http_status is not None:
        details["http_status"] = http_status
    if response_code is not None:
        details["response_code"] = response_code
    return details


def _safe_runtime_response_code(
    response: httpx.Response,
    *,
    body: bytes | None = None,
) -> str | None:
    """Return only a bounded, non-sensitive runtime error code."""

    try:
        if body is not None:
            payload = json.loads(body.decode("utf-8"))
        else:
            if not response.is_stream_consumed and not response.is_closed:
                response.read()
            payload = response.json()
    except (httpx.HTTPError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    code = payload.get("code")
    if not isinstance(code, str) or not code:
        return None
    return code[:120]
