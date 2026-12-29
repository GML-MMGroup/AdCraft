"""Guided custom directions through the public API and durable workers."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256

import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from app.services.agent_canvas_conversation import DeterministicVideoAgentGateway
from app.services.agent_canvas_materialization_commit import AgentCanvasMaterializationCommitService
from app.services.agent_canvas_parent_derived_materialization import (
    ParentDerivedMaterializationCoordinator,
)
from chat_media_helpers import post
from test_agent_canvas_guided_product_probe_api import create_product_api


class GuidedGateway(DeterministicVideoAgentGateway):
    def classify_turn_intent(self, context, *, turn_id):
        return TurnIntentDecisionV2(
            mode="guided_production", objective=context.user_input, response_locale="en"
        )


def drain(runtime):
    for _ in range(10):
        prepared = runtime.prompt_preparation_worker.run_once()
        cycle = runtime.continuation_worker.run_once()
        if not prepared.claimed and not cycle.claimed:
            return
    pytest.fail("Background work did not finish")


@pytest.fixture(scope="module")
def guided_api(tmp_path_factory):
    root = tmp_path_factory.mktemp("guided")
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
            yield client, runtime, settings
        finally:
            client.close()
            runtime.database.dispose()


def submit(client, interaction, **fields):
    return client.post(
        interaction["submit_path"],
        json={
            "submission_kind": interaction["content"]["content_kind"],
            "expected_interaction_revision": interaction["revision"],
            "expected_session_revision": interaction["expected_session_revision"],
            **fields,
        },
        headers={"Idempotency-Key": interaction["interaction_id"]},
    )


def answer(client, runtime, base, *, index=0, **fields):
    interaction = client.get(f"{base}/creative-session").json()["interaction"]
    content = interaction["content"]
    if content["content_kind"] == "questionnaire":
        question = content["questions"][0]
        fields = {
            "answers": [
                {
                    "question_id": question["question_id"],
                    "answer_kind": "option",
                    "option_id": question["options"][index]["option_id"],
                }
            ]
        }
    elif content["content_kind"] == "product_source":
        fields = {
            "action": {
                "choice": "generate",
                "input_kind": content["input_kind"],
                "source_role": content.get("source_role", "product"),
                "occurrence_id": content.get("occurrence_id"),
                "expected_guidance_revision": content["expected_guidance_revision"],
                "question_id": content["question_id"],
            }
        }
    response = submit(client, interaction, **fields)
    assert response.status_code == 202, response.text
    drain(runtime)


@pytest.fixture
def product(guided_api, request):
    client, runtime, _ = guided_api
    created = client.post(
        "/api/v2/projects", json={"name": "Soda"}, headers={"Idempotency-Key": request.node.name}
    )
    assert created.status_code == 201, created.text
    workflow_id = created.json()["workflow_id"]
    base = f"/api/v2/workflows/{workflow_id}"
    response = post(client, workflow_id, {"text": "Make a soda advert."}, key=workflow_id)
    assert response.status_code == 202, response.text
    drain(runtime)
    answer(client, runtime, base)  # Duration
    answer(client, runtime, base, action="custom", custom_text="A snowfield")
    answer(client, runtime, base)  # Generate the product
    return client, runtime, base


def drafts(client, base, role="product"):
    return [n for n in client.get(base).json()["nodes"] if n["creative_role"] == role]


def assert_pair(client, base, role, text, next_stage):
    nodes = drafts(client, base, role)
    assert [n["summary_prompt"] for n in nodes] == [text, text]
    assert all(text in n["generation_prompt"] for n in nodes)
    assert [n["status"] for n in nodes] == ["draft", "draft"]
    assert len({n["parameters"]["stage_draft_key"] for n in nodes}) == 2
    assert len({n["parameters"]["source_option_id"] for n in nodes}) == 1
    assert len({n["metadata"][f"{role}_pair_id"] for n in nodes}) == 1
    session = client.get(f"{base}/creative-session").json()
    assert session["journey"]["stage"] == next_stage
    assert session["interaction"]["status"] == "open"


def test_custom_product(product):
    client, runtime, base = product
    text = "A silver can.\nKeep the red logo."
    interaction = client.get(f"{base}/creative-session").json()["interaction"]
    forged = "custom_" + sha256(text.encode()).hexdigest()[:32]
    invalid = submit(client, interaction, action="select", option_id=forged, custom_text=text)
    assert invalid.json()["detail"]["code"] == "guided_interaction_option_invalid"
    assert not drafts(client, base)
    answer(*product, action="custom", custom_text=text)
    replay = submit(client, interaction, action="custom", custom_text=text)
    assert replay.status_code == 202 and replay.json()["replayed"]
    drain(runtime)
    latest = client.get(f"{base}/chat/timeline").json()["continuations"][-1]
    turn = client.get(f"{base}/chat/turns/{latest['continuation_turn_id']}").json()
    assert turn["error_code"] is None
    assert_pair(client, base, "product", text, "props")


def reach_character(product):
    client, _, base = product
    option = client.get(f"{base}/creative-session").json()["interaction"]["content"]["options"][1]
    answer(*product, action="select", option_id=option["option_id"])
    assert_pair(client, base, "product", option["summary"], "props")
    answer(*product, action="delegate")
    answer(*product, index=1)  # One character
    answer(*product)  # Generate the character


def test_custom_character_after_listed_product(product):
    client, _, base = product
    reach_character(product)
    text = "A skier in a blue coat.\n" + "White stitching. " * 70 + "Silver buttons."
    answer(*product, action="custom", custom_text=text)
    assert_pair(client, base, "character", text, "scene")


def test_derivative_cannot_substitute_a_listed_option_for_custom_text(product, monkeypatch):
    client, _, base = product
    build = ParentDerivedMaterializationCoordinator.build_derivative_envelope
    listed = client.get(f"{base}/creative-session").json()["interaction"]["content"]["options"][0]

    def substitute(*args, **kwargs):
        envelope = build(*args, **kwargs)
        option = envelope.selected_option.model_copy(update={"option_id": listed["option_id"]})
        return envelope.model_copy(update={"selected_option": option})

    monkeypatch.setattr(
        ParentDerivedMaterializationCoordinator,
        "build_derivative_envelope",
        staticmethod(substitute),
    )
    answer(*product, action="custom", custom_text="Blue bottle")
    assert len(drafts(client, base)) == 1
    timeline = client.get(f"{base}/chat/timeline").json()
    assert timeline["continuations"][-1]["last_error_code"] == "proposal_option_not_found"
    assert timeline["guidance_advance_precondition"] is None


@pytest.mark.parametrize(
    ("role", "error_code", "next_stage"),
    [
        ("product", "proposal_option_not_found", "props"),
        ("character", "character_pair_publication_failed", "scene"),
    ],
)
def test_advance_resumes_failed_custom_derivative_once(
    product, guided_api, monkeypatch, role, error_code, next_stage
):
    client, runtime, base = product
    if role == "character":
        reach_character(product)
    text = "Purple with a white cap."
    build = ParentDerivedMaterializationCoordinator.build_derivative_envelope
    commit = AgentCanvasMaterializationCommitService.commit

    def legacy_envelope(*args, **kwargs):
        return build(*args, **kwargs).model_copy(update={"action": "select_option"})

    def legacy_commit(self, plan):
        if plan.operation_kind == "derivative":
            raise V2PersistenceError("proposal_option_not_found", "Concept option was not found.")
        return commit(self, plan)

    # Let the real worker record the historical failure and keep its immutable envelope.
    with monkeypatch.context() as patch:
        patch.setattr(
            ParentDerivedMaterializationCoordinator,
            "build_derivative_envelope",
            staticmethod(legacy_envelope),
        )
        patch.setattr(AgentCanvasMaterializationCommitService, "commit", legacy_commit)
        answer(*product, action="custom", custom_text=text)
    (main,) = drafts(client, base, role)
    timeline = client.get(f"{base}/chat/timeline").json()
    failed = timeline["continuations"][-1]
    assert failed["status"] == "failed"
    assert failed["last_error_code"] == error_code
    precondition = timeline["guidance_advance_precondition"]
    assert precondition is not None

    def advance(authority):
        return client.post(
            f"{base}/chat/guidance/advance",
            json={"precondition": authority},
            headers={"Idempotency-Key": f"resume-{failed['continuation_id']}"},
        )

    stale = advance({**precondition, "session_revision": precondition["session_revision"] - 1})
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "guidance_advance_stale"
    turn_id = failed["continuation_turn_id"]
    # Hold the route's background drain until both workers can claim the same delivery.
    with monkeypatch.context() as patch:
        patch.setattr(runtime.continuation_worker, "run_once", lambda: None)
        accepted = advance(precondition)
    assert accepted.status_code == 202, accepted.text
    assert accepted.json()["turn_id"] == turn_id
    other = create_agent_canvas_runtime(
        guided_api[2], bootstrap_model_policy=False, video_agent_gateway_override=GuidedGateway()
    )
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            workers = (runtime.continuation_worker, other.continuation_worker)
            cycles = list(pool.map(lambda worker: worker.run_once(), workers))
        assert sum(cycle.claimed for cycle in cycles) == 1
    finally:
        other.database.dispose()
    drain(runtime)
    replay = advance(precondition)
    assert replay.status_code == 202 and replay.json()["replayed"]
    assert replay.json()["turn_id"] == turn_id
    assert replay.json()["retry_attempt_no"] == accepted.json()["retry_attempt_no"] == 2
    assert client.get(f"{base}/chat/turns/{turn_id}").json()["status"] == "completed"
    assert main in drafts(client, base, role)
    assert_pair(client, base, role, text, next_stage)
