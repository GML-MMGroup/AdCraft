"""Transactional conversation evidence for existing prompt dispatch transitions."""

from __future__ import annotations

from datetime import datetime
from hashlib import sha256
import json

from sqlalchemy import func, insert, select
from sqlalchemy.engine import Connection

from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasChatEntryRow,
    AgentCanvasConversationRow,
    AgentCanvasGuidanceSessionRow,
    AgentCanvasNodeRow,
)
from app.schemas.agent_canvas_prompt_preparation import (
    INTERRUPTED_PREPARATION_CODES,
    RECOVERABLE_PREPARATION_CODES,
)
from app.schemas.agent_canvas_prompt_preparation_dispatch import PromptPreparationDispatchV1
from app.schemas.agent_canvas_capability_identity import CapabilityIdV1
from app.schemas.v2_persistence import V2EventInsert
from app.services.agent_canvas_user_presentation import build_presentation_metadata


def append_prompt_preparation_progress(
    connection: Connection,
    events: EventRepository,
    dispatch: PromptPreparationDispatchV1,
    *,
    transition_key: str,
    created_at: datetime,
) -> None:
    """Project a committed state change without creating conversation authority."""

    conversation_id = connection.execute(
        select(AgentCanvasConversationRow.conversation_id).where(
            AgentCanvasConversationRow.workflow_id == dispatch.workflow_id
        )
    ).scalar_one_or_none()
    if conversation_id is None:
        return
    entry_id = f"entry_prompt_{sha256(transition_key.encode()).hexdigest()[:32]}"
    if (
        connection.execute(
            select(AgentCanvasChatEntryRow.entry_id).where(
                AgentCanvasChatEntryRow.entry_id == entry_id
            )
        ).scalar_one_or_none()
        is not None
    ):
        return
    node = (
        connection.execute(
            select(
                AgentCanvasNodeRow.title,
                AgentCanvasNodeRow.status,
                AgentCanvasNodeRow.creative_role,
                AgentCanvasNodeRow.prompt_preparation_json,
            ).where(
                AgentCanvasNodeRow.workflow_id == dispatch.workflow_id,
                AgentCanvasNodeRow.node_id == dispatch.node_id,
            )
        )
        .mappings()
        .one_or_none()
    )
    if node is None:
        return
    preparation = json.loads(node["prompt_preparation_json"] or "{}")
    if dispatch.status == "completed" and (
        preparation.get("status") != "ready"
        or preparation.get("operation_id") != dispatch.operation_id
    ):
        return
    status = {"leased": "working", "completed": "ready"}.get(dispatch.status, dispatch.status)
    if status != "failed":
        # Only failures reach the conversation (user decision, 2026-10-19);
        # queued/working/ready/superseded progress stays on the Node and in
        # the live presentation stream. The workflow events are unchanged.
        return
    if preparation.get("operation_id") != dispatch.operation_id:
        return
    sequence_no = 1 + int(
        connection.execute(
            select(func.coalesce(func.max(AgentCanvasChatEntryRow.sequence_no), 0)).where(
                AgentCanvasChatEntryRow.conversation_id == conversation_id
            )
        ).scalar_one()
    )
    locale = connection.execute(
        select(AgentCanvasGuidanceSessionRow.response_locale).where(
            AgentCanvasGuidanceSessionRow.workflow_id == dispatch.workflow_id
        )
    ).scalar_one_or_none()
    code = dispatch.last_error_code
    zh = str(locale).lower().startswith("zh")
    if code in INTERRUPTED_PREPARATION_CODES:
        recovery = "interrupted"
        hint = (
            "请切回模型服务，在节点上继续准备提示词。"
            if zh
            else "Switch back to model services and continue preparing from the node."
        )
    elif code in RECOVERABLE_PREPARATION_CODES and node["status"] == "draft":
        recovery = "retry"
        hint = "回复「继续」即可重试。" if zh else "Reply 'continue' to retry."
    else:
        recovery = "revise"
        hint = (
            "请打开节点，修改提示词后运行。" if zh else "Open the node, edit the prompt and run it."
        )
    reason = f" ({code})" if code else ""
    content = (
        f"「{node['title']}」的提示词生成失败{reason}。{hint}"
        if zh
        else f"{node['title']}: Prompt preparation failed{reason}. {hint}"
    )
    base = {
        "recovery": recovery,
        "type": "prompt_preparation",
        "node_id": dispatch.node_id,
        "node_title": node["title"],
        "capability_id": _progress_capability(str(node["creative_role"])),
        "dispatch_id": dispatch.dispatch_id,
        "operation_id": dispatch.operation_id,
        "status": status,
        "attempt": dispatch.attempt_no,
        "error_code": dispatch.last_error_code,
        "presentation_revision": sequence_no,
    }
    metadata = build_presentation_metadata(
        message_key="prompt_preparation.failed",
        message_args={
            "recovery": recovery,
            "node_title": node["title"],
            "error_code": dispatch.last_error_code,
        },
        response_locale=str(locale or "und"),
        presentation_key=f"planning:prompt:{dispatch.dispatch_id}",
        base=base,
    )
    connection.execute(
        insert(AgentCanvasChatEntryRow).values(
            entry_id=entry_id,
            conversation_id=conversation_id,
            workflow_id=dispatch.workflow_id,
            sequence_no=sequence_no,
            entry_type="planning_progress",
            speaker="adcraft_video_agent",
            content=content,
            metadata_json=json.dumps(metadata, ensure_ascii=False),
            created_at=created_at.isoformat(),
        )
    )
    events.append_in_transaction(
        connection,
        V2EventInsert(
            workflow_id=dispatch.workflow_id,
            node_id=dispatch.node_id,
            conversation_id=conversation_id,
            event_type="chat_message_created",
            transition_key=f"{transition_key}:chat-progress",
            created_at=created_at.isoformat(),
            payload={
                "message_id": entry_id,
                "speaker": "adcraft_video_agent",
                "refresh": ["timeline"],
            },
        ),
    )


def _progress_capability(creative_role: str) -> CapabilityIdV1:
    """Associate progress with an existing stage without changing execution ownership."""

    capabilities: dict[str, CapabilityIdV1] = {
        "world_setting": "world_setting",
        "product": "product_design",
        "prop": "prop_design",
        "character": "character_design",
        "scene": "scene_design",
        "script": "script_authoring",
        "storyboard_sequence": "storyboard_design",
        "storyboard_video": "video_direction",
        "bgm": "bgm_direction",
    }
    return capabilities.get(creative_role, "quick_media")
