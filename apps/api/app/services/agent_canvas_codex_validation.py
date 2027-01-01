"""Check the submitted bytes against the frozen assignment before accepting them."""

from __future__ import annotations

from collections.abc import Iterator
from fractions import Fraction
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryFile

from pydantic import Field, ValidationError

from app.core.config import Settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_codex import (
    CODEX_MAX_FILE_BYTES,
    CODEX_MAX_TEXT_CHARACTERS,
    CodexMediaFactsV1,
    CodexOutputSpecV1,
    CodexTaskErrorV1,
    CodexTaskExecutionV1,
    CodexTaskSubmissionV1,
    CodexTaskV1,
)
from app.schemas.agent_canvas_requirements import DurationSecondsValueV1
from app.schemas.agent_runtime import AgentCanvasScriptOutput
from app.services.agent_canvas_assets import _valid_generated_media


class _CodexScriptOutput(AgentCanvasScriptOutput):
    # The conversation has a different length budget from the provider Script Writer.
    content: str = Field(min_length=1, max_length=CODEX_MAX_TEXT_CHARACTERS)
    total_duration_seconds: DurationSecondsValueV1 | None = None


_DEMUXER = {
    "image/png": "png_pipe",
    "image/jpeg": "jpeg_pipe",
    "video/mp4": "mov",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
}
_METHODS = {
    "text": ("model_text", "user_file"),
    "image": ("native_tool", "user_file"),
    "video": ("native_tool", "user_file", "local_composition"),
    "audio": ("native_tool", "user_file", "local_composition"),
}
_LOCAL_EDITOR = re.compile(
    r"(?:local|python|py|script|using|with|本地|使用|通过|脚本|用)*"
    r"(?:ffmpeg|moviepy|remotion|opencv|cv2|imagemagick|magick|manim|pillow|localcomposition)"
)
_Problems = list[dict[str, object]]


def _problem(code: str, expected: object, actual: object) -> dict[str, object]:
    return {"code": code, "expected": expected, "actual": actual}


def _invalid(problems: _Problems) -> V2PersistenceError:
    return V2PersistenceError(
        "codex_result_invalid",
        "The submitted result does not meet the task requirements.",
        stage="codex_submission",
        details={"problems": problems},
    )


def _local_editor(name: str | None) -> bool:
    # "ffmpeg.exe" and "FFmpeg (zoompan)" edit. A generator may name an editor after itself.
    return bool(_LOCAL_EDITOR.match(re.sub(r"[\W_]+", "", (name or "").casefold())))


def validate_execution(
    task: CodexTaskV1, submission: CodexTaskSubmissionV1, claim_tool: str | None
) -> CodexTaskExecutionV1:
    execution = submission.execution
    allowed = ("user_file",) if task.claim and task.claim.own_file else _METHODS[task.kind]
    if execution.method == "native_tool" and (
        _local_editor(execution.tool) or _local_editor(claim_tool)
    ):
        execution = execution.model_copy(update={"method": "local_composition"})
    if execution.method not in allowed:
        raise _invalid([_problem("method_not_allowed", list(allowed), execution.method)])
    if submission.contains_version_ids and task.kind in {"text", "image"}:
        raise _invalid(
            [
                _problem(
                    "contained_version_unknown",
                    "file with audio",
                    list(submission.contains_version_ids),
                )
            ]
        )
    if (
        task.kind == "audio"
        and execution.method == "local_composition"
        and not submission.contains_version_ids
    ):
        raise _invalid([_problem("contained_version_unknown", "at least one sound version", [])])
    return execution


def text_mismatch(text: object, structured: object) -> bool:
    return text is not None and isinstance(structured, dict) and text != structured.get("content")


def _text(
    task: CodexTaskV1, submission: CodexTaskSubmissionV1, data: bytes | None
) -> dict[str, object]:
    problems: _Problems = []
    if data is not None or submission.file_sha256 is not None:
        problems.append(_problem("unexpected_file", "text", "file"))
    structured = submission.structured_content or {}
    if text_mismatch(submission.text, structured):
        problems.append(_problem("text_mismatch", "identical editable text", "different content"))
        raise _invalid(problems)
    content = structured.get("content")
    if not isinstance(content, str) or not content.strip():
        problems.append(_problem("text_empty", "non-blank content", "missing or blank"))
    elif len(content) > CODEX_MAX_TEXT_CHARACTERS:
        problems.append(_problem("text_too_long", CODEX_MAX_TEXT_CHARACTERS, len(content)))
    if task.node_type == "script":
        try:
            _CodexScriptOutput.model_validate(structured, strict=True)
        except ValidationError:
            problems.append(
                _problem("script_invalid", "editable script document", "invalid fields")
            )
    if problems:
        raise _invalid(problems)
    return dict(structured)


def _write_handoff(path: Path, data: bytes) -> None:
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def validate_result(
    settings: Settings,
    task: CodexTaskV1,
    submission: CodexTaskSubmissionV1,
    data: bytes | None,
    path: Path,
) -> tuple[CodexMediaFactsV1 | None, tuple[CodexTaskErrorV1, ...]]:
    """Probe the same file the acceptance transaction will rename."""
    if task.kind == "text":
        _write_handoff(path, json.dumps(_text(task, submission, data)).encode())
        return None, ()
    assert task.brief is not None
    spec = task.brief.output
    if task.kind == "video" and submission.contains_version_ids:
        spec = spec.model_copy(update={"needs_audio": True})
    problems: _Problems = []
    if submission.text is not None or submission.structured_content is not None:
        problems.append(_problem("unexpected_text", task.kind, "text"))
    limit = CODEX_MAX_FILE_BYTES[task.kind]
    if spec.maximum_bytes:
        limit = min(limit, spec.maximum_bytes)
    if not data:
        problems.append(_problem("file_missing", "non-empty file", 0))
        raise _invalid(problems)
    if len(data) > limit:
        problems.append(_problem("file_too_large", limit, len(data)))
        raise _invalid(problems)
    checksum = sha256(data).hexdigest()
    if submission.file_sha256 is not None and submission.file_sha256 != checksum:
        problems.append(_problem("file_sha256_mismatch", submission.file_sha256, checksum))
    mime = next((key for key in _DEMUXER if _valid_generated_media(data, key)), None)
    allowed = spec.mime_types or tuple(key for key in _DEMUXER if key.startswith(task.kind + "/"))
    if not mime or mime not in allowed or not mime.startswith(task.kind + "/"):
        problems.append(_problem("media_type_mismatch", list(allowed), mime or "unknown"))
        raise _invalid(problems)
    if (mime == "image/jpeg" and b"\xff\xd9" not in data) or (
        mime == "image/png" and b"IEND\xaeB`\x82" not in data
    ):
        problems.append(_problem("media_decode_failed", "complete image", "truncated"))
        raise _invalid(problems)
    _write_handoff(path, data)
    try:
        facts = _measure(settings, path, mime, checksum, spec, problems)
    except (ValueError, ZeroDivisionError, OSError, subprocess.SubprocessError) as error:
        problems.append(_problem("media_decode_failed", "fully decodable media", "decode failed"))
        raise _invalid(problems) from error
    notices = _check_dimensions(spec, facts, problems)
    if facts.duration_seconds is not None:
        minimum = spec.minimum_duration_seconds
        maximum = spec.maximum_duration_seconds
        if task.kind == "video" and task.brief.shot:
            minimum = task.brief.shot.seconds - 0.05
            maximum = None
        if minimum is not None and facts.duration_seconds < minimum - 1e-9:
            problems.append(_problem("duration_too_short", minimum, facts.duration_seconds))
        if maximum is not None and facts.duration_seconds > maximum + 1e-9:
            problems.append(_problem("duration_too_long", maximum, facts.duration_seconds))
    if problems:
        raise _invalid(problems)
    return facts, notices


def _measure(
    settings: Settings,
    path: Path,
    mime: str,
    checksum: str,
    spec: CodexOutputSpecV1,
    problems: _Problems,
) -> CodexMediaFactsV1:
    # No user filename, playlist probing or network protocols during validation.
    source = ["-protocol_whitelist", "file", "-f", _DEMUXER[mime], "-i", str(path)]
    probe = subprocess.run(
        [
            settings.ffprobe_path,
            "-v",
            "error",
            *source,
            "-of",
            "json",
            "-show_entries",
            "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration,sample_rate:"
            "stream_disposition=attached_pic:format=duration",
        ],
        check=True,
        capture_output=True,
        timeout=30,
    )
    info = json.loads(probe.stdout)
    streams = info.get("streams", [])
    video = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
        ),
        {},
    )
    audio = next((s for s in streams if s.get("codec_type") == "audio"), {})
    kind = spec.media_type
    duration = None
    if kind != "image":
        stream = video if kind == "video" else audio
        duration = float(stream.get("duration") or info.get("format", {}).get("duration") or 0)
    if kind != "audio" and not video:
        problems.append(_problem("video_stream_missing", "video stream", "absent"))
    if (kind == "audio" or spec.needs_audio) and not audio:
        problems.append(_problem("audio_stream_missing", "audio stream", "absent"))
    # A broken frame does not prevent us from reporting stream, length and
    # aspect-ratio problems measured independently by the probe.
    if video and kind != "audio":
        try:
            _check_frames(settings, source, kind, problems, duration=duration)
        except subprocess.CalledProcessError:
            problems.append(_problem("media_decode_failed", "complete frames", "decode failed"))
    samples = 0
    if audio and kind != "image":
        try:
            samples = _check_audio(settings, source, kind == "audio" or spec.needs_audio, problems)
        except subprocess.CalledProcessError:
            problems.append(_problem("media_decode_failed", "complete audio", "decode failed"))
    if duration is not None:
        if kind == "audio" and samples:
            sample_rate = int(audio.get("sample_rate") or 0)
            # An MP3 header may still describe the entire original after truncation.
            # Allow encoder padding at each end, then measure the decoded samples.
            if mime == "audio/mpeg" and duration * sample_rate - samples > 2304:
                problems.append(_problem("media_decode_failed", "complete audio", "truncated"))
            duration = samples / sample_rate
        if duration <= 0:
            problems.append(_problem("duration_missing", "positive duration", duration))
    rate = None
    if kind == "video" and video:
        rate = float(Fraction(video.get("avg_frame_rate") or video.get("r_frame_rate") or "0"))
    return CodexMediaFactsV1(
        mime_type=mime,
        sha256=checksum,
        size_bytes=path.stat().st_size,
        width=video.get("width"),
        height=video.get("height"),
        duration_seconds=duration,
        frame_rate=rate,
        has_audio=bool(audio) if kind != "image" else None,
    )


def _decode(
    settings: Settings, source: list[str], filters: list[str]
) -> Iterator[tuple[bytes, float]]:
    # Keep statistics on disk so decoding a long clip never buffers raw frames in RAM.
    with TemporaryFile(dir=settings.media_data_dir) as stats:
        subprocess.run(
            [
                settings.ffmpeg_path,
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-err_detect",
                "crccheck+explode",
                *source,
                *filters,
                "-f",
                "null",
                "-",
            ],
            check=True,
            stdout=stats,
            stderr=subprocess.DEVNULL,
            timeout=180,
        )
        stats.seek(0)
        for line in stats:
            if line.startswith(b"lavfi."):
                key, value = line.split(b"=", 1)
                yield key.rsplit(b".", 1)[-1], float(value)


def _check_frames(
    settings: Settings,
    source: list[str],
    kind: str,
    problems: _Problems,
    *,
    duration: float | None = None,
) -> None:
    if kind == "video":
        # Look at ten moments a second. Average areas of 16 pixels or more, because grain and
        # compression change single pixels of a still. Three equal parts follow each other:
        # the moments, how they differ from the first one, and how they differ from the last.
        step = duration / min(600, max(25, 10 * duration)) if duration else 0.1
        differ = "split[{0}0][{0}1];[{0}1]trim=end_frame=1[{0}2];[{0}0][{0}2]blend=all_mode=difference[{0}]"
        graph = (
            f"select='isnan(prev_selected_t)+gte(t-prev_selected_t,{step})',"
            "scale='min(80,ceil(iw/16))':'min(80,ceil(ih/16))':flags=area,format=yuv444p,"
            f"split=3[all][x][y];[x]{differ.format('first')};[y]reverse,{differ.format('last')};"
            "[all][first][last]concat=n=3"
        )
    else:
        # Black on transparent has detail only in the mask. Ignore hidden RGB values.
        graph = (
            "format=gbrap,premultiply=inplace=1,split[pixels][mask];"
            "[mask]alphaextract,format=yuv444p[a];[pixels]format=yuv444p[b];[a][b]concat"
        )
    filters = ["-map", "0:V:0", "-vf", f"{graph},signalstats,metadata=print:file=-"]
    rounding = kind == "video"  # Averaging turns one colour into two neighbouring levels.
    frame = {}
    peaks = []
    varied = False
    for key, value in _decode(settings, source, filters):
        frame[key] = value
        if key == b"VMAX":
            varied |= any(
                frame[plane + b"MIN"] + rounding < frame[plane + b"MAX"]
                for plane in (b"Y", b"U", b"V")
            )
            # An area holds only a quarter as many colour samples, so noise in them counts half.
            peaks.append(max(frame[b"YMAX"], frame[b"UMAX"] / 2, value / 2))
    if not peaks:
        problems.append(_problem("media_decode_failed", "decoded frames", 0))
    elif not varied:
        problems.append(_problem("flat_color", "visible detail", "solid colour"))
    # A title that appears and stays differs from the first picture and from the last one for a
    # while. A flash, or one odd picture at either end, does not. Real clips reach 100 and more,
    # faint steam 11, stills at usual quality 8.
    third = len(peaks) // 3
    ends = (peaks[third : 2 * third], peaks[2 * third :])
    if kind == "video" and any(sum(peak >= 10 for peak in part) < 3 for part in ends):
        problems.append(_problem("video_frozen", "motion", "still frame"))


def _check_audio(settings: Settings, source: list[str], required: bool, problems: _Problems) -> int:
    filters = [
        "-map",
        "0:a:0",
        "-af",
        "astats=metadata=1:measure_perchannel=none:"
        "measure_overall=Peak_level+Number_of_samples+Min_level+Max_level,ametadata=print:file=-",
    ]
    stats = dict(_decode(settings, source, filters))
    samples = int(stats.get(b"Number_of_samples", 0))
    if not samples:
        problems.append(_problem("media_decode_failed", "audio samples", 0))
    elif required and (
        not stats.get(b"Peak_level", -100) > -70
        or stats.get(b"Min_level") == stats.get(b"Max_level")
    ):
        problems.append(_problem("audio_silent", "audible sound", "silence"))
    return samples


def _check_dimensions(
    spec: CodexOutputSpecV1, facts: CodexMediaFactsV1, problems: _Problems
) -> tuple[CodexTaskErrorV1, ...]:
    width, height = facts.width, facts.height
    if not width or not height or spec.media_type == "audio":
        return ()
    if spec.aspect_ratio:
        x, y = map(int, spec.aspect_ratio.split(":"))
        if not x or not y or abs(width * y - height * x) > spec.aspect_ratio_tolerance * height * x:
            problems.append(
                _problem("aspect_ratio_mismatch", spec.aspect_ratio, f"{width}x{height}")
            )
    if spec.preferred_width not in (None, width) or spec.preferred_height not in (None, height):
        return (
            CodexTaskErrorV1(
                code=f"{spec.media_type}_size_differs",
                message=f"Returned {width}x{height}, different from the preferred size.",
                details={"width": width, "height": height},
            ),
        )
    return ()
