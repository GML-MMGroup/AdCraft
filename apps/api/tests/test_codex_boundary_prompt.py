"""Role authoring can be interrupted at any point without blocking local work."""

from datetime import datetime, timezone
import json
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import insert, select, update

from app.api.v2.etag import workflow_etag
from app.main import create_app
from app.persistence.agent_canvas_prompt_preparation_dispatch_repository import (
    AgentCanvasPromptPreparationDispatchRepository,
)
from app.persistence.event_repository import EventRepository
from app.persistence.models import AgentCanvasNodeRow, AgentCanvasPromptPreparationOutboxRow
from app.services.pi_agent_runtime_client import PiAgentRuntimeClient, PiAgentRuntimeError
from codex_boundary_support import admit_agent_send, outside_calls
from test_codex_boundary import queue_prompt, recorder as recorder, settings as settings
from test_codex_tasks_helpers import Canvas
from test_codex_tasks_results import _picture

pytestmark = [pytest.mark.integration, pytest.mark.slow]


@pytest.fixture
def project(settings):
    with TestClient(create_app(settings)) as client, patch.object(PiAgentRuntimeClient, "health"):
        canvas = Canvas(client, settings)
        try:
            canvas.executor("provider")
            yield canvas
        finally:
            canvas.runtime.database.dispose()


def _switch(canvas, node, scope, choice):
    if scope == "project":
        canvas.executor(choice)
    else:
        response = canvas.client.put(
            f"{canvas.url}/nodes/{node}/executor",
            json={"executor": choice, "confirm_provider_billing": choice == "provider"},
        )
        assert response.status_code == 200, response.text


@pytest.mark.parametrize("scope", ["project", "node"])
@pytest.mark.parametrize("state", ["queued", "claimed", "repairing", "failed"])
def test_codex_uses_the_draft_during_provider_preparation(project, recorder, scope, state):
    wf = project.workflow_id
    node = queue_prompt(project.runtime, wf)
    worker = project.runtime.prompt_preparation_worker
    db = project.runtime.database
    dispatches = AgentCanvasPromptPreparationDispatchRepository(db, EventRepository(db))
    claims = []

    def run():
        project.run(node)
        (task,) = project.tasks()
        claim = project.claim(task)
        brief = claim["task"]["brief"]
        assert brief["request"] == "private direction"
        assert "private direction" in brief["full_prompt"]
        claims.append(claim)

    def repair(self, request, **kwargs):
        admit_agent_send(project.settings, request)
        _switch(project, node, scope, "codex")
        if state == "repairing":
            run()
        admit_agent_send(project.settings, request)

    if state in {"queued", "claimed"}:
        if state == "claimed":
            (lease,) = dispatches.claim_due(worker_id="author", now=datetime.now(timezone.utc))
            assert lease.status == "leased"
        _switch(project, node, scope, "codex")
    else:
        with patch.object(PiAgentRuntimeClient, "run", repair):
            assert worker.run_once().failed == 1
        preparation = project.runtime.workflows.get_node(wf, node).prompt_preparation
        assert preparation.error.code == "codex_executor_active"
        assert preparation.attempt_no == 0
        assert preparation.error.retryable and "Codex" in preparation.error.message
    if state != "repairing":
        run()
    result = project.submit(claims[0], _picture(project))
    assert result.status_code == 200, result.text
    assert result.json()["task"]["status"] == "succeeded"
    assert not worker.run_once().claimed
    saved = project.runtime.workflows.get_node(wf, node)
    assert saved.summary_prompt == "private direction"
    assert not saved.generation_prompt
    assert recorder == []
    report = outside_calls(project.client, wf)
    assert report["sent_count"] == report["refused_count"] == int(state in {"repairing", "failed"})


@pytest.mark.parametrize("prompt,summary", [("authored", "summary"), ("  ", None)])
def test_codex_preparation_prefers_authored_prompt_and_rejects_empty(project, prompt, summary):
    wf = project.workflow_id
    node = queue_prompt(project.runtime, wf, prompt=prompt, summary=summary)
    project.executor("codex")
    if prompt.strip():
        project.run(node)
        (task,) = project.tasks()
        assert project.claim(task)["task"]["brief"]["request"] == prompt
    else:
        revision = project.runtime.workflows.get_workflow(wf).revision
        response = project.client.post(
            f"{project.url}/runs",
            headers={"Idempotency-Key": "run", "If-Match": workflow_etag(wf, revision)},
            json={"scope": "selected_nodes", "node_ids": [node], "source_action": "run"},
        )
        assert response.status_code == 409, response.text
        assert response.json()["detail"]["code"] == "node_prompt_empty"
        assert not project.tasks()


@pytest.mark.parametrize("scope", ["project", "node"])
def test_only_an_explicit_retry_reopens_the_interrupted_operation(project, recorder, scope):
    wf = project.workflow_id
    node = queue_prompt(project.runtime, wf)
    worker = project.runtime.prompt_preparation_worker

    def refuse(self, request, **kwargs):
        _switch(project, node, scope, "codex")
        admit_agent_send(project.settings, request)

    with patch.object(PiAgentRuntimeClient, "run", refuse):
        assert worker.run_once().failed == 1
    preparation = project.runtime.workflows.get_node(wf, node).prompt_preparation
    assert preparation.error.code == "codex_executor_active"
    retry = f"{project.url}/nodes/{node}/prompt-preparation/retry"
    payload = {"operation_id": preparation.operation_id}
    denied = project.client.post(retry, json=payload)
    assert denied.status_code == 409, denied.text
    assert denied.json()["detail"]["code"] == "codex_executor_active"
    _switch(project, node, scope, "provider")
    assert not worker.run_once().claimed
    stale = project.client.post(retry, json={"operation_id": "stale"})
    assert stale.status_code == 409, stale.text
    assert not worker.run_once().claimed
    assert recorder == []
    accepted = project.client.post(retry, json=payload)
    assert accepted.status_code == 202, accepted.text
    assert project.runtime.workflows.get_node(wf, node).prompt_preparation.status == "queued"
    cycle = worker.run_once()
    assert cycle.completed == 1, cycle
    assert recorder == ["author_role_brief"]
    ready = project.runtime.workflows.get_node(wf, node).prompt_preparation
    assert ready.operation_id == preparation.operation_id and ready.status == "ready"


@pytest.mark.parametrize("leased", [False, True])
def test_switch_back_does_not_revive_work_replaced_by_a_codex_task(project, recorder, leased):
    wf = project.workflow_id
    node = queue_prompt(project.runtime, wf)
    worker = project.runtime.prompt_preparation_worker
    db = project.runtime.database
    dispatches = AgentCanvasPromptPreparationDispatchRepository(db, EventRepository(db))
    if leased:
        (lease,) = dispatches.claim_due(worker_id="author", now=datetime.now(timezone.utc))
        assert lease.status == "leased"
    project.executor("codex")
    project.run(node)
    (task,) = project.tasks()
    claim = project.claim(task)
    project.executor("provider")
    assert not worker.run_once().claimed
    (dispatch,) = dispatches.list_for_workflow(wf)
    assert dispatch.status == "failed" and dispatch.attempt_no == 0
    assert dispatch.last_error_code == "codex_executor_active"
    retry = f"{project.url}/nodes/{node}/prompt-preparation/retry"
    payload = {"operation_id": dispatch.operation_id}
    busy = project.client.post(retry, json=payload)
    assert busy.status_code == 409 and busy.json()["detail"]["code"] == "node_already_working"
    assert project.submit(claim, _picture(project)).json()["task"]["status"] == "succeeded"
    assert not worker.run_once().claimed
    assert recorder == []
    accepted = project.client.post(retry, json=payload)
    assert accepted.status_code == 202, accepted.text
    assert worker.run_once().completed == 1
    assert recorder == ["author_role_brief"]


@pytest.mark.parametrize("phase", ["health", "timeout", "repair"])
def test_return_to_provider_does_not_restore_a_replaced_worker(project, recorder, phase):
    wf = project.workflow_id
    node = queue_prompt(project.runtime, wf)
    worker = project.runtime.prompt_preparation_worker
    sent = []

    def replace(*args, **kwargs):
        project.executor("codex")
        project.run(node)
        project.executor("provider")
        if phase == "timeout":
            raise PiAgentRuntimeError("agent_provider_timeout", "Stale worker timeout")

    def repair(self, request, **kwargs):
        admit_agent_send(project.settings, request)
        sent.append("first")
        replace()
        admit_agent_send(project.settings, request)
        sent.append("repair")
        raise PiAgentRuntimeError("agent_provider_timeout", "Unexpected repair")

    if phase in {"health", "timeout"}:
        with patch.object(PiAgentRuntimeClient, "health", side_effect=replace):
            cycle = worker.run_once()
    else:
        with patch.object(PiAgentRuntimeClient, "run", repair):
            cycle = worker.run_once()
    assert len(project.tasks()) == 1
    assert cycle.retried == 0
    assert recorder == []
    assert sent == (["first"] if phase == "repair" else [])
    preparation = project.runtime.workflows.get_node(wf, node).prompt_preparation
    assert preparation.error.code == "codex_executor_active"
    assert not worker.run_once().claimed


def test_prompts_that_need_repair_do_not_hide_the_next_one(project):
    node = queue_prompt(project.runtime, project.workflow_id)
    main, view = project.add("image"), project.add("image")
    main_input = {"source_node_id": main, "metadata": {"reference_purpose": "scene_main_identity"}}
    older = {
        "node_id": view,
        "available_at": "2026-01-01T00:00:00+00:00",
        "source_snapshot_json": json.dumps({"bindings": [main_input]}),
    }
    db, outbox = project.runtime.database, AgentCanvasPromptPreparationOutboxRow
    with db.engine.begin() as connection:
        row = connection.execute(select(outbox).where(outbox.node_id == node)).mappings().one()
        names = [f"older-{number}" for number in range(64)]
        connection.execute(
            insert(outbox),
            [
                {**row, **older, "dispatch_id": name, "operation_id": name, "logical_key": name}
                for name in names
            ],
        )
        connection.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == main)
            .values(prompt_preparation_json='{"status": "failed"}')
        )
    dispatches = AgentCanvasPromptPreparationDispatchRepository(db, EventRepository(db))
    (lease,) = dispatches.claim_due(worker_id="author", now=datetime.now(timezone.utc))
    assert lease.node_id == node
