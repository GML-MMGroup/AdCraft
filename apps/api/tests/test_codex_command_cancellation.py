"""A confirmed chat command must survive the end of another run."""

from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.main import (
    _recover_agent_canvas_continuations,
    _recover_agent_canvas_provider_tasks,
    create_app,
)
from app.schemas.agent_runtime import AgentCommandPlanCreateV2
from app.services.agent_canvas_runtime import DynamicCanvasScheduler
from test_codex_boundary import (
    create_node,
    new_project,
    recorder as recorder,
    run,
    settings as settings,
)

pytestmark = [pytest.mark.integration, pytest.mark.slow]


def _plan(runtime, wf, nodes, *, edits=()):
    turn = runtime.conversation_repository.create_user_turn(
        wf,
        text="Run these nodes",
        mentioned_node_ids=nodes,
        mentioned_image_asset_ids=(),
        video_skill_run_id=None,
        idempotency_key="message",
    )
    runtime.conversation_repository.complete_turn(turn.turn_id)
    plan = AgentCommandPlanCreateV2(
        workflow_id=wf,
        conversation_id=turn.conversation_id,
        source_turn_id=turn.turn_id,
        context_snapshot_id="snapshot",
        base_workflow_revision=runtime.workflows.get_workflow(wf).revision,
        expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        risk="external_effect",
        confirmation_required=True,
        operations=edits
        + tuple(
            {
                "operation_type": "request_node_run",
                "operation_id": f"run_{i}",
                "node": {"kind": "node_id", "node_id": node},
            }
            for i, node in enumerate(nodes)
        ),
    )
    return runtime.commands.submit(plan=plan, idempotency_key="command").plan.plan_id


def _confirm(client, path, plan_id, etag):
    response = client.post(
        f"{path}/chat/command-plans/{plan_id}/actions",
        headers={"If-Match": etag, "Idempotency-Key": "confirm"},
        json={"action": "confirm"},
    )
    assert response.status_code == 202, response.text
    return response.json()


def _receipt(client, path, plan_id):
    (receipt,) = [
        entry["action_receipt"]
        for entry in client.get(f"{path}/chat/timeline").json()["items"]
        if (entry["action_receipt"] or {}).get("plan_id") == plan_id
    ]
    return receipt


def _cancel(client, runtime, wf):
    stopped = create_node(client, wf, "text")
    pin = f"/api/v2/workflows/{wf}/nodes/{stopped}/executor"
    assert client.put(pin, json={"executor": "codex"}).status_code == 200
    run(client, wf, stopped, "initial")
    runs = runtime.runtime_repository
    execution = runs.get_active_execution(wf).execution_id
    runs.request_cancel(execution, now=datetime.now(timezone.utc))
    return execution


@pytest.mark.parametrize("restart", [False, True])
def test_confirmed_batch_survives_cancellation_and_replay(settings, recorder, restart, monkeypatch):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        path = f"/api/v2/workflows/{wf}"
        nodes = tuple(create_node(client, wf, "text") for _ in range(2))
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            stopped = _cancel(client, runtime, wf)
            plan_id = _plan(runtime, wf, nodes)
            etag = client.get(path).headers["etag"]
            with monkeypatch.context() as scoped:
                if restart:
                    scoped.setattr(DynamicCanvasScheduler, "resume", lambda *args: None)
                _confirm(client, path, plan_id, etag)
            waiting = _receipt(client, path, plan_id)
            assert waiting["error_code"] == "execution_cancelling"
            assert "not started" in waiting["summary"].lower()
            assert not waiting["queued_execution_ids"]
            assert all(item["status"] != "queued" for item in waiting["operation_results"])
            assert client.get(path).headers["etag"] == etag
            assert _confirm(client, path, plan_id, etag)["replayed"]
            assert recorder == []
            if not restart:
                for _ in range(2):
                    _recover_agent_canvas_continuations(settings)
                    _recover_agent_canvas_provider_tasks(settings)
                assert recorder == ["execute_canvas_text"] * len(nodes)
        finally:
            runtime.database.dispose()
    with TestClient(create_app(settings)) as client:
        assert _confirm(client, path, plan_id, etag)["replayed"]
        _recover_agent_canvas_continuations(settings)
        _recover_agent_canvas_provider_tasks(settings)
        assert recorder == ["execute_canvas_text"] * len(nodes)
        receipt = _receipt(client, path, plan_id)
        assert receipt["status"] == "applied" and receipt["run_queue_errors"] == []
        (execution,) = receipt["queued_execution_ids"]
        assert execution != stopped
        assert {item["node_id"] for item in receipt["operation_results"]} == set(nodes)
        assert {item["execution_id"] for item in receipt["operation_results"]} == {execution}
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            runs = runtime.runtime_repository
            assert {item.execution_id for item in runs.list_executions()} == {stopped, execution}
            assert {member.node_id for member in runs.list_members(execution)} == set(nodes)
        finally:
            runtime.database.dispose()


@pytest.mark.parametrize("deferred", [False, True])
def test_refused_command_is_never_shown_as_queued(settings, recorder, deferred):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        path = f"/api/v2/workflows/{wf}"
        node = create_node(client, wf, "text", generation_prompt=None)
        assert (
            client.put(f"{path}/nodes/{node}/executor", json={"executor": "codex"}).status_code
            == 200
        )
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            if deferred:
                _cancel(client, runtime, wf)
            plan_id = _plan(runtime, wf, (node,))
            etag = client.get(path).headers["etag"]
            _confirm(client, path, plan_id, etag)
            if deferred:
                assert _receipt(client, path, plan_id)["error_code"] == "execution_cancelling"
                _recover_agent_canvas_provider_tasks(settings)
            receipt = _receipt(client, path, plan_id)
            assert receipt["run_queue_errors"] == ["node_prompt_empty"], receipt
            assert receipt["queued_execution_ids"] == []
            assert receipt["operation_results"][0]["status"] == "failed"
            assert "not started" in receipt["summary"].lower()
            assert client.get(path).headers["etag"] == etag
            _recover_agent_canvas_provider_tasks(settings)
            assert _receipt(client, path, plan_id) == receipt
            assert len(runtime.runtime_repository.list_executions()) == int(deferred)
            client.patch(
                f"{path}/nodes/{node}",
                headers={"If-Match": etag},
                json={"generation_prompt": "An explicit direction"},
            ).raise_for_status()
            run(client, wf, node, "manual")
            assert len(runtime.runtime_repository.list_executions()) == int(deferred) + 1
            assert not recorder
        finally:
            runtime.database.dispose()


def _change(client, path, node, change):
    if change == "trash":
        project = "/api/v2/projects/" + client.get(path).json()["project_id"]
        etag = client.get(project).headers["etag"]
        removed = client.delete(project, headers={"If-Match": etag})
        assert removed.status_code in (200, 204), removed.text
        return
    prompt = {"generation_prompt": "Written after the confirmation"}
    other = create_node(client, path.rpartition("/")[2], "text") if change == "input" else None
    headers = {"If-Match": client.get(path).headers["etag"]}
    if change == "prompt":
        client.patch(f"{path}/nodes/{node}", headers=headers, json=prompt).raise_for_status()
        return
    client.post(
        f"{path}/bindings",
        headers=headers,
        json={
            "source": {"kind": "node_output", "source_node_id": other},
            "target_node_id": node,
            "input_role": "text_context",
        },
    ).raise_for_status()


@pytest.mark.parametrize("change", ["prompt", "input", "trash"])
def test_waiting_command_never_starts_anything_but_what_was_confirmed(settings, recorder, change):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        path = f"/api/v2/workflows/{wf}"
        node = create_node(client, wf, "text")
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            stopped = _cancel(client, runtime, wf)
            plan_id = _plan(runtime, wf, (node,))
            _confirm(client, path, plan_id, client.get(path).headers["etag"])
            assert _receipt(client, path, plan_id)["error_code"] == "execution_cancelling"
            _change(client, path, node, change)
            for _ in range(2):
                _recover_agent_canvas_continuations(settings)
                _recover_agent_canvas_provider_tasks(settings)
            assert recorder == []
            (only,) = runtime.runtime_repository.list_executions()
            assert only.execution_id == stopped
            receipt = _receipt(client, path, plan_id)
            assert receipt["status"] == "not_applied"
            assert receipt["queued_execution_ids"] == []
            assert receipt["operation_results"][0]["status"] == "failed"
            assert "not started" in receipt["summary"].lower()
        finally:
            runtime.database.dispose()


@pytest.mark.parametrize("already_admitted", [False, True])
def test_restart_either_side_of_admission_preserves_edits_once(
    settings, recorder, monkeypatch, already_admitted
):
    class Interrupted(BaseException):
        pass

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        path = f"/api/v2/workflows/{wf}"
        node = create_node(client, wf, "text")
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            edits = (
                {
                    "operation_id": "create",
                    "operation_type": "create_draft_node",
                    "node_type": "text",
                    "creative_role": "general_text",
                    "title": "Created once",
                    "placement_hint": {"intent": "append_flow"},
                },
            )
            plan_id = _plan(runtime, wf, (node,), edits=edits)
            commands = runtime.commands
            admission = commands._run_nodes

            def interrupt(*args):
                if already_admitted:
                    admission(*args)
                raise Interrupted

            monkeypatch.setattr(commands, "_run_nodes", interrupt)
            with pytest.raises(Interrupted):
                commands.confirm(
                    plan_id=plan_id,
                    expected_revision=commands.get_plan(plan_id).base_workflow_revision,
                    idempotency_key="confirm",
                )
            pending = _receipt(client, path, plan_id)
            assert pending["operation_results"][1]["status"] != "queued"
            assert len(runtime.runtime_repository.list_executions()) == int(already_admitted)
        finally:
            runtime.database.dispose()
    with TestClient(create_app(settings)) as client:
        _recover_agent_canvas_provider_tasks(settings)
        receipt = _receipt(client, path, plan_id)
        assert receipt["status"] == "applied"
        assert len(receipt["queued_execution_ids"]) == 1
        assert receipt["created_node_ids"] == pending["created_node_ids"]
        assert len(client.get(path).json()["nodes"]) == 2
        assert recorder == ["execute_canvas_text"]
