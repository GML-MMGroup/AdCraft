"""Plan one model call per contiguous source interval, then cut immutable local media."""

import math
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from pydantic import BaseModel, ConfigDict, Field

from app.core.config import Settings
from app.persistence.provider_model_repository import ProviderModelRecord
from app.services.canvas_remake_frames import probe_video


class RemakeSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    asset_id: str = Field(min_length=1)
    version_id: str = Field(min_length=1)


class RemakeClipRequest(RemakeSource):
    model_ref: str = Field(min_length=1)
    index: int = Field(ge=0)
    count: int = Field(ge=2)


class RemakeSegment(BaseModel):
    start_seconds: float
    end_seconds: float
    output_seconds: int


class RemakePlan(BaseModel):
    model_ref: str
    model: str
    duration: float
    limit: float
    aspect_ratio: str
    output_resolution: str | None
    generate_audio: bool
    segments: list[RemakeSegment]


def _editing_resolution(model: ProviderModelRecord, aspect: str) -> str | None:
    # The editing renderer needs explicit dimensions to enforce the planned aspect ratio.
    resolution = model.capability_metadata.get("default_parameters", {}).get("resolution")
    if resolution not in {"480p", "720p", "1080p"}:
        return None
    short = int(resolution[:-1])
    long = round(short * 16 / 9 / 2) * 2
    return {"9:16": f"{short}x{long}", "16:9": f"{long}x{short}", "1:1": f"{short}x{short}"}.get(
        aspect
    )


def plan_remake(duration: float, aspect: str, model: ProviderModelRecord) -> RemakePlan:
    caps = model.capability_metadata
    if "video" not in caps.get("accepted_input_types", []):
        raise ValueError("unsupported_video_reference")
    bounds = caps.get("duration_range_seconds")
    if not bounds or len(bounds) != 2 or not math.isfinite(duration) or duration <= 0:
        raise ValueError("invalid_duration")
    minimum, maximum = math.ceil(bounds[0]), math.floor(bounds[1])
    # Ark validates the r2v input separately from the integer output duration.
    reference_limit = caps.get("max_reference_video_seconds")
    if (
        reference_limit is None
        and model.model_ref == "volcengine_ark:doubao-seedance-2-0-fast-260128"
    ):
        reference_limit = 15.2
    limit = float(reference_limit or maximum)
    step = min(math.floor(limit), maximum)
    if not 1 <= minimum <= step:
        raise ValueError("invalid_duration")
    count = 1 if duration <= limit and duration < maximum + 1 else math.ceil(duration / step)
    # Distribute whole seconds first so a short tail never becomes a separate model call.
    base, extra = divmod(math.ceil(duration), count)
    segments = []
    start = 0
    for index in range(count):
        length = base + int(index < extra)
        segments.append(
            RemakeSegment(
                start_seconds=start,
                end_seconds=min(duration, start + length),
                output_seconds=max(minimum, min(maximum, length)),
            )
        )
        start += length
    return RemakePlan(
        model_ref=model.model_ref,
        model=model.display_name,
        duration=duration,
        limit=limit,
        aspect_ratio=aspect,
        output_resolution=_editing_resolution(model, aspect),
        generate_audio=bool(caps.get("supports_native_audio")),
        segments=segments,
    )


def cut_segment(source: Path, part: RemakeSegment, settings: Settings) -> bytes:
    duration = part.end_seconds - part.start_seconds
    with TemporaryDirectory(prefix="remake-") as directory:
        clip = Path(directory) / "clip.mp4"
        # Re-encode across GOP boundaries. Stream copy can include the preceding keyframe.
        command = [
            settings.ffmpeg_path,
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-ss",
            str(part.start_seconds),
            "-threads",
            "2",
            "-i",
            str(source),
            "-t",
            str(duration),
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-map_metadata",
            "-1",
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            str(clip),
        ]
        try:
            subprocess.run(command, capture_output=True, check=True, timeout=120)
            actual, _ = probe_video(clip, settings)
            if abs(actual - duration) > 0.15:
                raise ValueError("invalid_clip_duration")
            return clip.read_bytes()
        except (OSError, subprocess.SubprocessError) as exc:
            raise ValueError("clip_failed") from exc
