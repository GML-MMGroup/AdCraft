"""Analyze an immutable, workflow-owned clip and retain the script for retry."""

import base64
import hashlib
import json
import math
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

import httpx
from filelock import FileLock, Timeout

from app.core.config import Settings
from app.persistence.database import create_v2_database
from app.persistence.errors import V2PersistenceError
from app.schemas.remake_script import (
    RemakeScriptRequest,
    RemakeScriptResult,
    RemakeShot,
    RemakeShotList,
)
from app.services.agent_canvas_assets import AgentCanvasAssetService
from app.services.agent_canvas_outside_calls import OutsideCallGuard
from app.services.agent_trace import V2AgentTraceWriter, utc_now
from app.services.provider_credentials import ProviderCredentialRegistry

MODEL = "doubao-seed-2-1-pro-260628"
# Decode self-contained uploads; playlist and concat inputs can open further files.
VIDEO_CONTAINERS = "mov,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg"


def clip_window(duration: float, segment: str) -> tuple[float, float]:
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("No readable video duration.")
    length = min(duration, 14)
    return (round(duration - length, 3) if segment == "ending" else 0, length)


def format_shots(shots: list[RemakeShot], duration: float) -> str:
    cursor = 0.0
    lines = []
    for shot in shots:
        if abs(shot.start - cursor) > 0.12 or shot.end <= shot.start or shot.end > duration + 0.12:
            raise ValueError("Invalid shot interval.")
        lines.append(f"{shot.start:g}–{shot.end:g}s  {shot.description.strip()}")
        cursor = shot.end
    if not lines or abs(duration - cursor) > 0.12:
        raise ValueError("Incomplete shot timeline.")
    return "\n\n".join(lines)


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="remake_script")


def _read_clip(path: Path, settings: Settings, segment: str) -> tuple[float, float, str, str]:
    try:
        probe = subprocess.run(
            [
                settings.ffprobe_path,
                "-v",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-format_whitelist",
                VIDEO_CONTAINERS,
                "-select_streams",
                "v:0",
                "-show_entries",
                "format=duration:stream=duration,width,height:stream_side_data=rotation",
                "-of",
                "json",
                str(path),
            ],
            check=True,
            capture_output=True,
            timeout=15,
        )
        meta = json.loads(probe.stdout)
        track = meta["streams"][0]
        duration = round(float(track.get("duration") or meta["format"]["duration"]), 3)
        start, length = clip_window(duration, segment)
        width, height = track["width"], track["height"]
        if any(abs(int(s.get("rotation", 0))) % 180 == 90 for s in track.get("side_data_list", [])):
            width, height = height, width
        # The installed Seedance adapter accepts these three output formats.
        ratios = {"16:9": 16 / 9, "9:16": 9 / 16, "1:1": 1}
        aspect = min(ratios, key=lambda r: round(abs(math.log(width / height / ratios[r])), 8))
        with TemporaryDirectory() as folder:
            clip = Path(folder) / "clip.mp4"
            subprocess.run(
                [
                    settings.ffmpeg_path,
                    "-nostdin",
                    "-v",
                    "error",
                    "-protocol_whitelist",
                    "file,pipe",
                    "-format_whitelist",
                    VIDEO_CONTAINERS,
                    "-ss",
                    str(start),
                    "-i",
                    str(path),
                    "-t",
                    str(length),
                    "-map",
                    "0:v:0",
                    "-map",
                    "0:a:0?",
                    "-vf",
                    "fps=12,scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2",
                    "-c:v",
                    "libx264",
                    "-threads",
                    "2",
                    "-pix_fmt",
                    "yuv420p",
                    "-maxrate",
                    "800k",
                    "-bufsize",
                    "800k",
                    "-c:a",
                    "aac",
                    "-ac",
                    "1",
                    "-b:a",
                    "64k",
                    "-movflags",
                    "+faststart",
                    str(clip),
                ],
                check=True,
                capture_output=True,
                timeout=50,
            )
            video = base64.b64encode(clip.read_bytes()).decode("ascii")
        return start, length, aspect, video
    except (
        OSError,
        ValueError,
        IndexError,
        KeyError,
        ZeroDivisionError,
        subprocess.SubprocessError,
    ) as exc:
        raise _error("remake_clip_unreadable", "The selected video could not be decoded.") from exc


def _analyze(
    path: Path,
    settings: Settings,
    request: RemakeScriptRequest,
    images: list[dict[str, str]],
    workflow_id: str,
) -> RemakeScriptResult:
    origin = urlsplit(settings.llm_base_url or "")
    provider = ProviderCredentialRegistry().get("volcengine_ark")
    if (
        settings.agent_runtime_mode != "real"
        or not settings.agent_runtime_internal_token
        or not settings.llm_api_key
        or f"{origin.scheme}://{origin.netloc}" not in provider.allowed_test_origins
    ):
        raise _error(
            "remake_script_unavailable",
            "Configure the Ark text provider and real Agent runtime for video analysis.",
        )
    start, duration, aspect, video = _read_clip(path, settings, request.segment)
    database = create_v2_database(settings.media_data_dir)
    try:
        OutsideCallGuard(database).check(
            workflow_id,
            kind="analysis",
            operation="remake_script",
            provider="volcengine_ark",
            model_id=MODEL,
        )
    finally:
        database.dispose()
    try:
        response = httpx.post(
            settings.agent_runtime_base_url.rstrip("/") + "/internal/v1/remake-script",
            headers={"Authorization": "Bearer " + settings.agent_runtime_internal_token},
            json={
                "baseUrl": settings.llm_base_url,
                "model": MODEL,
                "apiKey": settings.llm_api_key,
                "video": video,
                "duration": duration,
                "direction": request.direction,
                "images": images,
                "locale": request.locale,
            },
            timeout=120,
            trust_env=False,
        )
        response.raise_for_status()
        content = format_shots(RemakeShotList.model_validate_json(response.content).shots, duration)
    except (httpx.HTTPError, ValueError) as exc:
        raise _error(
            "remake_script_failed",
            "Video analysis did not return a complete shot list. Retry the analysis.",
        ) from exc
    return RemakeScriptResult(
        content=content, source_start_seconds=start, duration_seconds=duration, aspect_ratio=aspect
    )


def analyze_workflow_clip(
    workflow_id: str,
    assets: AgentCanvasAssetService,
    settings: Settings,
    request: RemakeScriptRequest,
) -> RemakeScriptResult:
    project_assets = assets.list_project_assets(workflow_id)
    if not any(
        a.asset_id == request.asset_id
        and a.version_id == request.version_id
        and a.media_type == "video"
        and a.status == "ready"
        for a in project_assets
    ):
        raise _error("asset_not_found", "Select a ready video in this project.")
    path = assets.resolve_asset_version_path(request.asset_id, request.version_id)
    allowed = {
        (a.asset_id, a.version_id)
        for a in project_assets
        if a.media_type == "image" and a.status == "ready"
    }
    for ref in request.images:
        if (ref.asset_id, ref.version_id) in allowed:
            continue
        category = {"character": "characters", "scene": "scenes"}.get(ref.role)
        if not category or not any(
            member and member.asset_id == ref.asset_id and member.version_id == ref.version_id
            for scope in ("recommended", "my")
            for entity in assets.list_images(scope=scope, category=category)
            for member in [entity.preview_member]
        ):
            raise _error("asset_not_found", "Select an available replacement image.")
    trace = V2AgentTraceWriter(settings.media_data_dir, workflow_id)
    folder = trace.trace_path.parent / "remake-scripts"
    folder.mkdir(exist_ok=True)
    key = hashlib.sha256((MODEL + ":v2:" + request.model_dump_json()).encode()).hexdigest()
    result_path = folder / f"{key}.json"
    # The per-input claim spans the provider call and atomic result publication.
    try:
        claim = FileLock(folder / f"{key}.lock").acquire(blocking=False)
    except Timeout as exc:
        raise _error("remake_script_busy", "This clip is already being analyzed.") from exc
    with claim:
        if result_path.exists():
            return RemakeScriptResult.model_validate_json(result_path.read_bytes())
        started = utc_now()
        result = None
        try:
            images = []
            for ref in request.images:
                preview = assets.open_rendition(
                    ref.asset_id, ref.version_id, kind="preview", max_dimension=320
                )
                images.append(
                    {
                        "role": ref.role,
                        "url": "data:"
                        + preview.media_type
                        + ";base64,"
                        + base64.b64encode(preview.body).decode("ascii"),
                    }
                )
            result = _analyze(path, settings, request, images, workflow_id)
            temporary = result_path.with_suffix(".tmp")
            temporary.write_text(result.model_dump_json(), encoding="utf-8")
            temporary.replace(result_path)
            return result
        finally:
            finished = utc_now()
            trace.append(
                agent="video_agent",
                model=MODEL,
                prompt=request.direction,
                started_at=started,
                finished_at=finished,
                duration_ms=round((finished - started).total_seconds() * 1000),
                output=result.model_dump() if result else None,
                error=None if result else "remake_script_failed",
                metadata={
                    "trace_role": "skill",
                    "core_agent": "video_agent",
                    "skill_id": "video_agent_script_authoring",
                    "skill_name": "Remake shot breakdown",
                    "skill_source_path": "agent/skills/video_agent_script_authoring/references/remake.md",
                    "source_asset_id": request.asset_id,
                    "source_version_id": request.version_id,
                    "segment": request.segment,
                },
            )
