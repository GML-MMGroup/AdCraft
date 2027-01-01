"""A replacement, its run and its review receipt must survive or disappear together."""

from datetime import datetime, timezone

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import event

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.main import create_app
from codex_boundary_support import outside_calls, set_executor
from test_codex_boundary import create_node, new_project, recorder as recorder, settings as settings
from test_codex_boundary_confirmation import _open_review

pytestmark = [pytest.mark.integration, pytest.mark.slow]


@pytest.fixture
def review_case(settings, recorder, monkeypatch):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
        try:
            monkeypatch.setattr(runtime.continuation_worker, "run_once", lambda: None)
            other = create_node(client, wf, "text")
            review = _open_review(runtime, wf, grid=True, editable=True)
            path = f"/api/v2/workflows/{wf}/nodes/{review.content.node_id}/executor"
            client.put(path, json={"executor": "provider"}).raise_for_status()
            yield client, runtime, review, other
            assert not recorder and not outside_calls(client, wf)["calls"]
        finally:
            runtime.database.dispose()


def submit(client, review, action):
    return client.post(
        review.submit_path,
        headers={"Idempotency-Key": action},
        json={
            "submission_kind": "media_review",
            "action": action,
            "expected_session_revision": review.expected_session_revision,
            "expected_interaction_revision": review.revision,
            **({"instruction": "Make the bottle green"} if action == "replace" else {}),
        },
    )


def state(runtime, review):
    wf = review.workflow_id
    return (
        runtime.workflows.get_workflow(wf),
        runtime.working_documents.list_documents(wf),
        runtime.guided_interactions.get_interaction(wf, review.interaction_id),
        runtime.conversation_repository.get_guidance_session(wf),
        runtime.runtime_repository.list_executions(),
        [e for e in runtime.event_repository.list_after(wf) if "settings" not in e.event_type],
    )


def assert_once(client, runtime, review, action):
    response = submit(client, review, action)
    assert response.status_code == 202, response.text
    result = response.json()
    (execution,) = result["automatic_run_command_ids"]
    (member,) = runtime.runtime_repository.list_members(execution)
    node = runtime.workflows.get_node(review.workflow_id, review.content.node_id)
    assert node.revision == 2
    assert node.generation_prompt.startswith("Original direction")
    assert node.generation_prompt.count("Revision direction:") == 1
    assert member.prompt_metadata["frozen_node"]["generation_prompt"] == node.generation_prompt
    (plan,) = runtime.working_documents.list_documents(review.workflow_id).items
    (record,) = plan.content.planned_nodes
    assert record.node_revision == 2 and record.materialization_id == result["receipt_id"]
    after = state(runtime, review)
    assert submit(client, review, action).json() == {**result, "replayed": True}
    assert state(runtime, review) == after


@pytest.mark.parametrize("action", ["retry", "replace"])
@pytest.mark.parametrize("cause", ["cancel", "billing", "accept_after_switch"])
def test_refused_review_preserves_original_and_key(review_case, monkeypatch, cause, action):
    client, runtime, review, other = review_case
    wf = review.workflow_id
    repo = runtime.runtime_repository
    if cause == "cancel":
        now = datetime.now(timezone.utc)
        execution = repo.create_execution(
            workflow_id=wf,
            scope="selected_nodes",
            node_ids=(other,),
            idempotency_key="first",
            request_fingerprint="first",
            now=now,
        ).execution_id
        repo.request_cancel(execution, now=now)
    before = state(runtime, review)
    for _ in range(2):
        with monkeypatch.context() as patch:
            if cause != "cancel":
                start = runtime.run_service.start_or_extend

                def switch_then_run(*args, **kwargs):
                    set_executor(client, wf)
                    return start(*args, **kwargs)

                patch.setattr(runtime.run_service, "start_or_extend", switch_then_run)
            refusal = submit(client, review, action)
        expected = (
            "execution_cancelling"
            if cause == "cancel"
            else "provider_billing_confirmation_required"
        )
        assert refusal.json()["detail"]["code"] == expected, refusal.text
        assert state(runtime, review) == before
        assert refusal.status_code == 409
        if cause != "cancel":
            set_executor(client, wf, "provider")
    if cause == "accept_after_switch":
        monkeypatch.setattr(runtime.guided_media_resume_worker, "run_one", lambda *a: None)
        accepted = submit(client, review, "accept")
        assert accepted.status_code == 202, accepted.text
        return
    if cause == "cancel":
        runtime.scheduler.resume(execution)
    assert_once(client, runtime, review, action)


@pytest.mark.parametrize(
    "statement",
    [
        "UPDATE agent_canvas_nodes SET",
        "INSERT INTO agent_canvas_execution_admissions",
        "UPDATE agent_working_documents",
        "INSERT INTO agent_canvas_guided_interaction_submissions",
    ],
)
def test_interrupted_review_rolls_back_all_writes(review_case, statement):
    client, runtime, review, _ = review_case
    before = state(runtime, review)

    def interrupt(conn, cursor, sql, *args):
        if sql.startswith(statement):
            raise RuntimeError("interrupted review")

    event.listen(runtime.database.engine, "after_cursor_execute", interrupt)
    try:
        with pytest.raises(RuntimeError, match="interrupted review"):
            submit(client, review, "replace")
    finally:
        event.remove(runtime.database.engine, "after_cursor_execute", interrupt)
    assert state(runtime, review) == before
    assert_once(client, runtime, review, "replace")
