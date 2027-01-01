"""A required sound has to survive its own render, even when the film is audible."""

import subprocess

import pytest

from test_codex_acceptance import clip, item, make, ok, tool
from test_codex_film_sound import _assemble, _edit
from test_codex_projects_film import _export, _problems
from test_codex_projects_tasks import _claim, _get, _ids, _plan, _run, _submit
from test_codex_tasks_helpers import AGENT, canvas as canvas


pytestmark = [pytest.mark.integration, pytest.mark.media]


def test_music_loops_from_the_beginning_only_until_the_out_point(canvas, tmp_path):
    track = tmp_path / "music.wav"
    tool("ffmpeg", "-f", "lavfi", "-i", "sine=d=0.45,apad=whole_dur=1.2", track)
    editor = _assemble(canvas, make(tmp_path / "video.mp4", seconds=1), track)
    _edit(canvas, editor, trim_start_seconds=0.8, volume=0.5)
    path = _export(canvas.client, canvas.runtime, canvas.workflow_id, editor)
    assert any(tool("ffmpeg", "-i", path, "-map", "0:a:0", "-f", "s16le", "-"))
    film = _get(canvas, "/film")
    assert film["state"] == "final" and film["sound"]["music_on_timeline"]
    cut = _edit(canvas, editor, trim_end_seconds=1.2)
    assert cut["sound"]["silent"] and "music_missing" in _problems(cut)


@pytest.mark.parametrize("kind", ["music", "voice"])
def test_fade_can_silence_a_track_while_the_clip_is_audible(canvas, tmp_path, kind):
    track = tmp_path / "short.wav"
    tool("ffmpeg", "-f", "lavfi", "-i", "sine=d=0.1,apad=whole_dur=1", track)
    editor = _assemble(canvas, make(tmp_path / "video.mp4", seconds=1, audio=True), track, kind)
    assert _edit(canvas, editor, volume=0.01)["sound"]["music_on_timeline"]
    _edit(canvas, editor, fade_in_seconds=30)
    _export(canvas.client, canvas.runtime, canvas.workflow_id, editor)
    film = _get(canvas, "/film")
    assert film["sound"]["shots_with_sound"] == [1] and not film["sound"]["silent"]
    assert film["state"] == "preview" and f"{kind}_missing" in _problems(film)
    assert not film["sound"]["music_on_timeline"]
    assert _edit(canvas, editor, fade_in_seconds=0)["sound"]["music_on_timeline"]


def test_required_native_sound_is_measured_after_the_transition(canvas, tmp_path):
    video = tmp_path / "late.mp4"
    tool(
        "ffmpeg",
        "-i",
        make(tmp_path / "silent.mp4", seconds=1),
        "-f",
        "lavfi",
        "-i",
        "sine=d=0.05,adelay=950:all=1",
        "-c:v",
        "copy",
        "-c:a",
        "alac",
        video,
    )
    editor = _assemble(canvas, video)
    assert _edit(canvas, editor, native=True, volume=0.01)["sound"]["shots_with_sound"] == [1]
    film = _edit(canvas, editor, native=True, transition="fade", transition_duration_seconds=1)
    assert film["state"] == "incomplete" and not film["sound"]["shots_with_sound"]
    assert any(p["code"] == "sound_missing" and p["shot_number"] == 1 for p in film["problems"])
    assert _edit(canvas, editor, native=True, volume=1)["sound"]["shots_with_sound"] == [1]
    assert _edit(canvas, editor, native=True, preserve_native_audio=False)["sound"]["silent"]


def _mix(canvas, tmp_path, *, padded=False, seconds=1, mixed=None):
    ids = _ids(
        _plan(
            canvas,
            clip(1, seconds),
            item("music", "music", seconds=1),
            item("voice", "voice", seconds=1),
            item("film", "film", "clip1", "music", "voice"),
        )
    )
    music, voice, mix = (tmp_path / f"{name}.wav" for name in ("music", "voice", "mix"))
    duration = 1 if padded else 2.5
    tool("ffmpeg", "-f", "lavfi", "-i", f"sine=f=220:d={duration}", music)
    tool("ffmpeg", "-f", "lavfi", "-i", "sine=f=660:d=1", voice)
    filters = (
        "amix=inputs=2,adelay=500:all=1,apad=whole_dur=2.5"
        if padded
        else mixed or "[1:a]adelay=1200:all=1[v];[0:a][v]amix=inputs=2"
    )
    tool("ffmpeg", "-i", music, "-i", voice, "-filter_complex", filters, mix)
    _run(canvas, ids["clip1"], ids["music"], ids["voice"])
    _submit(canvas, _claim(canvas, ids["clip1"]), make(tmp_path / "video.mp4", seconds=seconds))
    score = _submit(canvas, _claim(canvas, ids["music"]), music)
    line = _submit(canvas, _claim(canvas, ids["voice"]), voice)
    _run(canvas, ids["music"])
    _submit(
        canvas,
        _claim(canvas, ids["music"]),
        mix,
        contains_version_ids=[score["version_id"], line["version_id"]],
        execution={"agent": AGENT, "method": "local_composition", "tool": "FFmpeg"},
    )
    ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    return ids["film"]


def test_audible_music_does_not_prove_the_mixed_voice_reached_the_film(canvas, tmp_path):
    editor = _mix(canvas, tmp_path, padded=False)
    for start in (0, 1.5):
        _edit(canvas, editor, trim_start_seconds=start)
        _export(canvas.client, canvas.runtime, canvas.workflow_id, editor)
        film = _get(canvas, "/film")
        assert film["sound"]["music_on_timeline"] and film["state"] == "preview"
        (issue,) = [p for p in film["problems"] if p["code"] == "voice_missing"]
        assert issue["severity"] == "blocking"
        assert all(term in issue["message"] for term in ("1.5", "mix", "film"))


@pytest.mark.parametrize(
    ("setting", "fine", "too_quiet"), [("fade_in_seconds", 0.3, 30), ("volume", 0.5, 0.02)]
)
def test_both_sounds_of_a_mix_stay_audible(canvas, tmp_path, setting, fine, too_quiet):
    # A quiet voice comes before the music, which stays audible with every setting.
    editor = _mix(
        canvas,
        tmp_path,
        seconds=2,
        mixed="[1:a]volume=0.05[v];[0:a]atrim=0:1[m];[v][m]concat=n=2:v=0:a=1",
    )
    for value, state in ((fine, "final"), (too_quiet, "preview")):
        _edit(canvas, editor, **{setting: value})
        _export(canvas.client, canvas.runtime, canvas.workflow_id, editor)
        film = _get(canvas, "/film")
        assert film["sound"]["music_on_timeline"]
        assert film["state"] == state, (value, film["problems"])
        assert ("voice_missing" in _problems(film)) is (state == "preview")


def test_only_silent_padding_may_be_cut_from_a_mix(canvas, tmp_path, monkeypatch):
    editor = _mix(canvas, tmp_path, padded=True)
    run = subprocess.run
    measures = []

    def record(command, **kwargs):
        if any("astats" in str(arg) for arg in command):
            measures.append(command)
        return run(command, **kwargs)

    monkeypatch.setattr(subprocess, "run", record)
    cut = _edit(canvas, editor, trim_start_seconds=0.5)
    assert cut["state"] == "ready_to_export"
    assert cut == _get(canvas, "/film") and len(measures) == 1
    shorter = _edit(canvas, editor, trim_end_seconds=1.25)
    assert "voice_missing" in _problems(shorter) and len(measures) == 2
    assert _edit(canvas, editor, trim_end_seconds=None) == cut
    assert len(measures) == 2
