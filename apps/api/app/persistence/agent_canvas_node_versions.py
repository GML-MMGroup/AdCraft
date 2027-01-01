"""Append-only node history and restoration inside the caller's SQLite transaction."""

from __future__ import annotations

import json
from uuid import uuid4

from sqlalchemy import insert, select, update
from sqlalchemy.engine import Connection, RowMapping

from app.persistence.agent_canvas_codex_text import append_text_version
from app.persistence.agent_canvas_node_media import (
    PublicationTarget,
    library_media,
    publication_target,
)
from app.persistence.agent_canvas_node_revision_write import node_revision_values
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.agent_canvas_repository import (
    invalidate_prompt_preparations_for_source_in_transaction,
    reconcile_editing_manifests,
)
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasNodeRow,
    AgentCanvasNodeTextVersionRow as TextVersion,
    AgentCanvasWorkflowRow,
    AssetVersionRow,
)
from app.persistence.project_deletion_repository import (
    require_asset_not_purged,
    require_workflow_not_purged,
)
from app.schemas.agent_canvas_codex import NodeVersionV1
from app.schemas.v2_persistence import V2EventInsert


def get_node(connection: Connection, workflow_id: str, node_id: str) -> RowMapping:
    row = (
        connection.execute(
            select(AgentCanvasNodeRow).where(
                AgentCanvasNodeRow.workflow_id == workflow_id,
                AgentCanvasNodeRow.node_id == node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None or json.loads(row["metadata_json"]).get("_deleted_at"):
        raise V2PersistenceError(
            "node_not_found", "Canvas node was not found.", stage="agent_canvas_node_versions"
        )
    return row


def _restore_text(
    connection: Connection, node: RowMapping, version_id: str, now: str
) -> tuple[str, str]:
    workflow_id, node_id = node["workflow_id"], node["node_id"]
    source = (
        connection.execute(
            select(TextVersion).where(
                TextVersion.node_id == node_id,
                TextVersion.workflow_id == workflow_id,
                TextVersion.text_version_id == version_id,
            )
        )
        .mappings()
        .one()
    )
    detail = json.loads(source["detail_json"])
    detail["restored_from_version_id"] = version_id
    restored_id, _ = append_text_version(
        connection,
        node,
        json.loads(source["content_json"]),
        now,
        revision=node["revision"] + 1,
        origin=source["origin"],
        task_id=source["task_id"],
        detail=detail,
    )
    return restored_id, source["content_json"]


def _restore_media(
    connection: Connection, node: RowMapping, version: NodeVersionV1, now: str
) -> tuple[PublicationTarget, str]:
    require_asset_not_purged(connection, version.asset_id)
    source = (
        connection.execute(
            select(AssetVersionRow).where(
                AssetVersionRow.asset_id == version.asset_id,
                AssetVersionRow.version_id == version.version_id,
                AssetVersionRow.status == "ready",
            )
        )
        .mappings()
        .one()
    )
    target = publication_target(connection, node, now)
    restored_id = f"version_{uuid4().hex}"
    if source["source_workflow_id"] not in (None, node["workflow_id"]):
        source = library_media(connection, source, node["title"])
    metadata = json.loads(source["metadata_json"])
    if version.origin == "editing_export":
        metadata["source_type"] = "editing_export"
    metadata["restored_from_version_id"] = version.version_id
    if version.task_id:
        metadata["codex_task_id"] = version.task_id
    if version.execution:
        metadata["codex_execution"] = version.execution.model_dump(mode="json")
    # Copy even fields omitted by the legacy asset DTO (frame_rate and has_audio).
    connection.execute(
        insert(AssetVersionRow).values(
            {
                **source,
                "asset_id": target.asset_id,
                "version_id": restored_id,
                "version_no": target.version_no,
                "parent_version_id": version.version_id,
                "source_workflow_id": node["workflow_id"],
                "source_node_id": node["node_id"],
                "metadata_json": json.dumps(metadata),
                "created_at": now,
            }
        )
    )
    return target, restored_id


def restore_version(
    connection: Connection,
    events: EventRepository,
    node: RowMapping,
    version: NodeVersionV1,
    now: str,
    previous_version_id: str | None,
) -> None:
    workflow_id, node_id = node["workflow_id"], node["node_id"]
    require_workflow_not_purged(connection, workflow_id)
    values = dict(revision=node["revision"] + 1, updated_at=now, status="ready", error_json=None)
    asset_id = None
    if version.kind == "text":
        restored_id, values["structured_content_json"] = _restore_text(
            connection, node, version.version_id, now
        )
        if not (version.text or "").strip():
            values["status"] = "draft"
    else:
        target, restored_id = _restore_media(connection, node, version, now)
        values["output_asset_id"] = asset_id = target.asset_id
        values["metadata_json"] = target.node_metadata(restored_id)
    connection.execute(
        update(AgentCanvasNodeRow)
        .where(AgentCanvasNodeRow.node_id == node_id)
        .values(**node_revision_values(node, values))
    )
    if asset_id and node["node_type"] in ("video", "audio"):
        reconcile_editing_manifests(
            connection,
            workflow_id,
            now,
            previous=(node_id, previous_version_id) if previous_version_id else None,
        )
    revision = connection.scalar(
        update(AgentCanvasWorkflowRow)
        .where(AgentCanvasWorkflowRow.workflow_id == workflow_id)
        .values(revision=AgentCanvasWorkflowRow.revision + 1, updated_at=now)
        .returning(AgentCanvasWorkflowRow.revision)
    )
    invalidate_prompt_preparations_for_source_in_transaction(
        connection,
        events=events,
        prompt_dispatch=AgentCanvasPromptPreparationDispatchRepository(events.database, events),
        workflow_id=workflow_id,
        source_node_id=node_id,
        updated_at=now,
    )
    event_types = ["canvas_node_updated"]
    if values["status"] == "ready":
        event_types.extend(("node_output_published", "node_ready"))
    if asset_id:
        event_types.insert(0, "asset_published")
    for event_type in event_types:
        events.append_in_transaction(
            connection,
            V2EventInsert(
                workflow_id=workflow_id,
                node_id=node_id,
                asset_id=asset_id,
                version_id=restored_id,
                event_type=event_type,
                created_at=now,
                payload={
                    "revision": revision,
                    "node_revision": values["revision"],
                    "asset_id": asset_id,
                    "version_id": restored_id,
                    "restored_from_version_id": version.version_id,
                },
            ),
        )
