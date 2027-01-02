"""Durable Prompt Preparation dependency barrier for materialization continuations."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timezone
from hashlib import sha256
import json

from app.persistence.agent_canvas_continuation_repository import (
    AgentCanvasContinuationOutboxRepository,
)
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.schemas.agent_canvas_conversation import ContinuationDeliveryV2
from app.schemas.agent_canvas_prompt_preparation_dispatch import PromptPreparationDispatchV1
from app.schemas.v2_persistence import V2EventInsert


_WAIT_EVENT_TYPE = "materialization_prompt_preparation_dependency_wait"


class AgentCanvasMaterializationPromptPreparationBarrier:
    """Observe exact durable dispatches without becoming an execution owner."""

    def __init__(
        self,
        *,
        dispatches: AgentCanvasPromptPreparationDispatchRepository,
        continuations: AgentCanvasContinuationOutboxRepository,
        events: EventRepository,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._dispatches = dispatches
        self._continuations = continuations
        self._events = events
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    def require_terminal(
        self,
        *,
        workflow_id: str,
        materialization_id: str,
        operations: tuple[tuple[str, str], ...],
    ) -> None:
        """Keep the original publication waiting until its drafts are usable."""

        pending = self._inspect(
            workflow_id=workflow_id,
            operations=operations,
        )
        if not pending:
            return
        normalized = tuple(sorted(pending))
        digest = _operation_set_digest(normalized)
        self._events.append(
            V2EventInsert(
                workflow_id=workflow_id,
                event_type=_WAIT_EVENT_TYPE,
                transition_key=(
                    f"materialization-prompt-preparation-wait:{materialization_id}:{digest}"
                ),
                created_at=self._clock().isoformat(),
                payload={
                    "materialization_id": materialization_id,
                    "node_ids": [node_id for node_id, _operation_id in normalized],
                    "operation_ids": [operation_id for _node_id, operation_id in normalized],
                    "operation_set_digest": digest,
                },
            )
        )
        raise V2PersistenceError(
            "prompt_preparation_pending",
            "Prompt preparation remains owned by its durable dispatch.",
            stage="capability_materialization_publication",
            details={"materialization_id": materialization_id},
        )

    def reconcile_terminal_dispatch(
        self,
        dispatch: PromptPreparationDispatchV1,
    ) -> ContinuationDeliveryV2 | None:
        """Wake the exact current dependency wait after its complete terminal set."""

        if dispatch.status not in {"completed", "failed"}:
            return None
        active = self._continuations.get_active_for_workflow(dispatch.workflow_id)
        if (
            active is None
            or active.status != "retry_wait"
            or active.last_error_code != "prompt_preparation_pending"
            or not active.last_error_message
        ):
            return None
        materialization_id = active.last_error_message
        operations = latest_wait_operations(self._events, dispatch.workflow_id, materialization_id)
        if operations is None:
            return None
        resolved = self._resolve_wait_operations(dispatch.workflow_id, operations)
        if resolved is None or (dispatch.node_id, dispatch.operation_id) not in resolved:
            return None
        return self.reconcile_dependency_wait(
            workflow_id=dispatch.workflow_id,
            continuation_id=active.continuation_id,
            materialization_id=materialization_id,
        )

    def reconcile_authored_node(self, workflow_id: str, node_id: str) -> None:
        """A manual prompt replaces its dispatch and has no worker callback."""
        active = self._continuations.get_active_for_workflow(workflow_id)
        if (
            active is None
            or active.status != "retry_wait"
            or active.last_error_code != "prompt_preparation_pending"
            or not active.last_error_message
        ):
            return
        operations = latest_wait_operations(self._events, workflow_id, active.last_error_message)
        if operations and any(target == node_id for target, _ in operations):
            # Publication rechecks the current user prompt and all siblings under its lease.
            self._continuations.wake_prompt_preparation_wait(
                active.continuation_id,
                materialization_id=active.last_error_message,
                now=self._clock(),
            )

    def owns_dispatch(self, dispatch: PromptPreparationDispatchV1) -> bool:
        """Return whether an active materialization continuation owns this dispatch."""

        active = self._continuations.get_active_for_workflow(dispatch.workflow_id)
        if active is None or active.operation != "capability_materialization":
            return False
        operation = (dispatch.node_id, dispatch.operation_id)
        for event in reversed(self._events.list_after(dispatch.workflow_id)):
            if event.event_type != _WAIT_EVENT_TYPE:
                continue
            operations = _wait_operations(event.payload)
            if operations is not None and operation in operations:
                return True
            if operations and event.payload.get("materialization_id") == active.last_error_message:
                # A refreshed sibling still belongs to this publication. Letting
                # the independent ready callback promote it would advance twice.
                for node_id, operation_id in operations:
                    if node_id == dispatch.node_id:
                        current = self.resolve_current_dispatch(
                            dispatch.workflow_id, node_id, operation_id
                        )
                        return current is not None and current.dispatch_id == dispatch.dispatch_id
        return False

    def reconcile_dependency_wait(
        self,
        *,
        workflow_id: str,
        continuation_id: str,
        materialization_id: str,
    ) -> ContinuationDeliveryV2 | None:
        """Close callback-before-defer races through the same durable wait proof."""

        active = self._continuations.get_active_for_workflow(workflow_id)
        if (
            active is None
            or active.continuation_id != continuation_id
            or active.status != "retry_wait"
            or active.last_error_code != "prompt_preparation_pending"
            or active.last_error_message != materialization_id
        ):
            return None
        operations = latest_wait_operations(self._events, workflow_id, materialization_id)
        if operations is None:
            return None
        resolved = self._resolve_wait_operations(workflow_id, operations)
        if resolved is None:
            return None
        pending = self._inspect(
            workflow_id=workflow_id,
            operations=resolved,
        )
        if pending:
            return None
        return self._continuations.wake_prompt_preparation_wait(
            continuation_id,
            materialization_id=materialization_id,
            now=self._clock(),
        )

    def _resolve_wait_operations(
        self,
        workflow_id: str,
        operations: tuple[tuple[str, str], ...],
    ) -> tuple[tuple[str, str], ...] | None:
        """Follow persisted supersession only to wake, never to accept stale results."""

        resolved: list[tuple[str, str]] = []
        for node_id, operation_id in operations:
            dispatch = self.resolve_current_dispatch(workflow_id, node_id, operation_id)
            if dispatch is None:
                return None
            resolved.append((node_id, dispatch.operation_id))
        return tuple(resolved)

    def resolve_current_dispatch(
        self,
        workflow_id: str,
        node_id: str,
        operation_id: str,
        *,
        allowed_reasons: set[str] | None = None,
    ) -> PromptPreparationDispatchV1 | None:
        """An upstream failure and its repair can each refresh the same sibling."""
        dispatch = self._dispatches.get_by_node_operation(workflow_id, node_id, operation_id)
        if dispatch is None:
            return None
        visited: set[str] = set()
        while dispatch.status == "superseded":
            if dispatch.dispatch_id in visited or len(visited) >= 32:
                return None
            if allowed_reasons is not None and dispatch.supersession_reason not in allowed_reasons:
                return None
            visited.add(dispatch.dispatch_id)
            successor_id = dispatch.superseded_by_dispatch_id
            if not successor_id:
                return None
            dispatch = self._dispatches.get(successor_id)
            if dispatch.workflow_id != workflow_id or dispatch.node_id != node_id:
                return None
        if visited:
            current = self._dispatches.get_current_for_node(workflow_id, node_id)
            if current is None or current.dispatch_id != dispatch.dispatch_id:
                return None
        return dispatch

    def _inspect(
        self,
        *,
        workflow_id: str,
        operations: tuple[tuple[str, str], ...],
    ) -> tuple[tuple[str, str], ...]:
        pending: list[tuple[str, str]] = []
        for node_id, operation_id in operations:
            dispatch = self._dispatches.get_by_node_operation(
                workflow_id,
                node_id,
                operation_id,
            )
            if dispatch is None:
                raise V2PersistenceError(
                    "prompt_preparation_dispatch_missing",
                    "Materialization Prompt Preparation has no durable dispatch owner.",
                    stage="capability_materialization_publication",
                    details={"node_id": node_id, "operation_id": operation_id},
                )
            # Failure is terminal for the worker, but a retry or user edit still owns
            # this draft. Consuming the wait here would orphan its publication.
            if dispatch.status in {"waiting_user", "queued", "leased", "failed"}:
                pending.append((node_id, operation_id))
                continue
            if dispatch.status == "superseded":
                raise V2PersistenceError(
                    "prompt_preparation_dispatch_stale",
                    "Materialization Prompt Preparation dispatch was superseded.",
                    stage="capability_materialization_publication",
                    details={"node_id": node_id, "operation_id": operation_id},
                )
        return tuple(pending)


def latest_wait_operations(
    events: EventRepository, workflow_id: str, materialization_id: str
) -> tuple[tuple[str, str], ...] | None:
    for event in reversed(events.list_after(workflow_id)):
        if (
            event.event_type == _WAIT_EVENT_TYPE
            and event.payload.get("materialization_id") == materialization_id
        ):
            return _wait_operations(event.payload)
    return None


def _operation_set_digest(operations: tuple[tuple[str, str], ...]) -> str:
    encoded = json.dumps(
        operations,
        ensure_ascii=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return sha256(encoded).hexdigest()


def _wait_operations(payload: dict[str, object]) -> tuple[tuple[str, str], ...] | None:
    node_ids = payload.get("node_ids")
    operation_ids = payload.get("operation_ids")
    if not isinstance(node_ids, list) or not isinstance(operation_ids, list):
        return None
    if len(node_ids) != len(operation_ids):
        return None
    operations = tuple(zip(node_ids, operation_ids, strict=True))
    if not all(
        isinstance(node_id, str) and node_id and isinstance(operation_id, str) and operation_id
        for node_id, operation_id in operations
    ):
        return None
    expected_digest = payload.get("operation_set_digest")
    if expected_digest != _operation_set_digest(tuple(sorted(operations))):
        return None
    return operations


__all__ = ("AgentCanvasMaterializationPromptPreparationBarrier", "latest_wait_operations")
