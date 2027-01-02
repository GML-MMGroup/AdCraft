"""Replay each interruption from the same queued draft in a fresh runtime."""

import shutil
import sqlite3
from contextlib import closing
from dataclasses import replace
from unittest.mock import patch

import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import get_settings
from app.services.pi_agent_runtime_client import PiAgentRuntimeError
from test_agent_canvas_guided_interaction_recovery import (
    GuidedGateway,
    guided_api as guided_api,
    start_world,
)
from test_agent_canvas_interrupted_journey import answer
from test_codex_boundary_editing import _mutate, _run
from test_guided_draft_recovery import message

ROLES = (
    "world_setting",
    "product",
    "prop",
    "character",
    "scene",
    "storyboard_sequence",
    "storyboard_video",
    "bgm",
)
FAILURES = {
    "transport": "agent_provider_transport_failed",
    "contract": "role_brief_contract_invalid",
    "cancel": "agent_run_cancelled",
}


@pytest.fixture(scope="module")
def checkpoints(guided_api, tmp_path_factory):
    client, runtime, base, wf = start_world(guided_api, "matrix")
    path = tmp_path_factory.mktemp("checkpoints")
    saved = {}
    choices = {}
    for _ in range(60):
        for node in runtime.workflows.get_workflow(wf).nodes:
            role = node.creative_role
            if role not in ROLES or role in saved or node.prompt_preparation.status != "queued":
                continue
            if role == "scene" and node.structured_content.get("scene_asset_kind") != "main":
                continue
            snapshot = path / f"{role}.sqlite3"
            with closing(runtime.database.engine.raw_connection()) as source:
                with closing(sqlite3.connect(snapshot)) as target:
                    source.driver_connection.backup(target)
            saved[role] = snapshot, node.node_id
        session = runtime.conversation_repository.get_guidance_session(wf)
        if session.journey.stage == "editing":
            break
        if session.interaction:
            response = answer(client, base, session.interaction.model_dump(mode="json"), choices)
            assert response.status_code == 202, response.text
        else:
            runtime.prompt_preparation_worker.run_once()
            runtime.continuation_worker.run_once()
    assert set(saved) == set(ROLES)
    return client, base, wf, saved


@pytest.fixture
def stage(checkpoints, role, tmp_path, monkeypatch):
    client, base, wf, saved = checkpoints
    snapshot, node_id = saved[role]
    (tmp_path / "v2").mkdir()
    shutil.copyfile(snapshot, tmp_path / "v2" / "adcraft.sqlite3")
    overrides = client.app.dependency_overrides
    settings = replace(overrides[get_settings](), media_data_dir=tmp_path)
    runtime = create_agent_canvas_runtime(
        settings, bootstrap_model_policy=False, video_agent_gateway_override=GuidedGateway()
    )
    monkeypatch.setitem(overrides, get_agent_canvas_runtime, lambda: runtime)
    monkeypatch.setitem(overrides, get_settings, lambda: settings)
    try:
        yield (client, runtime, base, wf), node_id
    finally:
        runtime.database.dispose()


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize(
    "case", [*FAILURES, "delete", "edit", "unrelated", "failure", "stop", "restart"]
)
def test_guided_stage_recovery(stage, case):
    api, node_id = stage
    client, runtime, base, wf = api
    path = f"/nodes/{node_id}"
    owner = runtime.continuation_outbox.get_active_for_workflow(wf)

    def node():
        return runtime.workflows.get_node(wf, node_id)

    def rewrite():
        _mutate(client, base, path, {"generation_prompt": "Quiet cafe in the morning."}, "patch")

    def run(key):
        current = node()
        retry = current.status == "failed"
        request = {
            **_run(node_id),
            "require_executor": "provider",
            "expected_node_revisions": {node_id: current.revision},
            "retry_failed": retry,
            "source_action": "retry_failed" if retry else "node_run",
        }
        return _mutate(client, base, "/runs", request, key=key)

    assert node().prompt_preparation.status == "queued"
    if case in FAILURES:
        code = FAILURES[case]
        with patch.object(
            GuidedGateway,
            "author_role_brief",
            side_effect=PiAgentRuntimeError(code, "Scripted failure", retryable=False),
        ):
            runtime.prompt_preparation_worker.run_once()
        assert node().prompt_preparation.error.code == code
        runtime.continuation_worker.run_once()
        items = client.get(f"{base}/chat/timeline").json()["items"]
        hint = next(i["content"] for i in items if code in i["content"])
        if case == "contract":
            assert "edit" in hint.lower()
            rewrite()
            run("rewritten")
            assert node().status == "ready", node().error
        else:
            assert "Reply 'continue'" in hint
            message(api, "continue", "recover")
    elif case == "delete":
        _mutate(client, base, path, None, "delete")
        runtime.prompt_preparation_worker.run_once()
        runtime.continuation_worker.run_once()
        _mutate(client, base, path + "/restore", {}, key="undo")
    elif case == "edit":
        runtime.prompt_preparation_worker.run_once()
        rewrite()
    elif case == "unrelated":
        message(api, "What is happening?", "unrelated")
    elif case in {"failure", "stop"}:
        runtime.prompt_preparation_worker.run_once()
        runtime.continuation_worker.run_once()
        if case == "failure":
            with patch.object(
                runtime.scheduler._dispatcher, "execute", side_effect=ConnectionError()
            ):
                run("first")
            assert node().status == "failed"
        else:
            with patch.object(runtime.scheduler, "resume"):
                execution = run("first")
            _mutate(client, base, f"/runs/{execution['execution_id']}/cancel", {}, key="cancel")
            assert node().latest_attempt.status == "cancelled"
        run("retry")
        assert node().status == "ready", node().error
    else:
        assert case == "restart"

    # Narrative direction and planning can continue through several document
    # deliveries without user input. Check the original owner, not their count.
    for _ in range(8):
        runtime.prompt_preparation_worker.run_once()
        runtime.continuation_worker.run_once()
        if runtime.continuation_outbox.get(owner.continuation_id).status in {"completed", "failed"}:
            break
    assert node().prompt_preparation.status == "ready", node().prompt_preparation.error
    delivery = runtime.continuation_outbox.get(owner.continuation_id)
    assert delivery.status == "completed", delivery.last_error_code
