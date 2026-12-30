"""Central state derivation for durable Agent Canvas executions."""

from __future__ import annotations

from datetime import datetime
import ssl

from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.agent_canvas_runtime_repository import AgentCanvasRuntimeRepository
from app.schemas.agent_canvas import CanvasNodeErrorV2
from app.schemas.agent_canvas_errors import ActionableFailureV1
from app.schemas.agent_canvas_runtime import CanvasExecutionMembershipV2


CLOSED_MEMBER_STATES = frozenset({"succeeded", "failed", "skipped_dependency", "cancelled"})
CLOSED_EXECUTION_STATES = frozenset({"completed", "partial_completed", "failed", "cancelled"})
APPROVED_TRANSIENT_ERROR_CODES = frozenset(
    {
        "provider_poll_temporary_failure",
        "provider_result_download_failed",
        "provider_result_download_timeout",
        "provider_service_unavailable",
        "provider_transport_interrupted",
    }
)
INPUT_REVISION_ERROR_CODES = frozenset(
    {
        "model_parameter_incompatible",
        "model_parameter_unsupported",
        "node_parameter_unsupported",
        "manual_media_parameter_unsupported",
        "provider_inputs_unsupported",
        "reference_input_mode_unsupported",
        "reference_count_exceeded",
        "canvas_reference_limit_exceeded",
        "model_capability_mismatch",
        "binding_model_incompatible",
        "node_prompt_empty",
    }
)
PROVIDER_DELIVERY_ERROR_CODES = frozenset(
    {
        "provider_poll_temporary_failure",
        "provider_result_download_failed",
        "provider_result_download_timeout",
    }
)


def safe_execution_error(error: Exception, *, default_code: str) -> CanvasNodeErrorV2:
    """Classify only approved transient failures as retryable."""

    transport_interrupted = isinstance(error, (ConnectionError, ssl.SSLError))
    code = (
        "provider_transport_interrupted"
        if transport_interrupted
        else str(getattr(error, "code", default_code))
    )
    if code in {"node_result_publication_metadata_invalid", "node_result_publication_failed"}:
        return CanvasNodeErrorV2(
            code=code,
            message=(
                "Generated media could not be published because its metadata is invalid."
                if code == "node_result_publication_metadata_invalid"
                else "Generated media could not be published."
            ),
            retryable=False,
            actionable_failure=ActionableFailureV1(
                failure_class="deterministic",
                retry_scope="none",
                user_action="none",
                retryable=False,
            ),
        )
    details = getattr(error, "details", {})
    safe_details = details if isinstance(details, dict) else {}
    explicitly_retryable = transport_interrupted or bool(safe_details.get("retryable", False))
    image_url_download_failed = (
        code == "provider_response_contract_invalid"
        and safe_details.get("contract_check") == "image_url_download_failed"
    )
    role_error = code == "node_prompt_role_contract_invalid"
    actionable_failure = _safe_actionable_failure(safe_details, code=code)
    retryable = (
        actionable_failure.retryable
        if actionable_failure is not None
        else explicitly_retryable
        and (code in APPROVED_TRANSIENT_ERROR_CODES or image_url_download_failed)
    )
    if code in INPUT_REVISION_ERROR_CODES:
        actionable_failure = ActionableFailureV1(
            failure_class="deterministic", retry_scope="none", user_action="revise"
        )
        retryable = False
    elif retryable and (code in PROVIDER_DELIVERY_ERROR_CODES or image_url_download_failed):
        actionable_failure = ActionableFailureV1(
            failure_class="transient", retry_scope="provider_delivery", user_action="retry"
        )
    return CanvasNodeErrorV2(
        code=code,
        message=(str(error) or "Execution failed.")[:1024],
        retryable=retryable,
        actionable_failure=actionable_failure,
        role_variant=_safe_error_text(safe_details, "role_variant", 80) if role_error else None,
        violation_category=(
            _safe_error_text(safe_details, "violation_category", 80) if role_error else None
        ),
        field_path=_safe_error_text(safe_details, "field_path", 160) if role_error else None,
    )


def _safe_actionable_failure(
    details: dict[str, object],
    *,
    code: str,
) -> ActionableFailureV1 | None:
    raw = details.get("actionable_failure")
    try:
        disposition = ActionableFailureV1.model_validate(raw)
    except (TypeError, ValueError):
        return None
    if disposition.retryable and (
        code not in APPROVED_TRANSIENT_ERROR_CODES and code != "node_prompt_role_contract_invalid"
    ):
        return None
    return disposition


def _safe_error_text(details: dict[str, object], key: str, limit: int) -> str | None:
    value = details.get(key)
    return value[:limit] if isinstance(value, str) and value else None


class AgentCanvasExecutionStateMachine:
    """Derive execution state from durable member state without phase shortcuts."""

    def derive_execution(
        self,
        members: tuple[CanvasExecutionMembershipV2, ...],
    ) -> str:
        if any(
            member.state == "waiting"
            or (
                member.state == "running"
                and member.phase in {"waiting_provider", "recovering", "publishing"}
            )
            for member in members
        ):
            return "waiting"
        if any(member.state in {"queued", "running"} for member in members):
            return "running"
        if not members:
            return "completed"
        succeeded = sum(member.state == "succeeded" for member in members)
        if succeeded == len(members):
            return "completed"
        if succeeded:
            return "partial_completed"
        if all(member.state == "cancelled" for member in members):
            return "cancelled"
        return "failed"

    def transition_member(
        self,
        runtime: AgentCanvasRuntimeRepository,
        member: CanvasExecutionMembershipV2,
        *,
        state: str,
        phase: str | None,
        now: datetime,
        provider_task_id: str | None = None,
        error: CanvasNodeErrorV2 | None = None,
        event_type: str | None = None,
        event_payload: dict[str, object] | None = None,
        expected_lease_generation: int | None = None,
    ) -> bool:
        """Apply a member transition only while its durable identity is current."""

        return runtime.update_member(
            member.execution_id,
            member.node_id,
            state=state,
            phase=phase,
            provider_task_id=(
                provider_task_id if provider_task_id is not None else member.provider_task_id
            ),
            now=now,
            error=error,
            event_type=event_type,
            event_payload=event_payload,
            expected_state=member.state,
            expected_phase=member.phase,
            expected_lease_generation=expected_lease_generation,
            expected_provider_task_id=member.provider_task_id,
            validate_expected_phase=True,
            validate_expected_provider_task_id=True,
        )

    def reconcile(
        self,
        runtime: AgentCanvasRuntimeRepository,
        execution_id: str,
        *,
        now: datetime,
        workflows: AgentCanvasWorkflowRepository | None = None,
    ) -> str:
        """Persist a truthful execution state when member transitions settle."""

        execution = runtime.get_execution(execution_id)
        members = runtime.list_members(execution_id)
        if workflows is not None:
            for member in members:
                node = workflows.get_node(member.workflow_id, member.node_id)
                if (
                    member.state == "succeeded"
                    or member.prompt_metadata.get("dispatch_executor") == "codex"
                    or member.prompt_metadata.get("generation_executor") == "codex"
                    or node.status != "ready"
                    or not node.output_asset_id
                ):
                    continue
                # An admitted rerun can still show the previous output before dispatch.
                if (
                    member.state in {"queued", "waiting"}
                    and member.provider_task_id is None
                    and member.resolved_input_manifest_id is None
                    and runtime.admission_node_ids(execution_id, member.node_id)
                ):
                    continue
                self.transition_member(
                    runtime,
                    member,
                    state="succeeded",
                    phase=None,
                    now=now,
                )
            members = runtime.list_members(execution_id)
        derived = self.derive_execution(members)
        if execution.status != derived:
            event_type = {
                "completed": "execution_completed",
                "partial_completed": "execution_partial_completed",
                "failed": "execution_failed",
            }.get(derived, "execution_reconciled")
            runtime.set_execution_status(
                execution_id,
                derived,
                now=now,
                event_type=event_type,
                payload={"before_status": execution.status, "after_status": derived},
            )
        return derived
