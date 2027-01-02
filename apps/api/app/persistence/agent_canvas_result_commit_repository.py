"""Single SQLite authority for terminal Agent Canvas node results."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from datetime import datetime
from typing import cast

from sqlalchemy import func, insert, select, update
from sqlalchemy.engine import RowMapping
from sqlalchemy.exc import SQLAlchemyError

from app.schemas.agent_canvas import AgentCanvasWorkflowV2, node_text
from app.persistence.agent_canvas_codex_results import (
    codex_result,
    record_attempt,
    redo_receipts,
    redo_row,
)
from app.persistence.agent_canvas_auto_run_repository import close_answered_requests
from app.persistence.agent_canvas_codex_text import append_text_version, text_identity
from app.persistence.agent_canvas_codex_tasks import transaction
from app.persistence.agent_canvas_executor_repository import executor_in_transaction
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.agent_canvas_node_media import publication_target
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.agent_canvas_repository import (
    invalidate_prompt_preparations_for_source_in_transaction,
    node_output_versions,
    reconcile_editing_manifests,
)
from app.persistence.agent_canvas_result_publication_repository import (
    AgentCanvasResultPublicationIntentRepository,
)
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasCodexTaskRow,
    AgentCanvasExecutionMemberRow,
    AgentCanvasExecutionResultCommitRow,
    AgentCanvasExecutionRow,
    AgentCanvasGuidanceAwaitingRow,
    AgentCanvasGuidanceSessionRow,
    AgentCanvasNodeLeaseRow,
    AgentCanvasNodeRow,
    AgentCanvasPostReadyEffectRow,
    AgentCanvasProviderTaskRow,
)
from app.schemas.agent_canvas_runtime import NodeRunIntentSnapshotV2
from app.schemas.agent_canvas_runtime_authority import (
    CanvasExecutionResultCommitCommandV2,
    CanvasExecutionResultCommitReceiptV2,
    CanvasPostReadyEffectV2,
    PreparedPostReadyEffectV2,
)
from app.schemas.agent_canvas_guided_authoring_policy import GuidedMediaResultEvidenceV2
from app.schemas.agent_canvas_media_review_authority import (
    CanvasExecutionResultLineageV2,
)
from app.schemas.v2_asset_library import AssetRecordCreate, AssetVersionCreate
from app.schemas.v2_persistence import V2EventInsert


FaultInjector = Callable[[str], None]
_TERMINAL_MEMBER_STATES = ("succeeded", "failed", "cancelled")
_TERMINAL_EXECUTION_STATES = ("completed", "partial_completed", "failed", "cancelled")


class AgentCanvasResultCommitRepository:
    """Publish one fenced terminal result and all projections in one transaction."""

    def __init__(
        self,
        database: V2Database,
        assets: V2AssetLibraryRepository,
        events: EventRepository,
        *,
        publication_intents: AgentCanvasResultPublicationIntentRepository | None = None,
        fault_injector: FaultInjector | None = None,
    ) -> None:
        if assets.database is not database or events.database is not database:
            raise ValueError("Result authority repositories must share one database.")
        self._database = database
        self._assets = assets
        self._events = events
        if publication_intents is not None and publication_intents.database is not database:
            raise ValueError("Publication and result authorities must share one database.")
        self._publication_intents = publication_intents
        self._prompt_dispatch = AgentCanvasPromptPreparationDispatchRepository(
            database,
            events,
        )
        self._fault = fault_injector or (lambda _boundary: None)

    def commit(
        self,
        command: CanvasExecutionResultCommitCommandV2,
    ) -> CanvasExecutionResultCommitReceiptV2:
        timestamp = command.committed_at.isoformat()
        codex = (
            command.provider_task_id is not None
            and command.logical_result_key == f"codex-task:{command.provider_task_id}"
        )
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    existing = (
                        connection.execute(
                            select(AgentCanvasExecutionResultCommitRow).where(
                                AgentCanvasExecutionResultCommitRow.logical_result_key
                                == command.logical_result_key
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is None:
                        existing = redo_row(connection, _commit_id(command.logical_result_key))
                    if existing is not None:
                        receipt = _receipt(existing)
                        if receipt.payload_digest != command.payload_digest:
                            raise _error(
                                "execution_result_payload_conflict",
                                "Execution result identity is immutable.",
                            )
                        self._assert_effect_replay_matches(
                            connection,
                            command,
                            commit_id=receipt.commit_id,
                        )
                        expected_evidence = _guided_result_evidence(
                            command,
                            commit_id=receipt.commit_id,
                            asset_id=receipt.asset_id,
                            version_id=receipt.version_id,
                            node_revision=_stored_node_revision(connection, command),
                        )
                        if receipt.guided_media_result_evidence != expected_evidence:
                            raise _error(
                                "execution_result_payload_conflict",
                                "Execution result publication evidence is immutable.",
                            )
                        if command.publication_intent_id is not None:
                            self._require_publication_intent(connection, command)
                            self._publication_intents.mark_committed_in_transaction(
                                connection,
                                intent_id=command.publication_intent_id,
                                receipt_id=receipt.commit_id,
                                now=command.committed_at,
                            )
                        connection.commit()
                        return receipt
                    execution = (
                        connection.execute(
                            select(AgentCanvasExecutionRow).where(
                                AgentCanvasExecutionRow.execution_id == command.execution_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if execution is None:
                        raise _error(
                            "execution_not_found",
                            "Execution was not found.",
                        )
                    if str(execution["status"]) in _TERMINAL_EXECUTION_STATES or bool(
                        execution["cancel_requested"]
                    ):
                        raise _error(
                            "execution_result_terminal_conflict",
                            "Execution is no longer accepting worker results.",
                        )
                    self._assert_current_lease(connection, command)
                    member = (
                        connection.execute(
                            select(AgentCanvasExecutionMemberRow).where(
                                AgentCanvasExecutionMemberRow.member_id == command.member_id,
                                AgentCanvasExecutionMemberRow.execution_id == command.execution_id,
                                AgentCanvasExecutionMemberRow.node_id == command.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if member is None:
                        raise _error(
                            "execution_member_not_found",
                            "Execution member was not found.",
                        )
                    if str(member["state"]) in _TERMINAL_MEMBER_STATES:
                        raise _error(
                            "execution_result_terminal_conflict",
                            "Execution member already has a terminal result.",
                        )
                    node = (
                        connection.execute(
                            select(AgentCanvasNodeRow).where(
                                AgentCanvasNodeRow.workflow_id == command.workflow_id,
                                AgentCanvasNodeRow.node_id == command.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if node is None:
                        raise _error(
                            "execution_result_terminal_conflict",
                            "Canvas Node no longer accepts this result.",
                        )
                    node_metadata = json.loads(str(node["metadata_json"]))
                    if isinstance(node_metadata, dict) and isinstance(
                        node_metadata.get("_deleted_at"), str
                    ):
                        raise _error(
                            "execution_result_terminal_conflict",
                            "Canvas Node no longer accepts this result.",
                        )
                    prior_asset_id = cast(str | None, node["output_asset_id"])
                    commit_id = _commit_id(command.logical_result_key)
                    self._require_publication_intent(connection, command)
                    prepared = command.prepared_result
                    text_node = node["node_type"] in {"script", "text"}
                    content = json.loads(node["structured_content_json"]) if text_node else {}
                    history_only = False
                    prior_version_id = target = None
                    if prior_asset_id and command.outcome == "succeeded":
                        prior_version_id = node_output_versions(connection, [node]).get(
                            command.node_id
                        )
                        if codex:
                            target = publication_target(connection, node, timestamp)
                    if not codex and command.outcome == "succeeded" and prepared:
                        metadata = json.loads(member["prompt_metadata_json"])
                        frozen = metadata.get("frozen_node") or {}
                        if text_node and prepared.structured_content is not None:
                            if "admitted_output" in metadata:
                                history_only = metadata["admitted_output"] != text_identity(
                                    connection, command.node_id, content
                                )
                            elif "structured_content" in frozen:
                                history_only = _digest(frozen["structured_content"]) != _digest(
                                    content
                                )
                            model = metadata.get("model_resolution") or {}
                            append_text_version(
                                connection,
                                node,
                                prepared.structured_content,
                                timestamp,
                                origin="provider",
                                task_id=None,
                                revision=node["revision"],
                                history_only=history_only,
                                detail={
                                    "provider": model.get("provider_id"),
                                    "model_id": model.get("provider_model_id"),
                                    "prompt": frozen.get("generation_prompt"),
                                    "inputs": metadata.get("version_inputs", []),
                                },
                            )
                        elif prior_version_id and "admitted_output" in metadata:
                            history_only = prior_version_id != metadata["admitted_output"]
                    asset_id, version_id = self._register_asset(
                        connection,
                        command,
                        stable_asset_id=None
                        if history_only
                        else target.asset_id
                        if target
                        else prior_asset_id,
                        version_no=target.version_no if target else None,
                    )
                    self._fault("after_asset")
                    if codex:
                        codex_result(
                            connection,
                            self._events,
                            command,
                            node,
                            member,
                            asset_id,
                            version_id,
                            prior_version_id,
                        )
                    has_output = prior_asset_id is not None or (
                        (codex or history_only)
                        and text_node
                        and bool((node_text(content) or "").strip())
                    )
                    node_status = {
                        "succeeded": "draft" if history_only and not has_output else "ready",
                        "failed": "ready" if has_output else "failed",
                        "cancelled": "ready" if has_output else "draft",
                    }[command.outcome]
                    node_values: dict[str, object] = {
                        "status": node_status,
                        "error_json": (
                            command.error.model_dump_json()
                            if command.error and not has_output
                            else None
                        ),
                        "updated_at": timestamp,
                    }
                    if command.outcome == "succeeded" and prepared is not None and not history_only:
                        if asset_id is not None:
                            node_values["output_asset_id"] = asset_id
                        if target is not None:
                            node_values["metadata_json"] = target.node_metadata(version_id)
                        if prepared.structured_content is not None:
                            node_values["structured_content_json"] = json.dumps(
                                prepared.structured_content,
                                sort_keys=True,
                                separators=(",", ":"),
                            )
                    changed = connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(
                            AgentCanvasNodeRow.workflow_id == command.workflow_id,
                            AgentCanvasNodeRow.node_id == command.node_id,
                        )
                        .values(**node_values)
                    )
                    if changed.rowcount != 1:
                        raise _error(
                            "execution_result_terminal_conflict",
                            "Canvas Node already has a terminal Ready result.",
                        )
                    if command.outcome == "succeeded" and not history_only:
                        if asset_id:
                            close_answered_requests(
                                connection,
                                workflow_id=command.workflow_id,
                                node_id=command.node_id,
                                execution_id=command.execution_id,
                                asked_until=_answered_until(command, node, member),
                                now=command.committed_at,
                            )
                        invalidate_prompt_preparations_for_source_in_transaction(
                            connection,
                            events=self._events,
                            prompt_dispatch=self._prompt_dispatch,
                            workflow_id=command.workflow_id,
                            source_node_id=command.node_id,
                            updated_at=timestamp,
                            frozen_execution_id=command.execution_id,
                        )
                    self._fault("after_node")
                    connection.execute(
                        update(AgentCanvasExecutionMemberRow)
                        .where(AgentCanvasExecutionMemberRow.member_id == command.member_id)
                        .values(
                            state=command.outcome,
                            phase=None,
                            error_json=(command.error.model_dump_json() if command.error else None),
                            updated_at=timestamp,
                        )
                    )
                    self._fault("after_member")
                    provider_task_id = command.provider_task_id or (
                        prepared.provider_task_id if prepared is not None else None
                    )
                    if provider_task_id is not None and not codex:
                        provider_status = command.outcome
                        connection.execute(
                            update(AgentCanvasProviderTaskRow)
                            .where(
                                AgentCanvasProviderTaskRow.task_id == provider_task_id,
                                AgentCanvasProviderTaskRow.lease_generation
                                <= command.lease_generation,
                            )
                            .values(
                                status=provider_status,
                                lease_generation=command.lease_generation,
                                next_poll_at=None,
                                error_json=(
                                    command.error.model_dump_json() if command.error else None
                                ),
                                updated_at=timestamp,
                            )
                        )
                    self._fault("after_provider_task")
                    aggregate = self._derive_execution_status(connection, command.execution_id)
                    connection.execute(
                        update(AgentCanvasExecutionRow)
                        .where(AgentCanvasExecutionRow.execution_id == command.execution_id)
                        .values(status=aggregate, updated_at=timestamp)
                    )
                    connection.execute(
                        update(AgentCanvasNodeLeaseRow)
                        .where(
                            AgentCanvasNodeLeaseRow.execution_id == command.execution_id,
                            AgentCanvasNodeLeaseRow.node_id == command.node_id,
                            AgentCanvasNodeLeaseRow.owner_id == command.lease_owner_id,
                            AgentCanvasNodeLeaseRow.generation == command.lease_generation,
                            AgentCanvasNodeLeaseRow.state == "claimed",
                        )
                        .values(state="completed", heartbeat_at=timestamp)
                    )
                    self._fault("after_runtime")
                    evidence = _guided_result_evidence(
                        command,
                        commit_id=commit_id,
                        asset_id=asset_id,
                        version_id=version_id,
                        node_revision=int(node["revision"]),
                    )
                    event_cursor = self._append_events(
                        connection,
                        command,
                        asset_id=asset_id,
                        version_id=version_id,
                        execution_status=aggregate,
                        history_only=history_only,
                    )
                    receipt = CanvasExecutionResultCommitReceiptV2(
                        commit_id=commit_id,
                        logical_result_key=command.logical_result_key,
                        payload_digest=command.payload_digest,
                        outcome=command.outcome,
                        asset_id=asset_id,
                        version_id=version_id,
                        guided_media_result_evidence=evidence,
                        event_cursor=event_cursor,
                        committed_at=command.committed_at,
                    )
                    prior_commit_id = (
                        record_attempt(connection, command, receipt) if codex else None
                    )
                    if prior_commit_id is None:
                        connection.execute(
                            insert(AgentCanvasExecutionResultCommitRow).values(
                                commit_id=commit_id,
                                logical_result_key=command.logical_result_key,
                                payload_digest=command.payload_digest,
                                workflow_id=command.workflow_id,
                                execution_id=command.execution_id,
                                member_id=command.member_id,
                                node_id=command.node_id,
                                outcome=command.outcome,
                                asset_id=asset_id,
                                version_id=version_id,
                                event_cursor=event_cursor,
                                receipt_json=receipt.model_dump_json(),
                                committed_at=timestamp,
                            )
                        )
                    if (
                        asset_id
                        and command.outcome == "succeeded"
                        and not history_only
                        and node["node_type"] in ("video", "audio")
                    ):
                        reconcile_editing_manifests(
                            connection,
                            command.workflow_id,
                            timestamp,
                            previous=(command.node_id, prior_version_id)
                            if prior_version_id
                            else None,
                        )
                    self._insert_effects(
                        connection,
                        command,
                        commit_id=commit_id,
                        history_only=history_only,
                        codex=codex,
                        prior_commit_id=prior_commit_id,
                    )
                    if command.publication_intent_id is not None:
                        self._publication_intents.mark_committed_in_transaction(
                            connection,
                            intent_id=command.publication_intent_id,
                            receipt_id=commit_id,
                            now=command.committed_at,
                        )
                    self._fault("before_commit")
                    connection.commit()
                    return receipt
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "execution_result_commit_failed",
                "Execution result could not be committed.",
            ) from error

    def _require_publication_intent(
        self,
        connection,
        command: CanvasExecutionResultCommitCommandV2,
    ) -> None:
        if command.publication_intent_id is None:
            return
        if self._publication_intents is None:
            raise _error(
                "node_result_publication_intent_not_configured",
                "Result publication authority is unavailable.",
            )
        self._publication_intents.require_prepared_in_transaction(connection, command)

    def reconcile_stale_lease_failure(
        self,
        command: CanvasExecutionResultCommitCommandV2,
    ) -> CanvasExecutionResultCommitReceiptV2 | None:
        """Terminalize the exact expired publication generation once.

        A publication callback that loses its lease cannot use ``commit`` because
        that method deliberately rejects expired ownership.  This authority path
        records the typed failure only when the persisted lease still matches the
        callback's exact generation and is expired; a newer generation or an
        already-terminal result is a safe no-op.
        """

        if command.outcome != "failed":
            raise ValueError("Stale lease reconciliation requires a failed result.")
        timestamp = command.committed_at.isoformat()
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    existing = (
                        connection.execute(
                            select(AgentCanvasExecutionResultCommitRow).where(
                                AgentCanvasExecutionResultCommitRow.logical_result_key
                                == command.logical_result_key
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if existing is not None:
                        receipt = _receipt(existing)
                        if receipt.payload_digest != command.payload_digest:
                            raise _error(
                                "execution_result_payload_conflict",
                                "Execution result identity is immutable.",
                            )
                        connection.commit()
                        return receipt

                    lease = (
                        connection.execute(
                            select(AgentCanvasNodeLeaseRow).where(
                                AgentCanvasNodeLeaseRow.execution_id == command.execution_id,
                                AgentCanvasNodeLeaseRow.node_id == command.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if lease is None or (
                        str(lease["owner_id"]) != command.lease_owner_id
                        or int(lease["generation"]) != command.lease_generation
                        or str(lease["state"]) != "claimed"
                        or str(lease["expires_at"]) > timestamp
                    ):
                        connection.rollback()
                        return None

                    member = (
                        connection.execute(
                            select(AgentCanvasExecutionMemberRow).where(
                                AgentCanvasExecutionMemberRow.member_id == command.member_id,
                                AgentCanvasExecutionMemberRow.execution_id == command.execution_id,
                                AgentCanvasExecutionMemberRow.node_id == command.node_id,
                            )
                        )
                        .mappings()
                        .one_or_none()
                    )
                    if member is None or str(member["state"]) in _TERMINAL_MEMBER_STATES:
                        connection.rollback()
                        return None

                    error_json = command.error.model_dump_json() if command.error else None
                    changed = connection.execute(
                        update(AgentCanvasNodeRow)
                        .where(
                            AgentCanvasNodeRow.workflow_id == command.workflow_id,
                            AgentCanvasNodeRow.node_id == command.node_id,
                            AgentCanvasNodeRow.status != "ready",
                        )
                        .values(status="failed", error_json=error_json, updated_at=timestamp)
                    )
                    if changed.rowcount != 1:
                        connection.rollback()
                        return None
                    connection.execute(
                        update(AgentCanvasExecutionMemberRow)
                        .where(AgentCanvasExecutionMemberRow.member_id == command.member_id)
                        .values(
                            state="failed",
                            phase=None,
                            error_json=error_json,
                            updated_at=timestamp,
                        )
                    )
                    if command.provider_task_id is not None:
                        connection.execute(
                            update(AgentCanvasProviderTaskRow)
                            .where(
                                AgentCanvasProviderTaskRow.task_id == command.provider_task_id,
                                AgentCanvasProviderTaskRow.lease_generation
                                <= command.lease_generation,
                            )
                            .values(
                                status="failed",
                                lease_generation=command.lease_generation,
                                next_poll_at=None,
                                error_json=error_json,
                                updated_at=timestamp,
                            )
                        )
                    connection.execute(
                        update(AgentCanvasNodeLeaseRow)
                        .where(
                            AgentCanvasNodeLeaseRow.execution_id == command.execution_id,
                            AgentCanvasNodeLeaseRow.node_id == command.node_id,
                            AgentCanvasNodeLeaseRow.owner_id == command.lease_owner_id,
                            AgentCanvasNodeLeaseRow.generation == command.lease_generation,
                            AgentCanvasNodeLeaseRow.state == "claimed",
                        )
                        .values(state="expired", heartbeat_at=timestamp)
                    )
                    aggregate = self._derive_execution_status(connection, command.execution_id)
                    connection.execute(
                        update(AgentCanvasExecutionRow)
                        .where(AgentCanvasExecutionRow.execution_id == command.execution_id)
                        .values(status=aggregate, updated_at=timestamp)
                    )
                    commit_id = (
                        "result_commit_"
                        + hashlib.sha256(command.logical_result_key.encode("utf-8")).hexdigest()[
                            :32
                        ]
                    )
                    event_cursor = self._append_stale_failure_events(
                        connection,
                        command,
                        execution_status=aggregate,
                    )
                    receipt = CanvasExecutionResultCommitReceiptV2(
                        commit_id=commit_id,
                        logical_result_key=command.logical_result_key,
                        payload_digest=command.payload_digest,
                        outcome="failed",
                        asset_id=None,
                        version_id=None,
                        event_cursor=event_cursor,
                        committed_at=command.committed_at,
                    )
                    connection.execute(
                        insert(AgentCanvasExecutionResultCommitRow).values(
                            commit_id=commit_id,
                            logical_result_key=command.logical_result_key,
                            payload_digest=command.payload_digest,
                            workflow_id=command.workflow_id,
                            execution_id=command.execution_id,
                            member_id=command.member_id,
                            node_id=command.node_id,
                            outcome="failed",
                            asset_id=None,
                            version_id=None,
                            event_cursor=event_cursor,
                            receipt_json=receipt.model_dump_json(),
                            committed_at=timestamp,
                        )
                    )
                    connection.commit()
                    return receipt
                except BaseException:
                    connection.rollback()
                    raise
        except V2PersistenceError:
            raise
        except SQLAlchemyError as error:
            raise _error(
                "execution_result_commit_failed",
                "Stale execution result could not be reconciled.",
            ) from error

    def resume_codex_media(self, workflow: AgentCanvasWorkflowV2) -> bool:
        """On explicit continue, recover only current results without a director delivery."""
        versions = {
            node.output_asset_version_id
            for node in workflow.nodes
            if node.status == "ready" and node.output_asset_version_id
        }
        if not versions:
            return False
        task, slot = AgentCanvasCodexTaskRow, AgentCanvasExecutionResultCommitRow
        wait, effect = AgentCanvasGuidanceAwaitingRow, AgentCanvasPostReadyEffectRow
        resumed = False
        with transaction(self._database) as connection:
            if executor_in_transaction(connection, workflow.workflow_id) != "provider":
                return False
            rows = connection.execute(
                select(
                    task.task_id, task.node_id, slot.commit_id, slot.receipt_json, task.updated_at
                )
                .join(
                    slot, (slot.member_id == task.member_id) & (slot.version_id == task.version_id)
                )
                .where(
                    task.workflow_id == workflow.workflow_id,
                    task.status == "succeeded",
                    task.version_id.in_(versions),
                )
            ).mappings()
            waiting = {
                node_id
                for ids in connection.scalars(
                    select(wait.node_ids_json).where(
                        wait.workflow_id == workflow.workflow_id, wait.kind == "manual_node_run"
                    )
                )
                for node_id in json.loads(ids)
            }
            for row in rows:
                commit_id = _commit_id(f"codex-task:{row['task_id']}")
                kind = "advance_storyboard_progression"
                if connection.scalar(
                    select(effect.effect_id).where(
                        effect.effect_id == _effect_id(commit_id, kind, 0)
                    )
                ):
                    continue
                receipt = row if row["commit_id"] == commit_id else redo_row(connection, commit_id)
                if row["node_id"] not in waiting and (
                    not receipt or not _receipt(receipt).guided_media_result_evidence
                ):
                    continue
                _insert_effect(
                    connection,
                    PreparedPostReadyEffectV2(
                        effect_type=kind, payload={"node_id": row["node_id"]}
                    ),
                    ordinal=0,
                    commit_id=commit_id,
                    slot_id=row["commit_id"],
                    codex=True,
                    workflow_id=workflow.workflow_id,
                    node_id=row["node_id"],
                    timestamp=row["updated_at"],
                    history_only=False,
                )
                resumed = True
        return resumed

    def list_receipts(self, execution_id: str) -> tuple[CanvasExecutionResultCommitReceiptV2, ...]:
        with self._database.engine.connect() as connection:
            rows = (
                connection.execute(
                    select(AgentCanvasExecutionResultCommitRow)
                    .where(AgentCanvasExecutionResultCommitRow.execution_id == execution_id)
                    .order_by(AgentCanvasExecutionResultCommitRow.committed_at.asc())
                )
                .mappings()
                .all()
            )
            receipts = [_receipt(row) for row in rows]
            receipts.extend(redo_receipts(connection, execution_id))
        return tuple(sorted(receipts, key=lambda item: item.committed_at))

    def list_post_ready_effects(self, execution_id: str) -> tuple[CanvasPostReadyEffectV2, ...]:
        with self._database.engine.connect() as connection:
            rows = (
                connection.execute(
                    select(AgentCanvasPostReadyEffectRow)
                    .join(
                        AgentCanvasExecutionResultCommitRow,
                        AgentCanvasExecutionResultCommitRow.commit_id
                        == AgentCanvasPostReadyEffectRow.source_commit_id,
                    )
                    .where(AgentCanvasExecutionResultCommitRow.execution_id == execution_id)
                    .order_by(AgentCanvasPostReadyEffectRow.effect_id.asc())
                )
                .mappings()
                .all()
            )
        return tuple(_effect(row) for row in rows)

    def find_latest_post_ready_effect(
        self,
        *,
        workflow_id: str,
        node_id: str,
    ) -> CanvasPostReadyEffectV2 | None:
        """Read the newest result effect for one current Canvas Node."""

        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasPostReadyEffectRow)
                        .join(
                            AgentCanvasExecutionResultCommitRow,
                            AgentCanvasExecutionResultCommitRow.commit_id
                            == AgentCanvasPostReadyEffectRow.source_commit_id,
                        )
                        .where(
                            AgentCanvasExecutionResultCommitRow.workflow_id == workflow_id,
                            AgentCanvasExecutionResultCommitRow.node_id == node_id,
                            AgentCanvasPostReadyEffectRow.effect_type
                            == "advance_storyboard_progression",
                        )
                        .order_by(
                            AgentCanvasPostReadyEffectRow.created_at.desc(),
                            AgentCanvasPostReadyEffectRow.effect_id.desc(),
                        )
                        .limit(1)
                    )
                    .mappings()
                    .one_or_none()
                )
        except SQLAlchemyError as error:
            raise _error(
                "execution_result_lineage_unavailable",
                "Execution result lineage is temporarily unavailable.",
            ) from error
        return _effect(row) if row is not None else None

    def get_lineage(self, source_commit_id: str) -> CanvasExecutionResultLineageV2:
        """Read one immutable result commit by its primary authority identity."""

        try:
            with self._database.engine.connect() as connection:
                row = (
                    connection.execute(
                        select(AgentCanvasExecutionResultCommitRow).where(
                            AgentCanvasExecutionResultCommitRow.commit_id == source_commit_id
                        )
                    )
                    .mappings()
                    .one_or_none()
                )
                if row is None:
                    row = redo_row(connection, source_commit_id)
        except SQLAlchemyError as error:
            raise _error(
                "execution_result_lineage_unavailable",
                "Execution result lineage is temporarily unavailable.",
            ) from error
        if row is None:
            raise _error(
                "execution_result_lineage_not_found",
                "Execution result lineage was not found.",
            )
        return CanvasExecutionResultLineageV2(
            commit_id=str(row["commit_id"]),
            workflow_id=str(row["workflow_id"]),
            execution_id=str(row["execution_id"]),
            member_id=str(row["member_id"]),
            node_id=str(row["node_id"]),
            outcome=cast(str, row["outcome"]),
            asset_id=cast(str | None, row["asset_id"]),
            asset_version_id=_receipt(row).version_id,
            committed_at=str(row["committed_at"]),
        )

    def get_result_evidence(self, source_commit_id: str) -> GuidedMediaResultEvidenceV2 | None:
        """Read publication evidence committed with one terminal result."""

        try:
            with self._database.engine.connect() as connection:
                row = connection.execute(
                    select(AgentCanvasExecutionResultCommitRow.receipt_json).where(
                        AgentCanvasExecutionResultCommitRow.commit_id == source_commit_id
                    )
                ).scalar_one_or_none()
                if row is None and (redo := redo_row(connection, source_commit_id)):
                    row = redo["receipt_json"]
        except SQLAlchemyError as error:
            raise _error(
                "execution_result_lineage_unavailable",
                "Execution result lineage is temporarily unavailable.",
            ) from error
        if row is None:
            raise _error(
                "execution_result_lineage_not_found",
                "Execution result lineage was not found.",
            )
        receipt = CanvasExecutionResultCommitReceiptV2.model_validate_json(str(row))
        return receipt.guided_media_result_evidence

    def find_latest_execution_id(self, *, workflow_id: str, node_id: str) -> str | None:
        """Return the newest successful result execution for one immutable Ready Node."""

        try:
            with self._database.engine.connect() as connection:
                return connection.execute(
                    select(AgentCanvasExecutionResultCommitRow.execution_id)
                    .where(
                        AgentCanvasExecutionResultCommitRow.workflow_id == workflow_id,
                        AgentCanvasExecutionResultCommitRow.node_id == node_id,
                        AgentCanvasExecutionResultCommitRow.outcome == "succeeded",
                    )
                    .order_by(
                        AgentCanvasExecutionResultCommitRow.committed_at.desc(),
                        AgentCanvasExecutionResultCommitRow.commit_id.desc(),
                    )
                    .limit(1)
                ).scalar_one_or_none()
        except SQLAlchemyError as error:
            raise _error(
                "post_ready_checkpoint_unavailable",
                "Post-Ready result lineage is unavailable.",
            ) from error

    @staticmethod
    def _assert_current_lease(connection, command) -> None:
        lease = connection.execute(
            select(AgentCanvasNodeLeaseRow.lease_id).where(
                AgentCanvasNodeLeaseRow.execution_id == command.execution_id,
                AgentCanvasNodeLeaseRow.node_id == command.node_id,
                AgentCanvasNodeLeaseRow.owner_id == command.lease_owner_id,
                AgentCanvasNodeLeaseRow.generation == command.lease_generation,
                AgentCanvasNodeLeaseRow.state == "claimed",
                AgentCanvasNodeLeaseRow.expires_at > command.committed_at.isoformat(),
            )
        ).scalar_one_or_none()
        if lease is None:
            raise _error("stale_execution_lease", "Execution lease ownership was lost.")

    def _register_asset(
        self, connection, command, *, stable_asset_id: str | None, version_no: int | None
    ):
        prepared = command.prepared_result
        if prepared is None or prepared.prepared_object is None:
            return None, None
        if prepared.asset_id is None or prepared.version_id is None:
            raise _error(
                "prepared_asset_identity_missing",
                "Prepared media is missing Asset identity.",
            )
        asset_id = stable_asset_id or prepared.asset_id
        content = prepared.prepared_object
        facts = content.media_facts
        version = self._assets.register_asset_version_in_transaction(
            connection,
            AssetRecordCreate(
                asset_id=asset_id,
                media_type=content.media_type,
                source_type=prepared.asset_source_type,
                display_name=prepared.asset_display_name or content.filename,
            ),
            AssetVersionCreate(
                version_id=prepared.version_id,
                asset_id=asset_id,
                version_no=version_no,
                storage_key=content.storage_key,
                sha256=content.sha256,
                size_bytes=content.size_bytes,
                mime_type=content.mime_type,
                width=cast(int | None, facts.get("width")),
                height=cast(int | None, facts.get("height")),
                duration_seconds=cast(float | None, facts.get("duration_seconds")),
                provider=cast(str | None, prepared.asset_metadata.get("provider")),
                model_id=cast(str | None, prepared.asset_metadata.get("model_id")),
                source_workflow_id=command.workflow_id,
                source_node_id=command.node_id,
                metadata=prepared.asset_metadata,
                created_at=command.committed_at.isoformat(),
            ),
        )
        return version.asset_id, version.version_id

    def _append_events(
        self,
        connection,
        command,
        *,
        asset_id,
        version_id,
        execution_status,
        history_only,
    ) -> int:
        event_types = []
        if command.outcome == "succeeded":
            if asset_id is not None:
                event_types.append("asset_published")
            if not history_only:
                event_types.extend(("node_output_published", "node_ready"))
        elif command.outcome == "failed":
            event_types.append("node_failed")
        else:
            event_types.append("node_cancelled")
        last = None
        for ordinal, event_type in enumerate(event_types):
            last = self._events.append_in_transaction(
                connection,
                V2EventInsert(
                    workflow_id=command.workflow_id,
                    execution_id=command.execution_id,
                    node_id=command.node_id,
                    asset_id=asset_id,
                    version_id=version_id,
                    transition_key=(f"result:{command.logical_result_key}:{ordinal}:{event_type}"),
                    event_type=event_type,
                    created_at=command.committed_at.isoformat(),
                    payload={"asset_id": asset_id, "version_id": version_id},
                ),
            )
        if command.publication_recovery_attempt is not None:
            last = self._events.append_in_transaction(
                connection,
                V2EventInsert(
                    workflow_id=command.workflow_id,
                    execution_id=command.execution_id,
                    node_id=command.node_id,
                    asset_id=asset_id,
                    version_id=version_id,
                    transition_key=f"publication:{command.publication_intent_id}:recovered",
                    event_type="node_result_publication_recovered",
                    created_at=command.committed_at.isoformat(),
                    payload={
                        "publication_intent_id": command.publication_intent_id,
                        "node_id": command.node_id,
                        "execution_id": command.execution_id,
                        "attempt": command.publication_recovery_attempt,
                        "retryable": False,
                        "reason_code": "prepared_result_committed",
                    },
                ),
            )
        last = self._events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=command.workflow_id,
                execution_id=command.execution_id,
                node_id=command.node_id,
                asset_id=asset_id,
                version_id=version_id,
                transition_key=f"result:{command.logical_result_key}:runtime",
                event_type="runtime_snapshot_updated",
                created_at=command.committed_at.isoformat(),
                payload={"execution_status": execution_status},
            ),
        )
        terminal_event = {
            "completed": "execution_completed",
            "partial_completed": "execution_partial_completed",
            "failed": "execution_failed",
            "cancelled": "execution_cancelled",
        }.get(execution_status)
        if terminal_event is not None:
            last = self._events.append_in_transaction(
                connection,
                V2EventInsert(
                    workflow_id=command.workflow_id,
                    execution_id=command.execution_id,
                    transition_key=(
                        f"result:{command.logical_result_key}:execution:{terminal_event}"
                    ),
                    event_type=terminal_event,
                    created_at=command.committed_at.isoformat(),
                    payload={"execution_status": execution_status},
                ),
            )
        return last.seq

    def _append_stale_failure_events(self, connection, command, *, execution_status: str) -> int:
        """Append deterministic diagnostics and terminal runtime events."""

        last = None
        events = (
            (
                "node_result_publication_lease_lost",
                {"error": command.error.model_dump() if command.error else {}},
            ),
            ("node_failed", {"error": command.error.model_dump() if command.error else {}}),
            ("runtime_snapshot_updated", {"execution_status": execution_status}),
        )
        terminal_event = {
            "completed": "execution_completed",
            "partial_completed": "execution_partial_completed",
            "failed": "execution_failed",
            "cancelled": "execution_cancelled",
        }.get(execution_status)
        if terminal_event is not None:
            events += ((terminal_event, {"execution_status": execution_status}),)
        for ordinal, (event_type, payload) in enumerate(events):
            last = self._events.append_in_transaction(
                connection,
                V2EventInsert(
                    workflow_id=command.workflow_id,
                    execution_id=command.execution_id,
                    node_id=command.node_id,
                    transition_key=f"result:{command.logical_result_key}:stale:{ordinal}:{event_type}",
                    event_type=event_type,
                    created_at=command.committed_at.isoformat(),
                    payload=payload,
                ),
            )
        return last.seq

    @staticmethod
    def _derive_execution_status(connection, execution_id: str) -> str:
        states = tuple(
            connection.execute(
                select(AgentCanvasExecutionMemberRow.state).where(
                    AgentCanvasExecutionMemberRow.execution_id == execution_id
                )
            ).scalars()
        )
        if any(state in {"queued", "running", "waiting"} for state in states):
            return "running"
        succeeded = sum(state == "succeeded" for state in states)
        if succeeded == len(states):
            return "completed"
        if succeeded:
            return "partial_completed"
        if states and all(state == "cancelled" for state in states):
            return "cancelled"
        return "failed"

    @staticmethod
    def _insert_effects(
        connection,
        command,
        *,
        commit_id: str,
        history_only: bool,
        codex: bool,
        prior_commit_id: str | None,
    ) -> None:
        prepared = command.prepared_result
        if command.outcome != "succeeded" or prepared is None or not prepared.post_ready_effects:
            return
        if codex and (
            executor_in_transaction(connection, command.workflow_id) == "codex"
            or not connection.scalar(
                select(AgentCanvasGuidanceSessionRow.session_id).where(
                    AgentCanvasGuidanceSessionRow.workflow_id == command.workflow_id
                )
            )
        ):
            return
        for ordinal, effect in enumerate(prepared.post_ready_effects):
            _insert_effect(
                connection,
                effect,
                ordinal=ordinal,
                commit_id=commit_id,
                slot_id=prior_commit_id or commit_id,
                codex=codex,
                workflow_id=command.workflow_id,
                node_id=command.node_id,
                timestamp=command.committed_at.isoformat(),
                history_only=history_only,
            )

    @staticmethod
    def _assert_effect_replay_matches(connection, command, *, commit_id: str) -> None:
        prepared = command.prepared_result
        expected_effects = (
            prepared.post_ready_effects
            if command.outcome == "succeeded" and prepared is not None
            else ()
        )
        codex = command.logical_result_key == f"codex-task:{command.provider_task_id}"
        effects = AgentCanvasPostReadyEffectRow
        persisted = (
            connection.execute(
                select(effects)
                .where(
                    effects.workflow_id == command.workflow_id,
                    effects.node_id == command.node_id,
                    func.coalesce(
                        func.json_extract(effects.payload_json, "$.codex_receipt_id"),
                        effects.source_commit_id,
                    )
                    == commit_id,
                )
                .order_by(effects.effect_id.asc())
            )
            .mappings()
            .all()
        )
        # A Codex receipt may have been committed without a provider director.
        if codex and not persisted:
            return
        expected = sorted(
            (
                _effect_id(commit_id, effect.effect_type, ordinal),
                effect.effect_type,
                _digest(
                    {**effect.payload, "codex_receipt_id": commit_id} if codex else effect.payload
                ),
            )
            for ordinal, effect in enumerate(expected_effects)
        )
        actual = [
            (
                str(row["effect_id"]),
                str(row["effect_type"]),
                str(row["payload_digest"]),
            )
            for row in persisted
        ]
        if actual != expected:
            raise _error(
                "execution_result_payload_conflict",
                "Execution result post-ready effects are immutable.",
            )


def _effect_id(commit_id: str, kind: str, ordinal: int) -> str:
    return "effect_" + hashlib.sha256(f"{commit_id}:{kind}:{ordinal}".encode()).hexdigest()[:32]


def _insert_effect(
    connection,
    effect: PreparedPostReadyEffectV2,
    *,
    ordinal: int,
    commit_id: str,
    slot_id: str,
    codex: bool,
    workflow_id: str,
    node_id: str,
    timestamp: str,
    history_only: bool,
) -> None:
    # An active-run redo keeps the original commit as the member's FK
    # target. Its own immutable receipt lives in the replay ledger.
    payload = {**effect.payload, "codex_receipt_id": commit_id} if codex else effect.payload
    connection.execute(
        insert(AgentCanvasPostReadyEffectRow).values(
            effect_id=_effect_id(commit_id, effect.effect_type, ordinal),
            effect_type=effect.effect_type,
            source_commit_id=slot_id,
            workflow_id=workflow_id,
            node_id=node_id,
            payload_digest=_digest(payload),
            payload_json=json.dumps(payload, sort_keys=True),
            # A replay checks the effect identities even for an unpublished result.
            status="completed" if history_only else "queued",
            attempt_no=0,
            lease_generation=0,
            created_at=timestamp,
            updated_at=timestamp,
        )
    )


def _answered_until(
    command: CanvasExecutionResultCommitCommandV2, node: RowMapping, member: RowMapping
) -> datetime:
    """Requests after this moment want another prompt than the one that has run."""

    if snapshot := member["run_intent_snapshot_json"]:
        admitted = NodeRunIntentSnapshotV2.model_validate_json(snapshot)
        # Moving the node, or the run itself, also gives it a new revision.
        if admitted.generation_prompt != node["generation_prompt"]:
            return admitted.created_at
    return command.committed_at


def _receipt(row: RowMapping) -> CanvasExecutionResultCommitReceiptV2:
    return CanvasExecutionResultCommitReceiptV2.model_validate_json(str(row["receipt_json"]))


def _effect(row: RowMapping) -> CanvasPostReadyEffectV2:
    payload = json.loads(str(row["payload_json"]))
    return CanvasPostReadyEffectV2(
        effect_id=str(row["effect_id"]),
        effect_type=cast(str, row["effect_type"]),
        source_commit_id=payload.get("codex_receipt_id", row["source_commit_id"]),
        workflow_id=str(row["workflow_id"]),
        node_id=str(row["node_id"]),
        payload_digest=str(row["payload_digest"]),
        payload=payload,
        status=cast(str, row["status"]),
        attempt_no=int(row["attempt_no"]),
        lease_owner_id=cast(str | None, row["lease_owner_id"]),
        lease_generation=int(row["lease_generation"]),
        lease_expires_at=cast(str | None, row["lease_expires_at"]),
        error=None,
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    ).hexdigest()


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_result_commit_repository")


def _commit_id(logical_result_key: str) -> str:
    return "result_commit_" + hashlib.sha256(logical_result_key.encode("utf-8")).hexdigest()[:32]


def _stored_node_revision(connection, command: CanvasExecutionResultCommitCommandV2) -> int:
    revision = connection.execute(
        select(AgentCanvasNodeRow.revision).where(
            AgentCanvasNodeRow.workflow_id == command.workflow_id,
            AgentCanvasNodeRow.node_id == command.node_id,
        )
    ).scalar_one_or_none()
    return int(revision) if revision is not None else 1


def _guided_result_evidence(
    command: CanvasExecutionResultCommitCommandV2,
    *,
    commit_id: str,
    asset_id: str | None,
    version_id: str | None,
    node_revision: int,
) -> GuidedMediaResultEvidenceV2 | None:
    context = command.guided_media_context
    prepared = command.prepared_result
    if (
        command.outcome != "succeeded"
        or context is None
        or prepared is None
        or prepared.prepared_object is None
        or asset_id is None
        or version_id is None
    ):
        return None
    publication_digest = f"sha256:{prepared.prepared_object.sha256}"
    return GuidedMediaResultEvidenceV2(
        evidence_id=f"guided-result:{commit_id}",
        planning_wave_id=context.planning_wave_id,
        workflow_id=command.workflow_id,
        node_id=command.node_id,
        node_revision=node_revision,
        operation_id=context.operation_id,
        asset_id=asset_id,
        asset_version_id=version_id,
        publication_digest=publication_digest,
        plan_document_id=context.plan_document_id,
        plan_revision=context.plan_revision,
        publication_receipt_id=commit_id,
        source_generation=context.source_generation,
        recorded_at=command.committed_at,
    )
