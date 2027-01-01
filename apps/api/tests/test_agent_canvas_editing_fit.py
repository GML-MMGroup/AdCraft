"""Generated timeline changes and reversals against the same saved cut."""

from copy import deepcopy
from random import Random
from uuid import uuid4

import pytest

from app.schemas.agent_canvas_editing import EditingManifestV2, EditingVideoEntryV2
from app.services.agent_canvas_editing_timeline import fit_manifest
from codex_projects_helpers import project as project
from test_agent_canvas_editing_deletion import _manifest, _workflow
from test_codex_projects_film import _assemble, _clip, _plan, _publish, _tone


def test_a_valid_cut_uses_timeline_positions_even_when_the_list_is_reversed():
    first, last = ("binding", "first"), ("binding", "last")
    manifest = EditingManifestV2(
        video_entries=(
            EditingVideoEntryV2(binding_id="last", timeline_start_seconds=2),
            EditingVideoEntryV2(binding_id="first", timeline_start_seconds=0),
        ),
        timeline_duration_seconds=3,
    )
    for returning in ((), (first,), (last,), (first, last)):
        assert fit_manifest(manifest, {first: 1, last: 1}, returning=returning) is manifest


def test_return_to_an_occupied_middle_slot_delays_only_the_next_clips():
    manifest = EditingManifestV2(
        video_entries=tuple(
            EditingVideoEntryV2(binding_id=key, timeline_start_seconds=start)
            for key, start in (("a", 0), ("b", 1), ("c", 1), ("d", 4))
        ),
        timeline_duration_seconds=5,
    )
    durations = {entry.source_key: 1 for entry in manifest.video_entries}
    durations["binding", "a"] = 1.5
    fitted = fit_manifest(manifest, durations, returning=[("binding", "b")])
    assert [e.timeline_start_seconds for e in fitted.video_entries] == [0, 1.5, 2.5, 4]
    assert fitted.timeline_duration_seconds == 5
    assert fit_manifest(fitted, durations) is fitted


def _cut(*starts, extent=None, **first):
    return EditingManifestV2(
        video_entries=tuple(
            EditingVideoEntryV2(
                binding_id=key, timeline_start_seconds=start, **(first if key == "a" else {})
            )
            for key, start in zip("abc", starts)
        ),
        timeline_duration_seconds=extent,
    )


@pytest.mark.parametrize("length", [0.5, 1, 2])
def test_an_implicit_sequence_follows_a_new_take_of_any_length(length):
    # Provider projects store only an order until a person edits the cut.
    manifest = _cut(None, None)
    a, b = (entry.source_key for entry in manifest.video_entries)
    assert fit_manifest(manifest, {a: length, b: 1}, previous_durations={a: 1}) is manifest


@pytest.mark.parametrize(
    "starts, extent, old, new, end",
    [
        ((0, 1), 2, 1, 0.5, None),  # A shorter take leaves its open end for the next one.
        ((0, 1), 2, 0.5, 2, 1),  # The slot counts, not the shorter take in between.
        ((0, 3), 4, 1, 2, None),  # The new take fits before the next clip.
        ((0, 3), 4, 1, 5, 3),
        ((0,), 1, 1, 2, 1),  # The last clip stops at the end of the cut.
    ],
)
def test_a_new_take_is_cut_only_where_its_slot_ends(starts, extent, old, new, end):
    manifest = _cut(*starts, extent=extent)
    lengths = {entry.source_key: 1 for entry in manifest.video_entries}
    key = manifest.video_entries[0].source_key
    fitted = fit_manifest(manifest, {**lengths, key: new}, previous_durations={key: old})
    first, *rest = fitted.video_entries
    assert (first.trim_start_seconds, first.trim_end_seconds) == (0, end)
    assert rest == list(manifest.video_entries[1:])
    assert fitted.timeline_duration_seconds == extent


def test_shortening_past_an_open_in_point_does_not_move_the_next_shots():
    cut = _cut(0, 1, 2, extent=3, trim_start_seconds=2)
    a, b, c = (entry.source_key for entry in cut.video_entries)
    fitted = fit_manifest(cut, {a: 2, b: 1, c: 1}, previous_durations={a: 3})
    first, *rest = fitted.video_entries
    assert (first.trim_start_seconds, first.trim_end_seconds) == (0, 1)
    assert rest == list(cut.video_entries[1:])
    assert fitted.timeline_duration_seconds == 3


def _assert_cut(manifest, lengths):
    extent = manifest["timeline_duration_seconds"]
    cursor = footage = spaces = 0.0
    for entry in sorted(manifest["video_entries"], key=lambda e: e["timeline_start_seconds"]):
        length = lengths[entry["binding_id"] or entry["asset_id"]]
        start = entry["timeline_start_seconds"]
        end = entry["trim_end_seconds"] or length
        assert 0 <= entry["trim_start_seconds"] < end <= length
        if entry["enabled"]:
            assert start >= cursor
            spaces += start - cursor
            footage += end - entry["trim_start_seconds"]
            cursor = start + end - entry["trim_start_seconds"]
    assert cursor <= extent
    assert footage + spaces + (extent - cursor) == pytest.approx(extent)
    bgm = manifest["bgm"]
    if bgm:
        length = lengths[bgm["binding_id"] or bgm["asset_id"]]
        assert 0 <= bgm["trim_start_seconds"] < (bgm["trim_end_seconds"] or length) <= length


@pytest.mark.integration
@pytest.mark.media
@pytest.mark.parametrize("count", range(2, 7))
def test_generated_cut_round_trip(project, tmp_path, count):
    client, runtime, wf, settings = project
    url = f"/api/v2/workflows/{wf}"
    rng = Random(5310 + count)
    ids = _plan(client, wf, [1] * count, music=count % 2 == 1)
    editor = f"{url}/nodes/{ids['film']}"
    target, removed = rng.sample(range(1, count + 1), 2)
    changed_id = ids[f"clip-{target}"]
    removed_id = ids[f"clip-{removed}"]
    short = _publish(runtime, wf, changed_id, _clip(settings, tmp_path, 0.5, fps=30))
    video = _clip(settings, tmp_path, 2)
    takes = {
        ids[f"clip-{i}"]: _publish(runtime, wf, ids[f"clip-{i}"], video)
        for i in range(1, count + 1)
    }
    if "music" in ids:
        takes[ids["music"]] = _publish(runtime, wf, ids["music"], _tone(settings, tmp_path, 4))
    _assemble(client, wf)
    workflow, etag = _workflow(client, url)
    links = {b["source"]["source_node_id"]: b for b in workflow["bindings"]}
    lengths = {}
    for key, take in takes.items():
        lengths[links[key]["binding_id"]] = lengths[take.asset_id] = take.duration_seconds

    def read():
        nonlocal etag
        current, etag = _workflow(client, url)
        manifest = _manifest(current, ids)
        response = client.get(editor)
        assert response.status_code == 200, response.text
        assert response.json()["structured_content"]["manifest"] == manifest
        _assert_cut(manifest, lengths)
        return manifest

    def patch(manifest):
        response = client.patch(
            editor, headers={"If-Match": etag}, json={"structured_content": {"manifest": manifest}}
        )
        assert response.status_code == 200, response.text
        return read()

    def restore_version(take):
        path = f"{url}/nodes/{changed_id}/versions"
        versions = client.get(path).json()["versions"]
        latest = next(v for v in versions if v["is_current"])
        response = client.post(
            f"{path}/{take.version_id}/restore",
            json={"expected_current_version_id": latest["version_id"]},
        )
        assert response.status_code == 200, response.text
        lengths[links[changed_id]["binding_id"]] = lengths[takes[changed_id].asset_id] = (
            take.duration_seconds
        )
        read()

    manifest = _manifest(workflow, ids)
    cursor = 0
    for entry in manifest["video_entries"]:
        start = rng.choice([0, 0.25, 0.75, 1])
        end = rng.choice([None, 1.5, 1.75])
        cursor += rng.choice([0, 0.25, 0.5])
        entry.update(
            trim_start_seconds=start,
            trim_end_seconds=end,
            timeline_start_seconds=cursor,
            preserve_native_audio=rng.choice([True, False]),
            volume=rng.random(),
        )
        cursor += (end or 2) - start
    manifest["timeline_duration_seconds"] = cursor
    if manifest["bgm"]:
        manifest["bgm"].update(
            volume=rng.random(),
            trim_start_seconds=0.5,
            trim_end_seconds=rng.choice([None, 2]),
            fade_in_seconds=0.25,
        )
    original = patch(manifest)
    binding = links[removed_id]
    resource = f"nodes/{removed_id}" if count % 2 else f"bindings/{binding['binding_id']}"
    response = client.delete(f"{url}/{resource}", headers={"If-Match": etag})
    assert response.status_code == 200, response.text
    detached = read()
    assert len(detached["video_entries"]) == count - 1
    changes = ["assemble", "replace", "edit"]
    rng.shuffle(changes)
    history = []
    for action in changes:
        before = read()
        history.append((action, before))
        if action == "assemble":
            _assemble(client, wf, allow_incomplete=True)
            read()
        elif action == "replace":
            restore_version(short)
        else:
            edited = deepcopy(before)
            rng.choice(edited["video_entries"]).update(volume=rng.random())
            patch(edited)

    for action, before in reversed(history):
        if action == "replace":
            restore_version(takes[changed_id])
        # Restoring a file keeps the current cut. Undo the trim edit separately.
        patch(before)
    if count % 2:
        path, payload = f"{resource}/restore", {}
    else:
        path = "bindings/restore"
        payload = {
            k: v for k, v in binding.items() if k not in ("workflow_id", "created_at", "updated_at")
        }
    response = client.post(
        f"{url}/{path}", json=payload, headers={"If-Match": etag, "Idempotency-Key": uuid4().hex}
    )
    assert response.status_code in (200, 201), response.text
    final = read()
    assert final == {**original, "manifest_revision": final["manifest_revision"]}
