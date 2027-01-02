"""Run the real canvas scheduler and intercept only the outbound media transports."""

from io import BytesIO
import sqlite3

import httpx
import pytest
from fastapi.testclient import TestClient

from codex_boundary_support import (
    block_sockets,
    busy_database,
    cancel_codex_task,
    outside_calls,
    set_executor,
    small_video,
)
from app.core.config import Settings
from app.main import _recover_agent_canvas_provider_tasks, create_app
from app.persistence.database import resolve_v2_database_path
from app.services.agent_canvas_media_transport import send_httpx
from app.services.agent_canvas_outside_calls import CodexExecutorActive
from app.services.agent_canvas_provider_submission import ProviderSubmissionIntentService
from urllib.request import OpenerDirector
from app.services.v2_provider_executor import V2ProviderExecutor
from app.services.v2_provider_reference_input_delivery import (
    V2ProviderReferenceInputDeliveryService,
)
from app.tools.tianpuyue_pure_music import TianpuyuePureMusicAdapter

pytestmark = [pytest.mark.integration, pytest.mark.media, pytest.mark.slow]

PARAMETERS = {
    "image": {},
    "video": {
        "duration_seconds": 5,
        "resolution": "720p",
        "aspect_ratio": "16:9",
        "generate_audio": False,
    },
    "audio": {"duration_seconds": 30},
}


@pytest.fixture
def settings(tmp_path_factory, monkeypatch):
    block_sockets(monkeypatch)
    tmp_path = tmp_path_factory.mktemp("media")
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    return Settings(
        media_data_dir=tmp_path / "data",
        agent_runtime_base_url="https://agent.invalid",
        media_mode="real",
        v2_provider_task_poll_interval_seconds=60,
        skip_audio_agents=True,
        image_generation_api_key="offline-test",
        image_generation_endpoint="https://image.invalid/generate",
        teamorouter_api_key="offline-test",
        video_generation_api_key="offline-test",
        video_generation_endpoint="https://video.invalid/contents/generations/tasks",
        bgm_api_key="offline-test",
        bgm_callback_mode="manual",
        bgm_callback_base_url="https://callback.invalid",
    )


def create_project(client):
    project = client.post(
        "/api/v2/projects", headers={"Idempotency-Key": "project"}, json={"name": "Media"}
    )
    assert project.status_code == 201, project.text
    return project.json()["workflow_id"]


@pytest.fixture
def media(settings, monkeypatch):
    requests = []

    def unavailable(*args, **kwargs):
        requests.append("submit")
        raise OSError("Offline provider")

    monkeypatch.setattr("app.tools.real_media_provider.urllib_request.urlopen", unavailable)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", unavailable)
    monkeypatch.setattr(OpenerDirector, "open", unavailable)
    with TestClient(create_app(settings)) as client:
        yield client, create_project(client), requests


def create_node(client, workflow_id, kind, **changes):
    path = f"/api/v2/workflows/{workflow_id}"
    response = client.post(
        f"{path}/nodes",
        headers={"If-Match": client.get(path).headers["etag"]},
        json={
            "node_type": kind,
            "creative_role": f"general_{kind}",
            "title": kind,
            "generation_prompt": "Private directions",
            "parameters": PARAMETERS[kind],
            "position": {"x": 0, "y": 0},
            **changes,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["node"]["node_id"]


def run(client, workflow_id, node_id, key, *, retry=False):
    path = f"/api/v2/workflows/{workflow_id}"
    response = client.post(
        f"{path}/runs",
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": key},
        json={
            "node_ids": [node_id],
            "scope": "selected_nodes",
            "retry_failed": retry,
            "source_action": "retry_failed" if retry else "node_run",
        },
    )
    assert response.status_code == 202, response.text
    assert response.json()["accepted_node_ids"] == [node_id], response.text
    return next(node for node in client.get(path).json()["nodes"] if node["node_id"] == node_id)


@pytest.mark.parametrize(
    "kind,model_ref",
    [("image", None), ("image", "teamorouter:gpt-image-2"), ("video", None), ("audio", None)],
)
def test_executor_switch_after_submission_intent_and_provider_retry(
    media, monkeypatch, kind, model_ref
):
    client, workflow_id, requests = media
    choice = {"model_selection_mode": "explicit", "model_ref": model_ref} if model_ref else {}
    node_id = create_node(client, workflow_id, kind, **choice)
    prepare = ProviderSubmissionIntentService.prepare

    def switch_at_dispatch(self, **kwargs):
        intent = prepare(self, **kwargs)
        set_executor(client, workflow_id)
        return intent

    with monkeypatch.context() as dispatch:
        dispatch.setattr(ProviderSubmissionIntentService, "prepare", switch_at_dispatch)
        refused = run(client, workflow_id, node_id, "first")
    assert requests == []
    report = outside_calls(client, workflow_id)
    assert report["sent_count"] == 0
    assert report["refused_count"] == 1, refused
    assert report["calls"][0]["node_id"] == node_id
    assert report["calls"][0]["kind"] == kind
    assert refused["status"] == "working"
    cancel_codex_task(client, workflow_id, node_id)
    set_executor(client, workflow_id, "provider")
    for number in (1, 2):
        run(client, workflow_id, node_id, f"retry-{number}", retry=True)
        assert requests == ["submit"] * number
        report = outside_calls(client, workflow_id)
        assert report["sent_count"] == number
        assert report["refused_count"] == 1
        assert report["calls"][0]["decision"] == "sent"
        assert "Private directions" not in str(report)
        assert "offline-test" not in str(report)
        assert "https://" not in str(report)
    set_executor(client, workflow_id)
    run(client, workflow_id, node_id, "retry-in-codex", retry=True)
    assert requests == ["submit", "submit"]
    assert outside_calls(client, workflow_id)["sent_count"] == 2


@pytest.mark.parametrize("kind", ["image", "video", "audio"])
def test_a_busy_database_does_not_give_a_provider_node_to_codex(media, settings, kind):
    client, workflow_id, requests = media
    node_id = create_node(client, workflow_id, kind)
    with busy_database(settings.media_data_dir):
        node = run(client, workflow_id, node_id, "busy")
    assert node["status"] == "failed", node
    assert node["error"]["code"] == "outside_calls_unavailable", node
    assert requests == []
    tasks = client.get(f"/api/v2/workflows/{workflow_id}/codex/tasks").json()
    assert tasks["tasks"] == tasks["queued"] == []
    run(client, workflow_id, node_id, "again", retry=True)
    assert requests == ["submit"]


def test_deleting_a_node_before_it_is_sent_ends_its_run(media, settings, monkeypatch):
    client, workflow_id, requests = media
    path = f"/api/v2/workflows/{workflow_id}"
    node_id = create_node(client, workflow_id, "video")
    prepare = ProviderSubmissionIntentService.prepare

    def delete_at_dispatch(self, **kwargs):
        intent = prepare(self, **kwargs)
        etag = client.get(path).headers["etag"]
        deleted = client.delete(f"{path}/nodes/{node_id}", headers={"If-Match": etag})
        assert deleted.status_code == 200, deleted.text
        return intent

    monkeypatch.setattr(ProviderSubmissionIntentService, "prepare", delete_at_dispatch)
    accepted = client.post(
        f"{path}/runs",
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": "delete"},
        json={"node_ids": [node_id], "scope": "selected_nodes", "source_action": "node_run"},
    ).json()
    assert requests == []
    with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
        runs = db.execute("SELECT execution_id, status FROM agent_canvas_executions").fetchall()
    assert runs == [(accepted["execution_id"], "cancelled")]
    assert client.get(f"{path}/codex/tasks").json()["tasks"] == []


def test_switch_while_resolving_audio_callback_stops_submit(media, monkeypatch):
    client, workflow_id, requests = media
    node_id = create_node(client, workflow_id, "audio")
    resolve = TianpuyuePureMusicAdapter._callback_details

    def switch_after_callback(self, *args):
        details = resolve(self, *args)
        set_executor(client, workflow_id)
        return details

    monkeypatch.setattr(TianpuyuePureMusicAdapter, "_callback_details", switch_after_callback)
    node = run(client, workflow_id, node_id, "callback")
    assert node["status"] == "working"
    assert requests == []
    report = outside_calls(client, workflow_id)
    assert report["refused_count"] == 1
    assert report["sent_count"] == 0
    cancel_codex_task(client, workflow_id, node_id)


@pytest.mark.parametrize("pending", [False, True])
def test_ark_local_reference_upload_and_generation_are_separately_guarded(
    media, monkeypatch, tmp_path, pending
):
    client, workflow_id, requests = media
    path = f"/api/v2/workflows/{workflow_id}"
    uploaded = client.post(
        f"{path}/assets/upload",
        headers={"Idempotency-Key": "upload"},
        files={"file": ("source.mp4", small_video(tmp_path / "source.mp4"), "video/mp4")},
        data={"metadata": '{"media_type":"video","title":"Source"}'},
    )
    assert uploaded.status_code == 201, uploaded.text
    source = create_node(
        client,
        workflow_id,
        "video",
        source_asset_id=uploaded.json()["asset"]["asset_id"],
        parameters={},
        generation_prompt=None,
    )
    target = create_node(client, workflow_id, "video")
    binding = client.post(
        f"{path}/bindings",
        headers={"If-Match": client.get(path).headers["etag"]},
        json={
            "input_role": "video_reference",
            "target_node_id": target,
            "source": {"kind": "node_output", "source_node_id": source},
        },
    )
    assert binding.status_code == 201, binding.text

    def switch_on_upload(self, request):
        requests.append(request.url.path)
        if request.method == "POST":
            set_executor(client, workflow_id)
            if pending:
                return httpx.Response(200, request=request, json={"id": "upload"})
        return httpx.Response(
            200,
            request=request,
            json={"id": "upload", "download_url": "https://files.invalid/video.mp4"},
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", switch_on_upload)
    deliver = V2ProviderReferenceInputDeliveryService.deliver_canvas_inputs

    def switch_before_delivery(self, **kwargs):
        set_executor(client, workflow_id)
        return deliver(self, **kwargs)

    with monkeypatch.context() as dispatch:
        dispatch.setattr(
            V2ProviderReferenceInputDeliveryService, "deliver_canvas_inputs", switch_before_delivery
        )
        blocked = run(client, workflow_id, target, "reference")
    assert requests == []
    assert outside_calls(client, workflow_id)["refused_count"] == 1, blocked
    cancel_codex_task(client, workflow_id, target)
    set_executor(client, workflow_id, "provider")
    node = run(client, workflow_id, target, "retry-reference", retry=True)
    assert requests == ["/files"], node
    report = outside_calls(client, workflow_id)
    # The scheduler hands the node to Codex before it would ask for the generation.
    status_check = [(target, "reference_status", "refused")] if pending else []
    assert [
        (c["node_id"], c["operation"], c["decision"]) for c in report["calls"]
    ] == status_check + [
        (target, "upload_reference", "sent"),
        (target, "upload_reference", "refused"),
    ], node
    assert node["status"] == "working"
    cancel_codex_task(client, workflow_id, target)
    assert "files.invalid" not in str(report)


def test_a_large_reference_is_not_held_in_memory(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(bytes(2_000_000))
    parts = []

    class Receiver(httpx.BaseTransport):
        def handle_request(self, request):
            parts.extend(len(part) for part in request.stream)
            return httpx.Response(200)

    with httpx.Client(transport=Receiver()) as client, clip.open("rb") as video:
        send_httpx(client, "POST", "https://files.invalid", files={"file": ("clip.mp4", video)})
    assert sum(parts) > 2_000_000 and max(parts) < 200_000, parts


@pytest.mark.parametrize("kind", ["video", "audio"])
def test_restart_with_submitted_task_only_polls(settings, monkeypatch, kind):
    requests = []

    def video(request, **kwargs):
        requests.append(request.get_method())
        return BytesIO(b'{"id":"previous-task","status":"running"}')

    def audio(self, request):
        requests.append(request.url.path.rsplit("/", 1)[-1])
        data = {
            "item_ids": ["previous-task"],
            "instrumentals": [{"item_id": "previous-task", "status": "running"}],
        }
        return httpx.Response(200, json={"status": 200000, "message": "OK", "data": data})

    monkeypatch.setattr("app.tools.real_media_provider.urllib_request.urlopen", video)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", audio)
    submit, poll = ("POST", "GET") if kind == "video" else ("generate", "query")
    with TestClient(create_app(settings)) as client:
        workflow_id = create_project(client)
        node_id = create_node(client, workflow_id, kind)
        node = run(client, workflow_id, node_id, "submit")
        assert node["status"] == "working", node
        set_executor(client, workflow_id)
        assert requests == [submit]
    with TestClient(create_app(settings)) as restarted:
        for _ in range(3):
            _recover_agent_canvas_provider_tasks(settings)
        assert requests[0] == submit
        assert len(requests) > 1 and set(requests[1:]) == {poll}
        report = outside_calls(restarted, workflow_id)
        assert report["sent_count"] == 1
        assert report["refused_count"] == 0


def test_legacy_video_gateway_uses_target_node_and_fails_closed(media, settings):
    client, workflow_id, requests = media
    node_id = create_node(client, workflow_id, "video")
    path = f"/api/v2/workflows/{workflow_id}/nodes/{node_id}/executor"
    assert client.put(path, json={"executor": "codex"}).status_code == 200
    executor = V2ProviderExecutor(settings=settings)

    def submit(target):
        return executor.execute_minimal(
            workflow_id=workflow_id,
            slot_type="general_video",
            media_type="video",
            provider_payload={
                "node_id": target,
                "provider_prompt": "Private directions",
                "provider_model_id": settings.video_generation_model,
            },
        )

    for target in (node_id, None, "missing-node"):
        with pytest.raises(CodexExecutorActive):
            submit(target)
    assert requests == []
    assert outside_calls(client, workflow_id)["refused_count"] == 3
    set_executor(client, workflow_id)
    response = client.put(path, json={"executor": "provider", "confirm_provider_billing": True})
    assert response.status_code == 200
    submit(node_id)
    assert requests == ["submit"]
    assert outside_calls(client, workflow_id)["sent_count"] == 1
