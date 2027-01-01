"""Audibility of the selected timeline intervals and the delivered mix."""

import pytest

from test_codex_acceptance import clip, item, make, ok, tool
from test_codex_projects_film import _export, _problems
from test_codex_projects_tasks import _claim, _get, _ids, _plan, _run, _submit
from test_codex_tasks_helpers import canvas as canvas


pytestmark = [pytest.mark.integration, pytest.mark.media]


def _assemble(canvas, video, track=None, kind="music", seconds=1):
    items = [clip(1, seconds, audio=track is None)]
    files = {"clip1": video}
    if track:
        items.append(item("track", kind, seconds=1))
        files["track"] = track
    ids = _ids(_plan(canvas, *items, item("film", "film", *files)))
    _run(canvas, *(ids[key] for key in files))
    for key, path in files.items():
        _submit(canvas, _claim(canvas, ids[key]), path)
    ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    return ids["film"]


def _edit(canvas, editor, *, native=False, **changes):
    path = f"/nodes/{editor}"
    manifest = _get(canvas, path)["structured_content"]["manifest"]
    entry = manifest["video_entries"][0] if native else manifest["bgm"]
    entry.update(changes)
    ok(
        canvas.client.patch(
            canvas.url + path,
            json={"structured_content": {"manifest": manifest}},
            headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        )
    )
    return _get(canvas, "/film")


def _silent_export(canvas, editor):
    path = _export(canvas.client, canvas.runtime, canvas.workflow_id, editor)
    samples = tool("ffmpeg", "-i", path, "-map", "0:a:0", "-f", "s16le", "-")
    assert samples and not any(samples)
    film = _get(canvas, "/film")
    assert film["export"]["is_current"]
    assert film["state"] == "preview" and film["sound"]["silent"]
    assert "sound_missing" in _problems(film)
    return film


@pytest.mark.parametrize("kind", ["music", "voice"])
def test_track_audibility_ends_with_the_cut(canvas, tmp_path, kind):
    video = make(tmp_path / "video.mp4", seconds=1)
    track = tmp_path / "late.wav"
    tool("ffmpeg", "-f", "lavfi", "-i", "sine=d=0.8,adelay=1200:all=1", track)
    editor = _assemble(canvas, video, track, kind)
    before = _get(canvas, "/film")
    film = _silent_export(canvas, editor)
    assert before["state"] == "incomplete"
    for result in (before, film):
        assert result["sound"]["music_ready"] and not result["sound"]["music_on_timeline"]
        assert f"{kind}_missing" in _problems(result)

    assert _edit(canvas, editor, trim_start_seconds=0.4)["sound"]["music_on_timeline"]
    assert _edit(canvas, editor, trim_end_seconds=1.1)["sound"]["silent"]
    assert _edit(canvas, editor, trim_end_seconds=None, volume=0.0001)["sound"]["silent"]


def test_native_sound_is_measured_at_the_rendered_volume(canvas, tmp_path):
    video = make(tmp_path / "video.mp4", seconds=2, audio=True)
    editor = _assemble(canvas, video)
    film = _edit(canvas, editor, native=True, trim_start_seconds=1, trim_end_seconds=None)
    assert film["sound"]["shots_with_sound"] == [1]
    quiet = _edit(canvas, editor, native=True, volume=0.0001)
    assert quiet["sound"]["shots_with_sound"] == []
    assert quiet["sound"]["silent"] and quiet["state"] == "incomplete"
    assert "sound_missing" in _problems(quiet)


@pytest.mark.parametrize("inherit_fps", [False, True])
def test_audible_native_sound_does_not_hide_music_after_the_last_frame(
    canvas, tmp_path, inherit_fps
):
    video = make(tmp_path / "video.mp4", seconds=1.1, audio=True)
    track = tmp_path / "late.wav"
    tool("ffmpeg", "-f", "lavfi", "-i", "sine=d=1,adelay=1001:all=1", track)
    editor = _assemble(canvas, video, track, seconds=1.01)
    if inherit_fps:
        manifest = _get(canvas, f"/nodes/{editor}")["structured_content"]["manifest"]
        manifest["output"]["fps"] = None
        ok(
            canvas.client.patch(
                f"{canvas.url}/nodes/{editor}",
                headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
                json={"structured_content": {"manifest": manifest}},
            )
        )
    _export(canvas.client, canvas.runtime, canvas.workflow_id, editor)
    film = _get(canvas, "/film")
    assert film["export"]["seconds"] == pytest.approx(1, abs=0.001)
    assert film["sound"]["shots_with_sound"] == [1]
    assert not film["sound"]["music_on_timeline"]
    assert film["state"] == "preview" and "music_missing" in _problems(film)


def test_cancelling_waveforms_leave_a_silent_export(canvas, tmp_path):
    # Lossless, opposite-phase inputs are individually audible and cancel in the mix.
    tone = "sine=d=1:r=48000,pan=stereo|c0=c0|c1=c0"
    video, track = tmp_path / "positive.mp4", tmp_path / "negative.wav"
    tool(
        "ffmpeg",
        "-i",
        make(tmp_path / "video.mp4", seconds=1),
        "-f",
        "lavfi",
        "-i",
        tone,
        "-c:v",
        "copy",
        "-c:a",
        "alac",
        video,
    )
    tool("ffmpeg", "-f", "lavfi", "-i", f"{tone},volume=-1", track)
    editor = _assemble(canvas, video, track)
    cut = _edit(canvas, editor, volume=1)
    assert cut["sound"]["shots_with_sound"] == [1] and cut["sound"]["music_on_timeline"]
    assert cut["state"] == "ready_to_export"
    _silent_export(canvas, editor)
    assert not _edit(canvas, editor, volume=0.5)["sound"]["silent"]
