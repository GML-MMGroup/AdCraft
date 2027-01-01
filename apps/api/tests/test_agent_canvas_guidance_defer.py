"""Deferred topics wait for a user request and then get a new proposal."""

import json

import pytest
from sqlalchemy import delete, update

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.persistence.models import (
    AgentCanvasGuidanceAwaitingRow,
    AgentCanvasGuidanceSessionRow,
    AgentCanvasGuidedInteractionRow,
)
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from app.services.agent_canvas_conversation import DeterministicVideoAgentGateway
from chat_media_helpers import post
from test_agent_canvas_guided_product_probe_api import create_product_api


class GuidedGateway(DeterministicVideoAgentGateway):
    def classify_turn_intent(self, context, *, turn_id):
        return TurnIntentDecisionV2(
            mode="guided_production",
            objective=context.user_input,
            response_locale="en",
            assistant_message="I'll suggest some directions.",
        )


@pytest.fixture(scope="module")
def api(tmp_path_factory):
    root = tmp_path_factory.mktemp("defer")
    with pytest.MonkeyPatch.context() as patch:
        patch.delenv("DATABASE_URL", raising=False)
        patch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", root)
        settings = Settings(media_data_dir=root, agent_runtime_mode="fake", media_mode="mock")
        client = create_product_api(settings)
        runtime = create_agent_canvas_runtime(
            settings, bootstrap_model_policy=False, video_agent_gateway_override=GuidedGateway()
        )
        client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
        try:
            yield client, runtime
        finally:
            client.close()
            runtime.database.dispose()


def timeline(api, workflow_id):
    client, runtime = api
    # No lifespan worker runs in the test application.
    for _ in range(8):
        if not runtime.continuation_worker.run_once().claimed:
            break
    result = client.get(f"/api/v2/workflows/{workflow_id}/chat/timeline")
    assert result.status_code == 200, result.text
    return result.json()


def submit(client, interaction, **answer):
    result = client.post(
        interaction["submit_path"],
        headers={"Idempotency-Key": interaction["interaction_id"]},
        json={
            "expected_interaction_revision": interaction["revision"],
            "expected_session_revision": interaction["expected_session_revision"],
            "submission_kind": interaction["content"]["content_kind"],
            **answer,
        },
    )
    assert result.is_success, result.text
    return result.json()


def advance(client, state, key):
    return client.post(
        f"/api/v2/workflows/{state['workflow_id']}/chat/guidance/advance",
        headers={"Idempotency-Key": f"{state['workflow_id']}-{key}"},
        json={"precondition": state["guidance_advance_precondition"]},
    )


def resume_chat(client, workflow_id, text="Continue."):
    result = post(client, workflow_id, {"text": text}, key=f"continue-{workflow_id}")
    assert result.status_code == 202, result.text
    turn = client.get(
        f"/api/v2/workflows/{workflow_id}/chat/turns/{result.json()['turn_id']}"
    ).json()
    assert turn["status"] == "completed", turn["error_code"]
    return turn["turn_id"]


@pytest.fixture
def world(api, request):
    client, _ = api
    project = client.post(
        "/api/v2/projects", json={"name": "Ad"}, headers={"Idempotency-Key": request.node.name}
    )
    workflow_id = project.json()["workflow_id"]
    assert post(client, workflow_id, {"text": "Make an ad."}, key=workflow_id).status_code == 202
    intake = timeline(api, workflow_id)["guidance_session"]["interaction"]
    question = intake["content"]["questions"][0]
    answer = {
        "question_id": question["question_id"],
        "answer_kind": "option",
        "option_id": question["options"][0]["option_id"],
    }
    submit(client, intake, answers=[answer])
    session = timeline(api, workflow_id)["guidance_session"]
    assert session["journey"]["stage"] == "world_view"
    return session


def assert_idle(api, session):
    client, _ = api
    workflow_id = session["workflow_id"]
    state = timeline(api, workflow_id)
    idle = state["guidance_session"]
    assert idle["interaction"] is idle["active_proposal_id"] is None
    assert idle["journey"]["active_action"] is None
    assert idle["journey"]["stage_status"] == "waiting_user"
    assert idle["journey"]["stage"] == session["journey"]["stage"]
    assert idle["current_topic_id"] == session["current_topic_id"]
    assert idle["element_decisions"] == session["element_decisions"]
    topic = next(t for t in idle["topics"] if t["topic_id"] == session["current_topic_id"])
    assert topic["status"] == "deferred"
    assert state["guidance_advance_precondition"] is not None
    assert client.get(f"/api/v2/workflows/{workflow_id}").json()["nodes"] == []
    return state


def fresh_proposal(api, session):
    state = timeline(api, session["workflow_id"])["guidance_session"]
    original = session["interaction"]
    fresh = state["interaction"]
    assert fresh is not None
    assert fresh["interaction_id"] != original["interaction_id"]
    assert fresh["content"]["proposal_id"] != original["content"]["proposal_id"]
    assert fresh["content"]["capability_id"] == original["content"]["capability_id"]
    assert state["current_topic_id"] == session["current_topic_id"]
    assert state["awaiting"]["interaction_id"] == fresh["interaction_id"]
    assert set(fresh["allowed_actions"]) == set(original["allowed_actions"])
    return state


def test_defer_and_resume_twice_then_exclude(api, world):
    client, _ = api
    workflow_id = world["workflow_id"]
    submit(client, world["interaction"], action="defer")
    assert submit(client, world["interaction"], action="defer")["replayed"]
    first = assert_idle(api, world)
    assert advance(client, first, "resume").status_code == 202
    second = fresh_proposal(api, world)
    submit(client, second["interaction"], action="defer")
    assert_idle(api, second)
    stale = advance(client, first, "old")
    assert stale.json()["detail"]["code"] == "guidance_advance_stale"
    message_turn_id = resume_chat(client, workflow_id, "Show other ideas.")
    latest = fresh_proposal(api, second)
    assert latest["journey"]["active_action"]["turn_id"] == message_turn_id
    submit(client, latest["interaction"], action="exclude")
    excluded = timeline(api, workflow_id)["guidance_session"]
    assert excluded["topics"][0]["status"] == "excluded"
    assert excluded["journey"]["stage"] == "product"


def test_defer_product_preserves_source_choice(api, world):
    client, _ = api
    workflow_id = world["workflow_id"]
    submit(client, world["interaction"], action="exclude")
    assert advance(client, timeline(api, workflow_id), "product").status_code == 202
    source = timeline(api, workflow_id)["guidance_session"]["interaction"]
    submit(
        client,
        source,
        action={
            "choice": "generate",
            "input_kind": "main",
            "expected_guidance_revision": source["content"]["expected_guidance_revision"],
            "question_id": source["content"]["question_id"],
        },
    )
    product = timeline(api, workflow_id)["guidance_session"]
    assert product["interaction"]["content"]["capability_id"] == "product_design"
    submit(client, product["interaction"], action="defer")
    deferred = assert_idle(api, product)
    assert advance(client, deferred, "resume-product").status_code == 202
    fresh_proposal(api, product)


@pytest.mark.parametrize("with_card", [True, False])
def test_defer_by_proposal_action(api, world, with_card):
    client, runtime = api
    workflow_id = world["workflow_id"]
    url = f"/api/v2/workflows/{workflow_id}/chat/proposals/{world['active_proposal_id']}"
    action = next(a for a in client.get(url).json()["actions"] if a["action"] == "defer_topic")
    if not with_card:
        # Earlier proposals can have a chat action without a matching interaction.
        interaction_id = world["interaction"]["interaction_id"]
        with runtime.database.engine.begin() as connection:
            connection.execute(
                delete(AgentCanvasGuidanceAwaitingRow).where(
                    AgentCanvasGuidanceAwaitingRow.workflow_id == workflow_id
                )
            )
            connection.execute(
                update(AgentCanvasGuidedInteractionRow)
                .where(AgentCanvasGuidedInteractionRow.interaction_id == interaction_id)
                .values(status="closed")
            )
    body = {k: action[k] for k in ("action", "action_id", "expected_session_revision")}
    headers = {"Idempotency-Key": action["action_id"]}
    result = client.post(f"{url}/actions", json=body, headers=headers)
    assert result.status_code == 202, result.text
    replay = client.post(f"{url}/actions", json=body, headers=headers)
    assert replay.status_code == 202, replay.text
    assert replay.json()["replayed"] and replay.json()["turn_id"] == result.json()["turn_id"]
    assert_idle(api, world)
    resume_chat(client, workflow_id)
    fresh = fresh_proposal(api, world)["interaction"]
    if with_card:
        submit(client, fresh, action="delegate")
    else:
        submit(client, fresh, action="custom", custom_text="A quiet courtyard")
    assert timeline(api, workflow_id)["guidance_session"]["topics"][0]["status"] == "selected"


@pytest.mark.parametrize("resume", ["message", "advance"])
def test_existing_stalled_project(api, world, resume):
    client, runtime = api
    workflow_id = world["workflow_id"]
    submit(client, world["interaction"], action="defer")

    def restore_reservation(action):
        journey = {**world["journey"], "active_action": action}
        with runtime.database.engine.begin() as connection:
            connection.execute(
                update(AgentCanvasGuidanceSessionRow)
                .where(AgentCanvasGuidanceSessionRow.workflow_id == workflow_id)
                .values(journey_state_json=json.dumps(journey), current_topic_id=None)
            )

    # The old write left the original action reserved after closing the proposal.
    action = world["journey"]["active_action"]
    restore_reservation({**action, "action_id": "unrelated"})
    assert timeline(api, workflow_id)["guidance_advance_precondition"] is None
    restore_reservation(action)
    if resume == "message":
        resume_chat(client, workflow_id)
    else:
        state = timeline(api, workflow_id)
        assert state["guidance_advance_precondition"] is not None
        assert advance(client, state, "continue").status_code == 202
    fresh = fresh_proposal(api, world)["interaction"]
    submit(client, fresh, action="select", option_id=fresh["content"]["options"][0]["option_id"])
    assert timeline(api, workflow_id)["guidance_session"]["journey"]["stage"] == "product"
