"""Changes to media and connections must leave a readable, usable edit."""

import json
from uuid import uuid4

import pytest
from sqlalchemy import update

from app.persistence.models import AgentCanvasNodeRow
from codex_projects_helpers import apply_plan, project as project
from test_agent_canvas_editing_deletion import _manifest, _workflow
from test_codex_acceptance import clip, item, make, ok
from test_codex_projects_film import _assemble, _clip, _get, _plan, _problems, _publish, _tone
from test_codex_projects_tasks import _claim, _ids, _plan as plan, _run, _submit
from test_codex_tasks_helpers import canvas as canvas

pytestmark = [pytest.mark.integration, pytest.mark.media]


def _headers(client, url):
    return {"If-Match": client.get(url).headers["etag"], "Idempotency-Key": uuid4().hex}


def _patch(client, url, film, manifest):
    return client.patch(
        f"{url}/nodes/{film}",
        headers=_headers(client, url),
        json={"structured_content": {"manifest": manifest}},
    )


def _stored(runtime, wf, editor):
    return runtime.workflows.get_node(wf, editor).structured_content["manifest"]


@pytest.mark.parametrize("length, first, last", [(0.5, 0, 1), (1, 0.2, 1.2), (2.5, 1, None)])
def test_codex_replacement_fits_before_reading_and_assembly(canvas, tmp_path, length, first, last):
    client, url, wf = canvas.client, canvas.url, canvas.workflow_id
    ids = _ids(
        plan(
            canvas,
            *(clip(i, 1) for i in range(1, 4)),
            item("film", "film", "clip1", "clip2", "clip3"),
        )
    )
    _run(canvas, *(ids[f"clip{i}"] for i in range(1, 4)))
    for i in range(1, 4):
        _submit(
            canvas,
            _claim(canvas, ids[f"clip{i}"]),
            make(tmp_path / f"clip{i}.mp4", number=i, seconds=2),
        )
    _assemble(client, wf)
    editor = ids["film"]
    original = _stored(canvas.runtime, wf, editor)
    original["video_entries"][0].update(trim_start_seconds=first, trim_end_seconds=last)
    ok(_patch(client, url, editor, original))
    if length < 1:
        plan(canvas, clip(1, length), replace_finished=True)
    _run(canvas, ids["clip1"])
    _submit(
        canvas, _claim(canvas, ids["clip1"]), make(tmp_path / "redo.mp4", seconds=length, variant=2)
    )
    current = _stored(canvas.runtime, wf, editor)
    workflow, _ = _workflow(client, url)
    assert _manifest(workflow, ids) == current
    assert ok(client.get(f"{url}/nodes/{editor}"))["structured_content"]["manifest"] == current
    shot, *rest = current["video_entries"]
    assert rest == original["video_entries"][1:]
    assert shot["trim_end_seconds"] == min(length, 2)
    assert shot["trim_start_seconds"] == min(first, max(0, length - 1))
    if length < 1:
        assert "timeline_gap" in _problems(_get(client, wf))
        assert _assemble(client, wf)["changed"]
        assert "timeline_gap" not in _problems(_get(client, wf))


@pytest.fixture
def cut(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1, 1, 1])
    video = _clip(settings, tmp_path, 2)
    for i in range(1, 4):
        _publish(runtime, wf, ids[f"clip-{i}"], video)
    _assemble(client, wf)
    return client, runtime, wf, ids, f"/api/v2/workflows/{wf}"


@pytest.mark.parametrize("number", [1, 3])
def test_undo_after_reassembly_makes_room_for_the_returning_clip(cut, number):
    client, runtime, wf, ids, url = cut
    before = _stored(runtime, wf, ids["film"])
    path = f"{url}/nodes/{ids[f'clip-{number}']}"
    ok(client.delete(path, headers=_headers(client, url)))
    _assemble(client, wf)
    restored = ok(client.post(path + "/restore", headers=_headers(client, url), json={}))
    after = _stored(runtime, wf, ids["film"])
    assert _manifest(restored["workflow"], ids) == after
    assert after["video_entries"] == before["video_entries"]
    assert after["timeline_duration_seconds"] == 3
    assert "timeline_gap" not in _problems(_get(client, wf))


def test_redraw_on_a_fixed_cut_and_add_new_footage(cut, project, tmp_path):
    client, runtime, wf, ids, url = cut
    editor = ids["film"]
    before = _stored(runtime, wf, editor)
    edge = before["video_entries"][0]["binding_id"]
    ok(client.delete(f"{url}/bindings/{edge}", headers=_headers(client, url)))

    def connect(node):
        return ok(
            client.post(
                url + "/bindings",
                headers=_headers(client, url),
                json={
                    "target_node_id": editor,
                    "input_role": "video_reference",
                    "source": {"kind": "node_output", "source_node_id": node},
                },
            )
        )["binding"]["binding_id"]

    new = connect(ids["clip-1"])
    assert new != edge
    before["video_entries"][0]["binding_id"] = new
    assert _stored(runtime, wf, editor)["video_entries"] == before["video_entries"]
    extra = apply_plan(client, wf, [clip(4, 2)])["clip4"]
    _publish(runtime, wf, extra, _clip(project[3], tmp_path, 2))
    connect(extra)
    current = _stored(runtime, wf, editor)
    assert current["timeline_duration_seconds"] == 5
    assert current["video_entries"][-1]["timeline_start_seconds"] == 3


def test_connect_uploaded_footage_to_a_fixed_cut(cut, project, tmp_path):
    client, runtime, wf, ids, url = cut
    video = _clip(project[3], tmp_path, 1.5, fps=30)
    asset = ok(
        client.post(
            url + "/assets/upload",
            headers=_headers(client, url),
            files={"file": ("shot.mp4", video.read_bytes(), "video/mp4")},
            data={"metadata": json.dumps({"title": "Shot", "media_type": "video"})},
        )
    )["asset"]
    source = ok(
        client.post(
            url + "/nodes",
            headers=_headers(client, url),
            json={
                "node_type": "video",
                "creative_role": "general_video",
                "title": "Other shot",
                "position": {"x": 0, "y": 0},
                "source_asset_id": asset["asset_id"],
            },
        )
    )["node"]
    ok(
        client.post(
            url + "/bindings",
            headers=_headers(client, url),
            json={
                "target_node_id": ids["film"],
                "input_role": "video_reference",
                "source": {"kind": "node_output", "source_node_id": source["node_id"]},
            },
        )
    )
    current = _stored(runtime, wf, ids["film"])
    assert current["timeline_duration_seconds"] == 4.5
    assert current["video_entries"][-1]["timeline_start_seconds"] == 3


def test_only_undo_returns_a_clip_to_its_place_in_an_unarranged_sequence(project):
    client, runtime, wf, _ = project
    url = f"/api/v2/workflows/{wf}"

    def add(path, body):
        return ok(client.post(url + path, headers=_headers(client, url), json=body))

    def node(kind, role, title):
        body = {"node_type": kind, "creative_role": role, "title": title}
        return add("/nodes", {**body, "position": {"x": 0, "y": 0}})["node"]["node_id"]

    editor = node("editing", "editing", "Edit")
    clips = [node("video", "general_video", title) for title in "ABC"]

    def connect(clip):
        source = {"kind": "node_output", "source_node_id": clip}
        body = {"source": source, "target_node_id": editor, "input_role": "video_reference"}
        return add("/bindings", body)["binding"]

    def order():
        nodes = {
            b["binding_id"]: b["source"]["source_node_id"]
            for b in client.get(url).json()["bindings"]
        }
        entries = _stored(runtime, wf, editor)["video_entries"]
        return "".join("ABC"[clips.index(nodes[e["binding_id"]])] for e in entries)

    def remove(*edges):
        for edge in edges:
            path = f"{url}/bindings/{edge['binding_id']}"
            ok(client.delete(path, headers=_headers(client, url)))

    def undo(edge):
        skipped = ("workflow_id", "created_at", "updated_at")
        add("/bindings/restore", {k: v for k, v in edge.items() if k not in skipped})

    a, b, _ = map(connect, clips)
    remove(a)
    undo(a)
    assert order() == "ABC"
    remove(a, b)
    a = connect(clips[0])
    assert order() == "CA"
    undo(b)
    assert order() == "BCA"
    remove(a)
    undo(a)
    assert order() == "BCA"


def test_replanning_an_editors_inputs_keeps_the_cut_for_reconnection(cut):
    client, runtime, wf, ids, url = cut
    before = _stored(runtime, wf, ids["film"])
    before["video_entries"][0].update(volume=0.6, trim_start_seconds=0.5, trim_end_seconds=1.5)
    ok(_patch(client, url, ids["film"], before))
    for _ in range(2):
        apply_plan(client, wf, [item("film", "film", "clip-2", "clip-3")])
        _assemble(client, wf)
        assert len(_stored(runtime, wf, ids["film"])["video_entries"]) == 2
        apply_plan(client, wf, [item("film", "film", "clip-1", "clip-2", "clip-3")])
        _assemble(client, wf)
        first = _stored(runtime, wf, ids["film"])["video_entries"][0]
        assert first == {**before["video_entries"][0], "binding_id": first["binding_id"]}


def test_read_fits_old_data_without_writing_and_patch_stays_strict(cut):
    client, runtime, wf, ids, url = cut
    editor = ids["film"]
    node = runtime.workflows.get_node(wf, editor)
    raw = node.structured_content
    manifest = raw["manifest"]
    manifest["video_entries"][1].update(trim_end_seconds=3, timeline_start_seconds=0)
    with runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == editor)
            .values(structured_content_json=json.dumps(raw))
        )
    shown = _manifest(_workflow(client, url)[0], ids)
    assert shown != manifest and _stored(runtime, wf, editor) == manifest
    assert shown == ok(client.get(f"{url}/nodes/{editor}"))["structured_content"]["manifest"]
    assert "clip_length_wrong" in _problems(_get(client, wf))
    shown["video_entries"][1]["timeline_start_seconds"] = 0
    error = _patch(client, url, editor, shown)
    assert error.status_code == 422 and error.json()["detail"]["code"] == "editing_timeline_overlap"
    assert _assemble(client, wf)["changed"]
    assert _stored(runtime, wf, editor)["video_entries"][1]["trim_end_seconds"] == 1


@pytest.mark.parametrize("last_start, extent", [(8, None), (1, 3)])
def test_assembly_persists_a_fitted_legacy_cut(cut, last_start, extent):
    client, runtime, wf, ids, url = cut
    editor = ids["film"]
    node = runtime.workflows.get_node(wf, editor)
    raw = node.structured_content
    manifest = raw["manifest"]
    manifest["video_entries"][-1]["timeline_start_seconds"] = last_start
    manifest["timeline_duration_seconds"] = extent
    with runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == editor)
            .values(structured_content_json=json.dumps(raw))
        )
    shown = _manifest(_workflow(client, url)[0], ids)
    assert shown["timeline_duration_seconds"] == max(3, last_start + 1)
    assert _stored(runtime, wf, editor) == manifest
    assert _assemble(client, wf)["changed"]
    assert _stored(runtime, wf, editor)["video_entries"][-1]["timeline_start_seconds"] == 2
    assert not _assemble(client, wf)["changed"]


def test_disconnect_before_first_assembly_does_not_play_the_track(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1], music=True)
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1))
    _publish(runtime, wf, ids["music"], _tone(settings, tmp_path))
    url = f"/api/v2/workflows/{wf}"
    workflow, _ = _workflow(client, url)
    edge = next(b for b in workflow["bindings"] if b["input_role"] == "audio_reference")
    ok(client.delete(f"{url}/bindings/{edge['binding_id']}", headers=_headers(client, url)))
    _assemble(client, wf)
    assert _stored(runtime, wf, ids["film"])["bgm"] is None


def test_a_longer_take_keeps_the_next_slot_free_for_undo(cut, project, tmp_path):
    client, runtime, wf, ids, url = cut
    editor = ids["film"]
    original = _stored(runtime, wf, editor)
    original["video_entries"][0].update(trim_start_seconds=1, trim_end_seconds=None)
    ok(_patch(client, url, editor, original))
    _publish(runtime, wf, ids["clip-1"], _clip(project[3], tmp_path, 3))
    fitted = _stored(runtime, wf, editor)
    assert fitted["video_entries"][0]["trim_end_seconds"] == 2
    for shot in ("clip-2", "clip-1"):
        path = f"{url}/nodes/{ids[shot]}"
        ok(client.delete(path, headers=_headers(client, url)))
        ok(client.post(path + "/restore", headers=_headers(client, url), json={}))
        restored = _manifest(_workflow(client, url)[0], ids)
        assert restored["video_entries"] == fitted["video_entries"]
        assert restored["timeline_duration_seconds"] == 3


def test_a_short_take_only_borrows_the_trim_until_the_author_edits_that_entry(project, tmp_path):
    client, runtime, wf, settings = project
    url = f"/api/v2/workflows/{wf}"
    ids = _plan(client, wf, [1, 1])
    editor, last = ids["film"], ids["clip-2"]
    short = _publish(runtime, wf, last, _clip(settings, tmp_path, 0.5, fps=30))
    long = _clip(settings, tmp_path, 2)
    _publish(runtime, wf, ids["clip-1"], long)
    original = _publish(runtime, wf, last, long)
    _assemble(client, wf)
    cut = _stored(runtime, wf, editor)
    for entry in cut["video_entries"]:
        entry.update(trim_start_seconds=0.5, trim_end_seconds=1.5, volume=0.51)
    ok(_patch(client, url, editor, cut))

    def restore(take):
        path = f"{url}/nodes/{last}/versions"
        versions = ok(client.get(path))["versions"]
        current = next(v["version_id"] for v in versions if v["is_current"])
        ok(
            client.post(
                f"{path}/{take.version_id}/restore", json={"expected_current_version_id": current}
            )
        )
        return _manifest(_workflow(client, url)[0], ids)

    fitted = restore(short)
    first, second = fitted["video_entries"]
    assert (second["trim_start_seconds"], second["trim_end_seconds"]) == (0, 0.5)
    first["volume"] = 0.7
    ok(_patch(client, url, editor, fitted))
    restored = restore(original)
    assert restored["video_entries"] == [first, cut["video_entries"][1]]
    assert "timeline_gap" not in _problems(_get(client, wf))

    edited = restore(short)
    edited["video_entries"][1]["volume"] = 0.8
    ok(_patch(client, url, editor, edited))
    assert restore(original)["video_entries"] == edited["video_entries"]


def test_reconnecting_shortened_footage_after_an_edit(cut, project, tmp_path):
    client, runtime, wf, ids, url = cut
    editor = ids["film"]
    original = _stored(runtime, wf, editor)
    binding = original["video_entries"][1]["binding_id"]
    ok(client.delete(f"{url}/bindings/{binding}", headers=_headers(client, url)))
    edited = _stored(runtime, wf, editor)
    edited["video_entries"][0].update(trim_end_seconds=1.5)
    ok(_patch(client, url, editor, edited))
    _publish(runtime, wf, ids["clip-2"], _clip(project[3], tmp_path, 0.5, fps=30))
    ok(
        client.post(
            url + "/bindings",
            headers=_headers(client, url),
            json={
                "target_node_id": editor,
                "input_role": "video_reference",
                "source": {"kind": "node_output", "source_node_id": ids["clip-2"]},
            },
        )
    )
    after = _stored(runtime, wf, editor)
    assert _manifest(_workflow(client, url)[0], ids) == after
    first, second, third = after["video_entries"]
    assert first == edited["video_entries"][0]
    assert second["trim_end_seconds"] == 0.5 and second["timeline_start_seconds"] == 1.5
    assert third == original["video_entries"][2]
    assert "clip_too_short" in _problems(_get(client, wf))
