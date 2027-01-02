"""Open guided questions remain usable across unrelated turns and requirement edits."""

import json
from unittest.mock import patch

import pytest
from sqlalchemy import update

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.persistence.agent_canvas_conversation_repository import AgentCanvasConversationRepository
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasChatTurnRow,
    AgentCanvasGuidanceSessionRow,
    AgentCanvasGuidedInteractionRow,
)
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from app.schemas.agent_canvas_production_journey import JourneyEvidenceV2
from app.schemas.agent_canvas_requirements import RequirementPatchV1
from app.services.agent_canvas_capability_dispatch import CapabilityDispatchService
from app.services.agent_canvas_conversation import DeterministicVideoAgentGateway
from app.services.agent_canvas_materialization_commit import AgentCanvasMaterializationCommitService
from app.services.agent_canvas_proposal_publication import ProposalPublicationRunner
from app.services.agent_canvas_production_journey_orchestration import (
    GuidedProductionJourneyService,
)
from app.services.pi_agent_runtime_client import PiAgentRuntimeError
from chat_media_helpers import post
from test_agent_canvas_guided_product_probe_api import create_product_api, png_bytes


SIDE_TASK = "Separate task: write a cup design draft"
PLATE = "Separate task: write a plate design draft"
FORMAT = RequirementPatchV1(
    controls_to_set=[{"control": "aspect_ratio", "value": "16:9", "source_quote": "Use 16:9"}]
)


class GuidedGateway(DeterministicVideoAgentGateway):
    def classify_turn_intent(self, context, *, turn_id):
        if context.user_input == "Add Barista":
            return TurnIntentDecisionV2(
                mode="guided_production",
                assistant_message="Noted.",
                objective=context.user_input,
                response_locale="en",
                requirement_patch={
                    "character_occurrences_to_set": [
                        {
                            "occurrence_index": 1,
                            "role": "Barista",
                            "identity_summary": "Barista smiles",
                            "presence": "include",
                            "source_quote": context.user_input,
                        }
                    ]
                },
            )
        if context.user_input.startswith("Separate task:"):
            return TurnIntentDecisionV2(
                mode="targeted_authoring",
                requested_capability="world_setting"
                if "world" in context.user_input
                else "product_design",
                objective=context.user_input,
                response_locale="en",
                requirement_patch=FORMAT if "Use 16:9" in context.user_input else None,
            )
        edit = context.user_input in {"Use 16:9", "Use 9:16"}
        return TurnIntentDecisionV2(
            mode="guided_production",
            assistant_message="Noted." if edit else "On it.",
            objective=context.user_input,
            response_locale="zh-CN" if context.user_input == "切换语言" else "en",
            requirement_patch={
                "controls_to_set": [
                    {
                        "control": "aspect_ratio",
                        "value": context.user_input[4:],
                        "source_quote": context.user_input,
                    }
                ]
            }
            if edit
            else None,
        )


def drain(runtime):
    for _ in range(8):
        prepared = runtime.prompt_preparation_worker.run_once()
        cycle = runtime.continuation_worker.run_once()
        if not prepared.claimed and not cycle.claimed:
            return
    pytest.fail("Guidance did not settle")


def session(client, base):
    response = client.get(f"{base}/creative-session")
    assert response.status_code == 200, response.text
    return response.json()


def submit(client, card, key, **fields):
    return client.post(
        card["submit_path"],
        json={
            "submission_kind": card["content"]["content_kind"],
            "expected_interaction_revision": card["revision"],
            "expected_session_revision": card["expected_session_revision"],
            **fields,
        },
        headers={"Idempotency-Key": f"{key}-{card['workflow_id']}"},
    )


def select(client, card, key="choose"):
    return submit(
        client, card, key, action="select", option_id=card["content"]["options"][0]["option_id"]
    )


@pytest.fixture(scope="module")
def guided_api(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp("guided")
    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    settings = Settings(
        media_data_dir=tmp_path / "media", agent_runtime_mode="fake", media_mode="mock"
    )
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
        monkeypatch.undo()


@pytest.fixture
def preparing_world(guided_api, request):
    return start_world(guided_api, request.node.name)


def start_world(guided_api, key):
    client, runtime = guided_api
    project = client.post(
        "/api/v2/projects", json={"name": "Coffee"}, headers={"Idempotency-Key": key}
    ).json()
    workflow_id = project["workflow_id"]
    base = f"/api/v2/workflows/{workflow_id}"
    start = post(client, workflow_id, {"text": "Make a coffee ad."}, f"start-{workflow_id}")
    assert start.status_code == 202, start.text
    drain(runtime)
    card = session(client, base)["interaction"]
    question = card["content"]["questions"][0]
    response = submit(
        client,
        card,
        "duration",
        answers=[
            {
                "answer_kind": "option",
                "question_id": question["question_id"],
                "option_id": question["options"][0]["option_id"],
            }
        ],
    )
    assert response.status_code == 202, response.text
    return client, runtime, base, workflow_id


@pytest.fixture
def world(preparing_world):
    client, runtime, base, _ = preparing_world
    drain(runtime)
    current = session(client, base)
    assert current["journey"]["stage"] == "world_view"
    return client, runtime, base, current["interaction"]


def edit_requirements(client, base, ratio="16:9", *, key=None):
    url = f"{base}/requirements"
    response = client.patch(
        url,
        headers={
            "If-Match": client.get(url).headers["etag"],
            "Idempotency-Key": key or f"format-{ratio}",
        },
        json={
            "controls_to_set": [
                {"control": "aspect_ratio", "value": ratio, "source_text": f"Use {ratio}"}
            ]
        },
    )
    assert response.status_code == 200, response.text


def send_while_preparing(client, base, workflow_id, message, *, key=None):
    response = post(client, workflow_id, {"text": message}, key or f"wait-{workflow_id}-{message}")
    assert response.status_code == 202, response.text
    turn = client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()
    assert turn["status"] == "completed", turn["error_code"]


def assert_world_ready(client, runtime, base, *, prior_proposals=0, expected_ratio="16:9"):
    drain(runtime)
    timeline = client.get(f"{base}/chat/timeline").json()
    for delivery in timeline["continuations"]:
        assert delivery["status"] in {"completed", "superseded"}, delivery["last_error_code"]
        turn = client.get(f"{base}/chat/turns/{delivery['continuation_turn_id']}").json()
        assert turn["status"] == delivery["status"], turn["error_code"]
    proposals = [item for item in timeline["items"] if item["entry_type"] == "concept_proposal"]
    assert len(proposals) == prior_proposals + 1
    assert (
        timeline["guidance_session"]["goal"]["explicit_constraints"]["aspect_ratio"]
        == expected_ratio
    )
    card = timeline["guidance_session"]["interaction"]
    assert card["content"]["stage"] == "world_view"
    accepted = select(client, card)
    assert accepted.status_code == 202, accepted.text
    drain(runtime)
    assert session(client, base)["interaction"]["kind"] == "product_source"


@pytest.fixture
def authored_revisions(monkeypatch):
    revisions = []
    author = GuidedGateway.run_capability

    def record(self, **kwargs):
        revisions.append(kwargs["context"]["requirement_projection"]["ledger_revision_id"])
        return author(self, **kwargs)

    monkeypatch.setattr(GuidedGateway, "run_capability", record)
    return revisions


@pytest.mark.parametrize("source", ["patch", "chat"])
def test_second_edit_replaces_queued_next_action(world, authored_revisions, source):
    client, runtime, base, original = world
    edit_requirements(client, base)
    if source == "patch":
        edit_requirements(client, base, "9:16")
    else:
        send_while_preparing(client, base, original["workflow_id"], "Use 9:16")
    revision = client.get(f"{base}/requirements").json()["revision_id"]
    assert_world_ready(client, runtime, base, prior_proposals=1, expected_ratio="9:16")
    assert authored_revisions == [revision]


def test_continue_message_does_not_reserve_queued_replacement(world):
    client, runtime, base, original = world
    edit_requirements(client, base)
    before = session(client, base)
    send_while_preparing(client, base, original["workflow_id"], "Please continue.")
    assert session(client, base) == before
    assert any(
        "still processing" in item["content"]
        for item in client.get(f"{base}/chat/timeline").json()["items"]
    )
    assert_world_ready(client, runtime, base, prior_proposals=1)


def test_question_finishes_while_continue_message_is_classified(preparing_world, monkeypatch):
    client, runtime, base, workflow_id = preparing_world
    classify = GuidedGateway.classify_turn_intent

    def finish_while_classifying(self, context, *, turn_id):
        drain(runtime)
        return classify(self, context, turn_id=turn_id)

    monkeypatch.setattr(GuidedGateway, "classify_turn_intent", finish_while_classifying)
    send_while_preparing(client, base, workflow_id, "Please continue.")
    assert any(
        "still processing" in item["content"]
        for item in client.get(f"{base}/chat/timeline").json()["items"]
    )
    assert session(client, base)["interaction"]["content"]["stage"] == "world_view"


def test_edit_after_reservation_fences_late_dispatch(world, authored_revisions, monkeypatch):
    client, runtime, base, _ = world
    edit_requirements(client, base)
    dispatch = CapabilityDispatchService.dispatch_next_action

    def edit_before_dispatch(self, *args, **kwargs):
        monkeypatch.setattr(CapabilityDispatchService, "dispatch_next_action", dispatch)
        edit_requirements(client, base, "9:16")
        drain(runtime)
        return dispatch(self, *args, **kwargs)

    monkeypatch.setattr(CapabilityDispatchService, "dispatch_next_action", edit_before_dispatch)
    drain(runtime)
    assert authored_revisions == [client.get(f"{base}/requirements").json()["revision_id"]]
    assert_world_ready(client, runtime, base, prior_proposals=1, expected_ratio="9:16")


@pytest.mark.parametrize("source", ["patch", "chat"])
def test_edit_during_queued_capability(preparing_world, authored_revisions, source):
    client, runtime, base, workflow_id = preparing_world
    if source == "patch":
        edit_requirements(client, base)
    else:
        send_while_preparing(client, base, workflow_id, "Use 16:9")
    revision = client.get(f"{base}/requirements").json()["revision_id"]
    assert_world_ready(client, runtime, base)
    assert authored_revisions == [revision]


def test_edit_during_agent_call_fences_late_result(preparing_world, monkeypatch):
    client, runtime, base, _ = preparing_world
    author = GuidedGateway.run_capability
    revisions = []

    def edit_during_call(self, **kwargs):
        revisions.append(kwargs["context"]["requirement_projection"]["ledger_revision_id"])
        if len(revisions) == 1:
            edit_requirements(client, base)
            edit_requirements(client, base, "9:16")
            drain(runtime)
        return author(self, **kwargs)

    monkeypatch.setattr(GuidedGateway, "run_capability", edit_during_call)
    runtime.continuation_worker.run_once()
    assert len(revisions) == 2
    assert revisions[-1] == client.get(f"{base}/requirements").json()["revision_id"]
    assert_world_ready(client, runtime, base, expected_ratio="9:16")


def test_edit_during_queued_product_entry_preserves_accepted_world(world):
    client, runtime, base, original = world
    assert select(client, original).status_code == 202
    runtime.prompt_preparation_worker.run_once()
    runtime.continuation_worker.run_once()
    before = client.get(f"{base}/chat/timeline").json()
    assert before["guidance_session"]["journey"]["stage"] == "product"
    assert any(
        item["operation"] == "next_action" and item["status"] == "queued"
        for item in before["continuations"]
    ), [(item["operation"], item["status"]) for item in before["continuations"]]
    edit_requirements(client, base)
    drain(runtime)
    after = client.get(f"{base}/chat/timeline").json()
    for item in after["continuations"]:
        assert item["status"] in {"completed", "superseded"}, item["last_error_code"]
    assert after["guidance_session"]["interaction"]["kind"] == "product_source"
    assert len(client.get(base).json()["nodes"]) == 1
    assert select(client, original).json()["replayed"]


def test_language_change_while_question_is_prepared(preparing_world):
    client, runtime, base, workflow_id = preparing_world
    send_while_preparing(client, base, workflow_id, "切换语言", key=f"locale-{workflow_id}")
    drain(runtime)
    current = session(client, base)
    assert current["response_locale"] == "zh-CN"
    assert current["interaction"]["content"]["stage"] == "world_view"
    assert select(client, current["interaction"]).status_code == 202


@pytest.mark.parametrize("interruption", ["queued_edit", "leased_edit", "leased_draft"])
def test_edit_before_accepted_world_is_committed(world, monkeypatch, interruption):
    client, runtime, base, card = world
    commit = AgentCanvasMaterializationCommitService.commit

    def edit_before_commit(self, plan):
        monkeypatch.setattr(AgentCanvasMaterializationCommitService, "commit", commit)
        if interruption == "leased_draft":
            send_while_preparing(client, base, card["workflow_id"], SIDE_TASK)
        else:
            edit_requirements(client, base, "9:16")
        return commit(self, plan)

    with patch.object(runtime.continuation_worker, "run_once"):
        assert select(client, card).status_code == 202
    if interruption != "queued_edit":
        monkeypatch.setattr(AgentCanvasMaterializationCommitService, "commit", edit_before_commit)
    else:
        edit_requirements(client, base, "9:16")
    drain(runtime)
    timeline = client.get(f"{base}/chat/timeline").json()
    for delivery in timeline["continuations"]:
        assert delivery["status"] == "completed", delivery["last_error_code"]
    assert timeline["guidance_session"]["interaction"]["kind"] == "product_source"
    if interruption != "leased_draft":
        assert (
            timeline["guidance_session"]["goal"]["explicit_constraints"]["aspect_ratio"] == "9:16"
        )
    assert len(client.get(base).json()["nodes"]) == (2 if interruption == "leased_draft" else 1)
    assert select(client, card).json()["replayed"]
    assert select(client, card, "other").status_code == 409


def test_continue_recovers_legacy_failure_before_first_commit(world):
    client, runtime, base, card = world
    with patch.object(runtime.continuation_worker, "run_once"):
        assert select(client, card).status_code == 202
    edit_requirements(client, base, "9:16")
    # Reproduce the non-retryable failure recorded by the old worker.
    with patch.object(
        ProposalPublicationRunner,
        "execute",
        side_effect=V2PersistenceError("proposal_not_available", "Obsolete proposal."),
    ):
        assert runtime.continuation_worker.run_once().failed == 1
    assert not client.get(base).json()["nodes"]
    send_while_preparing(client, base, card["workflow_id"], "Please continue.")
    drain(runtime)
    current = session(client, base)
    assert current["interaction"] and current["interaction"]["kind"] == "product_source"
    assert current["goal"]["explicit_constraints"]["aspect_ratio"] == "9:16"
    assert len(client.get(base).json()["nodes"]) == 1
    assert select(client, card).json()["replayed"]


@pytest.mark.parametrize("legacy", [False, True])
def test_add_character_while_accepted_world_is_saved(world, legacy):
    client, runtime, base, card = world
    assert select(client, card).status_code == 202
    send_while_preparing(client, base, card["workflow_id"], "Add Barista")
    drain(runtime)
    saved = runtime.conversation_repository.get_guidance_session(card["workflow_id"])
    if legacy:
        # Old busy replies persisted the ledger without projecting its characters.
        decisions = tuple(d for d in saved.journey.decisions if d.element_kind != "character")
        incomplete = saved.journey.model_copy(update={"decisions": decisions})
        with runtime.database.engine.begin() as connection:
            connection.execute(
                update(AgentCanvasGuidanceSessionRow)
                .where(AgentCanvasGuidanceSessionRow.session_id == saved.session_id)
                .values(journey_state_json=incomplete.model_dump_json())
            )
    else:
        assert [
            d.requirements["role"] for d in saved.journey.decisions if d.element_kind == "character"
        ] == ["Barista"]
    current = session(client, base)
    assert current["interaction"]["kind"] == "product_source"
    assert current["interaction"]["expected_session_revision"] == current["revision"]
    assert session(client, base) == current
    characters = client.get(f"{base}/requirements").json()["character_occurrences"]
    assert [item["role"] for item in characters] == ["Barista"]
    assert [
        (item["occurrence_id"], item["requirements"]["role"])
        for item in current["journey"]["decisions"]
        if item["element_kind"] == "character"
    ] == [(characters[0]["occurrence_id"], "Barista")]
    assert len(client.get(base).json()["nodes"]) == 1


@pytest.mark.parametrize("during_call", [False, True])
def test_side_request_while_question_is_prepared(preparing_world, monkeypatch, during_call):
    client, runtime, base, workflow_id = preparing_world
    author = GuidedGateway.run_capability
    calls = []

    def write_question(self, **kwargs):
        calls.append(kwargs["request_identity"])
        if during_call and len(calls) == 1:
            send_while_preparing(client, base, workflow_id, SIDE_TASK)
        return author(self, **kwargs)

    monkeypatch.setattr(GuidedGateway, "run_capability", write_question)
    if not during_call:
        send_while_preparing(client, base, workflow_id, SIDE_TASK)
    drain(runtime)
    assert len(client.get(base).json()["nodes"]) == 1
    timeline = client.get(f"{base}/chat/timeline").json()
    for item in timeline["continuations"]:
        assert item["status"] in {"completed", "superseded"}, item["last_error_code"]
    assert len(calls) == 1
    card = timeline["guidance_session"]["interaction"]
    assert card["content"]["stage"] == "world_view"
    assert select(client, card).status_code == 202
    drain(runtime)
    assert session(client, base)["interaction"]["kind"] == "product_source"


def side_request(client, base, card):
    response = post(client, card["workflow_id"], {"text": SIDE_TASK}, f"side-{card['workflow_id']}")
    assert response.status_code == 202, response.text
    return client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()


def assert_resumed(world, *, draft_count=1):
    client, runtime, base, original = world
    current = session(client, base)
    assert current["journey"]["suspended_action"] is None
    card = current["interaction"]
    assert card["content"] == original["content"]
    assert card["revision"] > original["revision"]
    proposal = client.get(f"{base}/chat/proposals/{card['content']['proposal_id']}").json()
    assert proposal["guidance_session_revision"] == current["revision"]
    assert session(client, base) == current
    assert len(client.get(base).json()["nodes"]) == draft_count
    response = select(client, card)
    assert response.status_code == 202, response.text
    drain(runtime)
    assert session(client, base)["journey"]["stage"] == "product"


def test_side_draft_restores_same_question(world):
    client, _, base, card = world
    turn = side_request(client, base, card)
    assert turn["status"] == "completed", turn
    assert_resumed(world)


@pytest.mark.parametrize("interruption", ["startup_lease", "locked_failure"])
def test_message_after_interrupted_turn(world, interruption):
    client, runtime, base, card = world
    workflow_id = card["workflow_id"]
    if interruption == "startup_lease":
        stuck = runtime.conversations.submit_message(
            workflow_id, text=PLATE, idempotency_key=f"stuck-{workflow_id}"
        ).turn_id
        runtime.conversation_repository.mark_turn_running(stuck)
        lease = PiAgentRuntimeError("agent_run_in_progress", "Already running.", retryable=True)
        with patch.object(GuidedGateway, "classify_turn_intent", side_effect=lease):
            runtime.conversations.recover_pending_turns()
    else:
        with (
            patch.object(GuidedGateway, "classify_turn_intent", side_effect=RuntimeError("broken")),
            patch.object(
                runtime.conversation_repository,
                "fail_turn",
                side_effect=RuntimeError("database is locked"),
            ),
        ):
            stuck = post(client, workflow_id, {"text": PLATE}, f"stuck-{workflow_id}").json()[
                "turn_id"
            ]

    assert runtime.conversations.get_turn(stuck).status == "running"
    assert side_request(client, base, card)["status"] == "completed"
    assert runtime.conversations.get_turn(stuck).status == "running"
    assert_resumed(world)


@pytest.mark.parametrize("locked", [False, True])
def test_interruption_with_waiting_retry_and_new_message(world, monkeypatch, locked):
    client, runtime, base, card = world
    workflow_id = card["workflow_id"]
    source = runtime.conversations.submit_message(
        workflow_id, text=PLATE, idempotency_key=f"retry-source-{workflow_id}"
    )
    runtime.conversation_repository.fail_turn(
        source.turn_id, code="runtime_timeout", message="Timeout", retryable=True
    )
    other = client.post(
        "/api/v2/projects",
        json={"name": "Other"},
        headers={"Idempotency-Key": f"other-{workflow_id}"},
    ).json()["workflow_id"]
    classify = GuidedGateway.classify_turn_intent
    waiting = []
    seen = []

    def interrupt(self, context, *, turn_id):
        seen.append(turn_id)
        if context.user_input == "Please continue.":
            waiting.append(
                client.post(
                    f"{base}/chat/turns/{source.turn_id}/retry",
                    json={
                        "expected_workflow_revision": client.get(base).json()["revision"],
                        "expected_session_revision": card["expected_session_revision"],
                    },
                    headers={"Idempotency-Key": f"retry-{workflow_id}"},
                )
            )
            waiting.append(post(client, workflow_id, {"text": SIDE_TASK}, f"next-{workflow_id}"))
            waiting.append(post(client, other, {"text": "Make a tea ad."}, f"tea-{other}"))
            if locked:
                raise RuntimeError("broken")
            raise PiAgentRuntimeError("agent_run_in_progress", "Already running.", retryable=True)
        return classify(self, context, turn_id=turn_id)

    monkeypatch.setattr(GuidedGateway, "classify_turn_intent", interrupt)
    if locked:

        def fail(*args, **kwargs):
            raise RuntimeError("database is locked")

        monkeypatch.setattr(runtime.conversation_repository, "fail_turn", fail)
    first = post(client, workflow_id, {"text": "Please continue."}, f"busy-{workflow_id}")
    retry, new, independent = waiting
    assert all(r.status_code == 202 for r in waiting), [r.text for r in waiting]
    assert seen == [r.json()["turn_id"] for r in [first, independent, retry, new]]
    assert [n["summary_prompt"] for n in client.get(base).json()["nodes"]] == [PLATE, SIDE_TASK]
    assert_resumed(world, draft_count=2)


@pytest.mark.parametrize("during", ["open", "edit", "working", "continue", "chat_edit"])
def test_overlapping_side_tasks(request, during, monkeypatch):
    client, runtime, base, original = request.getfixturevalue(
        "preparing_world" if during == "working" else "world"
    )
    workflow_id = original if during == "working" else original["workflow_id"]
    messages = [PLATE]
    if during == "open":
        messages.append("Separate task: write a saucer design draft")
    if during == "continue":
        messages = ["Please continue."]
    if during == "chat_edit":
        messages = [PLATE + ". Use 16:9"]
    service = runtime.conversations._command_service
    save = service.submit
    responses = []
    waiting = []

    def interrupt(**kwargs):
        monkeypatch.setattr(service, "submit", save)
        for text in messages:
            responses.append(post(client, workflow_id, {"text": text}, f"{workflow_id}-{text}"))
            waiting.append(
                client.get(f"{base}/chat/turns/{responses[-1].json()['turn_id']}").json()["status"]
            )
        if during == "edit":
            edit_requirements(client, base)
        return save(**kwargs)

    monkeypatch.setattr(service, "submit", interrupt)
    first = post(client, workflow_id, {"text": SIDE_TASK}, f"side-{workflow_id}")
    assert len(responses) == len(messages)
    for response in [first, *responses]:
        assert response.status_code == 202, response.text
        turn = client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()
        assert turn["status"] == "completed", turn["error_code"]
    drafts = [SIDE_TASK, *messages] if during != "continue" else [SIDE_TASK]
    assert [node["summary_prompt"] for node in client.get(base).json()["nodes"]] == drafts
    assert waiting == ["queued"] * len(messages)
    if during in {"edit", "chat_edit"}:
        assert_world_ready(client, runtime, base, prior_proposals=1)
    elif during == "working":
        drain(runtime)
        card = session(client, base)["interaction"]
        assert select(client, card).status_code == 202
    else:
        assert_resumed((client, runtime, base, original), draft_count=len(drafts))


def test_repeated_side_task_with_mentioned_draft(world):
    client, _, base, card = world
    assert side_request(client, base, card)["status"] == "completed"
    (cup,) = client.get(base).json()["nodes"]
    response = post(
        client,
        card["workflow_id"],
        {"text": PLATE, "mentioned_node_ids": [cup["node_id"]]},
        f"plate-{card['workflow_id']}",
    )
    assert response.status_code == 202, response.text
    turn = client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()
    assert turn["status"] == "completed", turn["error_code"]
    workflow = client.get(base).json()
    (binding,) = workflow["bindings"]
    assert binding["source"]["source_node_id"] == cup["node_id"]
    assert binding["target_node_id"] == workflow["nodes"][1]["node_id"]
    assert_resumed(world, draft_count=2)


@pytest.mark.parametrize("failure", ["policy", "provider", "exception"])
def test_failed_side_task_hands_back_question(world, failure, monkeypatch):
    client, runtime, base, card = world
    text = "Separate task: write a world setting" if failure == "policy" else SIDE_TASK
    if failure != "policy":

        def fail(**kwargs):
            if failure == "provider":
                raise PiAgentRuntimeError("agent_provider_timeout", "Timeout", retryable=True)
            raise RuntimeError("Interrupted before saving")

        monkeypatch.setattr(runtime.conversations._command_service, "submit", fail)
    response = post(client, card["workflow_id"], {"text": text}, f"err-{card['workflow_id']}")
    assert response.status_code == 202, response.text
    turn = client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()
    assert turn["status"] == "failed", turn
    assert not client.get(base).json()["nodes"]
    state = runtime.conversation_repository.get_guidance_session(card["workflow_id"])
    assert state.journey.suspended_action is None
    current = session(client, base)["interaction"]
    assert current["content"] == card["content"]
    assert select(client, current).status_code == 202


@pytest.mark.parametrize("status", ["failed", "completed"])
def test_legacy_side_turn_without_receipt_recovers_once(world, status):
    client, runtime, base, card = world
    workflow_id = card["workflow_id"]
    turn = runtime.conversations.submit_message(
        workflow_id, text=SIDE_TASK, idempotency_key=f"old-side-{workflow_id}"
    )
    GuidedProductionJourneyService(runtime.conversation_repository).apply_evidence(
        workflow_id,
        evidence=JourneyEvidenceV2(
            evidence_id=f"targeted-start:{turn.turn_id}",
            evidence_kind="targeted_action_started",
            action_id=turn.turn_id,
            source_id=turn.turn_id,
        ),
        expected_session_revision=card["expected_session_revision"],
        idempotency_key=f"targeted-start:{turn.turn_id}",
    )
    assert session(client, base)["journey"]["suspended_action"] is not None
    with runtime.database.engine.begin() as connection:
        connection.execute(
            update(AgentCanvasChatTurnRow)
            .where(AgentCanvasChatTurnRow.turn_id == turn.turn_id)
            .values(
                status=status,
                error_code="next_action_application_failed" if status == "failed" else None,
            )
        )
    assert select(client, card, "old").status_code == 409
    assert_resumed(world, draft_count=0)


def test_edit_finishes_during_side_classification(world, monkeypatch):
    client, runtime, base, card = world
    classify = GuidedGateway.classify_turn_intent

    def edit_while_classifying(self, context, *, turn_id):
        edit_requirements(client, base)
        drain(runtime)
        return classify(self, context, turn_id=turn_id)

    monkeypatch.setattr(GuidedGateway, "classify_turn_intent", edit_while_classifying)
    turn = side_request(client, base, card)
    assert turn["status"] == "completed", turn["error_code"]
    assert len(client.get(base).json()["nodes"]) == 1
    assert_world_ready(client, runtime, base, prior_proposals=1)


@pytest.mark.parametrize("followup", [False, True])
def test_failed_turn_with_committed_draft_recovers_once(world, followup):
    client, _, base, card = world
    apply = GuidedProductionJourneyService.apply_evidence
    queued = []

    def fail_after_save(self, workflow_id, **kwargs):
        if kwargs["idempotency_key"].startswith("targeted-finish:") and not queued:
            if followup:
                queued.append(post(client, workflow_id, {"text": PLATE}, f"plate-{workflow_id}"))
            raise ValueError("Interrupted after saving the draft")
        return apply(self, workflow_id, **kwargs)

    with patch.object(GuidedProductionJourneyService, "apply_evidence", fail_after_save):
        turn = side_request(client, base, card)
    assert turn["status"] == "failed"
    if followup:
        second = client.get(f"{base}/chat/turns/{queued[0].json()['turn_id']}").json()
        assert second["status"] == "completed", second["error_code"]
    assert_resumed(world, draft_count=2 if followup else 1)


@pytest.mark.parametrize("source", ["patch", "chat", "legacy"])
def test_edit_replaces_obsolete_concept(world, source):
    client, runtime, base, card = world
    if source == "patch":
        edit_requirements(client, base)
    elif source == "chat":
        assert post(client, card["workflow_id"], {"text": "Use 16:9"}).status_code == 202
    else:
        # Simulate a ledger commit that left the superseded proposal's wait in place.
        workflow_id = card["workflow_id"]
        proposal = client.get(f"{base}/chat/proposals/{card['content']['proposal_id']}").json()
        with patch.object(AgentCanvasConversationRepository, "refresh_guided_step"):
            runtime.requirements.apply_user_turn_patch(
                workflow_id,
                expected_revision_no=runtime.requirements.get_current(workflow_id).revision_no,
                source_turn_id=proposal["turn_id"],
                user_input="Use 16:9",
                patch=FORMAT,
            )
        assert client.get(f"{base}/chat/timeline").status_code == 200
        assert session(client, base)["interaction"] is None
    drain(runtime)
    current = session(client, base)
    new = current["interaction"]
    assert current["goal"]["explicit_constraints"]["aspect_ratio"] == "16:9"
    assert new["content"]["proposal_id"] != card["content"]["proposal_id"]
    assert new["content"]["stage"] == "world_view"
    assert current["topics"][0]["source_proposal_id"] == new["content"]["proposal_id"]
    old = client.get(f"{base}/chat/proposals/{card['content']['proposal_id']}").json()
    assert old["availability"] == "superseded"
    assert select(client, card).status_code == 409
    response = select(client, new, "fresh")
    assert response.status_code == 202, response.text
    drain(runtime)
    assert session(client, base)["journey"]["stage"] == "product"


@pytest.mark.parametrize("message", [SIDE_TASK, "切换语言"])
def test_pre_message_answer_stays_stale_until_reread(world, message):
    client, _, base, old = world
    assert (
        post(
            client, old["workflow_id"], {"text": message}, f"extra-{old['workflow_id']}"
        ).status_code
        == 202
    )
    rejected = select(client, old)
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "guided_interaction_stale"
    current = session(client, base)["interaction"]
    accepted = select(client, current, "fresh")
    assert accepted.status_code == 202, accepted.text


def test_upload_after_edit_uses_current_product_question(world):
    client, runtime, base, card = world
    assert select(client, card).status_code == 202
    drain(runtime)
    original = session(client, base)["interaction"]
    edit_requirements(client, base)
    current = session(client, base)["interaction"]
    content = current["content"]
    assert current["interaction_id"] == original["interaction_id"]
    upload = client.post(
        f"{base}/assets/upload",
        files={"file": ("cup.png", png_bytes(180, 80, 30), "image/png")},
        data={"metadata": json.dumps({"media_type": "image", "title": "Cup"})},
        headers={"Idempotency-Key": "picture"},
    )
    assert upload.status_code == 201, upload.text
    asset = upload.json()["asset"]
    action = {
        "input_kind": "main",
        "choice": "upload",
        "question_id": content["question_id"],
        "expected_guidance_revision": content["expected_guidance_revision"],
        "asset_versions": [{"asset_id": asset["asset_id"], "version_id": asset["version_id"]}],
    }
    stale = {
        **action,
        "expected_guidance_revision": original["content"]["expected_guidance_revision"],
    }
    assert submit(client, current, "stale", action=stale).status_code == 409
    response = submit(client, current, "upload", action=action)
    assert response.status_code == 202, response.text
    assert submit(client, current, "upload", action=action).json()["replayed"]
    nodes = client.get(base).json()["nodes"]
    assert [n["output_asset_id"] for n in nodes if n["creative_role"] == "product"] == [
        asset["asset_id"]
    ]


def test_legacy_product_question_rejects_stale_generate_and_accepts_reread(world):
    client, runtime, base, card = world
    assert select(client, card).status_code == 202
    drain(runtime)
    old = session(client, base)["interaction"]
    edit_requirements(client, base)
    # Legacy rows retained the original content even though the interaction revision changed.
    with runtime.database.engine.begin() as connection:
        connection.execute(
            update(AgentCanvasGuidedInteractionRow)
            .where(AgentCanvasGuidedInteractionRow.interaction_id == old["interaction_id"])
            .values(content_json=json.dumps(old["content"]))
        )
    current = session(client, base)["interaction"]
    action = {
        "input_kind": "main",
        "choice": "generate",
        "question_id": old["content"]["question_id"],
        "expected_guidance_revision": old["content"]["expected_guidance_revision"],
    }
    rejected = submit(client, current, "old", action=action)
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "guided_interaction_stale"
    action["expected_guidance_revision"] = current["content"]["expected_guidance_revision"]
    accepted = submit(client, current, "new", action=action)
    assert accepted.status_code == 202, accepted.text
    drain(runtime)
    assert session(client, base)["interaction"]["kind"] == "concept_choice"


def test_world_revisions_keep_the_last_six_options(world, monkeypatch):
    client, runtime, base, card = world
    proposal_url = f"{base}/chat/proposals"
    proposal = client.get(f"{proposal_url}/{card['content']['proposal_id']}").json()
    assert len(proposal["options"]) == len(card["content"]["options"]) == 3

    def new_directions(self, **kwargs):
        # The deterministic gateway otherwise repeats the same three choices.
        result = DeterministicVideoAgentGateway.run_capability(self, **kwargs).model_dump()
        for option in result["options"]:
            option["title"] = f"Set {revision} {option['title']}"
        return result

    monkeypatch.setattr(GuidedGateway, "run_capability", new_directions)
    for revision in range(2, 5):
        prior = proposal
        action = next(a for a in proposal["actions"] if a["action"] == "revise_options")
        response = client.post(
            f"{proposal_url}/{prior['proposal_id']}/actions",
            json={
                "action": "revise_options",
                "action_id": action["action_id"],
                "expected_session_revision": action["expected_session_revision"],
                "instruction": "Three genuinely new world settings.",
            },
            headers={"Idempotency-Key": action["action_id"]},
        )
        assert response.status_code == 202, response.text
        drain(runtime)
        turn = client.get(f"{base}/chat/turns/{response.json()['turn_id']}").json()
        assert turn["status"] == "completed", turn["error_code"]
        card = session(client, base)["interaction"]
        detail = client.get(f"{proposal_url}/{card['content']['proposal_id']}")
        assert detail.status_code == 200, detail.text
        proposal = detail.json()
        assert proposal["proposal_revision"] == revision
        titles = [o["title"] for o in proposal["options"]]
        assert titles[:3] == [o["title"] for o in prior["options"][-3:]]
        assert titles[3:] == [f"Set {revision} Option {i}" for i in range(1, 4)]
        timeline = client.get(f"{base}/chat/timeline").json()
        assert timeline["guidance_session"]["interaction"] == card
        entries = [item for item in timeline["items"] if item["entry_type"] == "concept_proposal"]
        ids = [o["option_id"] for o in proposal["options"]]
        assert [o["option_id"] for o in card["content"]["options"]] == ids
        assert [o["option_id"] for o in entries[-1]["metadata"]["options"]] == ids
        historical = client.get(f"{proposal_url}/{prior['proposal_id']}").json()
        assert historical["availability"] == "superseded"
        assert historical["options"] == prior["options"]

    selected = submit(client, card, "sixth", action="select", option_id=ids[5])
    assert selected.status_code == 202, selected.text
    drain(runtime)
    assert session(client, base)["interaction"]["kind"] == "product_source"


def test_publication_limit_preserves_choice_for_explicit_retry(world):
    client, runtime, base, card = world
    commit = AgentCanvasMaterializationCommitService.commit
    attempts = []

    def keep_editing(self, plan):
        attempts.append(plan.materialization_id)
        if len(attempts) <= 4:
            ratio = "9:16" if len(attempts) % 2 else "16:9"
            edit_requirements(client, base, ratio, key=f"edit-{len(attempts)}")
        return commit(self, plan)

    with patch.object(AgentCanvasMaterializationCommitService, "commit", keep_editing):
        assert select(client, card).status_code == 202
        drain(runtime)
    assert len(attempts) == 3
    assert not client.get(base).json()["nodes"]
    proposal_url = f"{base}/chat/proposals/{card['content']['proposal_id']}"
    failed = client.get(proposal_url).json()["materialization"]
    assert failed["status"] == "failed" and failed["retryable"]
    assert attempts == [failed["materialization_id"]] * 3
    turn_url = f"{base}/chat/turns/{failed['turn_id']}"
    assert client.get(turn_url).json()["actionable_failure"]["user_action"] == "retry"
    request = {
        "expected_workflow_revision": client.get(base).json()["revision"],
        "expected_session_revision": session(client, base)["revision"],
    }
    headers = {"Idempotency-Key": f"retry-{failed['turn_id']}"}
    stale = {**request, "expected_session_revision": card["expected_session_revision"]}
    assert client.post(f"{turn_url}/retry", json=stale, headers=headers).status_code == 409
    response = client.post(f"{turn_url}/retry", json=request, headers=headers)
    assert response.status_code == 202, response.text
    drain(runtime)
    assert client.post(f"{turn_url}/retry", json=request, headers=headers).json()["replayed"]
    saved = client.get(proposal_url).json()["materialization"]
    assert saved["status"] == "completed" and saved["attempt_no"] == 2
    assert saved["materialization_id"] == failed["materialization_id"]
    assert saved["option_id"] == card["content"]["options"][0]["option_id"]
    assert len(client.get(base).json()["nodes"]) == 1
    assert session(client, base)["interaction"]["kind"] == "product_source"
