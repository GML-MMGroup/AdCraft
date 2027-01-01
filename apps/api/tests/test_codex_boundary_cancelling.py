"""Cancellation takes precedence over every mutable eligibility decision."""

from datetime import datetime, timezone
from uuid import uuid4

from test_codex_tasks_helpers import canvas as canvas


def test_cancelling_before_any_member_stops(canvas, monkeypatch):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    working, other = canvas.add("text"), canvas.add("image")
    execution = canvas.run(working)["execution_id"]
    repo = canvas.runtime.runtime_repository
    repo.request_cancel(execution, now=datetime.now(timezone.utc))
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, working).status == "working"
    before = canvas.runtime.event_repository.list_after(canvas.workflow_id)
    for nodes in ([working], [other], [working, other], [other, working], ["missing"], []):
        headers = {
            "Idempotency-Key": uuid4().hex,
            "If-Match": canvas.client.get(canvas.url).headers["etag"],
        }
        body = {
            "scope": "selected_nodes" if nodes else "all_drafts",
            "node_ids": nodes,
            "source_action": "run",
        }
        for _ in range(2):
            response = canvas.client.post(f"{canvas.url}/runs", headers=headers, json=body)
            assert response.status_code == 409, response.text
            detail = response.json()["detail"]
            assert detail["code"] == "execution_cancelling", detail
            assert detail["details"] == {"execution_id": execution, "retryable": True}
    assert canvas.runtime.event_repository.list_after(canvas.workflow_id) == before
    canvas.runtime.scheduler.resume(execution)
    retried = canvas.client.post(f"{canvas.url}/runs", headers=headers, json=body)
    assert retried.status_code == 202, retried.text
    assert retried.json()["execution_id"] != execution
    assert {task["node_id"] for task in canvas.tasks()} == {working, other}
