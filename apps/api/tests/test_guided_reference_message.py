"""The recovery message reflects the accepted reference choice."""

from contextlib import nullcontext
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from chat_media_helpers import canvas as canvas
from chat_media_helpers import post

from app.persistence.agent_canvas_materialization_repository import (
    AgentCanvasMaterializationRepository,
)
from app.persistence.agent_canvas_operation_envelope_repository import (
    AgentCanvasOperationEnvelopeRepository,
)
from app.schemas.agent_canvas import CanvasNodeV2
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from app.services.agent_canvas_materialization_publication import (
    CapabilityMaterializationPublicationService,
)
from test_agent_canvas_guided_interaction_recovery import edit_requirements
from test_agent_canvas_guided_product_probe_api import png_bytes


@pytest.mark.parametrize("skip, edited", [(True, False), (False, False), (True, True)])
def test_reference_choice_message(canvas, monkeypatch, skip, edited):
    client, runtime, workflow_id, _ = canvas
    monkeypatch.setattr(runtime.continuation_worker, "_runtime_ready", None)
    conversations = runtime.conversation_repository
    conversations.create_guidance_session(
        workflow_id,
        goal=CreativeGoalV2(
            requested_output="image", delivery_scope="generated_media", summary="Scene"
        ),
        element_decisions=(),
        active_style_skill_run_id=None,
        response_locale="zh-CN",
    )
    turn = post(client, workflow_id, {"text": "Plan the scene", "response_locale": "zh-CN"}).json()
    now = datetime.now(timezone.utc)
    scene = CanvasNodeV2(
        node_id="scene",
        workflow_id=workflow_id,
        node_type="image",
        creative_role="scene",
        title="Scene",
        status="draft",
        position={"x": 0, "y": 0},
        revision=1,
        created_at=now,
        updated_at=now,
        prompt_preparation={"status": "queued", "attempt_no": 0, "updated_at": now},
    )
    runtime.workflows.add_node(
        scene, expected_revision=runtime.workflows.get_workflow(workflow_id).revision
    )
    assert runtime.guided_reference_sources.open_for_materialized_main(
        workflow_id=workflow_id,
        target_node_id=scene.node_id,
        target_node_revision=1,
        reference_kind="scene_main",
        occurrence_id=None,
        source_turn_id=turn["turn_id"],
    )
    interaction = runtime.guided_interactions.get_interaction(
        workflow_id, conversations.get_guidance_session(workflow_id).awaiting.interaction_id
    )
    # Stand in for the already committed scene, keeping the actual submission and worker.
    monkeypatch.setattr(
        AgentCanvasOperationEnvelopeRepository,
        "get_materialization_for_turn_in_transaction",
        Mock(return_value=SimpleNamespace(envelope_id="scene_parent")),
    )
    resume = Mock(return_value=object())
    monkeypatch.setattr(AgentCanvasMaterializationRepository, "get_envelope", Mock())
    monkeypatch.setattr(CapabilityMaterializationPublicationService, "resume_committed", resume)
    request = {
        "submission_kind": "reference_source",
        "expected_interaction_revision": interaction.revision,
        "expected_session_revision": interaction.expected_session_revision,
        "action": "skip_reference" if skip else "use_reference",
        "reference_kind": "scene_main",
    }
    if not skip:
        asset = runtime.assets.upload_bytes(
            workflow_id,
            filename="lake.png",
            mime_type="image/png",
            content=png_bytes(1, 2, 3),
            title="Lake",
            media_type="image",
            idempotency_key="lake",
        )
        request.update(asset_id=asset.asset_id, asset_version_id=asset.version_id)
    with patch.object(runtime.continuation_worker, "run_once") if edited else nullcontext():
        response = client.post(
            interaction.submit_path, json=request, headers={"Idempotency-Key": "choice"}
        )
    assert response.status_code == 202, response.text
    if edited:
        edit_requirements(client, f"/api/v2/workflows/{workflow_id}")
        runtime.continuation_worker.run_once()
    resume.assert_called_once()
    timeline = client.get(f"/api/v2/workflows/{workflow_id}/chat/timeline").json()
    for delivery in timeline["continuations"]:
        assert delivery["status"] != "failed", delivery["last_error_code"]
    item = [i for i in timeline["presentation_items"] if i["entry_type"] == "message"][-1]
    assert ("skipped" in item["content"]) == skip, item["content"]
    assert ("applied" in item["content"]) != skip
    assert item["message_key"] == (
        "action.reference_skipped" if skip else "action.reference_applied"
    )
    assert item["response_locale"] == "zh-CN"
