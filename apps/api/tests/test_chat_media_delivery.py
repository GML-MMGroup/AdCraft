"""Exercise the production reference pipeline up to the offline provider boundary."""

from base64 import b64decode
from hashlib import sha256
import os
import shutil
import subprocess
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from chat_media_helpers import add_output, payload, post
from chat_media_helpers import canvas as canvas
from sqlalchemy import update

from app.persistence.errors import V2PersistenceError
from app.persistence.models import AgentCanvasNodeRow
from app.schemas.agent_canvas_capabilities import TurnIntentDecisionV2
from app.schemas.agent_canvas_conversation import SelectOptionActionV2
from app.schemas.agent_canvas_runtime import ResolvedModelExecutionV1
from app.services.agent_canvas_materialization_submission import (
    ProposalPublicationSubmissionService,
)
from app.services.agent_canvas_resolved_inputs import (
    AgentCanvasResolvedInputCompiler,
    apply_provider_reference_limits,
)
from app.services.agent_canvas_run_snapshots import AgentCanvasRunIntentSnapshotService
from app.services.agent_canvas_storyboard_progression import _select_canonical_singleton_bindings
from app.services.v2_provider_reference_input_delivery import (
    V2ProviderReferenceInputDeliveryService,
)


IMAGES = (
    b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII="
    ),
    b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGNg+M9AGhrVMKph+GoAAJHq/wEkpOWMAAAAAElFTkSuQmCC"
    ),
)


def video_model(image_limit):
    return ResolvedModelExecutionV1(
        model_ref="local:offline-video",
        provider_id="local",
        provider_model_id="offline-video",
        capability="video",
        provider_protocol="ark_video",
        credential_revision=1,
        catalog_revision=1,
        capability_metadata={
            "accepted_input_types": ["image", "video", "audio"],
            "reference_limits": {"image": image_limit, "video": 1, "audio": 1},
        },
    )


@pytest.mark.integration
@pytest.mark.parametrize(
    "text",
    [
        "用 @产品多视角图1 的包装，沿用 @分镜图2 的构图，生成视频。",
        "用 “@产品多视角图1” 的包装，参考 “@分镜图2”0.5 秒后切换画面。",
    ],
)
def test_chat_selection_reaches_video_provider_in_message_order(canvas, text):
    client, runtime, workflow_id, gateway = canvas
    refs = [
        add_output(
            runtime,
            workflow_id,
            suffix="1",
            content=IMAGES[0],
            creative_role="product",
            structured_content={"asset_kind": "multi_view"},
        ),
        add_output(
            runtime,
            workflow_id,
            suffix="2",
            content=IMAGES[1],
            creative_role="storyboard_sequence",
            metadata={"sequence_index": 2},
        ),
    ]
    refs[0]["label"] = "产品多视角图1"
    refs[1]["label"] = "分镜图2"
    body = payload(*refs)
    body["text"] = text
    body["mentioned_node_ids"].reverse()
    gateway.classify_turn_intent.return_value = TurnIntentDecisionV2(
        mode="targeted_authoring",
        objective=body["text"],
        requested_capability="video_direction",
    )
    response = post(client, workflow_id, body)
    assert response.status_code == 202, response.text
    turn = runtime.conversations.get_turn(response.json()["turn_id"])
    assert turn.status == "completed", (turn.error_code, turn.error_message)
    workflow = runtime.workflows.get_workflow(workflow_id)
    video = next(node for node in workflow.nodes if node.node_type == "video")
    assert gateway.classify_turn_intent.call_args.args[0].user_input == text
    assert video.generation_prompt == text
    snapshots = AgentCanvasRunIntentSnapshotService(
        runtime.workflows,
        runtime.runtime_repository,
        bindings=runtime.bindings,
    )
    (intent,) = snapshots.prepare_member_intents(workflow, (video,))
    versions = tuple(item["version_id"] for item in refs)
    assert (
        tuple(b.binding_metadata["chat_media_version_id"] for b in intent.binding_snapshots)
        == versions
    )
    compiler = AgentCanvasResolvedInputCompiler(runtime.bindings)
    manifest = compiler.compile(
        workflow_id=workflow_id,
        target_node_id=video.node_id,
        execution_id="test",
        node_run_id="offline",
        binding_snapshots=intent.binding_snapshots,
    )
    assert manifest.delivered_asset_version_ids == versions
    with pytest.raises(V2PersistenceError) as error:
        apply_provider_reference_limits(manifest, video_model(1))
    assert error.value.code == "guided_reference_model_incompatible"
    settings = client.app.state.settings
    delivery = V2ProviderReferenceInputDeliveryService(settings.media_data_dir, settings=settings)
    result = delivery.deliver_canvas_inputs(
        model_resolution=video_model(2), inputs=compiler.materialize_inputs(manifest)
    )
    assert not result.failures, [item.reason for item in result.failures]
    assert tuple(item.version_id for item in result.references) == versions
    product, storyboard = result.references
    assert b64decode(product.provider_input_value.split(",")[1]) == IMAGES[0]
    # Board previews are intentionally rendered to a provider-specific JPEG.
    assert storyboard.source_checksum == sha256(IMAGES[1]).hexdigest()
    rendered = b64decode(storyboard.provider_input_value.split(",")[1])
    assert storyboard.rendition_checksum == sha256(rendered).hexdigest()

    # The source may have been regenerated while the frozen job was queued.
    with runtime.database.engine.begin() as connection:
        connection.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == refs[0]["node_id"])
            .values(output_asset_id=refs[1]["asset_id"])
        )
    with pytest.raises(V2PersistenceError) as stale:
        compiler.compile(
            workflow_id=workflow_id,
            target_node_id=video.node_id,
            execution_id="test",
            node_run_id="offline",
            binding_snapshots=intent.binding_snapshots,
        )
    assert stale.value.code == "media_reference_stale"


@pytest.mark.integration
@pytest.mark.media
def test_chat_video_and_audio_keep_typed_bindings(canvas, tmp_path):
    client, runtime, workflow_id, gateway = canvas
    ffmpeg = shutil.which(os.environ.get("FFMPEG_PATH") or "ffmpeg")
    if ffmpeg is None:
        pytest.skip("FFmpeg is required for this generated media test.")
    video, audio = tmp_path / "sample.mp4", tmp_path / "sample.wav"
    subprocess.run(
        [
            ffmpeg,
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=s=64x64:r=24:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-map",
            "0:v",
            "-c:v",
            "mpeg4",
            str(video),
            "-map",
            "1:a",
            str(audio),
        ],
        check=True,
        timeout=30,
    )
    refs = [
        add_output(runtime, workflow_id, kind=kind, suffix=kind, content=path.read_bytes())
        for kind, path in (("video", video), ("audio", audio))
    ]
    gateway.classify_turn_intent.return_value = TurnIntentDecisionV2(
        mode="targeted_authoring",
        objective="Use the video and the music",
        requested_capability="video_direction",
    )
    response = post(client, workflow_id, payload(*refs))
    assert response.status_code == 202, response.text
    turn = runtime.conversations.get_turn(response.json()["turn_id"])
    assert turn.status == "completed", (turn.error_code, turn.error_message)
    workflow = runtime.workflows.get_workflow(workflow_id)
    bindings = sorted(workflow.bindings, key=lambda binding: binding.order)
    assert [b.input_role for b in bindings] == ["video_reference", "audio_reference"]
    assert [b.metadata["chat_media_version_id"] for b in bindings] == [
        item["version_id"] for item in refs
    ]
    target = next(n for n in workflow.nodes if n.node_id == bindings[0].target_node_id)
    (intent,) = AgentCanvasRunIntentSnapshotService(
        runtime.workflows,
        runtime.runtime_repository,
        bindings=runtime.bindings,
    ).prepare_member_intents(workflow, (target,))
    compiled = AgentCanvasResolvedInputCompiler(runtime.bindings).compile(
        workflow_id=workflow_id,
        target_node_id=target.node_id,
        execution_id="test",
        node_run_id="offline",
        binding_snapshots=intent.binding_snapshots,
    )
    assert [(item.media_type, item.checksum) for item in compiled.media_inputs] == [
        ("video", sha256(video.read_bytes()).hexdigest()),
        ("audio", sha256(audio.read_bytes()).hexdigest()),
    ]


def test_photo_cannot_be_used_as_bgm_input(canvas):
    client, runtime, workflow_id, gateway = canvas
    ref = add_output(runtime, workflow_id)
    gateway.classify_turn_intent.return_value = TurnIntentDecisionV2(
        mode="targeted_authoring",
        objective="Generate music",
        requested_capability="bgm_direction",
    )
    response = post(client, workflow_id, payload(ref))
    assert response.status_code == 202, response.text
    turn = runtime.conversations.get_turn(response.json()["turn_id"])
    assert turn.status == "failed" and turn.error_code == "capability_reference_plan_invalid"
    assert not runtime.workflows.get_workflow(workflow_id).bindings


def test_storyboard_retry_replays_only_the_exact_accepted_action():
    repo, materializations = Mock(), Mock()
    selection = ProposalPublicationSubmissionService(repo, materializations)
    choice = SelectOptionActionV2(
        action_id="pick", action="select_option", option_id="option", expected_session_revision=1
    )
    repo.get_private_proposal.return_value = SimpleNamespace(
        workflow_id="workflow",
        turn_id="source",
        capability_id="storyboard_design",
        materialization=SimpleNamespace(turn_id="confirmed", materialization_id="publication"),
        actions=(),
    )
    repo.get_turn.return_value.request = {"media_references": [{"version_id": "original"}]}
    prior = repo.get_turn_by_idempotency_key.return_value
    prior.turn_kind, prior.workflow_id, prior.turn_id = "proposal_action", "workflow", "confirmed"
    prior.conversation_id = "conversation"
    prior.request = {
        "proposal_id": "proposal",
        "action": choice.model_dump(mode="json", exclude_none=True),
    }
    materializations.events_cursor.return_value = 10
    selection._load_envelope = Mock(return_value="frozen")
    result = selection.submit_action("workflow", "proposal", choice, idempotency_key="accepted")
    assert result.replayed and result.turn_id == "confirmed"
    materializations.queue.assert_called_once_with(
        "frozen",
        action_request=prior.request,
        idempotency_key="accepted",
    )
    with pytest.raises(V2PersistenceError) as error:
        selection.submit_action(
            "workflow",
            "proposal",
            choice.model_copy(update={"option_id": "different"}),
            idempotency_key="accepted",
        )
    assert error.value.code == "proposal_action_stale"
    assert materializations.queue.call_count == 1


@pytest.mark.parametrize("role", ["product_multiview", "scene_board"])
def test_storyboard_singleton_does_not_discard_user_selection(role):
    automatic = SimpleNamespace(metadata={})
    selected = SimpleNamespace(metadata={"chat_media_version_id": "v1"})
    other = SimpleNamespace(metadata={"chat_media_version_id": "v2"})
    for pair in ((automatic, selected), (selected, automatic)):
        candidates = [(index, item, role) for index, item in enumerate(pair)]
        assert _select_canonical_singleton_bindings(candidates, {}) == (selected,)
    with pytest.raises(V2PersistenceError) as error:
        _select_canonical_singleton_bindings([(0, selected, role), (1, other, role)], {})
    assert error.value.code == "guided_reference_model_incompatible"
