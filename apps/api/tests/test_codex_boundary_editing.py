"""Canvas authoring, model availability and replay of old settings, entirely offline."""

from dataclasses import replace
from datetime import datetime, timezone

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.core.config import Settings
from app.main import create_app
from app.persistence.models import AgentCanvasPromptPreparationOutboxRow as Outbox
from app.schemas.agent_canvas_prompt_preparation import NodePromptPreparationV1
from codex_boundary_support import block_sockets, outside_calls, set_executor
from test_canvas_source_model_defaults import upload


@pytest.fixture
def settings(tmp_path, monkeypatch):
    block_sockets(monkeypatch)
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    return Settings(
        media_data_dir=tmp_path / "data",
        agent_runtime_mode="real",
        media_mode="real",
        image_generation_model="",
        video_generation_model="",
        bgm_model="",
        llm_team_model="",
        llm_front_desk_model="",
        v2_provider_task_poll_interval_seconds=60,
    )


def _project(client):
    response = client.post(
        "/api/v2/projects", json={"name": "Authoring"}, headers={"Idempotency-Key": "create"}
    )
    assert response.status_code == 201, response.text
    return response.json()["workflow_id"]


def _draft(kind, **changes):
    return {
        "title": kind,
        "node_type": kind,
        "creative_role": kind if kind in {"script", "editing"} else f"general_{kind}",
        "position": {"x": 0, "y": 100},
        "generation_prompt": "Create a draft",
        **changes,
    }


def _mutate(client, path, route, payload, method="post", *, error=None, key="edit"):
    response = client.request(
        method,
        path + route,
        json=payload,
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": key},
    )
    if error:
        assert response.status_code == 409, response.text
        assert response.json()["detail"]["code"] == error
    else:
        assert response.is_success, response.text
    return response.json()


def _run(node_id):
    return {"scope": "selected_nodes", "node_ids": [node_id], "source_action": "node_run"}


def test_author_and_connect_without_models_then_run_as_provider(settings):
    with TestClient(create_app(settings)) as client:
        assert client.get("/api/v1/model-defaults").json()["defaults"] == {}
        workflow = _project(client)
        path = f"/api/v2/workflows/{workflow}"
        set_executor(client, workflow)
        ids = {}
        for kind in ("image", "video", "audio", "script", "text", "editing"):
            node = _mutate(client, path, "/nodes", _draft(kind))["node"]
            assert node["model_ref"] is None
            ids[kind] = node["node_id"]
        binding = {
            "source": {"kind": "node_output", "source_node_id": ids["image"]},
            "target_node_id": ids["video"],
            "input_role": "image_reference",
        }
        _mutate(client, path, "/bindings", binding)
        connected = _mutate(
            client,
            path,
            "/connected-nodes",
            {
                "anchor_node_id": ids["image"],
                "direction": "downstream",
                "node": _draft("video"),
                "binding": {"input_role": "image_reference"},
            },
        )
        assert connected["binding"]["target_node_id"] == connected["node"]["node_id"]
        video = f"/nodes/{ids['video']}"
        preference = {"model_selection_mode": "explicit", "model_ref": "later:video"}
        _mutate(client, path, video, preference, "patch")
        edited = _mutate(client, path, video, {"generation_prompt": "New scene"}, "patch")
        assert edited["node"]["model_ref"] == "later:video"

        set_executor(client, workflow, "provider")
        _mutate(client, path, "/runs", _run(ids["image"]), error="model_default_not_configured")
        _mutate(client, path, "/runs", _run(ids["video"]), error="model_not_found", key="video")
        route = f"/nodes/{ids['audio']}"
        _mutate(
            client, path, route, {"title": "Voice"}, "patch", error="model_default_not_configured"
        )
        assert client.put(path + route + "/executor", json={"executor": "codex"}).is_success
        _mutate(client, path, route, {"title": "Voice"}, "patch")
        assert outside_calls(client, workflow)["calls"] == []


def test_node_override_controls_reference_limit_and_model_validation(settings):
    with TestClient(create_app(replace(settings, media_mode="mock"))) as client:
        workflow = _project(client)
        path = f"/api/v2/workflows/{workflow}"
        draft = _draft(
            "image", model_selection_mode="explicit", model_ref="fake:deterministic-image"
        )
        target = _mutate(client, path, "/nodes", draft)["node"]["node_id"]
        payload = {
            "anchor_node_id": target,
            "direction": "upstream",
            "node": _draft("image"),
            "binding": {"input_role": "image_reference"},
        }
        for index in range(8):
            _mutate(client, path, "/connected-nodes", payload, key=f"input-{index}")
        source = _mutate(client, path, "/nodes", _draft("image"))["node"]["node_id"]
        binding = {
            "source": {"kind": "node_output", "source_node_id": source},
            "target_node_id": target,
            "input_role": "image_reference",
        }
        _mutate(client, path, "/bindings", binding, error="binding_model_incompatible")
        route = f"/nodes/{target}"
        assert client.put(path + route + "/executor", json={"executor": "codex"}).is_success
        _mutate(client, path, "/bindings", binding)
        _mutate(client, path, "/connected-nodes", payload, key="extra")
        _mutate(client, path, route, {"model_ref": "fake:deterministic-video"}, "patch")
        assert client.put(
            path + route + "/executor",
            json={"executor": "inherit", "confirm_provider_billing": True},
        ).is_success
        _mutate(client, path, "/runs", _run(target), error="model_capability_mismatch")
        assert outside_calls(client, workflow)["calls"] == []


def test_authoring_supersedes_queued_prompt_after_switch(settings):
    with TestClient(create_app(settings)) as client:
        workflow = _project(client)
        path = f"/api/v2/workflows/{workflow}"
        set_executor(client, workflow)
        node = _mutate(client, path, "/nodes", _draft("image", generation_prompt=None))["node"]
        route = f"/nodes/{node['node_id']}"
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            current = runtime.workflows.get_node(workflow, node["node_id"])
            queued = NodePromptPreparationV1(
                status="queued", attempt_no=0, updated_at=datetime.now(timezone.utc)
            )
            runtime.workflows.update_node(
                current.model_copy(update={"prompt_preparation": queued, "revision": 2}),
                expected_revision=runtime.workflows.get_workflow(workflow).revision,
            )
            changes = {"generation_prompt": "Manually supplied prompt"}
            set_executor(client, workflow, "provider")
            _mutate(client, path, route, changes, "patch", error="prompt_preparation_in_progress")
            set_executor(client, workflow)
            result = _mutate(client, path, route, changes, "patch")["node"]
            assert result["prompt_preparation"]["status"] == "ready"
            assert result["generation_prompt"] == changes["generation_prompt"]
            with runtime.database.engine.connect() as connection:
                statuses = connection.scalars(
                    select(Outbox.status).where(Outbox.node_id == current.node_id)
                )
                assert list(statuses) == ["superseded"]
            assert outside_calls(client, workflow)["calls"] == []
        finally:
            runtime.database.dispose()


def test_fake_models_cannot_be_selected_after_real_mode_restart(settings):
    fake = "fake:deterministic-image"
    draft = _draft("image", model_selection_mode="explicit", model_ref=fake)
    with TestClient(create_app(replace(settings, media_mode="mock"))) as client:
        workflow = _project(client)
        path = f"/api/v2/workflows/{workflow}"
        node = _mutate(client, path, "/nodes", draft)["node"]
        assert node["model_summary"]["availability"] == "available"

    with TestClient(create_app(settings), client=("127.0.0.1", 12345)) as client:
        models = client.get("/api/v1/models?provider=fake").json()["items"]
        assert models == []
        all_models = client.get("/api/v1/models?provider=fake&include_unavailable=true").json()[
            "items"
        ]
        assert {model["capability"] for model in all_models} == {"text", "image", "video", "audio"}
        assert all(
            model["availability"] == "unavailable" and model["unavailable_reason"]
            for model in all_models
        )
        caps = client.get("/api/v2/provider-models/capabilities?include_unavailable=true").json()[
            "items"
        ]
        fake_caps = [cap for cap in caps if cap["provider"] == "fake"]
        assert len(fake_caps) == 3
        assert all(not cap["available"] and cap["unavailable_reason"] for cap in fake_caps)
        response = client.patch("/api/v1/model-defaults", json={"defaults": {"image": fake}})
        assert (
            response.status_code == 409 and response.json()["detail"]["code"] == "model_unavailable"
        )
        route = f"/nodes/{node['node_id']}"
        readable = client.get(path + route).json()
        assert readable["model_ref"] == fake
        assert readable["model_summary"]["availability"] == "unavailable"
        video = upload(client, path, "video")
        response = client.post(
            f"{path}/assets/remake-plan",
            json={"asset_id": video["asset_id"], "version_id": video["version_id"]},
        )
        assert response.status_code == 409
        assert response.json()["detail"]["details"]["unavailable_reason"] == "mock_mode_required"
        _mutate(client, path, "/nodes", draft, error="model_unavailable")
        _mutate(client, path, "/runs", _run(node["node_id"]), error="model_unavailable")
        set_executor(client, workflow)
        _mutate(client, path, "/nodes", draft, error="model_unavailable")
        _mutate(client, path, route, {"generation_prompt": "Edit old node"}, "patch")
        assert outside_calls(client, workflow)["calls"] == []
