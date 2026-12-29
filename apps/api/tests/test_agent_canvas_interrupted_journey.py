"""Walk a guided production with interruptions between worker deliveries."""

from itertools import cycle

from sqlalchemy import select

from app.persistence.models import AgentCanvasChatTurnRow
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from test_agent_canvas_interrupted_checkpoint import set_duration
from test_agent_canvas_guided_interaction_recovery import (
    GuidedGateway,
    edit_requirements,
    guided_api as guided_api,
    preparing_world as preparing_world,
    send_while_preparing,
    submit,
)


# Each request uses a distinct role that the director has not completed yet.
SIDE_DRAFTS = {
    "Draft a coffee scoop.": "prop_design",
    "Sketch the owner.": "character_design",
    "Draft a title sequence.": "storyboard_design",
    "Draft a teaser clip.": "video_direction",
    "Draft a sound bed.": "bgm_direction",
}


def preference(text):
    return {"normalized_meaning": text, "strength": "preference", "scope_kind": "global"}


def classify(self, context, *, turn_id):
    text = context.user_input
    capability = SIDE_DRAFTS.get(text)
    return TurnIntentDecisionV2(
        mode="targeted_authoring" if capability else "guided_production",
        requested_capability=capability,
        objective=text,
        assistant_message="OK.",
        response_locale="en",
        requirement_patch={"directives_to_add": [{**preference(text), "source_quote": text}]}
        if text.startswith("Keep ")
        else None,
    )


def answer(client, base, card, choices):
    content = card["content"]
    key = card["interaction_id"]
    if card["kind"] == "concept_choice":
        proposal_id = content["proposal_id"]
        proposal = client.get(f"{base}/chat/proposals/{proposal_id}").json()
        assert content["stage"] not in choices
        option_id = content["options"][0]["option_id"]
        choices[content["stage"]] = (proposal_id, option_id)
        return submit(
            client,
            card,
            key,
            action="select",
            option_id=option_id,
            accepted_references=proposal["proposed_references"],
        )
    if card["kind"] == "product_source":
        action = {
            k: content[k]
            for k in (
                "input_kind",
                "source_role",
                "occurrence_id",
                "expected_guidance_revision",
                "question_id",
            )
            if k in content
        }
        return submit(client, card, key, action={**action, "choice": "generate"})
    assert card["kind"] == "clarification_questionnaire"
    question = content["questions"][0]
    return submit(
        client,
        card,
        key,
        answers=[
            {
                "question_id": question["question_id"],
                "answer_kind": "option",
                "option_id": question["options"][1]["option_id"],
            }
        ],
    )


def test_interrupted_journey(preparing_world, monkeypatch):
    client, runtime, base, workflow_id = preparing_world
    monkeypatch.setattr(GuidedGateway, "classify_turn_intent", classify)
    interruptions = cycle(("patch", "chat", "side", "plain"))
    drafts = iter(SIDE_DRAFTS)
    interrupted = set()
    choices = {}
    requirements = set()
    url = f"{base}/requirements"

    outline = GuidedGateway.plan_storyboard_sequence_outline
    materialize = GuidedGateway.materialize_storyboard_segment
    outlines = []
    segments = []

    def edit(self, context, *, request_identity):
        outlines.append(request_identity)
        if len(outlines) == 1:
            set_duration(client, base, 30)
            edit_requirements(client, base, "9:16")
        return outline(self, context, request_identity=request_identity)

    def write(self, context, *, request_identity):
        segments.append(request_identity)
        return materialize(self, context, request_identity=request_identity)

    monkeypatch.setattr(GuidedGateway, "plan_storyboard_sequence_outline", edit)
    monkeypatch.setattr(GuidedGateway, "materialize_storyboard_segment", write)

    for n in range(60):
        current = runtime.conversation_repository.get_guidance_session(workflow_id)
        stage = current.journey.stage
        delivery = runtime.continuation_outbox.get_active_for_workflow(workflow_id)
        if stage == "editing" and (not delivery or delivery.operation == "next_action"):
            break
        if delivery is None:
            assert current.interaction, (stage, current.awaiting)
            result = answer(client, base, current.interaction.model_dump(mode="json"), choices)
            assert result.status_code == 202, result.text
            continue

        # A superseded delivery and its replacement are one logical step.
        step = (stage, delivery.operation)
        if delivery.status == "queued" and step not in interrupted:
            interrupted.add(step)
            kind = next(interruptions)
            key = f"interrupt-{n}"
            if kind in {"patch", "chat"}:
                text = f"Keep shot {n} warm."
                requirements.add(text)
            else:
                text = next(drafts) if kind == "side" else "Please continue."
            if kind == "patch":
                result = client.patch(
                    url,
                    headers={"If-Match": client.get(url).headers["etag"], "Idempotency-Key": key},
                    json={"directives_to_add": [{**preference(text), "source_text": text}]},
                )
                assert result.status_code == 200, result.text
            else:
                send_while_preparing(client, base, workflow_id, text, key=key)
        runtime.prompt_preparation_worker.run_once()
        cycle_result = runtime.continuation_worker.run_once()
        assert not cycle_result.failed, (
            stage,
            runtime.continuation_outbox.get(delivery.continuation_id).last_error_code,
        )
    else:
        raise AssertionError(f"Director did not reach editing, last stage {stage}")

    assert {"narrative_direction", "style_lock", "storyboard_plan"} <= {
        stage for stage, operation in interrupted if operation == "capability_command"
    }
    assert "videos_prepared" in {e.evidence_kind for e in current.journey.transition_evidence}
    assert set(choices) == {
        "world_view",
        "product",
        "props",
        "character",
        "scene",
        "storyboard_grids",
        "bgm",
    }
    (plan,) = client.get(f"{base}/agent-documents?kind=storyboard_production_plan").json()["items"]
    assert plan["content"]["global_parameters"]["aspect_ratio"] == "9:16"
    assert plan["content"]["global_parameters"]["total_duration_seconds"] == 30
    assert len(outlines) == len(set(outlines)) == 2
    assert len(segments) == len(set(segments)) == 2
    for proposal_id, option_id in choices.values():
        proposal = client.get(f"{base}/chat/proposals/{proposal_id}").json()
        assert proposal["latest_application"]["option_id"] == option_id
    ledger = client.get(url).json()
    assert requirements <= {item["source_text"] for item in ledger["active_directives"]}
    nodes = client.get(base).json()["nodes"]
    assert sorted(
        n["summary_prompt"] for n in nodes if n["parameters"].get("direct_authoring")
    ) == sorted(SIDE_DRAFTS)
    draft_keys = [
        n["parameters"]["stage_draft_key"] for n in nodes if n["parameters"].get("stage_draft_key")
    ]
    assert len(draft_keys) == len(set(draft_keys))
    with runtime.database.engine.connect() as connection:
        assert not connection.execute(
            select(AgentCanvasChatTurnRow.error_code).where(
                AgentCanvasChatTurnRow.workflow_id == workflow_id,
                AgentCanvasChatTurnRow.status == "failed",
            )
        ).all()
