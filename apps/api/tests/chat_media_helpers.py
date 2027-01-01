"""Offline version-pinned chat selection tests using real API, timeline and SQLite storage."""

from datetime import datetime, timezone
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.main import create_app
from app.schemas.agent_canvas import CanvasNodeV2, ProjectCreateRequestV2
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from app.schemas.v2_agent_conversations import WorkflowConversationReply
from app.services.persistence_bootstrap import PersistenceBootstrapService
from codex_boundary_support import sample_video


@pytest.fixture
def canvas(tmp_path_factory, monkeypatch):
    # Keep paths to FFmpeg's temporary storyboard renditions short on Windows.
    settings = Settings(media_data_dir=tmp_path_factory.mktemp("chat"))
    app = create_app(settings=settings)
    app.state.settings = settings
    app.state.v2_persistence_state = PersistenceBootstrapService(settings).bootstrap()
    runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
    gateway = Mock()
    gateway.classify_turn_intent.return_value = TurnIntentDecisionV2(
        mode="ordinary_conversation",
        objective="describe",
        ordinary_intent={"intent_kind": "freeform_reply", "assistant_message": "describe"},
    )
    gateway.answer_workflow_conversation.return_value = WorkflowConversationReply(message="OK")
    monkeypatch.setattr(runtime.conversations, "_gateway", gateway)
    monkeypatch.setattr(runtime.conversations._turn_intents, "_gateway", gateway)
    workflow = runtime.projects.create(ProjectCreateRequestV2(name="A"), idempotency_key="A")
    client = TestClient(app)
    try:
        yield client, runtime, workflow.workflow_id, gateway
    finally:
        client.close()
        runtime.database.dispose()


def add_output(
    runtime,
    workflow_id,
    kind="image",
    *,
    suffix="",
    content: bytes | None = None,
    creative_role=None,
    structured_content=None,
    metadata=None,
    generation_prompt=None,
):
    ext = {"image": "png", "video": "mp4", "audio": "wav"}[kind]
    node_id = f"{workflow_id}-{kind}{suffix}"
    if content:
        asset = runtime.assets.publish_generated_bytes(
            workflow_id,
            node_id=node_id,
            execution_id=f"execution-{suffix}",
            filename=f"sample.{ext}",
            mime_type=f"{kind}/{ext}",
            content=content,
            fingerprint=f"offline-{kind}{suffix}",
        )
    else:
        asset = runtime.assets.upload_bytes(
            workflow_id,
            filename=f"sample.{ext}",
            mime_type=f"{kind}/{ext}",
            content=sample_video() if kind == "video" else f"offline-{kind}{suffix}".encode(),
            title="sample",
            media_type=kind,
            idempotency_key=f"output-{kind}{suffix}",
        )
    now = datetime.now(timezone.utc)
    node = CanvasNodeV2(
        node_id=node_id,
        workflow_id=workflow_id,
        node_type=kind,
        creative_role=creative_role or f"general_{kind}",
        structured_content=structured_content or {},
        metadata=metadata or {},
        title=f"Verified {kind}",
        status="ready",
        summary_prompt=f"Description {kind}",
        generation_prompt=generation_prompt,
        output_asset_id=asset.asset_id,
        position={"x": 0, "y": 0},
        revision=1,
        created_at=now,
        updated_at=now,
    )
    runtime.workflows.add_node(
        node, expected_revision=runtime.workflows.get_workflow(workflow_id).revision
    )
    return {
        "node_id": node.node_id,
        "asset_id": asset.asset_id,
        "version_id": asset.version_id,
        "media_type": kind,
        "label": f"alias-{kind}",
    }


def payload(*items):
    return {
        "text": "describe these",
        "mentioned_node_ids": [r["node_id"] for r in items],
        "media_references": list(items),
    }


def post(client, workflow_id, body, key="message"):
    return client.post(
        f"/api/v2/workflows/{workflow_id}/chat/messages",
        json=body,
        headers={"Idempotency-Key": key},
    )
