"""Publish task projections in the fenced node result transaction."""

from __future__ import annotations

import json

from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.engine import Connection, RowMapping

from app.persistence.agent_canvas_codex_tasks import change_task, get_row, task_view
from app.persistence.agent_canvas_codex_text import publish_text, require_current_text
from app.persistence.agent_canvas_repository import node_output_versions
from app.persistence.agent_canvas_result_origin import is_own_file
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasAutomaticRunCommandRow as AutomaticRun,
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasExecutionResultCommitRow as Commit,
    AgentCanvasIdempotencyRow as Replay,
    AgentCanvasNodeRow as Node,
    AgentCanvasPostReadyEffectRow as Effect,
    AssetRow,
    AssetVersionRow,
)
from app.schemas.agent_canvas_codex import CodexTaskV1
from app.schemas.agent_canvas_runtime_authority import (
    CanvasExecutionResultCommitCommandV2,
    CanvasExecutionResultCommitReceiptV2,
)


def _record_key(task_id: str) -> str:
    return f"codex-result:{task_id}"


def require_current_output(connection: Connection, task: CodexTaskV1) -> None:
    node = (
        connection.execute(
            select(Node).where(Node.workflow_id == task.workflow_id, Node.node_id == task.node_id)
        )
        .mappings()
        .one()
    )
    if task.kind == "text":
        require_current_text(connection, task, node)
    else:
        _require_media_version(task, node_output_versions(connection, [node]).get(task.node_id))


def _require_media_version(task: CodexTaskV1, current: str | None) -> None:
    assert task.brief
    previous = task.brief.previous_result
    if current != (previous.version_id if previous else None):
        raise V2PersistenceError(
            "node_version_changed", "The node result changed during the assignment."
        )


def codex_result(
    connection: Connection,
    events: EventRepository,
    command: CanvasExecutionResultCommitCommandV2,
    node: RowMapping,
    member: RowMapping,
    asset_id: str | None,
    version_id: str | None,
    prior_version_id: str | None,
) -> None:
    task_id = command.provider_task_id
    assert task_id is not None
    row = get_row(connection, command.workflow_id, task_id)
    expected = {
        "succeeded": {"publishing"},
        "failed": {"failed", "blocked"},
        "cancelled": {"cancelled", "superseded"},
    }
    if (
        row["status"] not in expected[command.outcome]
        or member["provider_task_id"] != task_id
        or row["member_id"] != command.member_id
        or row["execution_id"] != command.execution_id
    ):
        raise V2PersistenceError(
            "execution_result_terminal_conflict", "The Codex attempt has ended."
        )
    if command.outcome != "succeeded":
        return
    task = task_view(row)
    result = task.result
    prepared = command.prepared_result
    assert result and prepared and task.brief
    if command.payload_digest != row["result_digest"]:
        raise V2PersistenceError("codex_result_invalid", "The accepted content changed in storage.")
    if result.media:
        _require_media_version(task, prior_version_id)
        version_no = connection.scalar(
            select(AssetVersionRow.version_no).where(AssetVersionRow.version_id == version_id)
        )
        execution = result.execution
        values = {
            "frame_rate": result.media.frame_rate,
            "has_audio": result.media.has_audio,
            "prompt": task.brief.request,
            "model_id": execution.tool or execution.model or execution.agent.model,
        }
        if is_own_file(execution.model_dump()):
            # Provenance still names the task that brought it here.
            values.update(
                provider=None,
                model_id=None,
                metadata_json=func.json_set(
                    AssetVersionRow.metadata_json, "$.source_type", "upload"
                ),
            )
        if task.kind == "video" and execution.method == "local_composition":
            values["metadata_json"] = func.json_set(
                AssetVersionRow.metadata_json, "$.codex_preview_only", func.json("true")
            )
        if result.contains_version_ids:
            values["metadata_json"] = func.json_set(
                values.get("metadata_json", AssetVersionRow.metadata_json),
                "$.codex_contains_version_ids",
                func.json(json.dumps(result.contains_version_ids)),
            )
        name = row["upload_name"] or task.title
        values["metadata_json"] = func.json_set(
            values.get("metadata_json", AssetVersionRow.metadata_json), "$.display_name", name
        )
        connection.execute(
            update(AssetRow).where(AssetRow.asset_id == asset_id).values(display_name=name)
        )
        connection.execute(
            update(AssetVersionRow).where(AssetVersionRow.version_id == version_id).values(values)
        )
        result = result.model_copy(
            update={"asset_id": asset_id, "version_id": version_id, "version_no": version_no}
        )
        # A restart can leave a claim behind. Neither it nor an unclaimed
        # request should buy this output on a switch back to providers.
        connection.execute(
            update(AutomaticRun)
            .where(
                AutomaticRun.workflow_id == command.workflow_id,
                AutomaticRun.node_id == command.node_id,
                AutomaticRun.state.in_(("pending", "claimed")),
            )
            .values(
                state="submitted",
                execution_id=command.execution_id,
                lease_owner=None,
                lease_expires_at=None,
                next_attempt_at=None,
                last_error_code=None,
                last_error_message=None,
                last_error_retryable=None,
                updated_at=command.committed_at.isoformat(),
            )
        )
    else:
        assert prepared.structured_content is not None
        text_id, number = publish_text(
            connection, node, task, prepared.structured_content, command.committed_at
        )
        result = result.model_copy(update={"text_version_id": text_id, "version_no": number})
    change_task(
        connection,
        events,
        task_id,
        command.committed_at,
        status="succeeded",
        result_json=result.model_dump_json(),
        asset_id=asset_id,
        version_id=version_id,
    )


def _archive_receipt(connection: Connection, prior: RowMapping) -> None:
    """Keep the immutable receipt and release list when the visible version advances."""
    task_id = prior["logical_result_key"].removeprefix("codex-task:")
    metadata = _replay_data(connection, task_id, prior["execution_id"])
    data = json.dumps(
        {
            "workflow_id": prior["workflow_id"],
            "execution_id": prior["execution_id"],
            "member_id": prior["member_id"],
            "node_id": prior["node_id"],
            "released_node_ids": metadata.get("released_node_ids", []),
            "node": metadata.get("node"),
            "receipt": json.loads(prior["receipt_json"]),
        }
    )
    saved = connection.execute(
        update(Replay).where(Replay.record_id == prior["commit_id"]).values(response_json=data)
    )
    if not saved.rowcount:
        connection.execute(
            insert(Replay).values(
                record_id=prior["commit_id"],
                operation=f"codex:{prior['execution_id']}",
                idempotency_key=_record_key(task_id),
                request_fingerprint=prior["payload_digest"],
                created_at=prior["committed_at"],
                response_json=data,
            )
        )
    connection.execute(delete(Commit).where(Commit.commit_id == prior["commit_id"]))


def record_attempt(
    connection: Connection,
    command: CanvasExecutionResultCommitCommandV2,
    receipt: CanvasExecutionResultCommitReceiptV2,
) -> str | None:
    """Return the existing commit ID if the member's visible slot is occupied.

    The schema admits one commit per (execution, member). The canvas resolves
    the visible version from that slot, including during a failed redo. Preserve
    earlier immutable receipts in the replay ledger in this same transaction.
    """
    assert command.provider_task_id
    prior = (
        connection.execute(
            select(Commit).where(
                Commit.execution_id == command.execution_id,
                Commit.member_id == command.member_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if prior and command.outcome == "succeeded":
        if prior["outcome"] != "succeeded" or (
            prior["logical_result_key"].startswith("codex-task:")
            and not connection.scalar(
                select(Effect.effect_id)
                .where(Effect.source_commit_id == prior["commit_id"])
                .limit(1)
            )
        ):
            _archive_receipt(connection, prior)
            prior = None
        elif receipt.version_id:
            # The original commit may still own post-ready effects via a foreign key.
            # Keep its receipt and identity intact. Only the canvas version pointer moves.
            connection.execute(
                update(Commit)
                .where(Commit.commit_id == prior["commit_id"])
                .values(version_id=receipt.version_id)
            )
    redo = prior is not None
    released = []
    if command.outcome == "succeeded":
        pending = connection.execute(
            select(Member.node_id, Member.waiting_for_node_ids_json)
            .where(
                Member.execution_id == command.execution_id, Member.state.in_(("queued", "waiting"))
            )
            .order_by(Member.member_order)
        )
        # Two parents may both commit before either scheduler has refreshed the
        # waiting list. Only the transaction completing the final input releases it.
        done = set(
            connection.scalars(
                select(Member.node_id).where(
                    Member.execution_id == command.execution_id, Member.state == "succeeded"
                )
            )
        )
        for node_id, sources in pending:
            waiting = set(json.loads(sources))
            if command.node_id in waiting and waiting <= done:
                released.append(node_id)
    if redo or command.outcome == "succeeded":
        connection.execute(
            insert(Replay).values(
                record_id=receipt.commit_id,
                operation=f"codex:{command.execution_id}",
                idempotency_key=_record_key(command.provider_task_id),
                request_fingerprint=receipt.payload_digest,
                created_at=command.committed_at.isoformat(),
                response_json=json.dumps(
                    {
                        "workflow_id": command.workflow_id,
                        "execution_id": command.execution_id,
                        "member_id": command.member_id,
                        "node_id": command.node_id,
                        "node": _frozen_labels(connection, command.member_id),
                        "released_node_ids": released,
                        "receipt": receipt.model_dump(mode="json") if redo else None,
                    }
                ),
            )
        )
    return prior["commit_id"] if prior else None


def _frozen_labels(connection: Connection, member_id: str) -> dict:
    value = connection.scalar(
        select(Member.prompt_metadata_json).where(Member.member_id == member_id)
    )
    node = json.loads(value)["frozen_node"]
    return {"title": node["title"][:400], "creative_role": node["creative_role"]}


def _replay_data(connection: Connection, task_id: str, execution_id: str) -> dict:
    value = connection.scalar(
        select(Replay.response_json).where(
            Replay.operation == f"codex:{execution_id}",
            Replay.idempotency_key == _record_key(task_id),
        )
    )
    return json.loads(value) if value else {}


def receipt_details(connection: Connection, row: RowMapping) -> tuple[CodexTaskV1, tuple[str, ...]]:
    # An active handoff still owns its frozen member. After publication the same
    # member can run again, so only the attempt's replay record is authoritative.
    data = _replay_data(connection, row["task_id"], row["execution_id"])
    labels = data.get("node") or _frozen_labels(connection, row["member_id"])
    task = task_view(row, include_brief=False).model_copy(update=labels)
    return task, tuple(data.get("released_node_ids", ()))


def redo_row(connection: Connection, commit_id: str) -> dict | None:
    value = connection.scalar(select(Replay.response_json).where(Replay.record_id == commit_id))
    if not value:
        return None
    entry = json.loads(value)
    receipt = entry.get("receipt")
    if not receipt:
        return None
    return {**entry, **receipt, "receipt_json": json.dumps(receipt)}


def redo_receipts(
    connection: Connection, execution_id: str
) -> list[CanvasExecutionResultCommitReceiptV2]:
    records = connection.scalars(
        select(Replay.response_json).where(Replay.operation == f"codex:{execution_id}")
    )
    return [
        CanvasExecutionResultCommitReceiptV2.model_validate(receipt)
        for data in records
        if (receipt := json.loads(data)["receipt"])
    ]
