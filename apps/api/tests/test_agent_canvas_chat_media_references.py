"""Offline version-pinned chat selection tests using real API, timeline and SQLite storage."""

import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from chat_media_helpers import add_output, payload, post
from chat_media_helpers import canvas as canvas
from sqlalchemy import update

from app.persistence.agent_canvas_guided_interaction_repository import (
    AgentCanvasGuidedInteractionRepository,
)
from app.persistence.errors import V2PersistenceError
from app.persistence.models import AgentCanvasNodeRow, AssetVersionRow
from app.schemas.agent_canvas import ProjectCreateRequestV2
from app.schemas.agent_canvas_conversation import (
    ChatMessageRequestV2,
    ChatTurnRetryRequestV1,
    ReviseOptionsActionV2,
    SelectOptionActionV2,
)
from app.schemas.agent_canvas_creative_session import CreativeGoalV2, ProposedDraftReferenceV2
from app.schemas.agent_canvas_guided_interactions import GuidanceAwaitingV2, GuidedInteractionV1


@pytest.mark.parametrize("session", [False, True])
def test_ordered_media_in_agent_context_and_history(canvas, session):
    client, runtime, workflow_id, gateway = canvas
    refs = [add_output(runtime, workflow_id, kind) for kind in ("video", "audio", "image")]
    refs[2]["label"] = "海边\u3000傍晚"
    if session:
        runtime.conversation_repository.create_guidance_session(
            workflow_id,
            goal=CreativeGoalV2(
                requested_output="image", delivery_scope="generated_media", summary="Test"
            ),
            element_decisions=(),
            active_style_skill_run_id=None,
        )
    body = payload(*refs)
    response = post(client, workflow_id, body)
    assert response.status_code == 202, response.text
    turn = runtime.conversations.get_turn(response.json()["turn_id"])
    assert turn.status == "completed", turn
    assert turn.request["media_references"] == refs
    for call in (gateway.classify_turn_intent, gateway.answer_workflow_conversation):
        context = call.call_args.args[0]
        assert context.user_input == body["text"]
        summaries = list(map(json.loads, context.explicit_media_summaries))
        assert [row["version_id"] for row in summaries] == [item["version_id"] for item in refs]
        assert summaries[0]["title"] == "Verified video"
        assert summaries[0]["description"] == "Description video"
        assert summaries[0]["label"] == "alias-video"
        assert summaries[2]["label"] == "海边\u3000傍晚"
    history = client.get(f"/api/v2/workflows/{workflow_id}/chat/timeline")
    assert history.status_code == 200, history.text
    user = [row for row in history.json()["items"] if row["speaker"] == "user"]
    assert [row["metadata"]["media_references"] for row in user] == [refs]
    replay = post(client, workflow_id, body)
    assert replay.json()["replayed"]
    assert replay.json()["turn_id"] == turn.turn_id
    gateway.classify_turn_intent.assert_called_once()
    assert post(client, workflow_id, payload(*reversed(refs))).status_code == 409


def test_history_marks_deleted_media_without_changing_the_original_selection(canvas):
    client, runtime, workflow_id, _ = canvas
    ref = add_output(runtime, workflow_id)
    response = post(client, workflow_id, payload(ref))
    assert response.status_code == 202
    turn_id = response.json()["turn_id"]
    accepted = runtime.conversations.get_turn(turn_id).request
    assert accepted["media_references"] == [ref]
    url = f"/api/v2/workflows/{workflow_id}/chat/timeline"
    assert "unavailable_media_version_ids" not in client.get(url).json()["items"][0]["metadata"]
    with runtime.database.engine.begin() as connection:
        connection.execute(
            update(AssetVersionRow)
            .where(AssetVersionRow.version_id == ref["version_id"])
            .values(status="unavailable")
        )
    history = client.get(url).json()
    for field in ("items", "presentation_items"):
        metadata = next(row["metadata"] for row in history[field] if row["speaker"] == "user")
        assert metadata["unavailable_media_version_ids"] == [ref["version_id"]]
        assert metadata["media_references"] == [ref]
    assert runtime.conversations.get_turn(turn_id).request == accepted


def test_reject_invalid_selection_without_persisting_a_message(canvas):
    client, runtime, workflow_id, gateway = canvas
    ref = add_output(runtime, workflow_id)
    other = runtime.projects.create(ProjectCreateRequestV2(name="B"), idempotency_key="B")
    foreign = add_output(runtime, other.workflow_id)
    sibling = add_output(runtime, workflow_id, suffix="-sibling")
    for body, status in [
        (payload(foreign), 409),
        (payload(ref | {"node_id": sibling["node_id"]}), 409),
        (payload(ref) | {"mentioned_node_ids": [ref["node_id"], sibling["node_id"]]}, 422),
        (payload(ref | {"asset_id": foreign["asset_id"]}), 409),
        (payload(ref | {"version_id": "wrong"}), 409),
        (payload(ref | {"media_type": "audio"}), 409),
        (payload(ref | {"label": "https://example.test/wrong"}), 422),
        (payload(ref | {"label": "\u3000file:example"}), 422),
        (payload(ref | {"label": " \u3000 "}), 422),
        (payload(ref | {"label": "海边\n傍晚"}), 422),
        (payload(ref | {"label": "海边\u200b傍晚"}), 422),
        (payload(ref | {"node_id": "node\u30001"}), 422),
        (payload(ref | {"asset_id": "asset\u30001"}), 422),
        (payload(ref | {"version_id": "version\u30001"}), 422),
        (payload(ref | {"url": "https://example.test/media"}), 422),
        (payload(ref, ref), 422),
        (payload(ref) | {"mentioned_node_ids": []}, 422),
        (payload(ref) | {"mentioned_image_asset_ids": [ref["asset_id"]]}, 422),
    ]:
        response = post(client, workflow_id, body)
        assert response.status_code == status, response.text
    # Even a matching output pair cannot override an immutable owner or workflow.
    for patch in (
        {"source_node_id": sibling["node_id"]},
        {"source_node_id": ref["node_id"], "source_workflow_id": other.workflow_id},
        {"source_workflow_id": workflow_id, "status": "unavailable"},
    ):
        with runtime.database.engine.begin() as connection:
            connection.execute(
                update(AssetVersionRow)
                .where(AssetVersionRow.version_id == ref["version_id"])
                .values(**patch)
            )
        assert post(client, workflow_id, payload(ref)).status_code == 409
    assert runtime.conversation_repository.get_latest_turn(workflow_id) is None
    gateway.classify_turn_intent.assert_not_called()


def queue(runtime, workflow_id, ref, key):
    request = ChatMessageRequestV2.model_validate(payload(ref))
    return runtime.conversations.submit_message(
        workflow_id,
        text=request.text,
        mentioned_node_ids=request.mentioned_node_ids,
        media_references=request.media_references,
        idempotency_key=key,
    )


def drift(runtime, ref):
    with runtime.database.engine.begin() as connection:
        connection.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == ref["node_id"])
            .values(metadata_json=json.dumps({"source_version_id": "changed"}))
        )


def test_replay_after_drift_does_not_reenqueue_and_worker_revalidates(canvas):
    _, runtime, workflow_id, gateway = canvas
    ref = add_output(runtime, workflow_id)
    queued = queue(runtime, workflow_id, ref, "queue")
    drift(runtime, ref)
    replay = queue(runtime, workflow_id, ref, "queue")
    assert replay.replayed and replay.turn_id == queued.turn_id
    assert replay.events_cursor == queued.events_cursor
    history = runtime.conversations.get_timeline(workflow_id)
    assert history.items[0].metadata["media_references"] == [ref]
    other = runtime.projects.create(ProjectCreateRequestV2(name="Other"), idempotency_key="other")
    assert not runtime.conversations.get_timeline(other.workflow_id).items
    with pytest.raises(V2PersistenceError) as collision:
        queue(runtime, other.workflow_id, ref, "queue")
    assert collision.value.code == "idempotency_conflict"
    turn = runtime.conversations.process_turn(queued.turn_id)
    assert turn.status == "failed" and turn.error_code == "media_reference_stale"
    gateway.classify_turn_intent.assert_not_called()


def test_retry_reuses_exact_request_and_rechecks_version(canvas):
    _, runtime, workflow_id, _ = canvas
    ref = add_output(runtime, workflow_id)
    original = queue(runtime, workflow_id, ref, "queue")
    failed = runtime.conversation_repository.fail_turn(
        original.turn_id,
        code="runtime_timeout",
        message="offline",
        retryable=True,
    )
    request = ChatTurnRetryRequestV1(
        expected_session_revision=0,
        expected_workflow_revision=runtime.workflows.get_workflow(workflow_id).revision,
    )
    child = runtime.turn_retries.retry(
        workflow_id, failed.turn_id, request, idempotency_key="retry"
    )
    assert runtime.conversations.get_turn(child.turn_id).request == failed.request
    assert runtime.turn_retries.retry(
        workflow_id, failed.turn_id, request, idempotency_key="retry"
    ).replayed
    drift(runtime, ref)
    with pytest.raises(V2PersistenceError) as error:
        runtime.turn_retries.retry(workflow_id, failed.turn_id, request, idempotency_key="retry2")
    assert error.value.code == "media_reference_stale"


def test_legacy_messages_keep_the_original_shape(canvas):
    client, runtime, workflow_id, _ = canvas
    ref = add_output(runtime, workflow_id)
    for body in (
        {"text": "hello"},
        {"text": "hello", "mentioned_node_ids": [ref["node_id"]]},
        {"text": "hello", "mentioned_image_asset_ids": [ref["asset_id"]]},
    ):
        result = post(client, workflow_id, body, key=f"legacy-{len(body)}-{list(body)[-1]}")
        assert result.status_code == 202, result.text
        turn = runtime.conversations.get_turn(result.json()["turn_id"])
        assert turn.status == "completed"
        assert "media_references" not in turn.request


def test_media_review_keeps_waiting_and_rejects_drift(canvas):
    client, runtime, workflow_id, gateway = canvas
    ref = add_output(runtime, workflow_id)
    session = runtime.conversation_repository.create_guidance_session(
        workflow_id,
        goal=CreativeGoalV2(
            requested_output="image", delivery_scope="generated_media", summary="Test"
        ),
        element_decisions=(),
        active_style_skill_run_id=None,
    )
    now = datetime.now(timezone.utc)
    common = dict(
        workflow_id=workflow_id,
        session_id=session.session_id,
        checkpoint_id="checkpoint",
        interaction_id="review",
        kind="media_review",
        created_at=now,
    )
    AgentCanvasGuidedInteractionRepository(
        runtime.database, runtime.event_repository
    ).open_with_awaiting(
        GuidedInteractionV1(
            **common,
            status="open",
            response_locale="en",
            expected_session_revision=session.revision,
            revision=1,
            title="Review",
            context="Review",
            updated_at=now,
            content={
                "content_kind": "media_review",
                "node_id": ref["node_id"],
                "node_revision": 1,
                "asset_id": ref["asset_id"],
                "asset_version_id": ref["version_id"],
                "summary": "Review",
            },
            allowed_actions=("accept",),
            submit_path="/review",
        ),
        GuidanceAwaitingV2(
            **common,
            awaiting_id="waiting",
            requires_user_action=True,
            resume_policy="submit_interaction",
            stage=session.journey.stage,
            stage_revision=session.journey.stage_revision,
        ),
    )
    response = post(client, workflow_id, payload(ref))
    assert response.status_code == 202, response.text
    turn = runtime.conversations.get_turn(response.json()["turn_id"])
    assert turn.status == "completed" and turn.request["media_references"] == [ref]
    assert (
        runtime.conversation_repository.get_guidance_session(workflow_id).interaction.status
        == "open"
    )
    assert post(client, workflow_id, payload(ref)).json()["replayed"]
    timeline = runtime.conversations.get_timeline(workflow_id)
    assert next(item for item in timeline.items if item.speaker == "user").metadata[
        "media_references"
    ] == [ref]
    drift(runtime, ref)
    assert post(client, workflow_id, payload(ref), "drift").status_code == 409
    gateway.classify_turn_intent.assert_not_called()


def test_revision_chain_and_retry_preserve_selection_version(canvas, monkeypatch):
    _, runtime, workflow_id, _ = canvas
    repo = runtime.conversation_repository
    ref = add_output(runtime, workflow_id)
    original = queue(runtime, workflow_id, ref, "source")
    proposal = SimpleNamespace(
        workflow_id=workflow_id,
        turn_id=original.turn_id,
        proposed_references=(
            ProposedDraftReferenceV2(
                source_kind="node",
                source_id=ref["node_id"],
                binding_kind="image_reference",
                input_role="image_reference",
                display_order=0,
                required=True,
                display_name="Source",
                media_type="image",
            ),
        ),
    )
    monkeypatch.setattr(repo, "get_proposal", lambda proposal_id: proposal)
    for index in (1, 2):
        action = ReviseOptionsActionV2(
            action_id=f"revise-{index}",
            action="revise_options",
            expected_session_revision=1,
            instruction="Keep the packaging.",
        )
        kwargs = dict(
            proposal_id=f"proposal-{index}", action=action, idempotency_key=action.action_id
        )
        revised = repo.create_action_turn(workflow_id, **kwargs)
        assert repo.create_action_turn(workflow_id, **kwargs).replayed
        proposal.turn_id = revised.turn_id
    failed = repo.fail_turn(
        revised.turn_id, code="runtime_timeout", message="offline", retryable=True
    )
    retry = runtime.turn_retries.retry(
        workflow_id,
        failed.turn_id,
        ChatTurnRetryRequestV1(
            expected_session_revision=0,
            expected_workflow_revision=runtime.workflows.get_workflow(workflow_id).revision,
        ),
        idempotency_key="retry-revision",
    )
    proposal.turn_id = retry.turn_id
    request = repo.get_turn(retry.turn_id).request
    assert request["media_references"] == [ref]
    assert request["mentioned_node_ids"] == [ref["node_id"]]
    assert request["mentioned_image_asset_ids"] == []
    selection = runtime.conversations._proposal_publication_submission
    choice = SelectOptionActionV2(
        action_id="select",
        action="select_option",
        option_id="revised-option",
        expected_session_revision=1,
        accepted_references=proposal.proposed_references,
    )
    plan = selection._reference_plan(proposal, choice)
    assert plan.source_snapshots[0].asset_version_id == ref["version_id"]
    drift(runtime, ref)
    with pytest.raises(V2PersistenceError) as error:
        selection._reference_plan(proposal, choice)
    assert error.value.code == "media_reference_stale"
