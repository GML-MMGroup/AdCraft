"""Guided drafts can be repaired without repeating an accepted decision."""

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from sqlalchemy import update

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.core.config import get_settings
from app.persistence.agent_canvas_auto_run_repository import reopen_requests_refused_for_prompt
from app.persistence.models import AgentCanvasAutomaticRunCommandRow
from app.services.agent_canvas_materialization_prompt_barrier import (
    AgentCanvasMaterializationPromptPreparationBarrier,
)

from app.services.pi_agent_runtime_client import PiAgentRuntimeError
from chat_media_helpers import post
from test_agent_canvas_guided_interaction_recovery import (
    GuidedGateway,
    drain,
    guided_api as guided_api,
    preparing_world as preparing_world,
)
from test_agent_canvas_interrupted_journey import answer
from test_codex_boundary_editing import _mutate, _run


def reach_draft(api, role):
    client, runtime, base, workflow_id = api
    choices = {}
    for _ in range(60):
        for node in runtime.workflows.get_workflow(workflow_id).nodes:
            if node.creative_role == role and node.prompt_preparation.status == "queued":
                return node
        session = runtime.conversation_repository.get_guidance_session(workflow_id)
        if session.interaction:
            response = answer(client, base, session.interaction.model_dump(mode="json"), choices)
            assert response.status_code == 202, response.text
        else:
            runtime.prompt_preparation_worker.run_once()
            result = runtime.continuation_worker.run_once()
            assert not result.failed, session.journey.stage
    pytest.fail(f"Did not reach {role}")


def fail_prompt(runtime, code, outcome="failed"):
    with patch.object(
        GuidedGateway,
        "author_role_brief",
        side_effect=PiAgentRuntimeError(code, "Scripted failure", retryable=False),
    ):
        cycle = runtime.prompt_preparation_worker.run_once()
    assert getattr(cycle, outcome) == 1


def media_mode(api, mode):
    client, _, base, _ = api
    path = f"{base}/agent-settings"
    response = client.patch(
        path,
        headers={"If-Match": client.get(path).headers["etag"]},
        json={"media_execution_mode": mode},
    )
    assert response.status_code == 200, response.text


def message(api, text, key):
    client, _, base, workflow_id = api
    response = post(client, workflow_id, {"text": text}, f"{workflow_id}-{key}")
    assert response.status_code == 202, response.text
    turn = client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()
    assert turn["status"] == "completed", turn["error_code"]
    return client.get(f"{base}/chat/timeline").json()["items"][-1]["content"]


@pytest.mark.parametrize(
    "role,code,reply",
    [
        ("product", "agent_protocol_mismatch", "continue"),
        ("world_setting", "agent_provider_transport_failed", "继续"),
    ],
)
def test_continue_requeues_current_prompt(preparing_world, role, code, reply):
    api = preparing_world
    client, runtime, base, wf = api
    node = reach_draft(api, role)
    fail_prompt(runtime, code)
    runtime.continuation_worker.run_once()
    items = client.get(f"{base}/chat/timeline").json()["items"]
    assert any("Reply 'continue'" in item["content"] for item in items)
    text = message(api, reply, "recover")
    current = runtime.workflows.get_node(wf, node.node_id)
    assert current.prompt_preparation.status == "queued", text
    assert current.prompt_preparation.operation_id == node.prompt_preparation.operation_id
    assert runtime.prompt_preparation_worker.run_once().completed == 1
    assert runtime.workflows.get_node(wf, node.node_id).prompt_preparation.status == "ready"


def test_contract_error_explains_revision(preparing_world):
    client, runtime, base, _ = preparing_world
    reach_draft(preparing_world, "product")
    fail_prompt(runtime, "role_brief_contract_invalid")
    items = client.get(f"{base}/chat/timeline").json()["items"]
    failure = next(i for i in items if "role_brief_contract_invalid" in i["content"])
    assert "continue" not in failure["content"]
    assert "edit" in failure["content"].lower()
    assert failure["metadata"]["recovery"] == "revise"
    reply = message(preparing_world, "continue", "no-retry")
    assert "edit" in reply.lower(), reply
    assert not runtime.prompt_preparation_worker.run_once().claimed


def test_continue_after_deletion_explains_undo(preparing_world):
    client, runtime, base, wf = preparing_world
    node = reach_draft(preparing_world, "product")
    delivery = runtime.continuation_outbox.get_active_for_workflow(wf)
    path = f"/nodes/{node.node_id}"
    _mutate(client, base, path, None, "delete")
    reply = message(preparing_world, "continue", "deleted")
    with patch.object(runtime.continuation_worker, "_clock", return_value=delivery.next_attempt_at):
        for _ in range(8):
            runtime.continuation_worker.run_once()
            checked = runtime.continuation_outbox.get(delivery.continuation_id)
            if checked.lease_generation > delivery.lease_generation:
                break
    assert checked.lease_generation > delivery.lease_generation
    assert checked.status == "retry_wait", checked.last_error_code
    assert "undo" in reply.lower(), reply
    _mutate(client, base, path + "/restore", {}, key=f"undo-{wf}")
    drain(runtime)
    assert runtime.continuation_outbox.get(delivery.continuation_id).status == "completed"


@pytest.mark.parametrize("repair", ["chat", "button", "rewrite", "legacy"])
def test_repaired_parent_resumes_once_after_restart(preparing_world, repair):
    api = preparing_world
    client, runtime, base, wf = api
    node = reach_draft(api, "product")
    delivery = runtime.continuation_outbox.get_active_for_workflow(wf)
    assert delivery.last_error_code == "prompt_preparation_pending"
    code = {
        "chat": "agent_protocol_mismatch",
        "button": "codex_executor_active",
        "rewrite": "role_brief_contract_invalid",
        "legacy": "agent_protocol_mismatch",
    }[repair]
    if repair == "legacy":
        # The previous barrier consumed a failure before the parent could be repaired.
        with patch.object(
            AgentCanvasMaterializationPromptPreparationBarrier, "_inspect", return_value=()
        ):
            fail_prompt(runtime, code)
            assert runtime.continuation_worker.run_once().failed == 1
        assert runtime.continuation_outbox.get(delivery.continuation_id).last_error_code == (
            "parent_materialization_revision_stale"
        )
    else:
        fail_prompt(runtime, code)
        drain(runtime)

    if repair == "legacy":
        message(api, "continue", "legacy")
    elif repair == "chat":
        message(api, "continue", "first")
        fail_prompt(runtime, code)
        drain(runtime)
        message(api, "continue", "again")
        message(api, "continue", "duplicate")
    elif repair == "button":
        response = client.post(
            f"{base}/nodes/{node.node_id}/prompt-preparation/retry",
            json={"operation_id": node.prompt_preparation.operation_id},
        )
        assert response.status_code == 202, response.text
    else:
        _mutate(
            client,
            base,
            f"/nodes/{node.node_id}",
            {"generation_prompt": "A bright coffee cup on a table."},
            "patch",
        )
        _mutate(client, base, "/runs", _run(node.node_id), key=f"run-{wf}")
        current = runtime.workflows.get_node(wf, node.node_id)
        assert current.status == "ready", current.error

    restarted = create_agent_canvas_runtime(
        client.app.dependency_overrides[get_settings](),
        bootstrap_model_policy=False,
        video_agent_gateway_override=GuidedGateway(),
    )
    try:
        restarted.post_ready_effects.run_once()
        drain(restarted)
        resumed = restarted.continuation_outbox.get(delivery.continuation_id)
        assert resumed.status == "completed", resumed.last_error_code
        products = [
            n for n in restarted.workflows.get_workflow(wf).nodes if n.creative_role == "product"
        ]
        assert sorted(n.structured_content["asset_kind"] for n in products) == [
            "main",
            "multi_view",
        ]
        assert all(n.prompt_preparation.status == "ready" for n in products)
        session = restarted.conversation_repository.get_guidance_session(wf)
        assert session.journey.stage != "product"
        assert session.interaction
        assert not restarted.continuation_worker.run_once().claimed
    finally:
        restarted.database.dispose()


@pytest.mark.parametrize(
    "repair,code",
    [
        ("continue", "agent_provider_transport_failed"),
        ("by itself", "agent_provider_timeout"),
        ("manual mode", "agent_provider_transport_failed"),
        ("by hand", "role_brief_contract_invalid"),
    ],
)
def test_automatic_mode_runs_a_draft_once_the_director_repaired_it(preparing_world, repair, code):
    client, runtime, base, wf = preparing_world
    media_mode(preparing_world, "automatic")
    node_id = reach_draft(preparing_world, "product").node_id
    fail_prompt(runtime, code, "retried" if repair == "by itself" else "failed")
    dispatcher, prompts = runtime.auto_run_dispatcher, runtime.prompt_preparation_worker
    assert dispatcher.run_once().failed == 1
    assert runtime.workflows.get_node(wf, node_id).status == "draft"
    if repair == "manual mode":
        media_mode(preparing_world, "manual")
    if repair == "by hand":
        # The page saves the prompt while the person is still writing it.
        for text in ("A bright", "A bright coffee cup on a table."):
            _mutate(client, base, f"/nodes/{node_id}", {"generation_prompt": text}, "patch")
    elif repair != "by itself":
        reply = message(preparing_world, "continue", "repair")
        assert reply.startswith("Retrying"), reply
    later = datetime.now(timezone.utc) + timedelta(minutes=1)
    with patch.object(prompts, "_clock", return_value=later):
        assert prompts.run_once().completed == (repair != "by hand")
    with patch.object(dispatcher, "_clock", return_value=later):
        assert dispatcher.run_once().submitted == (repair in {"continue", "by itself"})
        assert dispatcher.run_once().claimed == 0
    node = runtime.workflows.get_node(wf, node_id)
    assert node.prompt_preparation.status == "ready"
    assert node.status == ("ready" if repair in {"continue", "by itself"} else "draft")


def test_automatic_mode_runs_a_draft_that_is_prepared_anew(preparing_world):
    _, runtime, _, wf = preparing_world
    media_mode(preparing_world, "automatic")
    main = reach_draft(preparing_world, "product").node_id
    dispatcher, prompts = runtime.auto_run_dispatcher, runtime.prompt_preparation_worker
    assert prompts.run_once().completed == 1
    view = reach_draft(preparing_world, "product").node_id
    fail_prompt(runtime, "agent_provider_transport_failed")
    later = datetime.now(timezone.utc) + timedelta(minutes=1)
    with runtime.database.engine.begin() as connection:
        # The view is looked at first, and only then its Main is drawn.
        command = update(AgentCanvasAutomaticRunCommandRow)
        command = command.where(AgentCanvasAutomaticRunCommandRow.node_id == main)
        connection.execute(command.values(next_attempt_at=later.isoformat()))
    assert dispatcher.run_once().failed == 1
    with patch.object(dispatcher, "_clock", return_value=later):
        assert dispatcher.run_once().submitted == 1
        node = runtime.workflows.get_node(wf, view)
        assert node.status == "draft" and node.prompt_preparation.status == "queued"
        assert prompts.run_once().completed == 1
        assert dispatcher.run_once().submitted == 1
        assert dispatcher.run_once().claimed == 0
    assert runtime.workflows.get_node(wf, view).status == "ready"


def test_a_refused_run_does_not_follow_once_the_draft_has_a_result(preparing_world):
    client, runtime, base, wf = preparing_world
    media_mode(preparing_world, "automatic")
    node_id = reach_draft(preparing_world, "product").node_id
    fail_prompt(runtime, "role_brief_contract_invalid")
    dispatcher = runtime.auto_run_dispatcher
    assert dispatcher.run_once().failed == 1
    prompt = {"generation_prompt": "A bright coffee cup on a table."}
    _mutate(client, base, f"/nodes/{node_id}", prompt, "patch")
    _mutate(client, base, "/runs", _run(node_id), key=f"run-{wf}")
    assert runtime.workflows.get_node(wf, node_id).status == "ready"
    with runtime.database.engine.begin() as connection:
        now = datetime.now(timezone.utc)
        reopen_requests_refused_for_prompt(connection, workflow_id=wf, node_id=node_id, now=now)
    assert dispatcher.run_once().claimed == 0


def test_a_draft_that_stays_failed_is_checked_ever_less_often(preparing_world):
    _, runtime, _, wf = preparing_world
    reach_draft(preparing_world, "product")
    fail_prompt(runtime, "agent_provider_transport_failed")
    outbox = runtime.continuation_outbox
    first = current = outbox.get_active_for_workflow(wf)
    with patch.object(runtime.continuation_worker, "_clock") as clock:
        while current.next_attempt_at < first.created_at + timedelta(days=1):
            clock.return_value = current.next_attempt_at
            runtime.continuation_worker.run_once()
            current = outbox.get(first.continuation_id)
    assert current.status == "retry_wait"
    assert current.lease_generation - first.lease_generation < 32, "it writes events every time"


def test_any_wording_retries_the_draft_that_stopped_the_storyboard(preparing_world):
    _, runtime, _, wf = preparing_world
    node = reach_draft(preparing_world, "storyboard_sequence")
    # Earlier versions failed the stage together with the prompt of its draft.
    with patch.object(
        AgentCanvasMaterializationPromptPreparationBarrier, "_inspect", return_value=()
    ):
        fail_prompt(runtime, "agent_provider_transport_failed")
        assert runtime.continuation_worker.run_once().failed == 1

    def session():
        return runtime.conversation_repository.get_guidance_session(wf)

    assert session().journey.stage_status == "failed"
    reply = message(preparing_world, "Try the storyboard again, please.", "again")
    assert reply.startswith("Retrying prompt preparation"), reply
    drain(runtime)
    assert runtime.workflows.get_node(wf, node.node_id).prompt_preparation.status == "ready"
    assert session().journey.stage == "bgm"
    assert session().interaction
