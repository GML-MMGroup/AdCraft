"""A restarted director waits for its predecessor's lease without resubmitting."""

from copy import copy
from dataclasses import replace
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from sqlalchemy import update

from app.main import _recover_agent_canvas_chat_turns, _recover_agent_canvas_continuations
from app.persistence.agent_run_repository import AgentRunRepository
from app.persistence.models import AgentRunRow
from app.schemas.agent_runtime import AgentRuntimeEvent
from app.services.agent_canvas_conversation import PiVideoAgentGateway
from app.services.durable_pi_run import DurablePiRunService
from app.services.pi_agent_runtime_client import PiAgentRunOutcome
from chat_media_helpers import add_output, canvas, post  # noqa: F401


def poll(client, runtime):
    settings = replace(client.app.state.settings, agent_canvas_prompt_preparation_concurrency=1)
    _recover_agent_canvas_continuations(settings, runtime_factory=lambda _: runtime)


@pytest.mark.parametrize("staged", [False, True])
def test_restart_finishes_interrupted_message_after_lease(canvas, staged):  # noqa: F811
    client, runtime, workflow_id, gateway = canvas
    settings = client.app.state.settings
    intent = {
        "mode": "guided_production",
        "objective": "Make an ad",
        "assistant_message": "What product?",
    }
    calls = []

    def dispatch(request, *, on_event, **kwargs):
        calls.append(request.run_id)
        event = AgentRuntimeEvent(
            run_id=request.run_id,
            seq=1,
            agent_name=request.agent_name,
            event_type="run_completed",
            created_at=datetime.now(timezone.utc),
            payload={"value": intent},
        )
        if len(calls) == 1:
            if staged:
                on_event(event)
            raise SystemExit  # Leave the real run and owner lease in SQLite.
        return PiAgentRunOutcome(event, 1)

    models = Mock()
    models.resolve_selection.return_value = SimpleNamespace(
        model_ref="offline",
        provider_id="offline",
        provider_model_id="offline",
        capability="text",
        provider_protocol="offline",
        catalog_revision=1,
        credential_revision=1,
    )
    gateway.classify_turn_intent.side_effect = PiVideoAgentGateway(
        DurablePiRunService(settings=settings, client=SimpleNamespace(run=dispatch)),
        model_resolution=models,
        timeout_seconds=120,
        on_provider_waiting=runtime.conversation_repository.mark_turn_provider_waiting,
    ).classify_turn_intent
    with patch.object(runtime.accepted_background, "run") as background:
        turn = post(client, workflow_id, {"text": "Make an ad"}).json()
    url = f"/api/v2/workflows/{workflow_id}/chat/turns/{turn['turn_id']}"
    stream_id = turn["presentation_stream_id"]
    with pytest.raises(SystemExit):
        runtime.accepted_background.run(background.call_args.args[0])
    runs = AgentRunRepository(runtime.database)
    (run,) = runs.list_for_workflow(workflow_id)
    assert run.status == "running" and run.lease_expires_at > datetime.now(timezone.utc)

    _recover_agent_canvas_chat_turns(settings, runtime_factory=lambda _: runtime)
    assert client.get(url).json()["status"] == "running"
    count = runtime.event_repository.count(workflow_id)
    timeline = runtime.conversations.get_timeline(workflow_id)
    poll(client, runtime)
    assert gateway.classify_turn_intent.call_count == 1
    assert runtime.event_repository.count(workflow_id) == count
    assert runtime.conversations.get_timeline(workflow_id) == timeline
    assert runtime.presentation_streams.get(workflow_id, stream_id).status == "open"
    assert runs.load(run.run_id) == run

    with runtime.database.engine.begin() as tx:
        tx.execute(
            update(AgentRunRow)
            .where(AgentRunRow.run_id == run.run_id)
            .values(lease_expires_at="2000-01-01T00:00:00+00:00")
        )
    poll(client, runtime)
    result = client.get(url).json()
    assert calls == [run.run_id]
    assert result["status"] == ("completed" if staged else "failed"), result
    assert runtime.presentation_streams.get(workflow_id, stream_id).status == result["status"]
    if staged:
        return
    assert result["error_code"] == "agent_run_interrupted", result
    assert result["actionable_failure"]["user_action"] == "retry"
    retry = client.post(
        f"{url}/retry",
        headers={"Idempotency-Key": "retry"},
        json={
            "expected_session_revision": 0,
            "expected_workflow_revision": runtime.workflows.get_workflow(workflow_id).revision,
        },
    )
    assert retry.status_code == 202, retry.text
    assert runtime.conversations.get_turn(retry.json()["turn_id"]).status == "completed"
    assert len(calls) == 2 and calls[1] != run.run_id


@pytest.mark.parametrize("lost", ["next_queued_message", "mark_turn_running"])
def test_next_request_drains_after_lost_message_wakeup(canvas, lost):  # noqa: F811
    client, runtime, workflow_id, gateway = canvas
    with patch.object(runtime.conversation_repository, lost, side_effect=RuntimeError("locked")):
        first = post(client, workflow_id, {"text": "First"}, "first").json()["turn_id"]
    assert runtime.conversations.get_turn(first).status == "queued"
    second = post(client, workflow_id, {"text": "Second"}, "second").json()["turn_id"]
    assert runtime.conversations.get_turn(second).status == "completed"
    assert [c.kwargs["turn_id"] for c in gateway.classify_turn_intent.call_args_list] == [
        first,
        second,
    ]


def test_poll_stops_at_locked_head_and_retries_in_order(canvas):  # noqa: F811
    client, runtime, workflow_id, gateway = canvas
    with patch.object(runtime.accepted_background, "run"):
        first = post(client, workflow_id, {"text": "First"}, "first").json()["turn_id"]
        second = post(client, workflow_id, {"text": "Second"}, "second").json()["turn_id"]
    with patch.object(
        runtime.conversation_repository, "mark_turn_running", side_effect=RuntimeError("locked")
    ) as locked:
        poll(client, runtime)
    locked.assert_called_once_with(first)
    poll(client, runtime)
    assert [c.kwargs["turn_id"] for c in gateway.classify_turn_intent.call_args_list] == [
        first,
        second,
    ]
    assert runtime.conversations.get_turn(second).status == "completed"


@pytest.mark.parametrize("owner", ["request", "poll"])
def test_owner_drains_messages_accepted_while_working(canvas, owner):  # noqa: F811
    client, runtime, workflow_id, gateway = canvas
    seen = []
    waiting = []

    def classify(context, *, turn_id):
        seen.append(turn_id)
        if len(seen) == 1:
            second = post(client, workflow_id, {"text": "Second"}, "second").json()["turn_id"]
            if owner == "request":
                poll(client, replace(runtime, conversations=copy(runtime.conversations)))
            waiting.append(runtime.conversations.get_turn(second).status)
        return gateway.classify_turn_intent.return_value

    gateway.classify_turn_intent.side_effect = classify
    if owner == "poll":
        with patch.object(runtime.accepted_background, "run"):
            first = post(client, workflow_id, {"text": "First"}, "first").json()["turn_id"]
        poll(client, replace(runtime, conversations=copy(runtime.conversations)))
    else:
        first = post(client, workflow_id, {"text": "First"}, "first").json()["turn_id"]
    assert waiting == ["queued"]
    assert len(seen) == 2 and seen[0] == first and seen[1] != first
    assert all(runtime.conversations.get_turn(t).status == "completed" for t in seen)


def test_poll_finishes_before_stream_creation(canvas):  # noqa: F811
    client, runtime, workflow_id, gateway = canvas
    create = runtime.presentation_publisher.create_assistant_stream

    def delayed_create(**kwargs):
        poll(client, runtime)
        assert runtime.conversations.get_turn(kwargs["turn_id"]).status == "completed"
        return create(**kwargs)

    with patch.object(
        runtime.presentation_publisher, "create_assistant_stream", side_effect=delayed_create
    ):
        turn = post(client, workflow_id, {"text": "Hello"}).json()
    assert gateway.classify_turn_intent.call_count == 1
    stream = runtime.presentation_streams.get(workflow_id, turn["presentation_stream_id"])
    assert stream.status == "completed"


def test_poll_resumes_execution_started_by_message(canvas):  # noqa: F811
    client, runtime, workflow_id, gateway = canvas
    node = add_output(runtime, workflow_id)
    calls = []

    def start_run(*args, **kwargs):
        runtime.runtime_repository.create_execution(
            workflow_id=workflow_id,
            scope="selected_nodes",
            node_ids=(node["node_id"],),
            idempotency_key="run",
            request_fingerprint="run",
            now=datetime.now(timezone.utc),
        )
        calls.append("started")
        return gateway.answer_workflow_conversation.return_value

    gateway.answer_workflow_conversation.side_effect = start_run
    with patch.object(runtime.accepted_background, "run") as background:
        turn = post(client, workflow_id, {"text": "Run the image"}).json()
    with (
        patch.object(
            runtime.auto_run_dispatcher, "run_once", side_effect=lambda: calls.append("dispatch")
        ),
        patch.object(runtime.scheduler, "resume", side_effect=calls.append),
    ):
        poll(client, runtime)
        runtime.accepted_background.run(background.call_args.args[0])

    assert runtime.conversations.get_turn(turn["turn_id"]).status == "completed"
    active = runtime.runtime_repository.get_active_execution(workflow_id)
    assert calls[calls.index("started") :] == ["started", "dispatch", active.execution_id]
