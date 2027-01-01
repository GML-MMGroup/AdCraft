"""Read the live plan and commit only its changed authoring rows."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Connection, RowMapping, delete, func, insert, select, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.persistence.agent_canvas_codex_text import put_document, save_text_version
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.agent_canvas_repository import _binding_values, _node_values
from app.persistence.asset_library_repository import _version_from_row
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasBindingRow as Binding,
    AgentCanvasCodexPlanItemRow as Item,
    AgentCanvasCodexPlanRow as Plan,
    AgentCanvasEditingDefaultExportRow as DefaultExport,
    AgentCanvasNodeRow as Node,
    AgentCanvasWorkflowRow as Workflow,
    AssetRow,
    AssetVersionRow as Version,
    ProjectRow,
)
from app.persistence.project_deletion_repository import (
    require_asset_not_purged,
    require_workflow_not_purged,
)
from app.schemas.agent_canvas import CanvasBindingV2, CanvasNodeV2
from app.schemas.agent_canvas_codex import BriefPlanV1, CodexTaskAgentV1
from app.schemas.v2_asset_library import AssetVersionMetadataV2
from app.schemas.v2_persistence import V2EventInsert
from app.services.agent_canvas_node_change_authority import same_json


def require_project(connection: Connection, workflow_id: str) -> None:
    require_workflow_not_purged(connection, workflow_id)
    status = connection.scalar(
        select(ProjectRow.status)
        .join(Workflow, Workflow.project_id == ProjectRow.project_id)
        .where(Workflow.workflow_id == workflow_id)
    )
    if status is None or status == "trashed":
        raise V2PersistenceError("workflow_not_found", "Workflow was not found.")


def plan_image(
    connection: Connection, workflow_id: str, asset_id: str, version_id: str
) -> AssetVersionMetadataV2:
    require_asset_not_purged(connection, asset_id)
    row = (
        connection.execute(
            select(Version)
            .join(AssetRow, AssetRow.asset_id == Version.asset_id)
            .where(
                AssetRow.status == "active",
                AssetRow.media_type == "image",
                Version.asset_id == asset_id,
                Version.version_id == version_id,
                Version.status == "ready",
                Version.mime_type.like("image/%"),
                Version.source_workflow_id.is_(None) | (Version.source_workflow_id == workflow_id),
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise V2PersistenceError("asset_not_found", "No such image version in this project.")
    return _version_from_row(row)


def active_plan_items(connection: Connection, workflow_id: str) -> tuple[RowMapping, ...]:
    return tuple(
        connection.execute(
            select(Item)
            .join(Node, (Node.node_id == Item.node_id) & (Node.workflow_id == Item.workflow_id))
            .where(
                Item.workflow_id == workflow_id,
                func.json_extract(Node.metadata_json, "$._deleted_at").is_(None),
            )
            .order_by(Item.item_key)
        ).mappings()
    )


def plan_settings(connection: Connection, workflow_id: str) -> tuple[float | None, str | None]:
    row = connection.execute(
        select(Plan.target_seconds, Plan.aspect_ratio).where(Plan.workflow_id == workflow_id)
    ).one_or_none()
    return (row.target_seconds, row.aspect_ratio) if row else (None, None)


def plan_summary(connection: Connection, workflow_id: str) -> BriefPlanV1:
    items = active_plan_items(connection, workflow_id)
    lengths = {}
    for row in items:
        if row.purpose == "clip":
            lengths[row.shot_number] = row.shot_seconds
        elif row.purpose == "keyframe":
            lengths.setdefault(row.shot_number, row.shot_seconds)
    return BriefPlanV1(
        exists=bool(items),
        item_count=len(items),
        shot_count=len(lengths),
        planned_seconds=sum(lengths.values()),
    )


def write_node(
    connection: Connection,
    events: EventRepository,
    node: CanvasNodeV2,
    previous: CanvasNodeV2 | None,
    agent: CodexTaskAgentV1 | None,
) -> None:
    values = _node_values(node)
    now = node.updated_at.isoformat()
    if previous is None:
        connection.execute(insert(Node).values(values))
    elif previous.revision == node.revision:
        # Adopting an existing result changes ownership without editing its request.
        connection.execute(
            update(Node)
            .where(Node.node_id == node.node_id)
            .values(metadata_json=values["metadata_json"])
        )
    else:
        connection.execute(update(Node).where(Node.node_id == node.node_id).values(values))
        if previous.prompt_preparation.operation_id and not node.prompt_preparation.operation_id:
            dispatch = AgentCanvasPromptPreparationDispatchRepository(events.database, events)
            dispatch.supersede_for_user_authoring_in_transaction(
                connection,
                workflow_id=node.workflow_id,
                node_id=node.node_id,
                reason="explicit_node_authoring",
                now=node.updated_at,
            )
    if node.node_type == "editing" and previous:
        connection.execute(
            update(DefaultExport)
            .where(DefaultExport.node_id == node.node_id, DefaultExport.status == "waiting")
            .values(status="skipped", updated_at=now)
        )
    if node.node_type not in ("script", "text") or (
        previous and same_json(previous.structured_content, node.structured_content)
    ):
        return
    if previous:
        save_text_version(
            connection,
            node.workflow_id,
            node.node_id,
            previous.structured_content,
            previous.updated_at.isoformat(),
        )
    save_text_version(
        connection,
        node.workflow_id,
        node.node_id,
        node.structured_content,
        now,
        origin="codex",
        agent=agent,
    )
    put_document(
        connection,
        node.workflow_id,
        node.node_id,
        node.node_type,
        node.structured_content,
        node.revision,
        now,
    )


def write_item(
    connection: Connection, workflow_id: str, item_key: str, fields: dict, now: str
) -> None:
    # Once another shot takes a deleted item's slot, even deleting the
    # replacement must not let an older undo silently reclaim that slot.
    if fields["purpose"] in ("clip", "keyframe", "film"):
        deleted = select(Node.node_id).where(
            Node.workflow_id == workflow_id,
            func.json_extract(Node.metadata_json, "$._deleted_at").is_not(None),
        )
        connection.execute(
            delete(Item).where(
                Item.workflow_id == workflow_id,
                Item.purpose == fields["purpose"],
                Item.shot_number == fields["shot_number"],
                Item.node_id.in_(deleted),
            )
        )
    values = {**fields, "updated_at": now}
    connection.execute(
        sqlite_insert(Item)
        .values(workflow_id=workflow_id, item_key=item_key, created_at=now, **values)
        .on_conflict_do_update(index_elements=[Item.workflow_id, Item.item_key], set_=values)
    )


def write_bindings(
    connection: Connection,
    previous: tuple[CanvasBindingV2, ...],
    wanted: tuple[CanvasBindingV2, ...],
) -> None:
    old = {binding.binding_id: binding for binding in previous}
    removed = old.keys() - {binding.binding_id for binding in wanted}
    if removed:
        connection.execute(delete(Binding).where(Binding.binding_id.in_(removed)))
    for binding in wanted:
        if binding.binding_id not in old:
            connection.execute(insert(Binding).values(_binding_values(binding)))
        elif binding != old[binding.binding_id]:
            values = _binding_values(binding)
            connection.execute(
                update(Binding)
                .where(Binding.binding_id == binding.binding_id)
                .values(
                    **{
                        k: values[k]
                        for k in ("order_index", "label", "metadata_json", "updated_at")
                    }
                )
            )


def write_settings(
    connection: Connection, workflow_id: str, target: float | None, ratio: str | None, now: str
) -> None:
    values = dict(target_seconds=target, aspect_ratio=ratio, updated_at=now)
    connection.execute(
        sqlite_insert(Plan)
        .values(workflow_id=workflow_id, created_at=now, **values)
        .on_conflict_do_update(index_elements=[Plan.workflow_id], set_=values)
    )


def publish_change(
    connection: Connection,
    events: EventRepository,
    workflow_id: str,
    revision: int,
    *,
    layout_changed: bool,
    now: datetime,
) -> None:
    timestamp = now.isoformat()
    values = dict(revision=revision, updated_at=timestamp)
    if layout_changed:
        values["layout_revision"] = Workflow.layout_revision + 1
    connection.execute(update(Workflow).where(Workflow.workflow_id == workflow_id).values(values))
    events.append_in_transaction(
        connection,
        V2EventInsert(
            workflow_id=workflow_id,
            event_type="codex_state_updated",
            created_at=timestamp,
            payload={"plan": True, "revision": revision},
        ),
    )
