"""Uploaded references must be usable without configuring their generation model."""

from concurrent.futures import ThreadPoolExecutor
import json
from threading import Barrier, Event

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app
from app.services.v2_final_composition_renderer import V2MediaProbe
from codex_boundary_support import sample_video

pytestmark = [pytest.mark.integration, pytest.mark.slow]


@pytest.fixture(scope="module")
def installation(tmp_path_factory):
    # Use empty installation settings. Mock media mode would re-seed every default
    # on background polls. These tests only author nodes and never submit a run.
    settings = Settings(
        media_data_dir=tmp_path_factory.mktemp("without-defaults") / "data",
        agent_runtime_mode="fake",
        media_mode="real",
        image_generation_model="",
        video_generation_model="",
        bgm_model="",
    )
    with TestClient(create_app(settings)) as client:
        defaults = client.get("/api/v1/model-defaults").json()["defaults"]
        assert not {"image", "video", "audio"}.intersection(defaults)
        yield client


@pytest.fixture
def canvas(installation, request):
    project = installation.post(
        "/api/v2/projects", headers={"Idempotency-Key": request.node.name}, json={"name": "Remake"}
    )
    assert project.status_code == 201, project.json()
    return (
        installation,
        f"/api/v2/workflows/{project.json()['workflow_id']}",
        project.headers["etag"],
    )


def upload(client, path, media_type):
    suffix = {"image": "png", "video": "mp4", "audio": "wav"}[media_type]
    content = sample_video() if media_type == "video" else b"local reference"
    uploaded = client.post(
        f"{path}/assets/upload",
        headers={"Idempotency-Key": f"upload-{media_type}"},
        files={"file": (f"reference.{suffix}", content, f"{media_type}/{suffix}")},
        data={"metadata": json.dumps({"media_type": media_type, "title": "Reference"})},
    )
    assert uploaded.status_code == 201, uploaded.json()
    return uploaded.json()["asset"]


def test_checking_a_video_blocks_neither_other_requests_nor_a_repeated_upload(canvas, monkeypatch):
    client, path, _ = canvas
    checking, answered = Barrier(3), Event()
    probe = V2MediaProbe.__call__

    def slow_probe(*args):
        checking.wait(10)
        assert answered.wait(10)
        return probe(*args)

    monkeypatch.setattr(V2MediaProbe, "__call__", slow_probe)
    with ThreadPoolExecutor(2) as pool:
        uploads = [pool.submit(upload, client, path, "video") for _ in range(2)]
        checking.wait(10)
        assert client.get(path).status_code == 200
        answered.set()
        first, second = (item.result() for item in uploads)
    assert first == second


@pytest.mark.parametrize(
    "file",
    [
        ("notes.txt", b"text", "text/plain"),
        ("empty.png", b"", "image/png"),
        ("clip", b"clip", "video/unknown"),
    ],
)
def test_an_unusable_file_is_not_reported_as_an_outage(canvas, file):
    client, path, _ = canvas
    kind = "image" if file[2].startswith("image") else "video"
    refused = client.post(
        f"{path}/assets/upload",
        headers={"Idempotency-Key": "upload"},
        files={"file": file},
        data={"metadata": json.dumps({"media_type": kind, "title": "File"})},
    )
    assert refused.status_code == 422, refused.json()


def test_remake_can_bind_uploaded_image_to_selected_video_model_without_defaults(canvas):
    client, path, etag = canvas
    image = upload(client, path, "image")
    target = client.post(
        f"{path}/nodes",
        headers={"If-Match": etag},
        json={
            "node_type": "video",
            "creative_role": "general_video",
            "title": "Remake",
            "model_selection_mode": "explicit",
            "model_ref": "fake:deterministic-video",
            "position": {"x": 400, "y": 0},
        },
    )
    assert target.status_code == 201, target.json()
    source = client.post(
        f"{path}/nodes",
        headers={"If-Match": target.headers["etag"]},
        json={
            "node_type": "image",
            "creative_role": "general_image",
            "title": "Product",
            "source_asset_id": image["asset_id"],
            "position": {"x": 0, "y": 0},
        },
    )
    assert source.status_code == 201, source.json()
    node = source.json()["node"]
    assert node["status"] == "ready"
    assert node["output_asset_id"] == image["asset_id"]
    assert node["output_asset_version_id"] == image["version_id"]
    assert node["model_ref"] is None
    binding = client.post(
        f"{path}/bindings",
        headers={"If-Match": source.headers["etag"]},
        json={
            "source": {"kind": "node_output", "source_node_id": node["node_id"]},
            "target_node_id": target.json()["node"]["node_id"],
            "input_role": "image_reference",
        },
    )
    assert binding.status_code == 201, binding.json()


@pytest.mark.parametrize("kind", ["image", "video", "audio"])
def test_source_needs_no_default_but_generation_still_does(canvas, kind):
    client, path, etag = canvas
    asset = upload(client, path, kind)
    request = {
        "node_type": kind,
        "creative_role": f"general_{kind}",
        "title": "Reference",
        "position": {"x": 0, "y": 0},
    }
    source = client.post(
        f"{path}/nodes",
        headers={"If-Match": etag},
        json={**request, "source_asset_id": asset["asset_id"]},
    )
    assert source.status_code == 201, source.json()
    assert source.json()["node"]["status"] == "ready"
    headers = {"If-Match": source.headers["etag"]}
    draft = client.post(f"{path}/nodes", headers=headers, json=request)
    assert draft.status_code == 409, draft.json()
    assert draft.json()["detail"]["code"] == "model_default_not_configured"
    assert draft.json()["detail"]["details"]["default_key"] == kind
    update = client.patch(
        f"{path}/nodes/{source.json()['node']['node_id']}",
        headers=headers,
        json={"generation_prompt": "Generate a variant"},
    )
    assert update.status_code == 409, update.json()
    assert update.json()["detail"]["code"] == "model_default_not_configured"


def test_remake_plan_reports_a_missing_video_default_separately_from_incompatible_models(canvas):
    client, path, _ = canvas
    video = upload(client, path, "video")
    plan = client.post(
        f"{path}/assets/remake-plan",
        json={"asset_id": video["asset_id"], "version_id": video["version_id"]},
    )
    assert plan.status_code == 409, plan.json()
    assert plan.json()["detail"]["code"] == "model_default_not_configured"
    assert plan.json()["detail"]["details"]["default_key"] == "video"


def test_source_still_checks_asset_type_and_explicit_model(canvas):
    client, path, etag = canvas
    asset = upload(client, path, "image")
    request = {
        "node_type": "image",
        "creative_role": "general_image",
        "title": "Reference",
        "source_asset_id": asset["asset_id"],
        "position": {"x": 0, "y": 0},
    }
    for changes, code in [
        ({"node_type": "video", "creative_role": "general_video"}, "asset_media_incompatible"),
        (
            {"model_selection_mode": "explicit", "model_ref": "fake:deterministic-video"},
            "model_capability_mismatch",
        ),
        ({"parameters": {"resolution": "720p"}}, "model_default_not_configured"),
        ({"source_asset_id": "missing"}, "asset_not_found"),
    ]:
        response = client.post(
            f"{path}/nodes", headers={"If-Match": etag}, json={**request, **changes}
        )
        assert response.json()["detail"]["code"] == code, response.json()
