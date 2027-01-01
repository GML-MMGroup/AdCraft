"""The HTTP response must expose ready assignments even before background work runs."""

from datetime import datetime, timezone
from time import perf_counter
from unittest.mock import patch

from fastapi import BackgroundTasks
from sqlalchemy import Engine, event

from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.services.agent_canvas_run_preflight import AgentCanvasRunPreflight
from app.services.agent_canvas_runtime import DynamicCanvasScheduler
from codex_projects_helpers import apply_plan
from test_codex_acceptance import item
from test_codex_tasks_helpers import canvas as canvas


def test_forty_independent_assignments_are_open_before_the_run_response(canvas, monkeypatch):
    nodes = apply_plan(
        canvas.client,
        canvas.workflow_id,
        [item(f"picture{i}", "picture") for i in range(40)],
    )
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    # TestClient normally waits for the deferred callback, masking the first empty task list.
    with patch.object(BackgroundTasks, "add_task"):
        start = perf_counter()
        run = canvas.run(*nodes.values())
        elapsed = perf_counter() - start
    tasks = canvas.tasks()
    print(f"40 pictures: POST /runs {elapsed:.3f}s, {len(tasks)} tasks")
    assert {t["node_id"] for t in tasks} == set(nodes.values())
    assert all(t["status"] == "waiting" and t["execution_id"] == run["execution_id"] for t in tasks)


def test_admission_only_opens_ready_codex_nodes_when_joining_provider_work(canvas, monkeypatch):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    provider = canvas.add("text")
    first = canvas.add("image")
    following = canvas.add("video", inputs=(first,))
    runtime = canvas.runtime
    AgentCanvasExecutorRepository(runtime.database, runtime.event_repository).set_node_choice(
        canvas.workflow_id,
        provider,
        "provider",
        confirm_provider_billing=True,
        now=datetime.now(timezone.utc),
    )
    with (
        patch.object(BackgroundTasks, "add_task") as deferred,
        patch.object(AgentCanvasRunPreflight, "validate"),
    ):
        execution = canvas.run(provider, confirm_provider_billing=True)["execution_id"]
        deferred.assert_called_once()
        assert canvas.run(first, following)["execution_id"] == execution
        (task,) = canvas.tasks()
        assert task["node_id"] == first
        members = {m.node_id: m for m in runtime.runtime_repository.list_members(execution)}
        assert members[provider].state == "queued" and not members[provider].provider_task_id
        assert members[following].waiting_for_node_ids == (first,)


def test_failed_assignment_skips_dependents_before_the_run_response(canvas, monkeypatch):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    video = canvas.add("video", parameters={"duration_seconds": -1})
    child = canvas.add("video", inputs=(video,))
    with patch.object(BackgroundTasks, "add_task"):
        execution = canvas.run(video, child)["execution_id"]
    repo = canvas.runtime.runtime_repository
    members = {member.node_id: member for member in repo.list_members(execution)}
    assert members[video].state == "failed"
    assert members[child].state == "skipped_dependency"
    assert repo.get_execution(execution).status == "failed"
    assert not canvas.tasks()


def test_long_assignments_do_not_lock_out_their_own_readers(canvas):
    """A spilled page cache would hold the database while the same request still reads."""

    def small_cache(connection, _):
        connection.execute("PRAGMA cache_size=40")

    event.listen(Engine, "connect", small_cache)
    try:
        prompt = "Noodles under the lights of a night market. " * 180
        nodes = [canvas.add("image", prompt=prompt + str(number)) for number in range(8)]
        canvas.run(*nodes)
        tasks = canvas.tasks()
    finally:
        event.remove(Engine, "connect", small_cache)
    assert {task["node_id"] for task in tasks} == set(nodes)
    assert {task["status"] for task in tasks} == {"waiting"}


def test_an_accepted_run_answers_even_if_opening_its_tasks_fails(canvas, monkeypatch, caplog):
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    node = canvas.add("image")
    with patch.object(
        DynamicCanvasScheduler, "_park_codex_wave", side_effect=OSError("private_path")
    ):
        run = canvas.run(node)
    assert run["accepted_node_ids"] == [node] and not canvas.tasks()
    assert run["execution_id"] in caplog.text and "private_path" not in caplog.text
    canvas.runtime.scheduler.resume(run["execution_id"])
    assert [task["node_id"] for task in canvas.tasks()] == [node]
