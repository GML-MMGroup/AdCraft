"""Asset ownership and immutable source versions for canvas nodes."""

from __future__ import annotations

from dataclasses import dataclass
import json
from uuid import uuid4

from sqlalchemy import Connection, RowMapping, func, insert, or_, select, update

from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasBindingRow as Binding,
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasNodeRow as Node,
    AssetRow as Asset,
    AssetVersionRow as Version,
)
from app.persistence.project_deletion_repository import require_asset_not_purged
from app.schemas.agent_canvas import CanvasNodeV2
from app.services.agent_canvas_editor_export_evidence import saved_editor_export


def _new_asset(connection: Connection, source_asset_id: str, title: str, now: str) -> str:
    asset_id = f"asset_{uuid4().hex}"
    connection.execute(
        insert(Asset).values(
            asset_id=asset_id,
            media_type=select(Asset.media_type)
            .where(Asset.asset_id == source_asset_id)
            .scalar_subquery(),
            source_type="derived",
            display_name=title,
            created_at=now,
            updated_at=now,
        )
    )
    return asset_id


def has_preview_video(connection: Connection, version_ids: tuple[str, ...]) -> bool:
    """Older clips recorded their method on the task or a restored version."""
    return (
        connection.scalar(
            select(Version.version_id)
            .outerjoin(Task, Task.version_id == Version.version_id)
            .where(
                Version.version_id.in_(version_ids),
                Version.mime_type.startswith("video/"),
                or_(
                    func.json_extract(Version.metadata_json, "$.codex_preview_only") == 1,
                    func.json_extract(Version.metadata_json, "$.codex_execution.method")
                    == "local_composition",
                    func.json_extract(Version.metadata_json, "$.execution.method")
                    == "local_composition",
                    func.json_extract(Task.result_json, "$.execution.method")
                    == "local_composition",
                ),
            )
            .limit(1)
        )
        is not None
    )


def mark_browser_preview(connection: Connection, node: CanvasNodeV2) -> None:
    """Only the uploading editor can prove the render contains real footage."""
    saved = saved_editor_export(node, allow_copy=True)
    if not saved or not (saved.local_composition or saved.video_inputs):
        return
    target = update(Version).where(
        Version.asset_id == saved.asset_id,
        Version.source_workflow_id == node.workflow_id,
        Version.version_no == 1,
        Version.mime_type.startswith("video/"),
        func.json_extract(Version.metadata_json, "$.source_type") == "upload",
    )
    metadata = func.json_remove(Version.metadata_json, "$.cutia_pending_editor")
    versions = tuple(version for _, version in saved.video_inputs)
    if saved.local_composition or has_preview_video(connection, versions):
        # Keep the restriction on older exports and on every copy already made.
        metadata = func.json_set(metadata, "$.codex_preview_only", func.json("true"))
    else:
        inputs = connection.execute(
            select(Version.asset_id, Version.version_id).where(
                Version.source_workflow_id == node.workflow_id,
                Version.version_id.in_(versions),
                Version.status == "ready",
                Version.mime_type.startswith("video/"),
            )
        )
        if set(inputs.tuples()) != set(saved.video_inputs):
            return
        target = target.where(
            func.json_extract(Version.metadata_json, "$.cutia_pending_editor") == node.node_id
        )
        metadata = func.json_remove(metadata, "$.codex_preview_only")
    connection.execute(target.values(metadata_json=metadata))


def library_media(connection: Connection, source: RowMapping, title: str) -> dict:
    """Keep only facts about the file when it crosses a project boundary."""
    metadata: dict[str, object] = {"source_type": "library", "display_name": title}
    if source["mime_type"].startswith("video/") and has_preview_video(
        connection, (source["version_id"],)
    ):
        metadata["codex_preview_only"] = True
    return {
        **{
            key: source[key]
            for key in (
                "storage_key",
                "sha256",
                "mime_type",
                "size_bytes",
                "width",
                "height",
                "duration_seconds",
                "frame_rate",
                "has_audio",
            )
        },
        "metadata_json": json.dumps(metadata),
    }


def _import_file(
    connection: Connection,
    source: RowMapping,
    asset_id: str,
    node_id: str,
    workflow_id: str,
    title: str,
    now: str,
) -> str:
    version_id = f"version_{uuid4().hex}"
    connection.execute(
        insert(Version).values(
            asset_id=asset_id,
            version_id=version_id,
            version_no=1,
            source_workflow_id=workflow_id,
            source_node_id=node_id,
            created_at=now,
            **library_media(connection, source, title),
        )
    )
    return version_id


def pin_initial_media(connection: Connection, node: CanvasNodeV2) -> CanvasNodeV2:
    if not node.output_asset_id or node.metadata.get("source_version_id"):
        return node
    asset_id = node.output_asset_id
    require_asset_not_purged(connection, asset_id)
    source = (
        connection.execute(
            select(Version)
            .where(Version.asset_id == asset_id, Version.status == "ready")
            .order_by(Version.version_no.desc())
        )
        .mappings()
        .first()
    )
    if source is None:
        raise V2PersistenceError("asset_version_not_found", "The selected media is unavailable.")
    version_id = source["version_id"]
    if source["source_workflow_id"] not in (None, node.workflow_id):
        # A foreign import shares only the stored file. Even its initial version
        # must not disclose the other project's provenance or history.
        now = node.created_at.isoformat()
        asset_id = _new_asset(connection, asset_id, node.title, now)
        version_id = _import_file(
            connection, source, asset_id, node.node_id, node.workflow_id, node.title, now
        )
    return node.model_copy(
        update={
            "output_asset_id": asset_id,
            "metadata": {**node.metadata, "initial_version_id": version_id},
        }
    )


@dataclass(frozen=True, slots=True)
class PublicationTarget:
    """Where the next version of a node belongs, and the node metadata that goes with it."""

    asset_id: str
    version_no: int
    metadata: dict[str, object]

    def node_metadata(self, version_id: str) -> str:
        metadata = self.metadata
        if "source_version_id" in metadata:
            # A pinned source follows the node's own newer version.
            pin = {"source_asset_id": self.asset_id, "source_version_id": version_id}
            metadata = {**metadata, **pin}
        return json.dumps(metadata)


def initial_media_version(connection: Connection, node: RowMapping) -> RowMapping | None:
    """The version a node was created with. Older nodes did not record it."""
    metadata = json.loads(node["metadata_json"])
    pin = metadata.get("initial_version_id") or metadata.get("source_version_id")
    query = (
        select(Version).where(Version.version_id == pin)
        if pin
        else select(Version)
        .where(
            Version.asset_id == node["output_asset_id"],
            Version.created_at <= node["created_at"],
            Version.status == "ready",
        )
        .order_by(Version.version_no.desc())
    )
    return connection.execute(query.limit(1)).mappings().one_or_none()


def publication_target(connection: Connection, node: RowMapping, now: str) -> PublicationTarget:
    """Choose the next version under the same write lock as publication or restore."""
    asset_id = node["output_asset_id"]
    require_asset_not_purged(connection, asset_id)
    number, borrowed = connection.execute(
        select(
            func.max(Version.version_no),
            # A library file without a project is offered to all of them.
            func.max(func.coalesce(Version.source_workflow_id, "") != node["workflow_id"]),
        ).where(Version.asset_id == asset_id)
    ).one()
    shared = connection.scalar(
        select(Node.node_id)
        .where(Node.output_asset_id == asset_id, Node.node_id != node["node_id"])
        .limit(1)
    )
    first = initial_media_version(connection, node)
    metadata = json.loads(node["metadata_json"])
    if first:
        metadata["initial_version_id"] = first["version_id"]
    if borrowed or shared:
        asset_id = _new_asset(connection, asset_id, node["title"], now)
        if (
            first
            and first["status"] == "ready"
            and first["source_workflow_id"] not in (None, node["workflow_id"])
        ):
            metadata["initial_version_id"] = _import_file(
                connection,
                first,
                asset_id,
                node["node_id"],
                node["workflow_id"],
                node["title"],
                now,
            )
            number = 1
    return PublicationTarget(asset_id, (number or 0) + 1, metadata)


def editing_imports(connection: Connection, workflow_id: str) -> set[tuple[str, str]]:
    """Only the version on the imported video binding was rendered by this editor."""
    return set(
        connection.execute(
            select(Binding.target_node_id, func.json_extract(Binding.metadata_json, "$.version_id"))
            .join(Node, Node.node_id == Binding.source_node_id)
            .where(
                Binding.workflow_id == workflow_id,
                Node.node_type == "editing",
                func.json_extract(Binding.metadata_json, "$.origin") == "editing_export",
            )
        ).tuples()
    )
