"""Read the project and exact versions that a Codex assignment may reference."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import json
from typing import Literal
from urllib.parse import quote

from sqlalchemy import Connection, select

from app.persistence.agent_canvas_codex_text import current_text_version
from app.persistence.agent_canvas_result_origin import media_origin, text_origin
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasBindingRow,
    AgentCanvasCodexPlanItemRow,
    AgentCanvasGuidanceSessionRow,
    AgentCanvasNodeRow,
    AgentCanvasWorkflowRow,
    AssetRow,
    AssetVersionRow,
    ProjectRow,
)
from app.schemas.agent_canvas import (
    ResolvedMediaBindingInputV2,
    ResolvedNodeInputManifestV2,
    ResolvedTextBindingInputV2,
)
from app.schemas.agent_canvas_codex import CodexShotV1, CodexTaskInputV1, NodeVersionInputV1


@dataclass(frozen=True, slots=True)
class AssignmentProject:
    name: str
    language: Literal["zh", "en"]
    shot: CodexShotV1 | None
    titles: dict[str, str]
    instructions: dict[str, str]


def _node_titles(connection: Connection, workflow_id: str) -> dict[str, str]:
    rows = connection.execute(
        select(AgentCanvasNodeRow.node_id, AgentCanvasNodeRow.title).where(
            AgentCanvasNodeRow.workflow_id == workflow_id
        )
    )
    return dict(rows.all())


def assignment_project(connection: Connection, workflow_id: str, node_id: str) -> AssignmentProject:
    name, locale, number, seconds = connection.execute(
        select(
            ProjectRow.name,
            AgentCanvasGuidanceSessionRow.response_locale,
            AgentCanvasCodexPlanItemRow.shot_number,
            AgentCanvasCodexPlanItemRow.shot_seconds,
        )
        .select_from(AgentCanvasWorkflowRow)
        .join(ProjectRow)
        .outerjoin(AgentCanvasGuidanceSessionRow)
        .outerjoin(
            AgentCanvasCodexPlanItemRow,
            (AgentCanvasCodexPlanItemRow.workflow_id == AgentCanvasWorkflowRow.workflow_id)
            & (AgentCanvasCodexPlanItemRow.node_id == node_id),
        )
        .where(AgentCanvasWorkflowRow.workflow_id == workflow_id)
    ).one()
    instructions = connection.execute(
        select(AgentCanvasBindingRow.binding_id, AgentCanvasBindingRow.label).where(
            AgentCanvasBindingRow.target_node_id == node_id,
            AgentCanvasBindingRow.enabled.is_(True),
            AgentCanvasBindingRow.label.is_not(None),
        )
    )
    return AssignmentProject(
        name=name,
        language="en" if (locale or "").startswith("en") else "zh",
        shot=CodexShotV1(number=number, seconds=seconds) if number and seconds else None,
        titles=_node_titles(connection, workflow_id),
        instructions=dict(instructions.all()),
    )


def ordered_inputs(
    manifest: ResolvedNodeInputManifestV2,
) -> list[ResolvedTextBindingInputV2 | ResolvedMediaBindingInputV2]:
    return sorted(
        (*manifest.text_inputs, *manifest.media_inputs),
        key=lambda item: (item.display_order, item.binding_id),
    )


def provider_version_inputs(
    connection: Connection, manifest: ResolvedNodeInputManifestV2
) -> list[dict]:
    titles = _node_titles(connection, manifest.workflow_id)
    result = []
    for item in ordered_inputs(manifest):
        title = titles.get(item.source_node_id)
        if isinstance(item, ResolvedMediaBindingInputV2):
            title = title or connection.scalar(
                select(AssetRow.display_name).where(AssetRow.asset_id == item.asset_id)
            )
            ref = NodeVersionInputV1(
                asset_id=item.asset_id,
                version_id=item.asset_version_id,
                title=title or item.asset_id,
            )
        else:
            current = current_text_version(
                connection, item.source_node_id, item.source_structured_content
            )
            ref = NodeVersionInputV1(
                version_id=current["text_version_id"] if current else None,
                title=title or item.source_node_id,
            )
        result.append(ref.model_dump())
    return result


_EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "video/mp4": "mp4",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
}


def media_input(
    connection: Connection,
    *,
    asset_id: str,
    version_id: str,
    input_id: str,
    order: int,
    label: str,
    title: str | None,
    source_node_id: str | None,
    creative_role: str | None,
    instruction: str | None = None,
) -> CodexTaskInputV1:
    version = (
        connection.execute(
            select(
                AssetVersionRow, AssetRow.display_name, AssetRow.media_type, AssetRow.source_type
            )
            .join(AssetRow)
            .where(
                AssetVersionRow.asset_id == asset_id,
                AssetVersionRow.version_id == version_id,
                AssetVersionRow.status == "ready",
                AssetRow.status == "active",
            )
        )
        .mappings()
        .one_or_none()
    )
    if version is None:
        raise V2PersistenceError(
            "asset_version_not_found",
            "The referenced asset version is not available.",
            stage="codex_task_brief",
        )
    metadata = json.loads(version["metadata_json"])
    extension = _EXTENSIONS.get(version["mime_type"], "bin")
    return CodexTaskInputV1(
        input_id=input_id,
        order=order,
        label=label,
        media_type=version["media_type"],
        input_role=f"{version['media_type']}_reference",
        title=title or version["display_name"],
        creative_role=creative_role or metadata.get("source_semantic_role"),
        source_node_id=source_node_id,
        asset_id=asset_id,
        version_id=version_id,
        version_no=version["version_no"],
        origin=media_origin(version["provider"], metadata, version["source_type"]),
        sha256=version["sha256"],
        mime_type=version["mime_type"],
        size_bytes=version["size_bytes"],
        width=version["width"],
        height=version["height"],
        duration_seconds=version["duration_seconds"],
        has_audio=version["has_audio"],
        content_url=f"/api/v2/assets/{quote(asset_id, safe='')}/content?v={quote(version_id, safe='')}",
        file_name=f"reference-{order}.{extension}",
        instruction=instruction,
    )


def text_input(
    connection: Connection,
    *,
    content: str,
    document: Mapping[str, object],
    input_id: str,
    order: int,
    label: str,
    title: str,
    source_node_id: str,
    creative_role: str | None,
    instruction: str | None = None,
) -> CodexTaskInputV1:
    current = current_text_version(connection, source_node_id, document)
    return CodexTaskInputV1(
        input_id=input_id,
        order=order,
        label=label,
        media_type="text",
        input_role="text_context",
        title=title,
        source_node_id=source_node_id,
        creative_role=creative_role,
        version_id=current["text_version_id"] if current else None,
        version_no=current["version_no"] if current else None,
        origin=text_origin(current["origin"], json.loads(current["detail_json"]))
        if current and "origin" in current
        else "unknown",
        text=content,
        instruction=instruction,
    )
