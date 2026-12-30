"""Immutable node history through the project API with no provider runtime."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from hashlib import sha256
import json
import subprocess

from codex_projects_helpers import project as project
import pytest
from sqlalchemy import func, insert, select
from test_canvas_regeneration import image_graph as image_graph
from test_codex_tasks_helpers import canvas as canvas

from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.models import (
    AgentCanvasCodexTaskRow,
    AgentCanvasDocumentRow,
    AgentCanvasNodeTextVersionRow,
    AssetVersionRow,
)
from app.schemas.agent_canvas import CanvasNodeV2
from app.schemas.agent_canvas_codex import CodexTaskResultV1
from app.schemas.v2_asset_library import AssetRecordCreate, AssetVersionCreate
from app.services.v2_storage_adapter import StorageAdapter


pytestmark = pytest.mark.integration


@pytest.fixture
def tmp_path(tmp_path_factory):
    # Content-addressed object staging names include both a digest and a UUID on Windows.
    return tmp_path_factory.mktemp("ver")


def _add_node(runtime, workflow_id, kind, *, status="ready", **kwargs):
    now = datetime.now(timezone.utc)
    node = CanvasNodeV2(
        node_id=f"{workflow_id}_{kind}",
        workflow_id=workflow_id,
        node_type=kind,
        creative_role="script" if kind == "script" else f"general_{kind}",
        title=f"Test {kind}",
        status=status,
        position={"x": 0, "y": 0},
        revision=1,
        created_at=now,
        updated_at=now,
        **kwargs,
    )
    runtime.workflows.add_node(
        node, expected_revision=runtime.workflows.get_workflow(workflow_id).revision
    )
    return node


def _task(runtime, node, version_id, *, inputs=()):
    """Construct historical mixed-origin fixtures for the read API."""
    kind = "image" if node.node_type == "image" else "text"
    task_id = f"task_{node.node_id}"
    result = CodexTaskResultV1(
        execution={
            "agent": {"label": "Artist", "role": "image" if kind == "image" else "storyboard"},
            "method": "native_tool" if kind == "image" else "model_text",
            "tool": "test-tool" if kind == "image" else None,
            "model": "test-model",
        },
        review_note="Matches the brief",
        asset_id=node.output_asset_id,
        version_id=version_id if kind == "image" else None,
        text_version_id=version_id if kind == "text" else None,
        submitted_at=node.updated_at,
    )
    with runtime.database.engine.begin() as connection:
        connection.execute(
            insert(AgentCanvasCodexTaskRow).values(
                task_id=task_id,
                workflow_id=node.workflow_id,
                node_id=node.node_id,
                execution_id="batch",
                member_id="member",
                attempt_no=1,
                kind=kind,
                status="succeeded",
                input_version="a" * 64,
                brief_json=json.dumps({"request": "Original prompt", "inputs": inputs}),
                result_json=result.model_dump_json(),
                asset_id=node.output_asset_id,
                version_id=result.version_id,
                created_at=node.created_at.isoformat(),
                updated_at=node.updated_at.isoformat(),
            )
        )
    return task_id


def _png(hue):
    return subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=64x48",
            "-vf",
            f"hue=h={hue}",
            "-frames:v",
            "1",
            "-c:v",
            "png",
            "-f",
            "image2pipe",
            "-",
        ],
        capture_output=True,
        check=True,
        timeout=10,
    ).stdout


def _restore(client, path, target, expected):
    return client.post(f"{path}/{target}/restore", json={"expected_current_version_id": expected})


@pytest.mark.media
def test_media_history_restores_bytes_provenance_and_current_version(project, tmp_path):
    client, runtime, workflow_id, settings = project
    base = f"/api/v2/workflows/{workflow_id}"
    first = _png(0)
    uploaded = client.post(
        f"{base}/assets/upload",
        headers={"Idempotency-Key": "upload"},
        data={"metadata": json.dumps({"title": "Source", "media_type": "image"})},
        files={"file": ("source.png", first, "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    asset = uploaded.json()["asset"]
    node = _add_node(runtime, workflow_id, "image", output_asset_id=asset["asset_id"])
    path = f"{base}/nodes/{node.node_id}/versions"
    original = client.get(path).json()["versions"]
    assert len(original) == 1
    assert original[0]["origin"] == "user_upload"
    assert original[0]["is_current"]
    storage = StorageAdapter(settings.media_data_dir)
    repository = V2AssetLibraryRepository(runtime.database)
    inputs = [{"asset_id": asset["asset_id"], "version_id": asset["version_id"], "title": "Source"}]
    for index, provider in enumerate(("codex", "studio"), start=2):
        content = _png(80 * index)
        staging = tmp_path / "result.png"
        staging.write_bytes(content)
        checksum = sha256(content).hexdigest()
        key = storage.publish_verified_file(staging, checksum, "png")
        repository.create_asset_version(
            AssetRecordCreate(
                asset_id=asset["asset_id"],
                media_type="image",
                source_type="generated",
                display_name=node.title,
            ),
            AssetVersionCreate(
                version_id=f"version_{index}",
                asset_id=asset["asset_id"],
                storage_key=key,
                sha256=checksum,
                size_bytes=len(content),
                mime_type="image/png",
                width=64,
                height=48,
                provider=provider,
                model_id=f"model-{index}",
                source_workflow_id=workflow_id,
                source_node_id=node.node_id,
                metadata={
                    "source_type": "generated",
                    "generated_asset_provenance": {
                        "source_asset_version_ids": [asset["version_id"]]
                    },
                },
            ),
        )
        if index == 2:
            task_id = _task(runtime, node, "version_2", inputs=inputs)
            codex_key = key

    history = client.get(path).json()["versions"]
    assert [v["origin"] for v in history] == ["provider", "codex", "user_upload"]
    assert [v["is_current"] for v in history] == [True, False, False]
    assert history[0]["provider"] == "studio"
    assert history[0]["model_id"] == "model-3"
    assert history[0]["inputs"] == history[1]["inputs"] == inputs
    assert history[1]["task_id"] == task_id
    assert history[1]["execution"]["agent"]["label"] == "Artist"
    assert history[1]["execution"]["tool"] == "test-tool"
    assert history[1]["execution"]["model"] == "test-model"
    assert history[1]["review_note"] == "Matches the brief"
    assert history[1]["prompt"] == "Original prompt"
    wrong = _restore(client, path, "absent", "version_3")
    assert wrong.status_code == 404 and wrong.json()["detail"]["code"] == "node_version_not_found"
    restored = _restore(client, path, "version_2", "version_3")
    assert restored.status_code == 200, restored.text
    assert restored.json()["changed"]
    versions = restored.json()["versions"]["versions"]
    assert [v["version_no"] for v in versions] == [4, 3, 2, 1]
    current = versions[0]
    assert current["restored_from_version_id"] == "version_2"
    assert current["origin"] == "codex"
    assert current["execution"] == history[1]["execution"]
    assert current["task_id"] == task_id
    assert current["inputs"] == inputs
    assert repository.count_versions_with_storage_key(codex_key) == 2
    for version in versions:
        response = client.get(version["content_url"])
        assert response.status_code == 200
        assert sha256(response.content).hexdigest() == version["media"]["sha256"]
        assert version["version_id"] in version["preview_url"]
    assert client.get(base).json()["nodes"][0]["output_asset_version_id"] == current["version_id"]
    events = runtime.event_repository.list_after(workflow_id)
    assert {"asset_published", "node_output_published", "node_ready"} <= {
        event.event_type for event in events if event.version_id == current["version_id"]
    }
    same = _restore(client, path, current["version_id"], current["version_id"])
    assert same.json() == {"changed": False, "versions": restored.json()["versions"]}
    stale = _restore(client, path, asset["version_id"], "version_3")
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "node_version_changed"
    assert client.get(path).json()["versions"] == versions
    assert runtime.event_repository.max_seq(workflow_id) == events[-1].seq
    second = _restore(client, path, asset["version_id"], current["version_id"])
    now = second.json()["versions"]["versions"][0]
    assert now["origin"] == "user_upload" and now["version_no"] == 5
    assert client.get(now["content_url"]).content == first

    # A source-only node may share the asset but pins a specific uploaded version.
    pinned = node.model_copy(
        update={
            "node_id": f"{node.node_id}_pinned",
            "execution_mode": "source_only",
            "metadata": {"source_version_id": asset["version_id"]},
        }
    )
    runtime.workflows.add_node(
        pinned, expected_revision=runtime.workflows.get_workflow(workflow_id).revision
    )
    pinned_url = f"{base}/nodes/{pinned.node_id}"
    assert client.get(pinned_url).json()["output_asset_version_id"] == asset["version_id"]
    pinned_result = _restore(client, f"{pinned_url}/versions", "version_2", asset["version_id"])
    assert pinned_result.status_code == 200, pinned_result.text
    restored_pin = pinned_result.json()["versions"]["versions"][0]
    assert restored_pin["is_current"] and restored_pin["version_no"] == 6
    restored_node = client.get(pinned_url).json()
    assert restored_node["output_asset_version_id"] == restored_pin["version_id"]
    assert restored_node["metadata"]["source_version_id"] == restored_pin["version_id"]


@pytest.mark.parametrize("kind", ["text", "script"])
def test_text_restore_preserves_user_edit_and_updates_bound_document(project, kind):
    client, runtime, workflow_id, _ = project
    node = _add_node(runtime, workflow_id, kind, structured_content={"content": "User edit"})
    codex_version = f"{node.node_id}-2"
    task_id = _task(runtime, node, codex_version)
    base = f"/api/v2/workflows/{workflow_id}"
    path = f"{base}/nodes/{node.node_id}/versions"
    with runtime.database.engine.begin() as connection:
        for number, origin in enumerate(("provider", "codex"), start=1):
            encoded = json.dumps({"content": f"Draft {number}", "sections": [number]})
            connection.execute(
                insert(AgentCanvasNodeTextVersionRow).values(
                    workflow_id=workflow_id,
                    node_id=node.node_id,
                    text_version_id=f"{node.node_id}-{number}",
                    version_no=number,
                    content_json=encoded,
                    content_digest=sha256(encoded.encode()).hexdigest(),
                    origin=origin,
                    task_id=task_id if number == 2 else None,
                    created_at=node.created_at.isoformat(),
                )
            )
    listed = client.get(path).json()["versions"]
    assert [v["text"] for v in listed] == ["User edit", "Draft 2", "Draft 1"]
    assert [v["is_current"] for v in listed] == [True, False, False]
    assert listed[1]["task_id"] == task_id
    assert listed[1]["execution"]["method"] == "model_text"
    assert client.get(path).json()["versions"] == listed
    with runtime.database.engine.connect() as connection:
        assert (
            connection.scalar(
                select(func.count())
                .select_from(AgentCanvasNodeTextVersionRow)
                .where(AgentCanvasNodeTextVersionRow.node_id == node.node_id)
            )
            == 2
        )

    edit = listed[0]["version_id"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: _restore(client, path, codex_version, edit), range(2)))
    assert sorted(r.status_code for r in results) == [200, 409], [r.text for r in results]
    history = client.get(path).json()["versions"]
    assert [v["text"] for v in history] == ["Draft 2", "User edit", "Draft 2", "Draft 1"]
    assert history[0]["restored_from_version_id"] == codex_version
    assert history[0]["execution"] == listed[1]["execution"]
    assert history[1]["version_id"] == edit
    assert history[1]["origin"] == listed[0]["origin"] == "unknown"
    restored = client.get(base).json()["nodes"][0]
    assert restored["structured_content"] == {"content": "Draft 2", "sections": [2]}
    with runtime.database.engine.connect() as connection:
        assert (
            connection.scalar(
                select(AgentCanvasNodeTextVersionRow.origin).where(
                    AgentCanvasNodeTextVersionRow.text_version_id == edit
                )
            )
            == "user"
        )
        document = (
            connection.execute(
                select(AgentCanvasDocumentRow).where(AgentCanvasDocumentRow.node_id == node.node_id)
            )
            .mappings()
            .one()
        )
        assert document["node_revision"] == restored["revision"]
        assert json.loads(document["content_json"]) == restored["structured_content"]
    again = _restore(client, path, edit, history[0]["version_id"])
    assert again.status_code == 200, again.text
    assert client.get(base).json()["nodes"][0]["structured_content"] == {"content": "User edit"}


def test_draft_text_has_no_versions_and_other_workflows_cannot_restore_it(project):
    client, runtime, workflow_id, _ = project
    node = _add_node(runtime, workflow_id, "text", status="draft")
    path = f"/api/v2/workflows/{workflow_id}/nodes/{node.node_id}/versions"
    assert client.get(path).json()["versions"] == []
    foreign = path.replace(f"/{workflow_id}/", "/different-workflow/")
    for response in (client.get(foreign), _restore(client, foreign, "v1", "v2")):
        assert response.status_code == 404
        assert response.json()["detail"]["code"] == "node_not_found"


@pytest.mark.media
def test_downstream_run_sees_restore_after_two_committed_results(image_graph):
    runtime, workflow_id, (source, target, _), media, mutate, run = image_graph
    media.return_value = _png(0)
    assert run("first", [source])[source].state == "succeeded"
    first = runtime.workflows.get_node(workflow_id, source)
    media.return_value = _png(90)
    assert run("second", [source])[source].state == "succeeded"
    second = runtime.workflows.get_node(workflow_id, source)
    assert first.output_asset_id == second.output_asset_id
    assert first.output_asset_version_id != second.output_asset_version_id

    result = mutate(
        f"/nodes/{source}/versions/{first.output_asset_version_id}/restore",
        {"expected_current_version_id": second.output_asset_version_id},
        "restore",
    )
    current = result["versions"]["versions"][0]
    assert current["version_no"] == 3
    assert current["asset_id"] == first.output_asset_id
    assert current["restored_from_version_id"] == first.output_asset_version_id
    assert (
        runtime.workflows.get_node(workflow_id, source).output_asset_version_id
        == current["version_id"]
    )
    downstream = run("downstream", [target])[target]
    assert downstream.state == "succeeded"
    assert downstream.resolved_input_manifest["delivered_asset_version_ids"] == [
        current["version_id"]
    ]


@pytest.mark.media
def test_uncommitted_provider_output_cannot_displace_commit_or_restore(image_graph):
    runtime, _, (source, target, _), _, request, run = image_graph
    assert run("first", [source])[source].state == "succeeded"
    first = request(f"/nodes/{source}", None, "read1", "GET")["output_asset_version_id"]
    assert run("second", [source])[source].state == "succeeded"
    second = request(f"/nodes/{source}", None, "read2", "GET")["output_asset_version_id"]
    assert second != first

    # A provider's object can already be ready before its node publication is committed.
    def stage_output(number):
        with runtime.database.engine.begin() as connection:
            committed = (
                connection.execute(
                    select(AssetVersionRow).where(AssetVersionRow.version_id == second)
                )
                .mappings()
                .one()
            )
            connection.execute(
                insert(AssetVersionRow).values(
                    {**committed, "version_id": f"staged_{number}", "version_no": number}
                )
            )

    stage_output(3)
    node = request(f"/nodes/{source}", None, "read3", "GET")
    assert node["output_asset_version_id"] == second
    restored = request(
        f"/nodes/{source}/versions/{first}/restore",
        {"expected_current_version_id": second},
        "restore",
    )
    current = restored["versions"]["versions"][0]["version_id"]
    stage_output(5)
    assert request(f"/nodes/{source}", None, "read4", "GET")["output_asset_version_id"] == current
    versions = request(f"/nodes/{source}/versions", None, "read-versions", "GET")["versions"]
    assert [v["version_id"] for v in versions if v["is_current"]] == [current]
    downstream = run("after", [target])[target]
    assert downstream.resolved_input_manifest["delivered_asset_version_ids"] == [current]
    assert run("next", [source])[source].state == "succeeded"
    newest = request(f"/nodes/{source}", None, "read5", "GET")["output_asset_version_id"]
    assert newest not in {first, second, current, "staged_3", "staged_5"}


def _publish_over_edit(canvas, kind):
    response = canvas.client.post(
        f"{canvas.url}/nodes",
        headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        json={
            "node_type": kind,
            "creative_role": "script" if kind == "script" else "general_text",
            "title": "Draft",
            "generation_prompt": "Rewrite",
            "structured_content": {"content": "An edit"},
            "position": {"x": 0, "y": 0},
        },
    )
    assert response.status_code == 201, response.text
    node = response.json()["node"]["node_id"]
    path = f"{canvas.url}/nodes/{node}/versions"
    pending = canvas.client.get(path).json()["versions"][0]["version_id"]
    canvas.run(node)
    published = canvas.submit(canvas.claim(canvas.tasks()[0]), text="Published")
    assert published.status_code == 200, published.text
    version_id = published.json()["task"]["result"]["text_version_id"]
    history = canvas.client.get(path).json()["versions"]
    assert [v["version_id"] for v in history] == [version_id, pending]
    return node, path, pending, version_id


@pytest.mark.parametrize("kind", ["text", "script"])
def test_restore_after_clearing_text_keeps_the_blank_edit_and_fences_stale_clients(canvas, kind):
    node, path, first, second = _publish_over_edit(canvas, kind)
    client = canvas.client
    url = f"{canvas.url}/nodes/{node}"
    cleared = client.patch(
        url,
        headers={"If-Match": client.get(canvas.url).headers["etag"]},
        json={"structured_content": {}},
    )
    assert cleared.status_code == 200, cleared.text
    assert client.get(url).json()["structured_content"] == {}
    history = client.get(path).json()["versions"]
    assert [v["is_current"] for v in history] == [True, False, False]
    blank = history[0]["version_id"]
    assert history[0]["text"] == ""
    assert [v["version_id"] for v in history[1:]] == [second, first]
    assert client.get(path).json()["versions"] == history
    assert not client.get(f"{canvas.url}/codex/brief").json()["nodes"][0]["has_result"]

    stale = _restore(client, path, first, second)
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "node_version_changed"
    restored = _restore(client, path, second, blank)
    assert restored.status_code == 200, restored.text
    versions = restored.json()["versions"]["versions"]
    assert [v["text"] for v in versions] == ["Published", "", "Published", "An edit"]
    assert versions[1]["version_id"] == blank
    assert client.get(url).json()["structured_content"] == {"content": "Published"}
    undo = _restore(client, path, blank, versions[0]["version_id"])
    assert undo.status_code == 200, undo.text
    assert undo.json()["versions"]["versions"][0]["is_current"]
    draft = client.get(url).json()
    assert draft["structured_content"] == {} and draft["status"] == "draft"


def test_text_id_survives_publication_restore_and_late_claim(canvas):
    node, path, pending, version_id = _publish_over_edit(canvas, "text")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    restored = _restore(canvas.client, path, pending, version_id)
    assert restored.status_code == 200, restored.text
    history = restored.json()["versions"]["versions"]
    assert [v["text"] for v in history] == ["An edit", "Published", "An edit"]
    assert all(v["version_id"].startswith("txt_") for v in history)
    late = canvas.submit(claim, text="Too late")
    assert late.status_code == 409 and late.json()["detail"]["code"] == "node_version_changed"
    assert canvas.client.get(path).json()["versions"] == history
