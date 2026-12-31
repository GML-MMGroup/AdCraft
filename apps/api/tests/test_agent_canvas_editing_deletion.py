"""Timeline references survive deleting and undoing their source on the canvas."""

from datetime import datetime, timedelta, timezone
import json
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import delete

from app.main import create_app
from app.persistence.models import AgentCanvasBindingRow
from app.schemas.agent_runtime import AgentCommandPlanCreateV2
from app.services.persistence_bootstrap import PersistenceBootstrapService
from app.services.agent_canvas_editing_default_export import ready_upstream_outputs
from codex_projects_helpers import project as project
from test_codex_projects_film import _assemble, _clip, _one_shot, _plan, _publish, _tone


pytestmark = [pytest.mark.integration, pytest.mark.media]


def _workflow(client, url):
    response = client.get(url)
    assert response.status_code == 200, response.text
    return response.json(), response.headers["etag"]


def _manifest(workflow, ids):
    editor = next(n for n in workflow["nodes"] if n["node_id"] == ids["film"])
    return editor["structured_content"]["manifest"]


@pytest.fixture
def cut(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1, 1], music=True)
    for key in ("clip-1", "clip-2"):
        _publish(runtime, wf, ids[key], _clip(settings, tmp_path, 1.6))
    _publish(runtime, wf, ids["music"], _tone(settings, tmp_path, 3))
    _assemble(client, wf)
    url = f"/api/v2/workflows/{wf}"
    workflow, etag = _workflow(client, url)
    manifest = _manifest(workflow, ids)
    manifest["video_entries"][0].update(volume=0.3, trim_start_seconds=0.4, trim_end_seconds=1.4)
    manifest["video_entries"][1]["enabled"] = False
    manifest["bgm"].update(volume=0.6, trim_start_seconds=0.5, fade_in_seconds=0.2)
    response = client.patch(
        f"{url}/nodes/{ids['film']}",
        headers={"If-Match": etag},
        json={"structured_content": {"manifest": manifest}},
    )
    assert response.status_code == 200, response.text
    return client, url, ids


@pytest.mark.parametrize("resource", ["nodes", "bindings"])
@pytest.mark.parametrize("key", ["clip-1", "music"])
def test_delete_and_undo_keeps_the_exact_cut(cut, resource, key):
    client, url, ids = cut
    before, etag = _workflow(client, url)
    original = _manifest(before, ids)
    binding = next(b for b in before["bindings"] if b["source"]["source_node_id"] == ids[key])
    binding_id = binding["binding_id"]
    identity = ids[key] if resource == "nodes" else binding_id
    removed = client.delete(f"{url}/{resource}/{identity}", headers={"If-Match": etag})
    assert removed.status_code == 200, removed.text
    after, etag = _workflow(client, url)
    assert removed.headers["etag"] == etag
    assert _manifest(removed.json()["workflow"], ids) == _manifest(after, ids)
    assert removed.json()["workflow"]["revision"] == before["revision"] + 1
    assert binding_id not in {b["binding_id"] for b in after["bindings"]}
    assert (
        _manifest(after, ids)["video_entries"] == original["video_entries"][int(key == "clip-1") :]
    )
    assert _manifest(after, ids)["bgm"] == (None if key == "music" else original["bgm"])
    path = f"nodes/{identity}/restore" if resource == "nodes" else "bindings/restore"
    payload = (
        {}
        if resource == "nodes"
        else {
            k: v for k, v in binding.items() if k not in ("workflow_id", "created_at", "updated_at")
        }
    )
    restored = client.post(
        f"{url}/{path}", json=payload, headers={"If-Match": etag, "Idempotency-Key": uuid4().hex}
    )
    assert restored.status_code in (200, 201), restored.text
    final, etag = _workflow(client, url)
    assert restored.headers["etag"] == etag
    assert binding_id in {b["binding_id"] for b in final["bindings"]}
    manifest = _manifest(final, ids)
    assert manifest == {**original, "manifest_revision": original["manifest_revision"] + 2}


def test_group_delete_then_undo_in_canvas_order(cut):
    client, url, ids = cut
    before, etag = _workflow(client, url)
    group = ("clip-1", "clip-2", "music")
    for key in group:
        result = client.delete(f"{url}/nodes/{ids[key]}", headers={"If-Match": etag})
        assert result.status_code == 200, result.text
        etag = result.headers["etag"]
    manifest = _manifest(result.json()["workflow"], ids)
    assert not manifest["video_entries"] and not manifest["bgm"]
    for key in group:
        result = client.post(
            f"{url}/nodes/{ids[key]}/restore",
            json={},
            headers={"If-Match": etag, "Idempotency-Key": uuid4().hex},
        )
        assert result.status_code == 200, result.text
        etag = result.headers["etag"]
    final = _manifest(result.json()["workflow"], ids)
    assert final["video_entries"] == _manifest(before, ids)["video_entries"]
    assert final["bgm"] == _manifest(before, ids)["bgm"]


def test_command_batch_removes_clips_and_music_edge_from_saved_cut(cut, project):
    client, url, ids = cut
    _, runtime, wf, _ = project
    before, _ = _workflow(client, url)
    original = _manifest(before, ids)
    turn = runtime.conversation_repository.create_user_turn(
        wf,
        text="Delete both clips and disconnect the music.",
        mentioned_node_ids=(),
        mentioned_image_asset_ids=(),
        video_skill_run_id=None,
        idempotency_key=uuid4().hex,
    )
    plan = AgentCommandPlanCreateV2(
        workflow_id=wf,
        conversation_id=turn.conversation_id,
        source_turn_id=turn.turn_id,
        context_snapshot_id="before-delete",
        base_workflow_revision=before["revision"],
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=1),
        risk="destructive_authoring",
        confirmation_required=False,
        operations=[
            *(
                {
                    "operation_type": "delete_node",
                    "operation_id": key,
                    "node": {"kind": "node_id", "node_id": ids[key]},
                }
                for key in ("clip-1", "clip-2")
            ),
            {
                "operation_type": "delete_binding",
                "operation_id": "music",
                "binding_id": original["bgm"]["binding_id"],
            },
        ],
    )
    result = runtime.commands.submit(plan=plan, idempotency_key=uuid4().hex)
    assert result.receipt.status == "applied"
    saved = runtime.workflows.get_node(wf, ids["film"]).structured_content["manifest"]
    assert not saved["video_entries"] and saved["bgm"] is None
    assert saved["manifest_revision"] == original["manifest_revision"] + 1
    assert _manifest(_workflow(client, url)[0], ids) == saved


def test_automatic_delivery_waits_for_an_orphaned_cut(cut, project):
    _, _, ids = cut
    _, runtime, wf, _ = project
    workflow = runtime.workflows.get_workflow(wf)
    remaining = tuple(b for b in workflow.bindings if b.source.source_node_id != ids["music"])
    broken = workflow.model_copy(update={"bindings": remaining})
    assert (
        ready_upstream_outputs(
            broken,
            ids["film"],
            asset=runtime.assets.resolve_asset,
            path=runtime.assets.resolve_asset_path,
            version_path=runtime.assets.resolve_asset_version_path,
        )
        is None
    )


def test_reopen_previously_broken_manifest(cut, project):
    client, url, ids = cut
    _, runtime, wf, settings = project
    original, _ = _workflow(client, url)
    with runtime.database.engine.begin() as connection:
        connection.execute(
            delete(AgentCanvasBindingRow).where(
                AgentCanvasBindingRow.workflow_id == wf,
                AgentCanvasBindingRow.source_node_id.in_([ids["clip-1"], ids["music"]]),
            )
        )
    app = create_app(settings)
    app.state.settings = settings
    app.state.v2_persistence_state = PersistenceBootstrapService(settings).bootstrap()
    with TestClient(app) as reopened:
        workflow, etag = _workflow(reopened, url)
        editor = reopened.get(f"{url}/nodes/{ids['film']}")
        assert editor.status_code == 200, editor.text
        manifest = _manifest(workflow, ids)
        assert len(manifest["video_entries"]) == 1 and manifest["bgm"] is None
        assert editor.json()["structured_content"]["manifest"] == manifest
        stale = reopened.patch(
            f"{url}/nodes/{ids['film']}",
            headers={"If-Match": etag},
            json={"structured_content": {"manifest": _manifest(original, ids)}},
        )
        assert stale.status_code == 422, stale.text
        assert stale.json()["detail"]["code"] == "editing_manifest_invalid"


@pytest.mark.parametrize("with_editor", [False, True])
def test_delete_and_restore_unbound_voice(project, tmp_path, with_editor):
    client, runtime, wf, settings = project
    ids = _one_shot(client, wf, narration="voice")
    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1))
    _publish(runtime, wf, ids["narration"], _tone(settings, tmp_path))
    _assemble(client, wf)
    url = f"/api/v2/workflows/{wf}"
    before, etag = _workflow(client, url)
    sound = _manifest(before, ids)["bgm"]
    assert sound["asset_id"] and not sound["binding_id"]
    removed = client.delete(f"{url}/nodes/{ids['narration']}", headers={"If-Match": etag})
    assert removed.status_code == 200, removed.text
    assert _manifest(removed.json()["workflow"], ids)["bgm"] is None
    if with_editor:
        removed = client.delete(
            f"{url}/nodes/{ids['film']}", headers={"If-Match": removed.headers["etag"]}
        )
        assert removed.status_code == 200, removed.text
    etag = removed.headers["etag"]
    for key in ("narration", "film") if with_editor else ("narration",):
        restored = client.post(
            f"{url}/nodes/{ids[key]}/restore",
            json={},
            headers={"If-Match": etag, "Idempotency-Key": uuid4().hex},
        )
        assert restored.status_code == 200, restored.text
        etag = restored.headers["etag"]
    assert _manifest(restored.json()["workflow"], ids)["bgm"] == sound


def test_asset_used_directly_in_the_timeline_is_referenced(cut, project, tmp_path):
    client, url, ids = cut
    _, _, _, settings = project
    uploaded = client.post(
        f"{url}/assets/upload",
        headers={"Idempotency-Key": uuid4().hex},
        files={"file": ("a.mp4", _clip(settings, tmp_path, 1).read_bytes(), "video/mp4")},
        data={"metadata": json.dumps({"media_type": "video", "title": "Extra"})},
    )
    assert uploaded.status_code == 201, uploaded.text
    asset = uploaded.json()["asset"]["asset_id"]
    workflow, etag = _workflow(client, url)
    manifest = _manifest(workflow, ids)
    manifest["video_entries"][1].update(binding_id=None, asset_id=asset)
    response = client.patch(
        f"{url}/nodes/{ids['film']}",
        headers={"If-Match": etag},
        json={"structured_content": {"manifest": manifest}},
    )
    assert response.status_code == 200, response.text
    result = client.delete(f"/api/v2/assets/{asset}")
    assert result.status_code == 409, result.text
    assert result.json()["detail"]["code"] == "asset_is_referenced"
    _workflow(client, url)
