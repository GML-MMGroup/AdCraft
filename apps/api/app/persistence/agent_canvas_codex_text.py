"""Publish editable text, its immutable history and the downstream document together."""

from __future__ import annotations

from datetime import datetime
import json
from uuid import uuid4

from sqlalchemy import Connection, RowMapping, func, insert, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.persistence.agent_canvas_codex_tasks import digest
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasDocumentRow,
    AgentCanvasExecutionMemberRow as Member,
    AgentCanvasNodeTextVersionRow as TextVersion,
)
from app.schemas.agent_canvas_codex import CodexTaskV1


def latest_text_version(connection: Connection, node_id: str) -> RowMapping | None:
    return (
        connection.execute(
            select(TextVersion)
            .where(TextVersion.node_id == node_id)
            .order_by(TextVersion.version_no.desc())
            .limit(1)
        )
        .mappings()
        .first()
    )


def require_current_text(
    connection: Connection, task: CodexTaskV1, node: RowMapping
) -> RowMapping | None:
    """An author may have edited the document or restored another version after claim."""

    assert task.brief is not None
    previous = task.brief.previous_result
    latest = latest_text_version(connection, task.node_id)
    frozen_digest = connection.scalar(
        select(
            func.json_extract(Member.run_intent_snapshot_json, "$.structured_content_digest")
        ).where(Member.provider_task_id == task.task_id)
    )
    if frozen_digest != digest(json.loads(node["structured_content_json"])) or (
        previous
        and previous.version_id
        and (not latest or latest["text_version_id"] != previous.version_id)
    ):
        raise V2PersistenceError(
            "node_version_changed", "The editable text changed during the assignment."
        )
    return latest


def publish_text(
    connection: Connection,
    node: RowMapping,
    task: CodexTaskV1,
    content: dict,
    now: datetime,
) -> tuple[str, int]:
    """Called only by the fenced success commit, after the logical result replay check."""

    latest = require_current_text(connection, task, node)
    number = latest["version_no"] if latest else 0
    previous = json.loads(node["structured_content_json"])
    # A manual edit since the last publication must also remain restorable.
    if str(previous.get("content") or "").strip() and (
        latest is None or json.loads(latest["content_json"]) != previous
    ):
        number += 1
        connection.execute(
            insert(TextVersion).values(
                text_version_id=f"txt_{uuid4().hex}",
                workflow_id=task.workflow_id,
                node_id=task.node_id,
                version_no=number,
                content_json=node["structured_content_json"],
                content_digest=digest(previous),
                origin="user",
                created_at=node["updated_at"],
            )
        )
    version_id = f"txt_{uuid4().hex}"
    number += 1
    encoded = json.dumps(content, sort_keys=True, separators=(",", ":"))
    checksum = digest(content)
    timestamp = now.isoformat()
    connection.execute(
        insert(TextVersion).values(
            text_version_id=version_id,
            workflow_id=task.workflow_id,
            node_id=task.node_id,
            version_no=number,
            content_json=encoded,
            content_digest=checksum,
            origin="codex",
            task_id=task.task_id,
            detail_json=json.dumps(
                {
                    "prompt": task.brief.request if task.brief else None,
                    "execution": task.result.execution.model_dump(mode="json")
                    if task.result
                    else None,
                    "review_note": task.result.review_note if task.result else None,
                    "inputs": [
                        item.model_dump(include={"asset_id", "version_id", "title"})
                        for item in task.brief.inputs
                    ]
                    if task.brief
                    else [],
                }
            ),
            created_at=timestamp,
        )
    )
    # Input resolution prefers this document to the editable node. It must advance before
    # releasing the next member, even if a background post-ready effect never runs.
    values = {
        "document_kind": task.node_type,
        "content_json": encoded,
        "content_hash": checksum,
        "node_revision": node["revision"],
        "updated_at": timestamp,
    }
    connection.execute(
        sqlite_insert(AgentCanvasDocumentRow)
        .values(workflow_id=task.workflow_id, node_id=task.node_id, created_at=timestamp, **values)
        .on_conflict_do_update(index_elements=[AgentCanvasDocumentRow.node_id], set_=values)
    )
    return version_id, number
