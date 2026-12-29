"""Internal script checkpoints keep their owner during user interruptions."""

import pytest

from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from test_agent_canvas_guided_interaction_recovery import (
    SIDE_TASK,
    GuidedGateway,
    edit_requirements,
    guided_api as guided_api,
    send_while_preparing,
    session,
)


CHECKPOINTS = ("narrative_direction", "style_lock", "storyboard_plan")


def set_duration(client, base, seconds):
    url = f"{base}/requirements"
    response = client.patch(
        url,
        headers={
            "If-Match": client.get(url).headers["etag"],
            "Idempotency-Key": f"duration-{seconds}",
        },
        json={
            "controls_to_set": [
                {"control": "duration_seconds", "value": seconds, "source_text": f"{seconds}s"}
            ]
        },
    )
    assert response.status_code == 200, response.text


@pytest.fixture
def writing_script(guided_api, request):
    client, runtime = guided_api
    project = client.post(
        "/api/v2/projects", json={"name": "Coffee"}, headers={"Idempotency-Key": request.node.name}
    ).json()
    workflow_id = project["workflow_id"]
    base = f"/api/v2/workflows/{workflow_id}"
    conversations = runtime.conversation_repository
    state = conversations.create_guidance_session(
        workflow_id,
        goal=CreativeGoalV2(requested_output="video", delivery_scope="draft", summary="Coffee ad"),
        element_decisions=(),
        active_style_skill_run_id=None,
        response_locale="en",
        journey_policy_id="proposal_submit_auto_result_v1",
    )
    conversations.replace_guidance_journey(
        state.session_id,
        journey=state.journey.model_copy(update={"stage": "narrative_direction"}),
        expected_session_revision=state.revision,
        idempotency_key=f"prepare-{workflow_id}",
        event_type="offline_script_stage_prepared",
        event_payload={},
    )
    set_duration(client, base, 15)
    send_while_preparing(client, base, workflow_id, "Continue the script")
    return client, runtime, base, workflow_id


@pytest.mark.parametrize(
    "target, interruption",
    [
        ("narrative_direction", "patch"),
        ("style_lock", "Use 9:16"),
        ("style_lock", SIDE_TASK),
        ("storyboard_plan", "Add Barista"),
        ("storyboard_plan", "duration"),
    ],
)
def test_internal_document_interruption(writing_script, monkeypatch, target, interruption):
    client, runtime, base, workflow_id = writing_script
    author = GuidedGateway.run_materialization
    calls = []

    def interrupt(self, **kwargs):
        draft = author(self, **kwargs)
        if kwargs["operation"] != "author_guided_script_checkpoint":
            return draft
        stage = session(client, base)["journey"]["stage"]
        calls.append(stage)
        if stage == target and calls.count(stage) == 1:
            if interruption == "patch":
                edit_requirements(client, base, "9:16")
            elif interruption == "duration":
                set_duration(client, base, 30)
            else:
                send_while_preparing(client, base, workflow_id, interruption)
            if interruption != SIDE_TASK:
                return draft.model_copy(update={"content": "Written before the change."})
        return draft

    monkeypatch.setattr(GuidedGateway, "run_materialization", interrupt)
    for _ in range(10):
        if session(client, base)["journey"]["stage"] == "storyboard_grids":
            break
        if not runtime.continuation_worker.run_once().claimed:
            break
    timeline = client.get(f"{base}/chat/timeline").json()
    for delivery in timeline["continuations"]:
        assert delivery["status"] != "failed", delivery["last_error_code"]
    assert target in calls and len(calls) <= len(CHECKPOINTS) + 1
    journey = timeline["guidance_session"]["journey"]
    assert journey["stage"] == "storyboard_grids", journey
    assert [
        e["stage"]
        for e in journey["transition_evidence"]
        if e["evidence_kind"].endswith("_accepted")
    ] == list(CHECKPOINTS)
    (plan,) = client.get(f"{base}/agent-documents?kind=storyboard_production_plan").json()["items"]
    assert plan["revision"] == 3
    assert "Written before the change." not in plan["content"]["narrative_outline"]
    assert (
        plan["content"]["requirement_revision_id"]
        == client.get(f"{base}/requirements").json()["revision_id"]
    )
    if interruption in {"patch", "Use 9:16"}:
        assert plan["content"]["global_parameters"]["aspect_ratio"] == "9:16"
    elif interruption == "duration":
        assert plan["content"]["global_parameters"]["total_duration_seconds"] == 30
        assert [(s["start_seconds"], s["end_seconds"]) for s in plan["content"]["segments"]] == [
            (0, 15),
            (15, 30),
        ]
        assert [s["status"] for s in plan["content"]["segment_materializations"]] == [
            "pending",
            "pending",
        ]
    elif interruption == SIDE_TASK:
        assert len(client.get(base).json()["nodes"]) == 1
    else:
        assert [
            d["requirements"]["role"]
            for d in journey["decisions"]
            if d["element_kind"] == "character"
        ] == ["Barista"]
