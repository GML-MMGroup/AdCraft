"""Check executor choice, dependencies, recovery and provider isolation through the API."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import subprocess
from threading import Barrier
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import event, func, select
from sqlalchemy.engine import Engine

from app.api.v2.endpoints.agent_canvas import get_agent_canvas_runtime
from app.api.v2.etag import workflow_etag
from app.main import _recover_agent_canvas_provider_tasks, create_app
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.persistence.models import AgentCanvasNodeExecutorRow, Base
from app.schemas.agent_canvas_runtime import (
    CanvasProviderModelCapabilityV2,
    ResolvedModelExecutionV1,
)
from app.services.agent_canvas_node_execution import GeneratedMediaPayload, NodeExecutionOutcome
from app.services.agent_canvas_provider_recovery import ProviderPollResult
from app.services.agent_canvas_runtime import DynamicCanvasScheduler
from app.services.agent_canvas_run_preflight import AgentCanvasRunPreflight
from app.services.agent_canvas_video_parameter_compiler import AgentCanvasVideoParameterCompiler
from test_codex_tasks_helpers import canvas as canvas


def _counts(canvas):
    with canvas.runtime.database.engine.connect() as connection:
        return {
            name: connection.scalar(select(func.count()).select_from(table))
            for name, table in Base.metadata.tables.items()
            if name.startswith("agent_canvas_") or name == "workflow_events"
        }


def test_idle_chain_survives_poll_cycles_and_restart(canvas):
    source = canvas.add("image")
    clip = canvas.add("video", inputs=(source,))
    execution = canvas.run(source, clip)["execution_id"]
    (task,) = canvas.tasks()
    claim = canvas.claim(task)
    repo = canvas.runtime.runtime_repository
    assert not repo.list_provider_tasks()
    before = _counts(canvas)
    cursor = repo.event_cursor(canvas.workflow_id)
    for _ in range(12):
        _recover_agent_canvas_provider_tasks(canvas.settings)
    assert _counts(canvas) == before
    assert repo.event_cursor(canvas.workflow_id) == cursor
    assert repo.get_execution(execution).status == "waiting"
    with TestClient(create_app(canvas.settings)) as restarted:
        body = restarted.get(f"{canvas.url}/codex/tasks").json()
        assert body["tasks"] == [claim["task"]]
        assert body["queued"][0]["waiting_for_node_ids"] == [source]
        assert repo.event_cursor(canvas.workflow_id) == cursor


def test_concurrent_parents_release_one_child_once(canvas, monkeypatch):
    parents = (canvas.add("text"), canvas.add("text"))
    target = canvas.add("image", inputs=parents)
    canvas.run(*parents, target)
    (queued,) = canvas.client.get(f"{canvas.url}/codex/tasks").json()["queued"]
    assert queued["node_id"] == target
    assert set(queued["waiting_for_node_ids"]) == set(parents)
    claims = {task["node_id"]: canvas.claim(task) for task in canvas.tasks()}
    texts = dict(zip(parents, ("Morning light", "Green hills"), strict=True))

    # Both commits must see the original waiting list before either scheduler runs.
    committed = Barrier(2)
    recovery = canvas.runtime.provider_recovery.codex
    resume = recovery.resume

    def resume_after_both(execution_id):
        committed.wait(timeout=30)
        return resume(execution_id)

    def submit(parent):
        response = canvas.submit(claims[parent], text=texts[parent])
        assert response.status_code == 200, response.text
        receipt = response.json()
        assert receipt["task"]["status"] == "succeeded", receipt
        return receipt

    with monkeypatch.context() as scoped:
        scoped.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
        scoped.setitem(
            canvas.client.app.dependency_overrides, get_agent_canvas_runtime, lambda: canvas.runtime
        )
        scoped.setattr(recovery, "resume", resume_after_both)
        with ThreadPoolExecutor(max_workers=2) as pool:
            receipts = list(pool.map(submit, parents))
    assert sorted(receipt["released_node_ids"] for receipt in receipts) == [[], [target]]
    (child,) = canvas.tasks()
    assert child["node_id"] == target
    inputs = child["brief"]["inputs"]
    for parent, receipt, source in zip(parents, receipts, inputs, strict=True):
        assert source["source_node_id"] == parent
        assert source["text"] == texts[parent]
        assert source["version_id"] == receipt["task"]["result"]["text_version_id"]
        assert not receipt["replayed"]
        assert submit(parent) == {**receipt, "replayed": True}
    history = canvas.client.get(f"{canvas.url}/codex/tasks?status=all&node_id={target}").json()
    assert history["tasks"] == [child]


def test_independent_codex_work_ignores_limits_and_whole_cancel_closes_every_task(canvas):
    node_ids = [canvas.add("video") for _ in range(3)]
    node_ids += [canvas.add("audio") for _ in range(3)]
    node_ids += [canvas.add("image") for _ in range(2)]
    workflow = canvas.runtime.workflows.get_workflow(canvas.workflow_id)
    node = next(node for node in workflow.nodes if node.node_id == node_ids[0])
    managed = node.prompt_preparation.model_copy(update={"operation_id": "managed_video"})
    canvas.runtime.workflows.update_node(
        node.model_copy(update={"prompt_preparation": managed, "revision": node.revision + 1}),
        expected_revision=workflow.revision,
    )
    with patch.object(AgentCanvasVideoParameterCompiler, "compile") as compiler:
        execution = canvas.run(*node_ids)["execution_id"]
        compiler.assert_not_called()
    member = next(
        member
        for member in canvas.runtime.runtime_repository.list_members(execution)
        if member.node_id == node.node_id
    )
    assert member.run_intent_snapshot.execution_mode == "agent_assisted"
    assert member.effective_parameters.semantic_extraction == "not_required"
    assert member.parameter_compilation_snapshot_id
    tasks = canvas.tasks()
    assert {task["node_id"] for task in tasks} == set(node_ids)
    assert all(task["status"] == "waiting" and task["claim"] is None for task in tasks)
    canvas.claim(tasks[0])
    result = canvas.client.post(f"{canvas.url}/runs/{execution}/cancel", json={})
    assert result.status_code == 202, result.text
    assert set(result.json()["cancelled_node_ids"]) == set(node_ids)
    assert not canvas.tasks()
    all_tasks = canvas.client.get(f"{canvas.url}/codex/tasks?status=all").json()["tasks"]
    assert len(all_tasks) == len(tasks)
    assert all(task["status"] == "cancelled" for task in all_tasks)
    assert all(
        member.state == "cancelled"
        for member in canvas.runtime.runtime_repository.list_members(execution)
    )


@pytest.mark.parametrize("outcome", ["blocked", "failed", "cancelled"])
def test_unusable_input_ends_downstream_in_reverse_admission_order(canvas, outcome):
    source = canvas.add("image")
    middle = canvas.add("image", inputs=(source,))
    clip = canvas.add("video", inputs=(middle,))
    execution = canvas.run(clip, middle, source)["execution_id"]
    (task,) = canvas.tasks()
    claim = canvas.claim(task)
    if outcome == "cancelled":
        response = canvas.client.post(f"{canvas.path(task)}/cancel")
    else:
        response = canvas.client.post(
            f"{canvas.path(task)}/fail",
            json={
                "session_id": claim["task"]["claim"]["session_id"],
                "claim_id": claim["claim_id"],
                "outcome": outcome,
                "problem": "tool_error",
                "message": "No usable image.",
            },
        )
    assert response.status_code == 200, response.text
    assert not canvas.tasks()
    repo = canvas.runtime.runtime_repository
    members = {m.node_id: m for m in repo.list_members(execution)}
    for node_id, dependency in ((clip, middle), (middle, source)):
        assert members[node_id].state == "skipped_dependency"
        assert members[node_id].waiting_for_node_ids == (dependency,)
        assert members[node_id].error.code == "skipped_dependency"
    assert repo.get_active_execution(canvas.workflow_id) is None


def _fail(canvas):
    (task,) = canvas.tasks()
    claim = canvas.claim(task)
    response = canvas.client.post(
        f"{canvas.path(task)}/fail",
        json={
            "session_id": claim["task"]["claim"]["session_id"],
            "claim_id": claim["claim_id"],
            "outcome": "failed",
            "problem": "tool_error",
            "message": "No usable result.",
        },
    )
    assert response.is_success, response.text


def _change(canvas, method, path, **body):
    response = canvas.client.request(
        method,
        canvas.url + path,
        headers={
            "If-Match": canvas.client.get(canvas.url).headers["etag"],
            "Idempotency-Key": uuid4().hex,
        },
        json=body,
    )
    assert response.is_success, response.text


def _state(canvas):
    """Return what the page, the totals and the conversation learn about each node."""
    state = canvas.client.get(f"{canvas.url}/codex").json()
    return state, {
        row["node_id"]: (row["task"] and row["task"]["status"], row["rewritten"])
        for row in state["nodes"]
    }


def test_retry_counts_only_the_new_queue_then_the_skip_and_keeps_task_history(canvas):
    source = canvas.add("image")
    target = canvas.add("image")
    clip = canvas.add("video", inputs=(target,))
    canvas.run(target)
    (task,) = canvas.tasks()
    assert canvas.client.post(f"{canvas.path(task)}/cancel").is_success
    _change(
        canvas,
        "POST",
        "/bindings",
        source={"kind": "node_output", "source_node_id": source},
        input_role="image_reference",
        target_node_id=target,
    )
    canvas.run(source, target, clip)
    state, nodes = _state(canvas)
    assert state["queued_count"] == 2
    assert state["counts"] == {"waiting": 1}
    assert nodes == {source: ("waiting", False), target: (None, False), clip: (None, False)}
    _fail(canvas)
    state, nodes = _state(canvas)
    assert state["queued_count"] == 0
    assert state["counts"] == {"blocked": 2, "failed": 1}
    assert nodes == {source: ("failed", False), target: (None, False), clip: (None, False)}
    assert not canvas.tasks()
    history = canvas.client.get(f"{canvas.url}/codex/tasks?status=all&node_id={target}").json()
    assert [row["status"] for row in history["tasks"]] == ["cancelled"]


def test_cancelling_a_queued_retry_replaces_the_older_failure(canvas):
    target = canvas.add("image")
    canvas.run(target)
    _fail(canvas)
    source = canvas.add("image")
    _change(
        canvas,
        "POST",
        "/bindings",
        source={"kind": "node_output", "source_node_id": source},
        input_role="image_reference",
        target_node_id=target,
    )
    execution = canvas.run(source, target)["execution_id"]
    _change(canvas, "POST", f"/runs/{execution}/cancel")
    state, nodes = _state(canvas)
    assert state["counts"] == {"cancelled": 2}
    assert nodes == {target: (None, False), source: ("cancelled", False)}


def test_writing_the_skipped_note_replaces_the_blocked_count(canvas):
    source = canvas.add("text")
    note = canvas.add("text", inputs=(source,))
    canvas.run(source, note)
    (task,) = canvas.tasks()
    assert canvas.client.post(f"{canvas.path(task)}/cancel").is_success
    counts = {"cancelled": 1, "blocked": 1}
    assert _state(canvas)[0]["counts"] == counts
    _change(canvas, "PATCH", f"/nodes/{note}", title="Opening line")
    assert _state(canvas)[0]["counts"] == counts
    _change(canvas, "PATCH", f"/nodes/{note}", structured_content={"content": "Written by hand"})
    state, nodes = _state(canvas)
    assert state["counts"] == {"cancelled": 1, "succeeded": 1}
    assert nodes == {source: ("cancelled", False), note: (None, True)}


def test_only_a_change_of_the_text_replaces_a_failed_redo(canvas):
    note = canvas.add("text")
    canvas.run(note)
    (task,) = canvas.tasks()
    assert canvas.submit(canvas.claim(task), text="Candles burn.").is_success
    path = f"/nodes/{note}"
    # Clearing a finished text leaves no result behind.
    _change(canvas, "PATCH", path, structured_content={"content": ""})
    state, nodes = _state(canvas)
    assert not state["counts"] and nodes == {note: (None, False)}
    _change(canvas, "PATCH", path, structured_content={"content": "Candles burn."})
    canvas.run(note)
    _fail(canvas)
    failed = {"failed": 1}, {note: ("failed", False)}

    def now():
        state, nodes = _state(canvas)
        return state["counts"], nodes

    assert now() == failed
    _change(canvas, "PATCH", path, title="Three candles")
    _change(canvas, "PATCH", path, generation_prompt="Three lines about candles")
    assert now() == failed
    _change(canvas, "DELETE", path)
    _change(canvas, "POST", f"{path}/restore")
    assert now() == failed
    _change(canvas, "PATCH", path, structured_content={"content": "Three candles burn."})
    assert now() == ({"succeeded": 1}, {note: (None, True)})
    _change(canvas, "PATCH", path, structured_content={"content": ""})
    assert now() == ({}, {note: (None, True)})
    versions = canvas.client.get(f"{canvas.url}{path}/versions").json()["versions"]
    first = next(row for row in versions if row["text"] == "Candles burn.")
    _change(
        canvas,
        "POST",
        f"{path}/versions/{first['version_id']}/restore",
        expected_current_version_id=versions[0]["version_id"],
    )
    assert now() == ({"succeeded": 1}, {note: (None, True)})
    # A new run starts over.
    canvas.run(note)
    assert now() == ({"waiting": 1}, {note: ("waiting", False)})
    _fail(canvas)
    assert now() == failed


def test_the_choices_of_a_large_project_are_read_at_once(canvas):
    def reads():
        statements = []

        def record(_connection, _cursor, statement, *_):
            statements.append(statement)

        event.listen(Engine, "before_cursor_execute", record)
        try:
            response = canvas.client.post(
                f"{canvas.url}/runs",
                headers={
                    "Idempotency-Key": uuid4().hex,
                    "If-Match": canvas.client.get(canvas.url).headers["etag"],
                },
                json={"scope": "all_drafts", "source_action": "run_all"},
            )
        finally:
            event.remove(Engine, "before_cursor_execute", record)
        table = AgentCanvasNodeExecutorRow.__tablename__
        return response.json(), sum(table in text for text in statements)

    canvas.add("text", prompt="")
    _, few = reads()
    for _ in range(9):
        canvas.add("text", prompt="")
    report, many = reads()
    assert len(report.get("skipped", ())) == 10, report
    assert 0 < many == few


def test_node_remains_queued_for_enabled_reference_outside_initial_selection(canvas):
    source = canvas.add("image")
    target = canvas.add("video", inputs=(source,))
    execution = canvas.run(target)["execution_id"]
    assert not canvas.tasks()
    (queued,) = canvas.client.get(f"{canvas.url}/codex/tasks").json()["queued"]
    assert queued["node_id"] == target
    assert queued["waiting_for_node_ids"] == [source]
    assert canvas.run(source)["execution_id"] == execution
    assert [task["node_id"] for task in canvas.tasks()] == [source]


def test_codex_run_still_checks_current_revision_and_requires_prompt(canvas):
    node_id = canvas.add("image", prompt="  ")
    workflow = canvas.runtime.workflows.get_workflow(canvas.workflow_id)
    for revision, error in (
        (workflow.revision + 1, "workflow_state_conflict"),
        (workflow.revision, "node_prompt_empty"),
    ):
        result = canvas.client.post(
            f"{canvas.url}/runs",
            headers={
                "Idempotency-Key": uuid4().hex,
                "If-Match": workflow_etag(canvas.workflow_id, revision),
            },
            json={"scope": "selected_nodes", "node_ids": [node_id], "source_action": "run"},
        )
        assert result.is_error and result.json()["detail"]["code"] == error, result.text
    assert not canvas.tasks()


def test_provider_requires_both_admission_and_dispatch_consent(canvas):
    first = canvas.add("text")
    second = canvas.add("image", inputs=(first,))
    canvas.executor("provider")
    # Simulate an existing locally validated provider request, then change the setting
    # before the scheduler acquires a lease. The installation has no real provider.
    with (
        patch.object(AgentCanvasRunPreflight, "validate") as preflight,
        patch.object(DynamicCanvasScheduler, "resume"),
    ):
        execution = canvas.run(first)["execution_id"]
        preflight.assert_called_once()
        canvas.executor("codex")
        assert canvas.run(second)["execution_id"] == execution
        preflight.assert_called_once()
    canvas.runtime.scheduler.resume(execution)
    (first_task,) = canvas.tasks()
    assert first_task["node_id"] == first
    canvas.executor("provider")
    assert canvas.tasks() == [first_task]
    response = canvas.submit(canvas.claim(first_task), text="Draw a sunset.")
    assert response.status_code == 200, response.text
    (second_task,) = canvas.tasks()
    assert second_task["node_id"] == second
    assert second_task["brief"]["inputs"][0]["text"] == "Draw a sunset."
    assert not canvas.runtime.runtime_repository.list_provider_tasks()


def test_switch_to_codex_during_local_preparation_prevents_dispatch(canvas, monkeypatch):
    runtime = canvas.runtime
    monkeypatch.setitem(
        canvas.client.app.dependency_overrides, get_agent_canvas_runtime, lambda: runtime
    )
    node = canvas.add("text")
    canvas.executor("provider")
    choices = AgentCanvasExecutorRepository(runtime.database, runtime.event_repository)

    def prepare(context):
        choices.set_node_choice(
            canvas.workflow_id,
            node,
            "codex",
            confirm_provider_billing=False,
            now=datetime.now(timezone.utc),
        )
        return context

    scheduler = runtime.scheduler
    monkeypatch.setattr(
        scheduler._model_resolution,
        "resolve",
        lambda *_: ResolvedModelExecutionV1(
            model_ref="test:text",
            provider_id="test",
            provider_model_id="text",
            provider_protocol="test",
            capability="text",
            credential_revision=1,
            catalog_revision=1,
        ),
    )
    dispatch = Mock(side_effect=AssertionError("The user withdrew permission for this provider."))
    monkeypatch.setattr(scheduler._dispatcher, "prepare", prepare)
    monkeypatch.setattr(scheduler._dispatcher, "execute", dispatch)
    execution = canvas.run(node)["execution_id"]
    dispatch.assert_not_called()
    (task,) = canvas.tasks()
    assert task["node_id"] == node and task["status"] == "waiting"
    (member,) = runtime.runtime_repository.list_members(execution)
    assert member.prompt_metadata["generation_executor"] == "provider"
    assert member.prompt_metadata["dispatch_executor"] == "codex"


def test_a_later_provider_result_replaces_a_failed_codex_task(canvas, monkeypatch):
    runtime = canvas.runtime
    monkeypatch.setitem(
        canvas.client.app.dependency_overrides, get_agent_canvas_runtime, lambda: runtime
    )
    note, waiting = canvas.add("text"), canvas.add("text")
    execution = canvas.run(note)["execution_id"]
    _fail(canvas)
    canvas.run(waiting)
    canvas.executor("provider")
    scheduler = runtime.scheduler
    monkeypatch.setattr(
        scheduler._model_resolution,
        "resolve",
        lambda *_: ResolvedModelExecutionV1(
            model_ref="test:text",
            provider_id="test",
            provider_model_id="text",
            provider_protocol="test",
            capability="text",
            credential_revision=1,
            catalog_revision=1,
        ),
    )
    monkeypatch.setattr(scheduler._dispatcher, "prepare", lambda context: context)
    paid = Mock(
        return_value=NodeExecutionOutcome(
            provider="test", structured_content={"content": "Paid words"}
        )
    )
    monkeypatch.setattr(scheduler._dispatcher, "execute", paid)
    assert canvas.run(note)["execution_id"] != execution
    paid.assert_called_once()
    assert runtime.workflows.get_node(canvas.workflow_id, note).latest_attempt.status == "succeeded"
    for choice in ("provider", "codex"):
        canvas.executor(choice)
        state, nodes = _state(canvas)
        assert state["counts"] == {"waiting": 1}
        assert nodes == {note: (None, False), waiting: ("waiting", False)}


def test_paid_work_still_uses_capacity_and_publishes_after_switch(canvas, monkeypatch):
    runtime = canvas.runtime
    repo = runtime.runtime_repository
    monkeypatch.setitem(
        canvas.client.app.dependency_overrides, get_agent_canvas_runtime, lambda: runtime
    )
    scheduler = runtime.scheduler
    monkeypatch.setattr(scheduler, "_total_limit", 1)
    parked, paid, deferred = (canvas.add("image") for _ in range(3))
    execution = canvas.run(parked)["execution_id"]
    canvas.executor("provider")
    # Stand in for the catalog and paid gateway only. Polling and storage are real.
    monkeypatch.setattr(
        scheduler._model_resolution,
        "resolve",
        lambda *_: ResolvedModelExecutionV1(
            model_ref="test:image",
            provider_id="test",
            provider_model_id="image",
            provider_protocol="test",
            capability="image",
            credential_revision=1,
            catalog_revision=1,
        ),
    )
    monkeypatch.setattr(
        runtime.provider_capabilities,
        "resolve",
        lambda *_: CanvasProviderModelCapabilityV2(
            provider="test",
            model_id="test:image",
            output_type="image",
            available=True,
            accepted_input_types=frozenset({"text"}),
            max_references=0,
        ),
    )
    dispatch = Mock(
        return_value=NodeExecutionOutcome(
            provider="test",
            provider_task_id="paid",
            remote_task_id="remote",
            result_descriptor={"media_type": "image"},
        )
    )
    monkeypatch.setattr(scheduler._dispatcher, "prepare", lambda context: context)
    monkeypatch.setattr(scheduler._dispatcher, "execute", dispatch)
    assert canvas.run(paid, deferred)["execution_id"] == execution
    assert dispatch.call_count == 1
    (submitted,) = repo.list_recoverable_tasks()
    assert submitted.node_id == paid
    assert submitted.recovery_deadline - submitted.next_poll_at == timedelta(hours=1)
    assert next(m for m in repo.list_members(execution) if m.node_id == deferred).state == "queued"
    recovery = runtime.provider_recovery
    poller = Mock(
        side_effect=[ProviderPollResult(status="waiting"), ProviderPollResult(status="succeeded")]
    )
    monkeypatch.setattr(recovery, "_poller", poller)
    assert recovery.recover_due_tasks() == ("paid",)
    waiting = repo.get_provider_task("paid")
    assert waiting.status == "waiting" and waiting.next_poll_at > submitted.next_poll_at
    assert not recovery.recover_due_tasks()
    canvas.executor("codex")
    png = subprocess.run(
        [
            canvas.settings.ffmpeg_path,
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=160x90",
            "-frames:v",
            "1",
            "-c:v",
            "png",
            "-f",
            "image2pipe",
            "-",
        ],
        check=True,
        capture_output=True,
        timeout=15,
    ).stdout
    monkeypatch.setattr(
        recovery, "_downloader", lambda _: GeneratedMediaPayload(png, "image/png", "paid.png")
    )
    now = datetime.now(timezone.utc)
    assert repo.put_provider_task(waiting.model_copy(update={"next_poll_at": now}), now=now)
    assert recovery.recover_due_tasks() == ("paid",)
    assert poller.call_count == 2
    assert repo.get_provider_task("paid").status == "succeeded"
    assert runtime.workflows.get_node(canvas.workflow_id, paid).output_asset_version_id
    assert {task["node_id"] for task in canvas.tasks()} == {parked, deferred}
    assert dispatch.call_count == 1

    commits = scheduler._result_committer._repository
    (original,) = commits.list_receipts(execution)
    lineage = commits.get_lineage(original.commit_id)
    assert lineage.asset_version_id == original.version_id
    assert canvas.run(paid)["execution_id"] == execution
    redo = next(task for task in canvas.tasks() if task["node_id"] == paid)
    assert redo["brief"]["previous_result"]["version_id"] == original.version_id
    response = canvas.submit(canvas.claim(redo), png)
    assert response.status_code == 200, response.text
    published = response.json()["task"]
    assert published["status"] == "succeeded", published
    result = published["result"]
    assert result["asset_id"] == original.asset_id
    assert result["version_no"] == 2 and result["version_id"] != original.version_id
    assert (
        runtime.workflows.get_node(canvas.workflow_id, paid).output_asset_version_id
        == result["version_id"]
    )
    first, second = commits.list_receipts(execution)
    assert first == original
    assert commits.get_lineage(first.commit_id) == lineage
    assert commits.get_lineage(second.commit_id).asset_version_id == result["version_id"]
    assert repo.get_provider_task("paid").status == "succeeded"
    assert dispatch.call_count == 1
