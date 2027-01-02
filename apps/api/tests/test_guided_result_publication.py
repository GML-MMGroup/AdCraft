"""In a guided project every finished file is kept, whoever made it and wherever its node comes from."""

from time import monotonic, sleep

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.core.config import Settings
from app.main import create_app
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from codex_boundary_support import block_sockets
from test_codex_boundary import create_node, new_project

pytestmark = [pytest.mark.integration, pytest.mark.media]

# What the page sends for a new audio node.
MUSIC = {
    "structured_content": {
        "music_summary": "Original background music",
        "duration_seconds": 5,
        "pace": "Moderate",
        "energy_curve": "Balanced",
        "instrumentation": "Piano",
        "mood": "Calm",
        "instrumental_only": True,
        "no_vocals": True,
    }
}


@pytest.fixture
def guided(tmp_path_factory, monkeypatch):
    block_sockets(monkeypatch)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    root = tmp_path_factory.mktemp("guided")
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", root)
    settings = Settings(media_data_dir=root, agent_runtime_mode="fake", media_mode="mock")
    with TestClient(create_app(settings)) as client:
        workflow_id = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            runtime.conversation_repository.create_guidance_session(
                workflow_id,
                goal=CreativeGoalV2(
                    requested_output="video", delivery_scope="generated_media", summary="Ad"
                ),
                element_decisions=(),
                active_style_skill_run_id=None,
                journey_policy_id="proposal_submit_auto_result_v1",
            )
            yield client, runtime, workflow_id
        finally:
            runtime.database.dispose()


def finish(client, workflow_id, node_id):
    path = f"/api/v2/workflows/{workflow_id}"
    accepted = client.post(
        f"{path}/runs",
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": node_id},
        json={"scope": "selected_nodes", "node_ids": [node_id], "source_action": "node_run"},
    )
    assert accepted.status_code == 202, accepted.text
    deadline = monotonic() + 40
    while monotonic() < deadline:
        node = client.get(f"{path}/nodes/{node_id}").json()
        if node["status"] in {"ready", "failed"}:
            return node
        sleep(0.1)
    raise AssertionError(node)


def test_music_that_the_user_added_keeps_its_result(guided):
    """The director may not have planned anything yet, or only its own music."""
    client, runtime, workflow_id = guided
    node_id = create_node(client, workflow_id, "audio", creative_role="bgm", **MUSIC)
    node = finish(client, workflow_id, node_id)
    assert node["status"] == "ready", node["error"]
    assert node["output_asset_id"]
