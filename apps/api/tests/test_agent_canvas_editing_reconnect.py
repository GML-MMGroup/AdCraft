"""Reassembly must respect a disconnected input and its remembered edit."""

from uuid import uuid4

import pytest

from codex_projects_helpers import project as project
from test_agent_canvas_editing_deletion import _manifest, _workflow, cut as cut
from test_codex_projects_film import _assemble, _export, _get, _problems, _tool


pytestmark = [pytest.mark.integration, pytest.mark.media]


def _edited(cut, key, direct=False):
    client, url, ids = cut
    workflow, etag = _workflow(client, url)
    binding = next(b for b in workflow["bindings"] if b["source"]["source_node_id"] == ids[key])
    manifest = _manifest(workflow, ids)
    clip = manifest["video_entries"][0]
    clip["preserve_native_audio"] = False
    manifest["video_entries"][1]["enabled"] = True
    music = manifest["bgm"]
    music.update(trim_end_seconds=2.6, fade_out_seconds=0.3)
    entry = music if key == "music" else clip
    if direct:
        source = next(n for n in workflow["nodes"] if n["node_id"] == ids[key])
        entry.update(binding_id=None, asset_id=source["output_asset_id"])
    changed = client.patch(
        f"{url}/nodes/{ids['film']}",
        headers={"If-Match": etag},
        json={"structured_content": {"manifest": manifest}},
    )
    assert changed.status_code == 200, changed.text
    return binding, entry


def _disconnect(cut, binding):
    client, url, ids = cut
    response = client.delete(
        f"{url}/bindings/{binding['binding_id']}",
        headers={"If-Match": client.get(url).headers["etag"]},
    )
    assert response.status_code == 200, response.text
    return _manifest(response.json()["workflow"], ids)


def _reconnect(cut, binding, *, redraw=False):
    client, url, ids = cut
    payload = {
        k: v for k, v in binding.items() if k not in ("workflow_id", "created_at", "updated_at")
    }
    if redraw:
        payload = {k: payload[k] for k in ("source", "target_node_id", "input_role")}
    restored = client.post(
        url + ("/bindings" if redraw else "/bindings/restore"),
        json=payload,
        headers={"If-Match": client.get(url).headers["etag"], "Idempotency-Key": uuid4().hex},
    )
    assert restored.status_code == 201, restored.text
    return restored.json()["binding"], _manifest(_workflow(client, url)[0], ids)


@pytest.mark.parametrize("key", ["music", "clip-1"])
@pytest.mark.parametrize("redraw", [False, True])
def test_reassembly_keeps_a_disconnected_input_off_the_cut_until_reconnected(
    project, cut, key, redraw
):
    client, runtime, wf, settings = project
    _, url, ids = cut
    binding, edited = _edited(cut, key)
    for repeat in range(2):
        _disconnect(cut, binding)
        _assemble(client, wf)
        detached = _manifest(_workflow(client, url)[0], ids)
        if key == "music":
            assert detached["bgm"] is None
            assert "music_missing" in _problems(_get(client, wf))
            if repeat and not redraw:
                path = _export(client, runtime, wf, ids["film"])
                samples = _tool(
                    settings.ffmpeg_path,
                    "-v",
                    "error",
                    "-i",
                    path,
                    "-map",
                    "0:a:0",
                    "-f",
                    "s16le",
                    "-",
                )
                assert samples and not any(samples)
                assert _get(client, wf)["state"] != "final"
        else:
            assert len(detached["video_entries"]) == 1
            assert "clip_not_on_timeline" in _problems(_get(client, wf))
        binding, manifest = _reconnect(cut, binding, redraw=redraw)
        actual = manifest["bgm"] if key == "music" else manifest["video_entries"][0]
        assert actual == {**edited, "binding_id": binding["binding_id"]}
        assert not _assemble(client, wf)["changed"]


@pytest.mark.parametrize("key", ["music", "clip-1"])
def test_disconnect_removes_a_direct_reference_to_the_same_input(project, cut, key):
    client, _, wf, _ = project
    binding, edited = _edited(cut, key, direct=True)
    removed = _disconnect(cut, binding)
    assert removed["bgm"] is None if key == "music" else len(removed["video_entries"]) == 1
    _assemble(client, wf)
    restored, manifest = _reconnect(cut, binding)
    actual = manifest["bgm"] if key == "music" else manifest["video_entries"][0]
    assert actual == {**edited, "asset_id": None, "binding_id": restored["binding_id"]}


@pytest.mark.parametrize("key", ["music", "clip-1"])
def test_undo_recovers_the_edit_when_an_older_assembly_had_added_the_asset(cut, key):
    client, url, ids = cut
    binding, edited = _edited(cut, key)
    manifest = _disconnect(cut, binding)
    workflow, etag = _workflow(client, url)
    source = next(n for n in workflow["nodes"] if n["node_id"] == ids[key])
    direct = {"asset_id": source["output_asset_id"]}
    if key == "music":
        manifest["bgm"] = direct
    else:
        manifest["video_entries"].insert(
            0, {**direct, "trim_end_seconds": 1, "timeline_start_seconds": 0}
        )
    response = client.patch(
        f"{url}/nodes/{ids['film']}",
        headers={"If-Match": etag},
        json={"structured_content": {"manifest": manifest}},
    )
    assert response.status_code == 200, response.text
    restored, result = _reconnect(cut, binding)
    assert len(result["video_entries"]) == 2
    assert (result["bgm"] if key == "music" else result["video_entries"][0]) == edited
    removed = _disconnect(cut, restored)
    assert removed["bgm"] is None if key == "music" else len(removed["video_entries"]) == 1


@pytest.mark.parametrize("key", ["music", "clip-1"])
def test_reassembly_without_the_connection_after_node_undo(project, cut, key):
    client, _, wf, _ = project
    _, url, ids = cut
    binding, edited = _edited(cut, key)
    _disconnect(cut, binding)
    response = client.delete(
        f"{url}/nodes/{ids[key]}", headers={"If-Match": client.get(url).headers["etag"]}
    )
    assert response.status_code == 200, response.text
    restored = client.post(
        f"{url}/nodes/{ids[key]}/restore",
        json={},
        headers={"If-Match": response.headers["etag"], "Idempotency-Key": uuid4().hex},
    )
    assert restored.status_code == 200, restored.text
    _assemble(client, wf)
    _, result = _reconnect(cut, binding)
    assert (result["bgm"] if key == "music" else result["video_entries"][0]) == edited


def test_reconnecting_does_not_duplicate_a_binding_with_an_asset_alias(cut):
    client, url, ids = cut
    binding, _ = _edited(cut, "clip-1")
    workflow, etag = _workflow(client, url)
    source = next(n for n in workflow["nodes"] if n["node_id"] == ids["clip-1"])
    manifest = _manifest(workflow, ids)
    manifest["video_entries"].append({"asset_id": source["output_asset_id"], "enabled": False})
    saved = client.patch(
        f"{url}/nodes/{ids['film']}",
        json={"structured_content": {"manifest": manifest}},
        headers={"If-Match": etag},
    )
    assert saved.status_code == 200, saved.text
    manifest = _manifest(_workflow(client, url)[0], ids)
    assert len(_disconnect(cut, binding)["video_entries"]) == 1
    _, restored = _reconnect(cut, binding)
    assert restored["video_entries"] == manifest["video_entries"]
