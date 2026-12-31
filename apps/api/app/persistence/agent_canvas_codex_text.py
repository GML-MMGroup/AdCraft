"""Publish editable text, its immutable history and the downstream document together."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
import json

from sqlalchemy import Connection, RowMapping, func, insert, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.schemas.agent_canvas import node_text
from app.persistence.agent_canvas_codex_tasks import digest
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasDocumentRow,
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasNodeTextVersionRow as TextVersion,
)
from app.schemas.agent_canvas_codex import (
    CodexTaskAgentV1,
    CodexTaskBriefV1,
    CodexTaskExecutionV1,
    CodexTaskV1,
)


def latest_text_versions(connection: Connection, node_ids: Sequence[str]) -> dict[str, RowMapping]:
    """A late result advances the history number without becoming the editor's version."""
    if not node_ids:
        return {}
    latest = (
        select(
            TextVersion.node_id,
            func.max(TextVersion.version_no).label("history_no"),
            func.max(TextVersion.version_no)
            .filter(TextVersion.history_only.is_(False))
            .label("current_no"),
        )
        .where(TextVersion.node_id.in_(node_ids))
        .group_by(TextVersion.node_id)
        .subquery()
    )
    rows = connection.execute(
        select(TextVersion, latest.c.history_no).join(
            latest,
            (TextVersion.node_id == latest.c.node_id)
            & (TextVersion.version_no == latest.c.current_no),
        )
    ).mappings()
    return {row["node_id"]: row for row in rows}


def latest_text_version(connection: Connection, node_id: str) -> RowMapping | None:
    return latest_text_versions(connection, [node_id]).get(node_id)


def _version_values(node_id: str, content: Mapping[str, object], number: int) -> dict:
    # A read-only projection of an edit must keep the same ID when the next writer saves it.
    checksum = digest(content)
    identity = digest((node_id, number, checksum))[:32]
    return {
        "node_id": node_id,
        "version_no": number,
        "text_version_id": f"txt_{identity}",
        "content_json": json.dumps(content, sort_keys=True, separators=(",", ":")),
        "content_digest": checksum,
    }


def pending_text_version(
    node_id: str, content: Mapping[str, object], latest: RowMapping | None
) -> dict | None:
    """Return the unsaved edit without making the read itself a publication."""
    text = node_text(content)
    # An untouched draft has no history. Clearing an existing result is an edit.
    if latest is None and not (text or "").strip():
        return None
    if latest and latest["content_digest"] == digest(content):
        return None
    return _version_values(node_id, content, latest["history_no"] + 1 if latest else 1)


def current_text_version(
    connection: Connection, node_id: str, content: Mapping[str, object]
) -> dict | RowMapping | None:
    latest = latest_text_version(connection, node_id)
    return pending_text_version(node_id, content, latest) or latest


def text_identity(connection: Connection, node_id: str, content: Mapping[str, object]) -> str:
    current = current_text_version(connection, node_id, content)
    return current["text_version_id"] if current else digest(content)


def assignment_text_versions(brief: CodexTaskBriefV1) -> dict[str, str | None]:
    return {
        item.source_node_id: item.version_id
        for item in (*brief.inputs, brief.previous_result)
        if item and item.media_type == "text" and item.source_node_id
    }


def save_text_version(
    connection: Connection,
    workflow_id: str,
    node_id: str,
    content: Mapping[str, object],
    now: str,
    *,
    origin: str = "user",
    agent: CodexTaskAgentV1 | None = None,
    keep_blank: bool = False,
) -> int:
    """Preserve an edit once and return the resulting history length."""
    latest = latest_text_version(connection, node_id)
    pending = pending_text_version(node_id, content, latest)
    if keep_blank and not latest and not pending:
        pending = _version_values(node_id, content, 1)
    if not pending:
        return latest["history_no"] if latest else 0
    if agent:
        execution = CodexTaskExecutionV1(agent=agent, method="model_text")
        pending["detail_json"] = json.dumps({"execution": execution.model_dump(mode="json")})
    connection.execute(
        insert(TextVersion).values(
            **pending, workflow_id=workflow_id, origin=origin, created_at=now
        )
    )
    return pending["version_no"]


def put_document(
    connection: Connection,
    workflow_id: str,
    node_id: str,
    kind: str,
    content: Mapping[str, object],
    revision: int,
    now: str,
) -> None:
    """Publish the editable document before releasing any downstream member."""
    values = {
        "document_kind": kind,
        "content_json": json.dumps(content, sort_keys=True, separators=(",", ":")),
        "content_hash": digest(content),
        "node_revision": revision,
        "updated_at": now,
    }
    connection.execute(
        sqlite_insert(AgentCanvasDocumentRow)
        .values(workflow_id=workflow_id, node_id=node_id, created_at=now, **values)
        .on_conflict_do_update(index_elements=[AgentCanvasDocumentRow.node_id], set_=values)
    )


def edit_text_document(
    connection: Connection,
    node: RowMapping,
    content: Mapping[str, object],
    revision: int,
    now: str,
) -> None:
    if node["node_type"] not in {"text", "script"}:
        return
    previous = json.loads(node["structured_content_json"])
    if digest(previous) == digest(content):
        return
    save_text_version(
        connection, node["workflow_id"], node["node_id"], previous, node["updated_at"]
    )
    put_document(
        connection, node["workflow_id"], node["node_id"], node["node_type"], content, revision, now
    )


def append_text_version(
    connection: Connection,
    node: RowMapping,
    content: Mapping[str, object],
    now: str,
    *,
    origin: str,
    task_id: str | None,
    detail: dict,
    revision: int,
    history_only: bool = False,
) -> tuple[str, int]:
    """Submissions and restores each create a new version even if the bytes are identical."""
    workflow_id, node_id = node["workflow_id"], node["node_id"]
    previous_number = save_text_version(
        connection,
        workflow_id,
        node_id,
        json.loads(node["structured_content_json"]),
        node["updated_at"],
        keep_blank=history_only,
    )
    values = _version_values(node_id, content, previous_number + 1)
    connection.execute(
        insert(TextVersion).values(
            **values,
            workflow_id=workflow_id,
            origin=origin,
            task_id=task_id,
            detail_json=json.dumps(detail),
            history_only=history_only,
            created_at=now,
        )
    )
    if not history_only:
        put_document(connection, workflow_id, node_id, node["node_type"], content, revision, now)
    return values["text_version_id"], values["version_no"]


def require_current_text(connection: Connection, task: CodexTaskV1, node: RowMapping) -> None:
    """An author may have edited the document or restored another version after claim."""

    assert task.brief is not None
    previous = task.brief.previous_result
    content = json.loads(node["structured_content_json"])
    current = current_text_version(connection, task.node_id, content)
    frozen_digest = connection.scalar(
        select(
            func.json_extract(Member.run_intent_snapshot_json, "$.structured_content_digest")
        ).where(Member.provider_task_id == task.task_id)
    )
    if frozen_digest != digest(content) or (previous.version_id if previous else None) != (
        current["text_version_id"] if current else None
    ):
        raise V2PersistenceError(
            "node_version_changed", "The editable text changed during the assignment."
        )


def publish_text(
    connection: Connection,
    node: RowMapping,
    task: CodexTaskV1,
    content: dict,
    now: datetime,
) -> tuple[str, int]:
    """Called only by the fenced success commit, after the logical result replay check."""

    require_current_text(connection, task, node)
    assert task.brief and task.result
    return append_text_version(
        connection,
        node,
        content,
        now.isoformat(),
        revision=node["revision"],
        origin="codex",
        task_id=task.task_id,
        detail={
            "prompt": task.brief.request,
            "execution": task.result.execution.model_dump(mode="json"),
            "review_note": task.result.review_note,
            "inputs": [
                item.model_dump(include={"asset_id", "version_id", "title"})
                for item in task.brief.inputs
            ],
        },
    )
