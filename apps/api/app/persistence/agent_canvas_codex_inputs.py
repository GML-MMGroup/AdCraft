"""Read the project and exact versions that a Codex assignment may reference."""

from __future__ import annotations

from dataclasses import dataclass
import json
from typing import Literal
from urllib.parse import quote

from sqlalchemy import Connection, select

from app.persistence.agent_canvas_codex_text import latest_text_version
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
from app.schemas.agent_canvas_codex import CodexShotV1, CodexTaskInputV1, ResultOriginV1


@dataclass(frozen=True, slots=True)
class AssignmentProject:
    name: str
    language: Literal["zh", "en"]
    shot: CodexShotV1 | None
    titles: dict[str, str]
    instructions: dict[str, str]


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
    titles = connection.execute(
        select(AgentCanvasNodeRow.node_id, AgentCanvasNodeRow.title).where(
            AgentCanvasNodeRow.workflow_id == workflow_id
        )
    )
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
        titles=dict(titles.all()),
        instructions=dict(instructions.all()),
    )


def _origin(provider: str | None, source: str) -> ResultOriginV1:
    if provider == "codex":
        return "codex"
    if source == "upload":
        return "user_upload"
    if source in {"editing_export", "derived", "library"}:
        return source
    if source == "recommended":
        return "library"
    return "provider" if provider else "unknown"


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
        origin=_origin(version["provider"], metadata.get("source_type") or version["source_type"]),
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
    input_id: str,
    order: int,
    label: str,
    title: str,
    source_node_id: str,
    creative_role: str | None,
    instruction: str | None = None,
) -> CodexTaskInputV1:
    current = latest_text_version(connection, source_node_id)
    # Editable text can have changed since the last version was published.
    if current and json.loads(current["content_json"]).get("content") != content:
        current = None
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
        origin=current["origin"]
        if current and current["origin"] in {"codex", "provider"}
        else "unknown",
        text=content,
        instruction=instruction,
    )
