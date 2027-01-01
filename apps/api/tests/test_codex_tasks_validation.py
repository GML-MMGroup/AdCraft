"""Real decoder and submission checks against a running, provider-free application."""

from dataclasses import replace
from hashlib import sha256
import shutil
import subprocess

import pytest

from app.core.config import get_settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_codex import CODEX_MAX_FILE_BYTES, CODEX_MAX_TEXT_CHARACTERS
from app.services.agent_canvas_codex_task_brief import codex_capability
from app.services.agent_canvas_execution_parameters import AgentCanvasExecutionParameterResolver
from codex_projects_helpers import apply_plan
from test_codex_acceptance import clip, item
from test_codex_tasks_helpers import canvas as canvas


@pytest.fixture
def media(tmp_path, canvas):
    def make(extension, source, *, seconds=1, audio=None, encoding=()):
        path = tmp_path / f"result.{extension}"
        command = [canvas.settings.ffmpeg_path, "-nostdin", "-y", "-v", "error"]
        if source:
            command.extend(["-f", "lavfi", "-i", source])
        if audio:
            command.extend(["-f", "lavfi", "-i", audio])
        if extension in {"png", "jpg"}:
            command.extend(["-frames:v", "1"])
        else:
            command.extend(["-t", str(seconds)])
        if extension == "mp4":
            command.extend(["-movflags", "+faststart"])
            if source:
                command.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p", *encoding])
        subprocess.run([*command, str(path)], check=True, timeout=15)
        return path.read_bytes()

    return make


def _open(canvas, kind, **options):
    canvas.run(canvas.add(kind, **options))
    return canvas.claim(canvas.tasks()[0])


def _refused(canvas, claim, data, *codes, **fields):
    task = claim["task"]
    before = canvas.runtime.workflows.get_node(canvas.workflow_id, task["node_id"])
    response = canvas.submit(claim, data, **fields)
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "codex_result_invalid"
    problems = detail["details"]["problems"]
    assert problems and all({"code", "expected", "actual"} <= item.keys() for item in problems)
    assert set(codes) <= {item["code"] for item in problems}, problems
    current = canvas.client.get(canvas.path(task)).json()
    assert current["status"] == "claimed" and current["result"] is None
    assert current["error"]["code"] == "codex_result_invalid"
    assert current["error"]["details"]["problems"] == problems
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, task["node_id"]) == before
    assert not canvas.runtime.assets.list_project_assets(canvas.workflow_id)


def _accepted(canvas, claim, data, **fields):
    response = canvas.submit(claim, data, **fields)
    assert response.status_code == 200, response.text
    task = response.json()["task"]
    assert task["status"] == "succeeded" and task["error"] is None, task
    result = task["result"]
    if data is not None:
        assert result["media"]["sha256"] == sha256(data).hexdigest()
        assert result["media"]["size_bytes"] == len(data)
    return result


def test_picture_is_checked_by_content_and_retains_refusals_until_progress(canvas, media):
    claim = _open(canvas, "image", parameters={"aspect_ratio": "16:9", "resolution": "2k"})
    _refused(canvas, claim, None, "file_missing")
    _refused(canvas, claim, b"", "file_missing")
    _refused(canvas, claim, b"asset.png", "media_type_mismatch")
    _refused(canvas, claim, media("wav", "sine"), "media_type_mismatch")
    jpeg = media("jpg", "testsrc2=s=160x90")
    _refused(canvas, claim, jpeg[:-2], "media_decode_failed")
    png = media("png", "testsrc2=s=160x90")
    broken = png[:100] + bytes(30) + png[130:]
    _refused(canvas, claim, broken, "media_decode_failed")
    _refused(
        canvas,
        claim,
        media("png", "color=c=red:s=96x96"),
        "flat_color",
        "aspect_ratio_mismatch",
        "file_sha256_mismatch",
        file_sha256="0" * 64,
    )
    response = canvas.client.post(
        f"{canvas.path(claim['task'])}/progress",
        json={"claim_id": claim["claim_id"], "stage": "checking"},
    )
    assert response.status_code == 200 and response.json()["error"] is None
    result = _accepted(canvas, claim, jpeg, file_sha256=sha256(jpeg).hexdigest())
    assert result["media"]["mime_type"] == "image/jpeg"
    assert result["media"]["width"] == 160 and result["media"]["height"] == 90
    assert "image_size_differs" in {notice["code"] for notice in result["notices"]}


def test_transparency_can_define_a_black_shape_but_cannot_hide_a_blank_picture(canvas, media):
    claim = _open(canvas, "image", parameters={"aspect_ratio": "1:1"})
    box = "color=black@0:s=64x64,format=rgba,drawbox=x=12:y=12:w=32:h=32:t=fill:replace=1:c="
    _refused(canvas, claim, media("png", box + "white@0"), "flat_color")
    _accepted(canvas, claim, media("png", box + "black"))


def test_picture_tolerance_and_configured_tools_outside_path(canvas, media, monkeypatch):
    claim = _open(canvas, "image", parameters={"aspect_ratio": "1:1"})
    outside = media("png", "testsrc=s=104x100")
    inside = media("png", "testsrc=s=103x100")
    explicit = replace(
        canvas.settings, ffmpeg_path=shutil.which("ffmpeg"), ffprobe_path=shutil.which("ffprobe")
    )
    canvas.client.app.dependency_overrides[get_settings] = lambda: explicit
    monkeypatch.setenv("PATH", "")
    _refused(canvas, claim, outside, "aspect_ratio_mismatch")
    result = _accepted(canvas, claim, inside)
    assert result["media"]["mime_type"] == "image/png"
    assert result["notices"] == []  # No size was asked for.


@pytest.mark.parametrize("kind", ["image", "video", "audio"])
def test_file_size_limit_does_not_end_the_claim(canvas, kind, monkeypatch):
    claim = _open(canvas, kind)
    monkeypatch.setitem(CODEX_MAX_FILE_BYTES, kind, 100)
    _refused(canvas, claim, bytes(101), "file_too_large")
    assert canvas.claim(claim["task"])["claim_id"] == claim["claim_id"]


def test_video_decodes_to_the_end_and_requires_moving_visible_content(canvas, media):
    claim = _open(
        canvas,
        "video",
        parameters={"duration_seconds": 1, "generate_audio": True, "aspect_ratio": "16:9"},
        shot=(1, 1),
    )
    assert claim["task"]["brief"]["output"]["needs_audio"]
    _refused(canvas, claim, media("mp4", None, audio="sine"), "video_stream_missing")
    _refused(canvas, claim, media("mp4", "smptebars=s=160x90", audio="sine"), "video_frozen")
    _refused(
        canvas,
        claim,
        media("mp4", "color=blue:s=120x120", seconds=0.5),
        "flat_color",
        "video_frozen",
        "aspect_ratio_mismatch",
        "duration_too_short",
        "audio_stream_missing",
    )
    source = "testsrc2=s=160x90:r=20"
    _refused(canvas, claim, media("mp4", source, audio="anullsrc"), "audio_silent")
    video = media("mp4", source, audio="sine", seconds=1.5)
    _refused(canvas, claim, video[:-600], "media_decode_failed")
    result = _accepted(canvas, claim, video)
    assert result["media"]["duration_seconds"] == pytest.approx(1.5)
    assert result["media"]["has_audio"] and result["media"]["frame_rate"] == 20


def test_a_flash_or_compression_does_not_animate_a_still(canvas, media):
    claim = _open(canvas, "video", parameters={"duration_seconds": 4, "aspect_ratio": "16:9"})
    still = "smptebars=s=640x360:r=25"
    for frame in (0, 54):
        flash = f"{still},drawbox=w=iw:h=ih:t=fill:c=white:enable='eq(n,{frame})'"
        _refused(canvas, claim, media("mp4", flash, seconds=4), "video_frozen")
    for encoding in (("-b:v", "100k"), ("-crf", "40")):
        compressed = media("mp4", still, seconds=4, encoding=("-g", "25", *encoding))
        _refused(canvas, claim, compressed, "video_frozen")


_BARS = "smptebars=s=640x360:r=25"


@pytest.mark.parametrize(
    "source",
    (
        # A title fades in and stays.
        f"{_BARS}[a];color=white:s=300x40:r=25,format=rgba,fade=t=in:st=1:d=0.3:alpha=1[b];"
        "[a][b]overlay=170:280",
        # A light runs over the picture once in a fifth of a second.
        f"{_BARS}[a];color=white@0.25:s=60x360:r=25,format=rgba[b];[a][b]overlay=-60+3500*(t-1)",
        # Nothing moves until the last fifth of a second.
        f"{_BARS}[a];color=white:s=40x40:r=25[b];[a][b]overlay=100+400*max(0\\,t-3.8):200",
        # The picture comes into focus.
        f"{_BARS}[a];{_BARS},gblur=sigma=8[b];[b][a]xfade=transition=fade:duration=0.4:offset=1",
        # The first and the last picture are the same.
        "color=gray:s=640x360:r=25[a];color=white:s=40x40:r=25[b];"
        "[a][b]overlay=300+80*sin(2*PI*t/3.96):150",
    ),
)
def test_a_short_movement_counts(canvas, media, source):
    claim = _open(canvas, "video", parameters={"duration_seconds": 4, "aspect_ratio": "16:9"})
    _accepted(canvas, claim, media("mp4", source, seconds=4))


def test_motion_in_a_small_part_of_a_large_frame_counts(canvas, media):
    claim = _open(canvas, "video", parameters={"aspect_ratio": "16:9"}, shot=(1, 0.5))
    square = "color=gray:s=1280x720[a];color=white:s=16x16[b];[a][b]overlay=100+15*t:200"
    _accepted(canvas, claim, media("mp4", square, seconds=0.5))


def test_grain_does_not_make_a_still_move_but_faint_steam_does(canvas, media):
    claim = _open(canvas, "video", parameters={"duration_seconds": 2, "aspect_ratio": "16:9"})
    still = "smptebars=s=640x360:r=25"
    for level in (12, 28):
        grain = media("mp4", f"{still},noise=alls={level}:allf=t", seconds=2)
        _refused(canvas, claim, grain, "video_frozen")
    # Two neighbouring frames of this clip are almost the same.
    steam = f"{still}[a];color=white@0.12:s=60x60:r=25,format=rgba[b];[a][b]overlay=300:150-15*t"
    _accepted(canvas, claim, media("mp4", steam, seconds=2))


@pytest.mark.parametrize(
    ("purpose", "seconds"),
    [("clip", 1.5), ("clip", 0.5), ("music", 28.5), ("voice", 28.5)],
)
def test_fractional_plan_survives_freezing_first_claim_and_publication(
    canvas, media, purpose, seconds
):
    planned = clip(1, seconds) if purpose == "clip" else item(purpose, purpose, seconds=seconds)
    (node_id,) = apply_plan(
        canvas.client, canvas.workflow_id, [planned], target_seconds=seconds
    ).values()
    node = canvas.runtime.workflows.get_node(canvas.workflow_id, node_id)
    resolver = AgentCanvasExecutionParameterResolver()
    if purpose == "clip":
        provider = codex_capability(node).model_copy(update={"provider": "configured"})
        with pytest.raises(V2PersistenceError, match="positive integer"):
            resolver.resolve_direct_video(
                node,
                binding_snapshots=(),
                capability=provider,
                model_defaults=provider.default_parameters,
            )
    elif purpose == "music":
        with pytest.raises(V2PersistenceError, match="positive integer"):
            resolver.freeze_node(node)

    execution = canvas.run(node_id)["execution_id"]
    (member,) = canvas.runtime.runtime_repository.list_members(execution)
    assert member.state == "running", member.error
    assert member.effective_parameters.effective["duration_seconds"] == seconds
    (task,) = canvas.tasks()
    apply_plan(canvas.client, canvas.workflow_id, [dict(planned, prompt="Revised request")])
    canvas.executor("provider")
    claim = canvas.claim(task)
    brief = claim["task"]["brief"]
    assert brief["request"] == "Revised request"
    assert brief["parameters"]["duration_seconds"] == brief["output"]["duration_seconds"] == seconds
    assert brief["output"]["minimum_duration_seconds"] == pytest.approx(seconds - 0.05)
    extension, pattern = ("mp4", "testsrc2=s=160x90:r=20") if purpose == "clip" else ("wav", "sine")
    result = _accepted(canvas, claim, media(extension, pattern, seconds=seconds))
    assert result["media"]["duration_seconds"] == pytest.approx(seconds)


def test_video_uses_the_planned_length_with_fifty_milliseconds_tolerance(canvas, media):
    claim = _open(canvas, "video", parameters={"duration_seconds": 4}, shot=(3, 2.35))
    assert claim["task"]["brief"]["shot"]["number"] == 3
    source = "testsrc2=s=160x90:r=20"
    _refused(canvas, claim, media("mp4", source, seconds=2.25), "duration_too_short")
    result = _accepted(canvas, claim, media("mp4", source, seconds=2.3))
    assert result["media"]["duration_seconds"] == pytest.approx(2.3)
    assert result["media"]["has_audio"] is False


@pytest.mark.parametrize(("extension", "mime"), [("wav", "audio/wav"), ("mp3", "audio/mpeg")])
def test_sound_requires_decodable_audible_samples_within_limits(canvas, media, extension, mime):
    claim = _open(
        canvas,
        "audio",
        parameters={"duration_seconds": 1, "maximum_duration_seconds": 1.5},
    )
    _refused(canvas, claim, media(extension, "anullsrc"), "audio_silent")
    _refused(canvas, claim, media(extension, "sine", seconds=0.5), "duration_too_short")
    _refused(canvas, claim, media(extension, "sine", seconds=2), "duration_too_long")
    audio = media(extension, "sine")
    _refused(canvas, claim, audio[: len(audio) // 2], "media_decode_failed")
    result = _accepted(canvas, claim, audio)
    assert result["media"]["mime_type"] == mime
    assert result["media"]["duration_seconds"] == pytest.approx(1)


def test_text_limits_cannot_be_bypassed_with_structured_content(canvas):
    claim = _open(canvas, "text")
    _refused(canvas, claim, None, "text_empty", text="   \n ")
    _refused(canvas, claim, b"result", "unexpected_file", text="words")
    maximum = "x" * CODEX_MAX_TEXT_CHARACTERS
    _refused(canvas, claim, None, text=maximum + "x")
    _refused(canvas, claim, None, "text_too_long", structured_content={"content": maximum + "x"})
    _accepted(canvas, claim, None, text=maximum)


def test_script_requires_an_editable_document(canvas):
    claim = _open(canvas, "script")
    _refused(canvas, claim, None, "script_invalid", structured_content={"content": ["story"]})
    _refused(canvas, claim, None, "script_invalid", structured_content={"scenes": []})
    _refused(
        canvas,
        claim,
        None,
        "script_invalid",
        structured_content={"content": "story", "total_duration_seconds": -1},
    )
    document = {"content": "Hook\nClose", "total_duration_seconds": 6}
    result = _accepted(canvas, claim, None, structured_content=document)
    assert result["text_version_id"]
    node = canvas.runtime.workflows.get_node(canvas.workflow_id, claim["task"]["node_id"])
    assert node.structured_content == document


@pytest.mark.parametrize("kind", ["script", "text"])
def test_editable_text_completes_structured_fields_and_replays_as_one_document(canvas, kind):
    claim = _open(canvas, kind)
    text = "开场：一杯茶。\n结尾：窗外下起了雨。"
    fields = {"标题": "雨", "分镜": [{"镜头": 1, "描述": "一杯茶"}]}
    document = {"content": text, **fields}
    result = _accepted(canvas, claim, None, text=text, structured_content=fields)
    node = canvas.runtime.workflows.get_node(canvas.workflow_id, claim["task"]["node_id"])
    assert node.structured_content == document
    for body in ({"text": text, "structured_content": fields}, {"structured_content": document}):
        receipt = canvas.submit(claim, **body).json()
        assert receipt["replayed"] and receipt["task"]["result"] == result
    changed = canvas.submit(claim, text="改稿", structured_content=fields)
    assert changed.status_code == 409
    assert changed.json()["detail"]["code"] == "codex_task_already_finished"


def test_conflicting_script_content_does_not_report_blank_text(canvas):
    claim = _open(canvas, "script")
    for content in ("", "other text"):
        response = canvas.submit(claim, text="script", structured_content={"content": content})
        assert response.status_code == 422
        problems = response.json()["detail"]["details"]["problems"]
        assert [problem["code"] for problem in problems] == ["text_mismatch"]
    _accepted(canvas, claim, None, text="script", structured_content={"content": "script"})


def test_changed_editable_text_cannot_replay_an_older_structured_document(canvas):
    claim = _open(canvas, "script")
    document = {"content": "original", "title": "scene"}
    _accepted(canvas, claim, None, structured_content=document)
    response = canvas.submit(claim, text="changed", structured_content=document)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "codex_task_already_finished"
