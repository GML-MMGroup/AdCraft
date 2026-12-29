"""Check the versions actually delivered on a second run of an existing graph."""

from datetime import datetime, timezone
from unittest.mock import Mock, patch

import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.services.agent_canvas_execution_state import AgentCanvasExecutionStateMachine
from test_agent_canvas_guided_product_probe_api import create_product_api, png_bytes


@pytest.fixture
def image_graph(tmp_path, monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    settings = Settings(media_data_dir=tmp_path, media_mode="mock", agent_runtime_mode="fake")
    client = create_product_api(settings)
    media = Mock(return_value=png_bytes(60, 40, 20))
    runtime = create_agent_canvas_runtime(
        settings, bootstrap_model_policy=False, fake_media_bytes_override=media
    )
    client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
    try:
        project = client.post(
            "/api/v2/projects", json={"name": "Images"}, headers={"Idempotency-Key": "project"}
        )
        workflow_id = project.json()["workflow_id"]
        path = f"/api/v2/workflows/{workflow_id}"

        def mutate(url, body, key, method="POST"):
            result = client.request(
                method,
                path + url,
                json=body,
                headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": key},
            )
            assert result.is_success, result.text
            return result.json()

        ids = []
        for name in "ABC":
            node = mutate(
                "/nodes",
                {
                    "title": name,
                    "node_type": "image",
                    "creative_role": "general_image",
                    "generation_prompt": f"Draw {name}",
                    "position": {"x": len(ids) * 400, "y": 0},
                },
                name,
            )["node"]
            if ids:
                mutate(
                    "/bindings",
                    {
                        "target_node_id": node["node_id"],
                        "input_role": "image_reference",
                        "source": {"kind": "node_output", "source_node_id": ids[-1]},
                    },
                    "bind" + name,
                )
            ids.append(node["node_id"])

        def run(key, node_ids=ids, *, retry=False, joined=None):
            result = mutate(
                "/runs",
                {
                    "node_ids": node_ids,
                    "scope": "selected_nodes",
                    "retry_failed": retry,
                    "source_action": "retry_failed" if retry else "node_run",
                },
                key,
            )
            if joined is None:
                assert set(result["accepted_node_ids"]) == set(node_ids), result
            else:
                assert result["joined_node_ids"] == joined, result
            members = runtime.runtime_repository.list_members(result["execution_id"])
            return {m.node_id: m for m in members}

        yield runtime, workflow_id, ids, media, mutate, run
    finally:
        client.close()
        runtime.database.dispose()


def test_rerun_follows_successful_upstream_outputs_but_preserves_pins(image_graph):
    runtime, workflow_id, (a, b, c), media, mutate, run = image_graph
    assert all(m.state == "succeeded" for m in run("first").values())
    original = runtime.workflows.get_node(workflow_id, a)
    mutate(
        "/bindings",
        {
            "target_node_id": c,
            "input_role": "image_reference",
            "order": 1,
            "source": {
                "kind": "image_asset",
                "source_asset_id": original.output_asset_id,
                "source_asset_version_id": original.output_asset_version_id,
            },
        },
        "pin",
    )
    mutate(f"/nodes/{a}", {"generation_prompt": "Draw a cloud"}, "edit", "PATCH")
    members = run("second", retry=True)
    assert all(m.state == "succeeded" for m in members.values()), members
    new_a = runtime.workflows.get_node(workflow_id, a).output_asset_version_id
    new_b = runtime.workflows.get_node(workflow_id, b).output_asset_version_id
    assert new_a and new_a != original.output_asset_version_id
    assert members[b].resolved_input_manifest["delivered_asset_version_ids"] == [new_a]
    assert members[c].resolved_input_manifest["delivered_asset_version_ids"] == [
        new_b,
        original.output_asset_version_id,
    ]

    media.side_effect = [
        RuntimeError("offline failure"),
        media.return_value,
        media.return_value,
    ]
    failed = run("third")
    assert failed[a].state == "failed"
    assert failed[b].state == "succeeded"
    assert failed[b].resolved_input_manifest["delivered_asset_version_ids"] == [new_a]


@pytest.mark.parametrize("later", ["source", "overlap", "joined_pair", "legacy"])
def test_queued_reference_stays_with_its_request(image_graph, later):
    runtime, workflow_id, (a, b, c), _, _, run = image_graph
    assert all(m.state == "succeeded" for m in run("initial", [a, b]).values())
    source, target = (b, c) if later == "joined_pair" else (a, b)
    original = runtime.workflows.get_node(workflow_id, source).output_asset_version_id
    repository = runtime.runtime_repository
    if later == "legacy":
        now = datetime.now(timezone.utc)
        execution = repository.create_execution(
            workflow_id=workflow_id,
            scope="selected_nodes",
            node_ids=(target,),
            idempotency_key="legacy",
            request_fingerprint="legacy",
            now=now,
        )
        execution_id = execution.execution_id
        repository.add_members(execution_id, (source,), now=now)
    else:
        with patch.object(runtime.scheduler, "resume"):
            execution_id = run("earlier", [target])[target].execution_id
            requested = [a] if later == "source" else [a, b]
            joined = [a, b] if later == "joined_pair" else [a]
            added = run("later", requested, retry=True, joined=joined)
            assert added[source].execution_id == execution_id
    if later == "joined_pair":
        # Startup reconciles queued A and waiting B before resuming this execution.
        assert runtime.scheduler.compute_ready_wave(execution_id) == (a,)
        AgentCanvasExecutionStateMachine().reconcile(
            repository, execution_id, now=datetime.now(timezone.utc), workflows=runtime.workflows
        )
    runtime.scheduler.resume(execution_id)
    members = {m.node_id: m for m in repository.list_members(execution_id)}
    assert all(m.state == "succeeded" for m in members.values())
    assert runtime.workflows.get_node(workflow_id, source).output_asset_version_id != original
    if later == "joined_pair":
        new_a = runtime.workflows.get_node(workflow_id, a).output_asset_version_id
        assert members[b].resolved_input_manifest["delivered_asset_version_ids"] == [new_a]
    assert members[target].resolved_input_manifest["delivered_asset_version_ids"] == [original]


def test_first_media_output_keeps_the_queued_prompt_and_parameters(image_graph):
    runtime, workflow_id, (a, b, c), _, mutate, run = image_graph
    assert run("initial", [a])[a].state == "succeeded"
    mutate(
        "/bindings",
        {
            "target_node_id": c,
            "input_role": "image_reference",
            "order": 1,
            "source": {"kind": "node_output", "source_node_id": a},
        },
        "bindA",
    )
    with patch.object(runtime.scheduler, "resume"):
        queued = run("pair", [b, c])[c]
    mutate(
        f"/nodes/{c}",
        {"generation_prompt": "A later edit", "parameters": {"aspect_ratio": "9:16"}},
        "edit",
        "PATCH",
    )
    runtime.scheduler.resume(queued.execution_id)
    members = runtime.runtime_repository.list_members(queued.execution_id)
    target = next(m for m in members if m.node_id == c)
    assert target.state == "succeeded", target.error
    assert target.resolved_input_manifest["delivered_asset_version_ids"] == [
        runtime.workflows.get_node(workflow_id, node_id).output_asset_version_id
        for node_id in (b, a)
    ]
    assert target.run_intent_snapshot.generation_prompt == "Draw C"
    assert target.effective_parameters.requested == queued.run_intent_snapshot.requested_parameters
    edited = runtime.workflows.get_node(workflow_id, c)
    assert edited.generation_prompt == "A later edit"
    assert edited.parameters["aspect_ratio"] == "9:16"
