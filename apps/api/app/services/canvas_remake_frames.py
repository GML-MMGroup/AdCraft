"""Build small visual observations from registered local media; originals stay intact."""

from __future__ import annotations

import base64
import json
import math
import subprocess
from pathlib import Path

from app.core.config import Settings


def _read(command: list[str]) -> bytes:
    try:
        return subprocess.run(command, capture_output=True, check=True, timeout=15).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError("The bound reference video could not be decoded.") from exc


def probe_video(
    path: Path, settings: Settings, *, include_audio_tail: bool = False
) -> tuple[float, str]:
    raw = _read(
        [
            settings.ffprobe_path,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-protocol_whitelist",
            "file,pipe",
            "-show_entries",
            "stream=width,height,duration:stream_side_data=rotation:format=duration",
            "-of",
            "json",
            str(path),
        ]
    )
    try:
        facts = json.loads(raw)
        stream = facts["streams"][0]
        duration = float(stream.get("duration") or facts["format"]["duration"])
        # Container audio can end a fraction of a frame after the last video sample.
        # Include this tail in the displayed length, never a separate audio-only segment.
        if include_audio_tail:
            container = float(facts.get("format", {}).get("duration") or duration)
            if 0 < container - duration <= 0.1:
                duration = container
        width, height = int(stream["width"]), int(stream["height"])
        if any(
            abs(int(side.get("rotation", 0))) % 180 == 90
            for side in stream.get("side_data_list", [])
        ):
            width, height = height, width
    except (ValueError, IndexError, KeyError, TypeError) as exc:
        raise ValueError("The reference video has no readable video track.") from exc
    if not math.isfinite(duration) or duration <= 0 or min(width, height) <= 0:
        raise ValueError("The reference video has no readable video track.")
    aspect = min(
        {"9:16": 9 / 16, "1:1": 1, "16:9": 16 / 9}.items(),
        key=lambda pair: abs(math.log(width / height / pair[1])),
    )[0]
    return duration, aspect


def sample_times(path: Path, settings: Settings) -> tuple[float, str, list[float]]:
    duration, aspect = probe_video(path, settings)
    end = max(0, duration - min(0.12, duration / 4))
    count = min(12, max(2, math.ceil(duration * 2)))
    times = [end * i / (count - 1) for i in range(count)]
    # Use a bounded, low-resolution motion pass to catch short cuts and contacts
    # between the regular samples. Preview crops use the same full-frame seek.
    rate = min(8, 100 / duration)
    pixels = _read(
        [
            settings.ffmpeg_path,
            "-nostdin",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-vf",
            f"fps={rate:.8f},scale=32:18,format=gray",
            "-frames:v",
            "100",
            "-threads",
            "1",
            "-f",
            "rawvideo",
            "-",
        ]
    )
    size = 32 * 18
    changes = []
    for index in range(1, len(pixels) // size):
        previous = pixels[(index - 1) * size : index * size]
        current = pixels[index * size : (index + 1) * size]
        changes.append((sum(abs(a - b) for a, b in zip(previous, current)), index / rate))
    for change, time in sorted(changes, reverse=True):
        if change and time <= end and all(abs(time - t) >= min(0.25, duration / 25) for t in times):
            times.append(time)
            if len(times) == 16:
                break
    return duration, aspect, sorted({round(t, 4) for t in times})


def video_frame(path: Path, seconds: float, settings: Settings) -> bytes:
    content = _read(
        [
            settings.ffmpeg_path,
            "-nostdin",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            *(["-ss", str(seconds)] if seconds > 0 else []),
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=512:512:force_original_aspect_ratio=decrease",
            "-threads",
            "1",
            "-q:v",
            "5",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "-",
        ]
    )
    if not content:
        raise ValueError("A source frame could not be read.")
    return content


def image_preview(path: Path, settings: Settings) -> bytes:
    try:
        return video_frame(path, 0, settings)
    except ValueError as exc:
        raise ValueError("A replacement image could not be decoded.") from exc


def observation(label: str, content: bytes) -> dict[str, str]:
    return {"label": label, "jpeg": base64.b64encode(content).decode("ascii")}
