"""Run admission and restart at the durable boundaries of whole-run cancellation."""

from datetime import datetime, timezone
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import update

from app.main import create_app
from app.persistence.errors import V2PersistenceError
from app.persistence.models import AgentCanvasExecutionRow, AgentCanvasNodeRow
from app.services.agent_canvas_execution_result_commit import (
    AgentCanvasExecutionResultCommitService,
)
from test_codex_tasks_helpers import canvas as canvas
from test_codex_tasks_results import _picture, _versions


@pytest.mark.parametrize("step", ["request_cancel", "update_member", "set_execution_status"])
def test_interrupted_run_cancel_frees_nodes_and_allows_rerun(canvas, monkeypatch, step):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    node, sibling = canvas.add("image"), canvas.add("text")
    execution = canvas.run(node, sibling)["execution_id"]
    claim = canvas.claim(next(task for task in canvas.tasks() if task["node_id"] == node))
    runtime = canvas.runtime
    repo = runtime.runtime_repository
    persist = getattr(repo, step)
    stopped = []

    def stop_after_write(*args, **kwargs):
        persist(*args, **kwargs)
        stopped.append(step)
        raise RuntimeError("cancel interrupted")

    def cancel_before_commit(service, command):
        runtime.scheduler.cancel(execution, reason="user_cancelled")

    with monkeypatch.context() as patch:
        patch.setattr(repo, step, stop_after_write)
        patch.setattr(AgentCanvasExecutionResultCommitService, "commit", cancel_before_commit)
        response = canvas.submit(claim, _picture(canvas))
    assert stopped == [step]
    assert response.status_code == 409 and response.json()["detail"]["code"] == "codex_task_closed"
    if step == "update_member":
        assert runtime.workflows.get_node(canvas.workflow_id, node).status == "draft"
    with TestClient(create_app(canvas.settings)) as restarted:
        for _ in range(2):
            runtime.scheduler.resume(execution)
        assert restarted.get(canvas.path(claim["task"])).json()["status"] == "cancelled"
    assert repo.get_execution(execution).status == "cancelled"
    assert all(member.state == "cancelled" for member in repo.list_members(execution))
    events = runtime.event_repository.list_after(canvas.workflow_id)
    assert [e.node_id for e in events if e.event_type == "node_cancelled"] == [node, sibling]
    assert not _versions(canvas)
    assert canvas.run(node, sibling)["execution_id"] != execution
    assert {task["node_id"] for task in canvas.tasks()} == {node, sibling}


@pytest.mark.parametrize("terminal", [False, True])
def test_startup_repairs_old_cancelled_working_node_once(canvas, terminal):
    node = canvas.add("image")
    execution = canvas.run(node)["execution_id"]
    canvas.client.post(f"{canvas.url}/runs/{execution}/cancel", json={}).raise_for_status()
    # Older builds committed the member first, and could even close the run before repair.
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == node)
            .values(status="working")
        )
        if not terminal:
            conn.execute(
                update(AgentCanvasExecutionRow)
                .where(AgentCanvasExecutionRow.execution_id == execution)
                .values(status="waiting")
            )
    with TestClient(create_app(canvas.settings)) as restarted:
        assert restarted.get(f"{canvas.url}/nodes/{node}").json()["status"] == "draft"
    assert canvas.run(node)["execution_id"] != execution
    (task,) = canvas.tasks()
    with TestClient(create_app(canvas.settings)) as restarted:
        assert restarted.get(f"{canvas.url}/nodes/{node}").json()["status"] == "working"
        assert restarted.get(canvas.path(task)).json() == task


@pytest.mark.parametrize("selection", ["redo", "new", "both"])
def test_cancel_in_progress_refuses_admission_and_preserves_retry_key(
    canvas, monkeypatch, selection
):
    first, second, third = (canvas.add("text") for _ in range(3))
    execution = canvas.run(first, second)["execution_id"]
    claim = canvas.claim(next(task for task in canvas.tasks() if task["node_id"] == first))
    canvas.submit(claim, text="First result").raise_for_status()
    nodes = {"redo": [first], "new": [third], "both": [first, third]}[selection]
    headers = {
        "Idempotency-Key": uuid4().hex,
        "If-Match": canvas.client.get(canvas.url).headers["etag"],
    }
    body = {"scope": "selected_nodes", "node_ids": nodes, "source_action": "run"}

    def request():
        return canvas.client.post(f"{canvas.url}/runs", headers=headers, json=body)

    repo = canvas.runtime.runtime_repository
    finish = repo.set_execution_status
    responses = []

    def join_before_finish(*args, **kwargs):
        responses.append(request())
        return finish(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(repo, "set_execution_status", join_before_finish)
        canvas.runtime.scheduler.cancel(execution, reason="user_cancelled")
    (response,) = responses
    assert response.status_code == 409, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "execution_cancelling" and detail["details"]["retryable"]
    assert {m.node_id: m.state for m in repo.list_members(execution)} == {
        first: "succeeded",
        second: "cancelled",
    }
    retried = request()
    assert retried.status_code == 202 and retried.json()["execution_id"] != execution
    assert {task["node_id"] for task in canvas.tasks()} == set(nodes)
    assert request().json()["execution_id"] == retried.json()["execution_id"]


@pytest.mark.parametrize("entry", ["legacy", "followup"])
def test_cancelling_run_cannot_take_legacy_or_followup_members(canvas, monkeypatch, entry):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    node, added = canvas.add("text"), canvas.add("text")
    execution = canvas.run(node)["execution_id"]
    repo = canvas.runtime.runtime_repository
    now = datetime.now(timezone.utc)
    repo.request_cancel(execution, now=now)
    if entry == "legacy":
        with pytest.raises(V2PersistenceError) as rejected:
            repo.create_execution(
                workflow_id=canvas.workflow_id,
                scope="selected_nodes",
                node_ids=(added,),
                idempotency_key=uuid4().hex,
                request_fingerprint="legacy",
                now=now,
            )
        assert rejected.value.code == "execution_cancelling"
    else:
        assert not repo.add_members(execution, (added,), now=now)
    canvas.runtime.scheduler.resume(execution)
    assert not repo.add_members(execution, (added,), now=now)
    assert [m.node_id for m in repo.list_members(execution)] == [node]
