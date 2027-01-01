"""Codex attempts across authoring deletion, restoration and run reconciliation."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select

from app.main import create_app
from app.persistence.models import AgentCanvasNodeTextVersionRow
from app.services.agent_canvas_execution_state import AgentCanvasExecutionStateMachine
from test_codex_tasks_helpers import SESSION, canvas as canvas


@pytest.mark.parametrize("recovery", ["twice", "immediate", "restart"])
def test_delete_closes_claim_and_restore_creates_another_attempt(canvas, recovery):
    node = canvas.add("text")
    sibling = canvas.add("text")
    execution = canvas.run(node, sibling)["execution_id"]
    task = next(task for task in canvas.tasks() if task["node_id"] == node)
    claim = canvas.claim(task)
    path = f"{canvas.url}/nodes/{node}"
    if recovery == "immediate":
        removed = canvas.client.delete(
            path, headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]}
        )
        assert removed.status_code == 200, removed.text
    else:
        # Simulate interruption just after the authoring transaction commits.
        workflows = canvas.runtime.workflows
        workflows.delete_node(
            canvas.workflow_id,
            node,
            expected_revision=workflows.get_workflow(canvas.workflow_id).revision,
        )
    progress = canvas.client.post(
        f"{canvas.path(task)}/progress", json={"claim_id": claim["claim_id"], "stage": "checking"}
    )
    for response in (progress, canvas.submit(claim, text="Late")):
        assert response.status_code == 409, response.text
        detail = response.json()["detail"]
        assert detail["code"] == "codex_task_closed" and detail["details"]["status"] == "cancelled"
    assert not canvas.tasks()
    if recovery == "twice":
        for _ in range(2):
            canvas.runtime.scheduler.resume(execution)
    elif recovery == "restart":
        with TestClient(create_app(canvas.settings)) as restarted:
            assert restarted.get(canvas.path(task)).json()["status"] == "cancelled"
    restored = canvas.client.post(
        f"{path}/restore",
        headers={
            "If-Match": canvas.client.get(canvas.url).headers["etag"],
            "Idempotency-Key": uuid4().hex,
        },
        json={},
    )
    assert restored.status_code == 200, restored.text
    canvas.run(node)
    (replacement,) = canvas.tasks()
    assert replacement["attempt_no"] == 2 and replacement["task_id"] != task["task_id"]
    assert canvas.runtime.runtime_repository.get_execution(execution).status == "cancelled"
    assert all(
        member.state == "cancelled"
        for member in canvas.runtime.runtime_repository.list_members(execution)
    )
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, sibling).status == "draft"
    assert (
        canvas.submit(canvas.claim(replacement), text="New").json()["task"]["status"] == "succeeded"
    )


def test_bin_preserves_claim_and_permanent_deletion_requires_idle_project(canvas):
    node = canvas.add("text")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    path = f"/api/v2/projects/{claim['task']['project_id']}"
    removed = canvas.client.delete(
        path, headers={"If-Match": canvas.client.get(path).headers["etag"]}
    )
    assert removed.status_code == 204, removed.text
    trashed = {"If-Match": removed.headers["etag"]}
    busy = canvas.client.delete(f"{path}/permanent", headers=trashed)
    assert busy.status_code == 409 and busy.json()["detail"]["code"] == "project_deletion_busy"
    restored = canvas.client.post(f"{path}/restore", headers=trashed)
    assert restored.status_code == 200, restored.text
    assert canvas.tasks() == [claim["task"]]
    assert canvas.submit(claim, text="Restored").json()["task"]["status"] == "succeeded"
    removed = canvas.client.delete(path, headers={"If-Match": restored.headers["etag"]})
    assert removed.status_code == 204, removed.text
    gone = canvas.client.delete(f"{path}/permanent", headers={"If-Match": removed.headers["etag"]})
    assert gone.status_code == 204, gone.text
    assert canvas.client.get(canvas.path(claim["task"])).status_code == 404
    assert canvas.submit(claim, text="Late").status_code == 404


@pytest.mark.parametrize("order", ["redo_first", "publish_first", "reconcile_first"])
def test_failure_reconciliation_cannot_strand_a_redo(canvas, monkeypatch, order):
    source = canvas.add("text")
    child = canvas.add("text", inputs=(source,))
    execution = canvas.run(source, child)["execution_id"]
    claim = canvas.claim(canvas.tasks()[0])
    read_old_members = Event()
    proceed = Event()
    derive = AgentCanvasExecutionStateMachine.derive_execution

    def pause_on_failure(machine, members):
        status = derive(machine, members)
        if status == "failed" and not read_old_members.is_set():
            read_old_members.set()
            assert proceed.wait(30)
        return status

    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    monkeypatch.setattr(AgentCanvasExecutionStateMachine, "derive_execution", pause_on_failure)
    with ThreadPoolExecutor(max_workers=1) as worker:
        failure = worker.submit(
            canvas.client.post,
            f"{canvas.path(claim['task'])}/fail",
            json={
                "session_id": SESSION,
                "claim_id": claim["claim_id"],
                "outcome": "failed",
                "problem": "tool_error",
                "message": "No result",
            },
        )
        try:
            assert read_old_members.wait(30)
            if order == "reconcile_first":
                proceed.set()
                failure.result().raise_for_status()
            current = canvas.run(source)["execution_id"]
            assert (current != execution) == (order == "reconcile_first")
            redo = canvas.claim(canvas.tasks()[0])
            if order == "publish_first":
                result = canvas.submit(redo, text="Saved")
        finally:
            proceed.set()
        failure.result().raise_for_status()
    if order != "publish_first":
        result = canvas.submit(redo, text="Saved")
    assert result.status_code == 200, result.text
    assert result.json()["task"]["status"] == "succeeded"
    with TestClient(create_app(canvas.settings)) as restarted:
        published = restarted.get(canvas.path(redo["task"])).json()
        assert published["status"] == "succeeded"
    with canvas.runtime.database.engine.connect() as conn:
        versions = conn.scalars(
            select(AgentCanvasNodeTextVersionRow.text_version_id).where(
                AgentCanvasNodeTextVersionRow.node_id == source
            )
        ).all()
    assert versions == [published["result"]["text_version_id"]]
    expected = "completed" if order == "reconcile_first" else "partial_completed"
    assert canvas.runtime.runtime_repository.get_execution(current).status == expected
