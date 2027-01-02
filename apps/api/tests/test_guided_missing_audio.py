"""The optional music stage works with a picture/video-only setup."""

import json

import pytest
from sqlalchemy import delete

from app.persistence.models import ModelDefaultRow
from app.persistence.provider_model_repository import ProviderModelRepository
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from chat_media_helpers import add_output, post
from codex_boundary_support import set_executor
from test_agent_canvas_guided_interaction_recovery import (
    GuidedGateway,
    drain,
    guided_api as guided_api,
    session,
    submit,
)
from test_agent_canvas_interrupted_checkpoint import writing_script as writing_script
from test_agent_canvas_interrupted_journey import answer


@pytest.fixture
def music(writing_script, request, monkeypatch):
    client, runtime, base, wf = writing_script
    if getattr(request, "param", None) == "chat":
        # A chat turn can arrive after the pipeline commits but before the next dispatch.
        monkeypatch.setattr(
            runtime.guidance_advances, "submit_fresh_next_action", lambda *a, **kw: None
        )
    choices = {}
    for _ in range(20):
        state = runtime.conversation_repository.get_guidance_session(wf)
        if state.journey.stage == "bgm":
            break
        if state.interaction:
            response = answer(client, base, state.interaction.model_dump(mode="json"), choices)
            assert response.status_code == 202, response.text
        else:
            runtime.prompt_preparation_worker.run_once()
            assert not runtime.continuation_worker.run_once().failed
    else:
        pytest.fail("No music stage")
    models = ProviderModelRepository(runtime.database)
    defaults = models.get_defaults()
    assert {"image", "video", "audio"} <= defaults.keys()
    with runtime.database.engine.begin() as connection:
        connection.execute(delete(ModelDefaultRow).where(ModelDefaultRow.default_key == "audio"))
    try:
        yield client, runtime, base, wf, defaults["audio"].model_ref
    finally:
        if "audio" not in models.get_defaults():
            models.set_defaults(
                {"audio": defaults["audio"].model_ref}, updated_at=defaults["audio"].updated_at
            )


def editing(client, base):
    workflow = client.get(base).json()
    (node,) = (node for node in workflow["nodes"] if node["node_type"] == "editing")
    return node


@pytest.mark.parametrize("presence", ["unspecified", "include", "exclude"])
@pytest.mark.parametrize("music", ["chat"], indirect=True)
def test_chat_at_music_stage(music, monkeypatch, presence):
    client, runtime, base, wf, _ = music
    assert runtime.continuation_outbox.get_active_for_workflow(wf) is None

    def classify(self, context, *, turn_id):
        return TurnIntentDecisionV2(
            mode="guided_production",
            objective=context.user_input,
            response_locale="zh-CN",
            explicit_elements=[]
            if presence == "unspecified"
            else [
                {"element_kind": "audio", "presence": presence, "source_quote": context.user_input}
            ],
        )

    monkeypatch.setattr(GuidedGateway, "classify_turn_intent", classify)
    text = {"unspecified": "继续", "include": "加配乐", "exclude": "不要音乐"}[presence]
    response = post(client, wf, {"text": text}, f"music-{wf}")
    turn = runtime.conversation_repository.get_turn(response.json()["turn_id"])
    assert turn.status == "completed", turn.error_code
    drain(runtime)
    timeline = client.get(f"{base}/chat/timeline").json()
    state = timeline["guidance_session"]
    messages = [e["content"] for e in timeline["items"] if "默认音频模型" in e["content"]]
    assert len(messages) == (0 if presence == "exclude" else 1)
    if presence == "include":
        assert state["interaction"]["kind"] == "clarification_questionnaire"
        assert "自己的音乐" in messages[0]
    else:
        assert editing(client, base)["structured_content"]["manifest"]["bgm"] is None


def test_optional_music_skips_once(music):
    client, runtime, base, wf, _ = music
    delivery = runtime.continuation_outbox.get_active_for_workflow(wf)
    assert delivery.operation == "next_action"
    drain(runtime)
    completed = runtime.continuation_outbox.get(delivery.continuation_id)
    assert completed.status == "completed", completed.last_error_code
    assert editing(client, base)["structured_content"]["manifest"]["bgm"] is None
    assert post(client, wf, {"text": "continue"}, "another-turn").status_code == 202
    drain(runtime)
    timeline = client.get(f"{base}/chat/timeline").json()
    assert sum("without music" in entry["content"] for entry in timeline["items"]) == 1
    evidence = timeline["guidance_session"]["journey"]["transition_evidence"]
    assert sum(item["evidence_kind"] == "bgm_excluded" for item in evidence) == 1


@pytest.mark.parametrize("choice", ["retry_audio", "own_track", "skip_music"])
def test_requested_music_offers_a_working_choice(music, choice):
    client, runtime, base, wf, audio = music
    url = f"{base}/requirements"
    response = client.patch(
        url,
        headers={"If-Match": client.get(url).headers["etag"], "Idempotency-Key": f"music-{wf}"},
        json={
            "controls_to_set": [
                {"control": "audio_mode", "value": "bgm_only", "source_text": "Add music"}
            ]
        },
    )
    assert response.status_code == 200, response.text
    drain(runtime)
    state = session(client, base)
    assert state["journey"]["stage"] == "bgm"
    card = state["interaction"]
    assert card is not None, client.get(f"{base}/chat/timeline").json()["continuations"][-1]
    (question,) = card["content"]["questions"]
    assert {opt["option_id"] for opt in question["options"]} == {
        "retry_audio",
        "own_track",
        "skip_music",
    }
    if choice == "retry_audio":
        before = submit(
            client,
            card,
            "early",
            answers=[
                {
                    "question_id": question["question_id"],
                    "answer_kind": "option",
                    "option_id": choice,
                }
            ],
        )
        assert before.status_code == 202, before.text
        drain(runtime)
        refreshed = session(client, base)["interaction"]
        assert refreshed["interaction_id"] != card["interaction_id"]
        card = refreshed
        ProviderModelRepository(runtime.database).set_defaults(
            {"audio": audio}, updated_at=state["updated_at"]
        )
    result = submit(
        client,
        card,
        choice,
        answers=[
            {
                "question_id": question["question_id"],
                "answer_kind": "option",
                "option_id": choice,
            }
        ],
    )
    assert result.status_code == 202, result.text
    drain(runtime)
    if choice == "retry_audio":
        assert session(client, base)["interaction"]["content"]["stage"] == "bgm"
    else:
        node = editing(client, base)
        assert node["structured_content"]["manifest"]["bgm"] is None
        if choice == "own_track":
            assert any(
                "audio track" in i["content"]
                for i in client.get(f"{base}/chat/timeline").json()["items"]
            )
            response = client.post(
                f"{base}/assets/upload",
                files={"file": ("track.wav", b"offline-audio", "audio/wav")},
                data={
                    "metadata": json.dumps(
                        {
                            "media_type": "audio",
                            "title": "Track",
                            "metadata": {"editing_node_id": node["node_id"]},
                        }
                    )
                },
                headers={"Idempotency-Key": f"track-{wf}"},
            )
            assert response.status_code == 201, response.text
            asset_id = response.json()["asset"]["asset_id"]
            manifest = node["structured_content"]["manifest"]
            manifest["timeline_duration_seconds"] = 15
            manifest["bgm"] = {"asset_id": asset_id}
            response = client.patch(
                f"{base}/nodes/{node['node_id']}",
                headers={"If-Match": client.get(base).headers["etag"]},
                json={"structured_content": {"manifest": manifest}},
            )
            assert response.status_code == 200, response.text
            bgm = editing(client, base)["structured_content"]["manifest"]["bgm"]
            assert bgm["asset_id"] == asset_id


@pytest.mark.parametrize("executor", ["project", "bgm_node"])
def test_codex_music_needs_no_audio_model(music, executor):
    client, runtime, base, wf, _ = music
    if executor == "project":
        set_executor(client, wf)
    else:
        track = add_output(runtime, wf, "audio", creative_role="bgm")
        client.put(
            f"{base}/nodes/{track['node_id']}/executor", json={"executor": "codex"}
        ).raise_for_status()
    drain(runtime)
    state = session(client, base)
    assert state["journey"]["stage"] == "bgm"
    if executor == "bgm_node":
        assert state["interaction"]["content"]["stage"] == "bgm"
    assert not any(
        item["evidence_kind"] == "bgm_excluded" for item in state["journey"]["transition_evidence"]
    )
