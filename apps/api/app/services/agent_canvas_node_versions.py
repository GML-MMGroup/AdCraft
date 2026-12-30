"""Version-pinned results, their authorship, and compare-and-swap restoration."""

from __future__ import annotations

import json
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from sqlalchemy import or_, select
from sqlalchemy.engine import Connection, RowMapping
from sqlalchemy.exc import SQLAlchemyError

from app.persistence.agent_canvas_codex_text import pending_text_version
from app.persistence.agent_canvas_node_media import editing_imports, library_media
from app.persistence.agent_canvas_node_versions import get_node, restore_version
from app.persistence.agent_canvas_repository import node_output_versions
from app.persistence.agent_canvas_result_origin import is_own_file, media_origin, text_origin
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasNodeTextVersionRow as TextVersion,
    AssetRow,
    AssetVersionRow as MediaVersion,
)
from app.schemas.agent_canvas_codex import (
    CODEX_MAX_TEXT_CHARACTERS,
    CODEX_OPEN_TASK_STATUSES,
    CodexMediaFactsV1,
    NodeVersionInputV1,
    NodeVersionListV1,
    NodeVersionRestoreRequestV1,
    NodeVersionRestoreResultV1,
    NodeVersionV1,
    ResultOriginV1,
)
from app.services.v2_storage_adapter import StorageAdapter


def current_text(
    node_id: str, content: Mapping[str, object], latest: RowMapping | None
) -> tuple[str, ResultOriginV1] | None:
    if not isinstance(content.get("content"), str) or not content["content"].strip():
        return None
    pending = pending_text_version(node_id, content, latest)
    if pending:
        return str(pending["text_version_id"]), text_origin("user", {})
    assert latest is not None
    origin = text_origin(latest["origin"], json.loads(latest["detail_json"]))
    return latest["text_version_id"], origin


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_node_versions")


def _authorship(
    task: RowMapping | None,
    detail: dict,
    references: Mapping[str, NodeVersionInputV1],
) -> dict:
    result = json.loads(task["result_json"]) if task else {}
    brief = json.loads(task["brief_json"]) if task else {}
    inputs = tuple(
        NodeVersionInputV1(
            asset_id=item.get("asset_id"),
            version_id=item.get("version_id"),
            title=item.get("title") or item.get("label") or item["version_id"],
        )
        for item in brief.get("inputs") or detail.get("inputs") or ()
        if isinstance(item, dict) and (item.get("title") or item.get("version_id"))
    )
    if not inputs:
        inputs = tuple(
            references.get(key) or NodeVersionInputV1(version_id=key, title=key)
            for key in _reference_ids(detail)
        )
    return {
        "execution": result.get("execution") or detail.get("codex_execution"),
        "review_note": result.get("review_note") or detail.get("review_note"),
        "inputs": inputs,
        "task_id": task["task_id"] if task else detail.get("codex_task_id"),
        "restored_from_version_id": detail.get("restored_from_version_id"),
        "prompt": brief.get("request") or detail.get("prompt"),
    }


def _reference_ids(detail: dict) -> list[str]:
    provenance = detail.get("generated_asset_provenance") or {}
    return (
        provenance.get("source_asset_version_ids") or detail.get("source_asset_version_ids") or []
    )


def _version_text(content: Mapping[str, object]) -> str:
    text = content.get("content")
    return text[:CODEX_MAX_TEXT_CHARACTERS] if isinstance(text, str) else ""


def _text_versions(
    connection: Connection,
    node: RowMapping,
    tasks: Mapping[str, RowMapping],
) -> tuple[NodeVersionV1, ...]:
    rows = (
        connection.execute(
            select(TextVersion)
            .where(
                TextVersion.workflow_id == node["workflow_id"],
                TextVersion.node_id == node["node_id"],
            )
            .order_by(TextVersion.version_no.desc())
        )
        .mappings()
        .all()
    )
    content = json.loads(node["structured_content_json"])
    pending = pending_text_version(node["node_id"], content, rows[0] if rows else None)
    versions = []
    if pending is not None:
        versions.append(
            NodeVersionV1(
                version_id=pending["text_version_id"],
                version_no=pending["version_no"],
                kind="text",
                is_current=True,
                origin=text_origin("user", {}),
                text=_version_text(content),
                created_at=node["updated_at"],
            )
        )
    for row in rows:
        detail = json.loads(row["detail_json"])
        authorship = _authorship(tasks.get(row["task_id"]), detail, {})
        authorship["task_id"] = row["task_id"]
        if not authorship["execution"]:
            authorship["execution"] = detail.get("execution")
        versions.append(
            NodeVersionV1(
                version_id=row["text_version_id"],
                version_no=row["version_no"],
                kind="text",
                is_current=not versions,
                origin=text_origin(row["origin"], detail),
                created_at=row["created_at"],
                text=_version_text(json.loads(row["content_json"])),
                provider=detail.get("provider"),
                model_id=detail.get("model_id"),
                **authorship,
            )
        )
    return tuple(versions)


def _media_version(
    row: RowMapping,
    detail: dict,
    task: RowMapping | None,
    references: Mapping[str, NodeVersionInputV1],
    current: str | None,
) -> NodeVersionV1:
    authorship = _authorship(task, detail, references)
    provenance = detail.get("generated_asset_provenance") or {}
    provider = row["provider"] or detail.get("provider") or provenance.get("provider")
    model_id = row["model_id"] or detail.get("model_id") or provenance.get("model_id")
    if is_own_file(authorship["execution"]):
        provider = model_id = None
    origin = media_origin(provider, detail, row["source_type"])
    facts = detail.get("published_media_facts") or detail.get("measured_media_facts") or {}
    if task:
        facts = json.loads(task["result_json"]).get("media") or facts
    media = None
    if row["size_bytes"] > 0 and len(row["sha256"]) == 64:
        media = CodexMediaFactsV1(
            mime_type=row["mime_type"],
            size_bytes=row["size_bytes"],
            sha256=row["sha256"],
            width=row["width"] or facts.get("width"),
            height=row["height"] or facts.get("height"),
            duration_seconds=row["duration_seconds"] or facts.get("duration_seconds"),
            frame_rate=row["frame_rate"] or facts.get("frame_rate"),
            has_audio=row["has_audio"] if row["has_audio"] is not None else facts.get("has_audio"),
        )
    base = f"/api/v2/assets/{quote(row['asset_id'], safe='')}"
    query = f"v={quote(row['version_id'], safe='')}"
    preview = None
    if row["media_type"] in ("image", "video"):
        kind = "preview" if row["media_type"] == "image" else "poster"
        preview = f"{base}/{kind}?{query}&size=640"
    if row["prompt"]:
        authorship["prompt"] = row["prompt"][: 2 * CODEX_MAX_TEXT_CHARACTERS]
    return NodeVersionV1(
        version_id=row["version_id"],
        version_no=row["version_no"],
        kind=row["media_type"],
        is_current=row["version_id"] == current,
        origin=origin,
        created_at=row["created_at"],
        asset_id=row["asset_id"],
        media=media,
        content_url=f"{base}/content?{query}",
        preview_url=preview,
        provider=provider,
        model_id=model_id,
        contains_version_ids=detail.get("codex_contains_version_ids", ()),
        **authorship,
    )


class AgentCanvasNodeVersionService:
    def __init__(self, database: V2Database, events: EventRepository, data_dir: Path) -> None:
        self._database = database
        self._events = events
        self._storage = StorageAdapter(data_dir)

    def _media_versions(
        self,
        connection: Connection,
        node: RowMapping,
        tasks: Mapping[str, RowMapping],
    ) -> tuple[NodeVersionV1, ...]:
        if not node["output_asset_id"]:
            return ()
        current = node_output_versions(connection, [node]).get(node["node_id"])
        metadata = json.loads(node["metadata_json"])
        pin = metadata.get("initial_version_id") or metadata.get("source_version_id")
        # A fork changes the asset, never the identity of earlier published takes.
        seed = (
            MediaVersion.version_id == pin
            if pin
            else (
                (MediaVersion.asset_id == node["output_asset_id"])
                & MediaVersion.source_node_id.is_(None)
                & (MediaVersion.version_no == 1)
            )
        )
        rows = (
            connection.execute(
                select(MediaVersion, AssetRow.media_type, AssetRow.source_type)
                .join(AssetRow, MediaVersion.asset_id == AssetRow.asset_id)
                .where(
                    MediaVersion.status == "ready",
                    or_(
                        (MediaVersion.source_workflow_id == node["workflow_id"])
                        & (MediaVersion.source_node_id == node["node_id"]),
                        seed,
                        MediaVersion.version_id == current,
                    ),
                )
                .order_by(MediaVersion.created_at.desc(), MediaVersion.version_no.desc())
            )
            .mappings()
            .all()
        )
        if not rows:
            return ()
        imports = (
            editing_imports(connection, node["workflow_id"])
            if node["node_type"] == "video"
            else set()
        )
        rows = [
            row
            if row["source_workflow_id"] in (None, node["workflow_id"])
            else {
                **row,
                **library_media(row, node["title"]),
                "prompt": None,
                "provider": None,
                "model_id": None,
            }
            for row in rows
        ]
        details = {row["version_id"]: json.loads(row["metadata_json"]) for row in rows}
        reference_ids = {key for detail in details.values() for key in _reference_ids(detail)}
        references = {}
        if reference_ids:
            for ref in connection.execute(
                select(MediaVersion.version_id, MediaVersion.asset_id, AssetRow.display_name)
                .join(AssetRow, MediaVersion.asset_id == AssetRow.asset_id)
                .where(MediaVersion.version_id.in_(reference_ids))
            ):
                references[ref.version_id] = NodeVersionInputV1(
                    asset_id=ref.asset_id, version_id=ref.version_id, title=ref.display_name[:400]
                )
        by_version = {task["version_id"]: task for task in tasks.values()}
        versions = []
        for row in rows:
            if not self._storage.file_exists(row["storage_key"]):
                continue
            key = row["version_id"]
            detail = details[key]
            if (node["node_id"], key) in imports:
                detail["source_type"] = "editing_export"
            task = by_version.get(key) or tasks.get(detail.get("codex_task_id"))
            versions.append(_media_version(row, detail, task, references, current))
        return tuple(versions)

    def _list(self, connection: Connection, node: RowMapping) -> NodeVersionListV1:
        tasks = {
            task["task_id"]: task
            for task in connection.execute(
                select(Task.task_id, Task.version_id, Task.result_json, Task.brief_json).where(
                    Task.workflow_id == node["workflow_id"],
                    Task.node_id == node["node_id"],
                    Task.result_json.is_not(None),
                )
            ).mappings()
        }
        versions = (
            _text_versions(connection, node, tasks)
            if node["node_type"] in ("text", "script")
            else self._media_versions(connection, node, tasks)
        )
        return NodeVersionListV1(
            workflow_id=node["workflow_id"], node_id=node["node_id"], versions=versions
        )

    def list_versions(self, workflow_id: str, node_id: str) -> NodeVersionListV1:
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN")
                return self._list(connection, get_node(connection, workflow_id, node_id))
        except SQLAlchemyError as error:
            raise _error(
                "agent_canvas_persistence_unavailable", "Cannot read node versions."
            ) from error

    def restore(
        self, workflow_id: str, node_id: str, version_id: str, request: NodeVersionRestoreRequestV1
    ) -> NodeVersionRestoreResultV1:
        try:
            with self._database.engine.connect() as connection:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
                node = get_node(connection, workflow_id, node_id)
                history = self._list(connection, node)
                target = next((v for v in history.versions if v.version_id == version_id), None)
                if target is None:
                    raise _error("node_version_not_found", "Node version was not found.")
                current = next((v.version_id for v in history.versions if v.is_current), None)
                if current != request.expected_current_version_id:
                    raise _error("node_version_changed", "The current version has changed.")
                if not target.is_current:
                    # Only Codex submissions fence a late result against the restored version.
                    if node["status"] == "working" and not connection.scalar(
                        select(Task.task_id).where(
                            Task.workflow_id == workflow_id,
                            Task.node_id == node_id,
                            Task.status.in_(CODEX_OPEN_TASK_STATUSES),
                        )
                    ):
                        raise _error("node_already_working", "This node is still working.")
                    restore_version(
                        connection,
                        self._events,
                        node,
                        target,
                        datetime.now(timezone.utc).isoformat(),
                    )
                    history = self._list(connection, get_node(connection, workflow_id, node_id))
                connection.commit()
                return NodeVersionRestoreResultV1(changed=not target.is_current, versions=history)
        except SQLAlchemyError as error:
            raise _error(
                "agent_canvas_persistence_unavailable", "Cannot restore node version."
            ) from error
