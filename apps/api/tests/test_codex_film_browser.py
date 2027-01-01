"""The browser saves a separate timeline and uploads its own file."""

from copy import deepcopy
import json
from uuid import uuid4

import pytest

from test_agent_canvas_editing_publication import _cut
from test_codex_acceptance import clip, item, make, ok
from test_codex_projects_shared import _create
from test_codex_projects_tasks import _claim, _export, _get, _ids, _plan, _run, _submit
from test_codex_tasks_helpers import Canvas, canvas as canvas


pytestmark = [pytest.mark.integration, pytest.mark.media]


def _upload(canvas, editor, video):
    return ok(
        canvas.client.post(
            canvas.url + "/assets/upload",
            headers={"Idempotency-Key": uuid4().hex},
            data={
                "metadata": json.dumps(
                    {
                        "media_type": "video",
                        "title": "Browser cut",
                        "metadata": {"editor": "cutia", "editing_node_id": editor},
                    }
                )
            },
            files={"file": ("render.mp4", video.read_bytes(), "video/mp4")},
        )
    )["asset"]["asset_id"]


def _save(canvas, editor, state):
    ok(
        canvas.client.patch(
            f"{canvas.url}/nodes/{editor}",
            headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
            json={"parameters": {"cutia_editor_v1": state}},
        )
    )
    return _get(canvas, f"/film?editing_node_id={editor}")


def _saved(canvas, editor, source, render_id):
    node = _get(canvas, f"/nodes/{source}")
    manifest = _get(canvas, f"/nodes/{editor}")["structured_content"]["manifest"]
    take = {"assetId": node["output_asset_id"], "versionId": node["output_asset_version_id"]}
    clip = {"referenceId": manifest["video_entries"][0]["binding_id"], **take}
    element = {
        "id": "clip",
        "type": "video",
        "mediaId": "a",
        "startTime": 0,
        "duration": 1,
        "muted": True,
    }
    project = {
        "metadata": {"id": f"{canvas.workflow_id}:{editor}"},
        "currentSceneId": "main",
        "scenes": [{"id": "main", "tracks": [{"id": "t", "elements": [element]}]}],
        "settings": {"fps": 30, "canvasSize": {"width": 320, "height": 180}},
    }
    snapshot = {
        "schemaVersion": 1,
        "media": [{"id": "a", "url": "/video", "type": "video", **take}],
        "project": project,
        "manifest": {"revision": manifest["manifest_revision"], "clips": [clip]},
    }
    return {"snapshot": snapshot, "export": {"assetId": render_id, "snapshotKey": _key(snapshot)}}


def _key(snapshot):
    return json.dumps(
        {
            **{k: v for k, v in snapshot["project"].items() if k != "metadata"},
            "media": [
                {k: v for k, v in row.items() if k in {"id", "assetId", "versionId"}}
                for row in snapshot["media"]
            ],
        }
    )


def _blocked(check):
    assert check["state"] in ("incomplete", "preview")
    assert any(
        p["code"] == "timeline_edited_by_hand" and p["severity"] == "blocking"
        for p in check["problems"]
    )
    return check["hand_cut"]


def test_saved_hand_cut_tracks_the_browser_render_and_the_exact_manifest(canvas, tmp_path):
    source, editor = _cut(canvas, make(tmp_path / "source.mp4", seconds=1))
    upload = _upload(canvas, editor, make(tmp_path / "render.mp4", seconds=1, variant=2))
    state = _saved(canvas, editor, source, upload)
    current = {"export_asset_id": upload, "export_is_current": True}
    assert _blocked(_save(canvas, editor, state)) == current
    state["automatic"] = False
    assert _blocked(_save(canvas, editor, state)) == current
    assert _blocked(_export(canvas, editor, "preview")) == current
    copied = deepcopy(state)
    copied["snapshot"]["project"]["metadata"]["id"] = f"{canvas.workflow_id}:old_editor"
    assert _blocked(_save(canvas, editor, copied)) == current
    legacy = deepcopy(state)
    del legacy["snapshot"]["manifest"]
    assert _blocked(_save(canvas, editor, legacy)) == {**current, "export_is_current": False}
    broken = deepcopy(state)
    broken["snapshot"]["manifest"]["timing"] = [None]
    assert not _blocked(_save(canvas, editor, {**broken, "automatic": True}))["export_is_current"]

    for case in ("edit", "revision", "version", "missing", "waiting", "extra"):
        stale = deepcopy(state)
        saved = stale["snapshot"]["manifest"]
        if case == "edit":
            stale["snapshot"]["project"]["scenes"][0]["tracks"][0]["elements"][0]["muted"] = False
        elif case == "revision":
            saved["revision"] += 1
        elif case == "version":
            saved["clips"][0]["versionId"] = "other"
        elif case == "missing":
            saved["clips"].clear()
        elif case == "waiting":
            saved["clips"][0]["waiting"] = True
        else:
            saved["clips"] *= 2
        assert _blocked(_save(canvas, editor, stale)) == {**current, "export_is_current": False}

    automatic = _save(canvas, editor, {**state, "automatic": True})
    assert automatic["hand_cut"] is None and automatic["state"] == "final"
    _save(canvas, editor, state)
    _run(canvas, source)
    _submit(canvas, _claim(canvas, source), make(tmp_path / "redo.mp4", seconds=1, variant=1))
    assert not _blocked(_get(canvas, "/film"))["export_is_current"]
    canvas.runtime.assets.resolve_asset_path(upload).unlink()
    assert not _blocked(_get(canvas, "/film"))["export_is_current"]


def test_copied_and_damaged_cuts_do_not_disappear_or_break_the_film_check(canvas, tmp_path):
    source, editor = _cut(canvas, make(tmp_path / "source.mp4", seconds=1))
    state = _saved(canvas, editor, source, "asset_gone")
    copy = _create(canvas, "editing", "Copy")
    for value in (
        state,
        {"snapshot": []},
        {"automatic": True, "snapshot": {}},
        {"automatic": "true"},
        None,
        1,
        [],
        {"export": {"assetId": ["x"]}},
    ):
        assert not _blocked(_save(canvas, copy, value))["export_is_current"]
    state["export"]["snapshotKey"] = '{"media":[],"scenes":[{"id":0,"tracks":null}]}'
    assert not _blocked(_save(canvas, editor, state))["export_is_current"]
    state["export"]["snapshotKey"] = "[" * 1200
    assert not _blocked(_save(canvas, editor, state))["export_is_current"]


@pytest.mark.parametrize(
    "video_seconds,copy_early,preview",
    [(0, False, True), (0.4, False, True), (1, False, False), (0, True, True), (1, True, True)],
)
def test_browser_stills_and_overlays_through_a_library_copy(
    canvas, tmp_path, video_seconds, copy_early, preview
):
    source, editor = _cut(canvas, make(tmp_path / "source.mp4", seconds=1))
    upload = _upload(canvas, editor, make(tmp_path / "render.mp4", seconds=1, variant=1))
    state = _saved(canvas, editor, source, upload)
    snap = state["snapshot"]
    snap["media"].append({"id": "b", "assetId": "art", "type": "image", "url": "/image"})
    tracks = snap["project"]["scenes"][0]["tracks"]
    if video_seconds:
        tracks[0]["elements"][0]["duration"] = video_seconds
    else:
        tracks.clear()
    tracks.append(
        {
            "id": "overlay",
            "elements": [
                {"id": "pic", "mediaId": "b", "type": "image", "startTime": 0, "duration": 1},
                {"id": "caption", "type": "text", "startTime": 0, "duration": 1},
            ],
        }
    )
    state["export"]["snapshotKey"] = _key(snap)
    automatic = {
        **_saved(canvas, editor, source, upload),
        "export": state["export"],
        "automatic": True,
    }
    other = Canvas(canvas.client, canvas.settings)
    try:
        if copy_early:
            revision = _get(canvas, f"/nodes/{editor}")["revision"]
            _save(canvas, editor, {"snapshot": state["snapshot"]})
            response = canvas.client.patch(
                f"{canvas.url}/nodes/{editor}",
                headers={"If-Match-Node": str(revision)},
                json={"parameters": {"cutia_editor_v1": state}},
            )
            assert response.status_code == 412
        else:
            _save(canvas, editor, automatic)
        node = _create(other, "video", "Copy", source_asset_id=upload)
        if copy_early:
            _save(canvas, editor, state)
        film = item("film", "film", "clip1")
        target = _ids(_plan(other, dict(clip(1, 1), use_node_id=node), film))["film"]
        check = ok(other.client.post(other.url + "/film/assemble", json={}))["film"]
        assert (check["shots"][0]["clip_method"] == "local_composition") is preview
        _export(other, target, "preview" if preview else "final")
    finally:
        other.runtime.database.dispose()
