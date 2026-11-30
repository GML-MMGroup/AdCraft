"""Real canvas nodes should only require credentials for their own provider operation."""

from io import BytesIO
import json
from unittest.mock import Mock

import pytest

from app.core.config import Settings
from app.schemas.seedance_inputs import SeedanceInputManifestV1
from app.services.agent_canvas_seedance_inputs import _audit_projection
from app.services.v2_provider_executor import V2ProviderExecutor


VIDEO_ENDPOINT = "https://ark.invalid/video/tasks"
IMAGE_ENDPOINT = "https://ark.invalid/images"
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p0AAAAASUVORK5CYII="


@pytest.fixture
def transport(monkeypatch):
    http = Mock(side_effect=AssertionError("Unexpected provider request"))
    monkeypatch.setattr("app.tools.real_media_provider.urllib_request.urlopen", http)
    return http


def submit_video(executor):
    manifest = SeedanceInputManifestV1(
        node_id="clip",
        model_id="seedance-test",
        prompt="A paper boat at sea.",
        aspect_ratio="9:16",
        resolution="720p",
        requested_duration_seconds=5,
        effective_duration_seconds=5,
        generate_audio=True,
    )
    return executor.execute_agent_canvas_seedance_video(
        workflow_id="test",
        node_id=manifest.node_id,
        manifest=manifest,
        audit=_audit_projection(manifest),
    )


def submit_image(executor):
    return executor.execute_minimal(
        workflow_id="test",
        slot_type="general_image",
        media_type="image",
        provider_payload={"provider_model_id": "seedream-test", "prompt": "A paper boat."},
    )


def test_seedance_with_only_video_credentials_submits_and_polls(tmp_path, transport):
    settings = Settings(
        media_mode="real",
        media_data_dir=tmp_path,
        video_generation_api_key="video-only",
        video_generation_endpoint=VIDEO_ENDPOINT,
    )
    executor = V2ProviderExecutor(settings=settings)
    transport.side_effect = [
        BytesIO(b'{"id":"task-1","status":"queued"}'),
        BytesIO(b'{"id":"task-1","status":"running"}'),
    ]
    result = submit_video(executor)
    assert result.status == "waiting" and result.remote_task_id == "task-1"
    polled = executor.poll_minimal(
        workflow_id="test",
        media_type="video",
        remote_task_id=result.remote_task_id,
        provider_payload={},
        result_descriptor={},
        download_media=False,
    )
    assert polled.status == "waiting"
    post, get = [call.args[0] for call in transport.call_args_list]
    assert (post.method, post.full_url) == ("POST", VIDEO_ENDPOINT)
    assert json.loads(post.data)["generate_audio"] is True
    assert (get.method, get.full_url) == ("GET", VIDEO_ENDPOINT + "/task-1")
    assert (
        post.get_header("Authorization") == get.get_header("Authorization") == "Bearer video-only"
    )


def test_seedream_with_only_image_credentials_generates(tmp_path, transport):
    settings = Settings(
        media_mode="real",
        media_data_dir=tmp_path,
        image_generation_api_key="image-only",
        image_generation_endpoint=IMAGE_ENDPOINT,
    )
    transport.side_effect = [BytesIO(json.dumps({"data": [{"b64_json": PNG}]}).encode())]
    result = submit_image(V2ProviderExecutor(settings=settings))
    assert result.status == "completed"
    assert (tmp_path / result.local_file_path).is_file()
    transport.assert_called_once()
    request = transport.call_args.args[0]
    assert request.full_url == IMAGE_ENDPOINT
    assert request.get_header("Authorization") == "Bearer image-only"


@pytest.mark.parametrize(
    ("submit", "configured", "missing"),
    [
        (submit_video, {"video_generation_endpoint": VIDEO_ENDPOINT}, "VIDEO_GENERATION_API_KEY"),
        (submit_video, {"video_generation_api_key": "video-only"}, "VIDEO_GENERATION_ENDPOINT"),
        (submit_image, {"image_generation_endpoint": IMAGE_ENDPOINT}, "IMAGE_GENERATION_API_KEY"),
        (submit_image, {"image_generation_api_key": "image-only"}, "IMAGE_GENERATION_ENDPOINT"),
    ],
)
@pytest.mark.parametrize("allow_fallback", [False, True])
def test_missing_operation_credentials_fail_before_network(
    tmp_path, transport, submit, configured, missing, allow_fallback
):
    settings = Settings(
        media_mode="real",
        media_data_dir=tmp_path,
        v2_provider_allow_fallback=allow_fallback,
        **configured,
    )
    result = submit(V2ProviderExecutor(settings=settings))
    assert result.status == "failed"
    assert result.error_code == "provider_configuration_missing"
    assert missing in result.error_message
    transport.assert_not_called()
