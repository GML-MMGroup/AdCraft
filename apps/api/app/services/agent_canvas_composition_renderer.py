"""FFmpeg renderer for ordered Agent Canvas Editing inputs."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
import subprocess

from app.core.config import Settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingOutputSettingsV2,
    EditingVideoEntryV2,
)
from app.services.agent_canvas_editing import (
    CODEX_CLIP_TOLERANCE,
    ResolvedEditingInputs,
    ResolvedEditingMedia,
)
from app.services.agent_canvas_editing_timeline import TIMELINE_EPSILON
from app.services.agent_canvas_export_files import render_writer
from app.services.v2_final_composition_renderer import (
    V2MediaProbe,
    V2MediaProbeResult,
    local_media_input,
)
from app.services.v2_media_toolchain_capabilities import V2MediaToolchainCapabilityService
from app.tools.ffmpeg import ffmpeg_failure_detail


Runner = Callable[..., subprocess.CompletedProcess[str]]
Probe = Callable[[Path, str], V2MediaProbeResult]


@dataclass(frozen=True, slots=True)
class EditingRenderResult:
    output_path: Path
    width: int
    height: int
    duration_seconds: float
    ffmpeg_command: tuple[str, ...]
    video_encoder: str


class AgentCanvasCompositionRenderer:
    """Normalize ordered clips, preserve native audio, and optionally mix BGM."""

    _film_identity: tuple[object, dict[str, object]] | None = None

    def __init__(
        self,
        settings: Settings,
        *,
        runner: Runner | None = None,
        probe: Probe | None = None,
        encoder: str | None = None,
    ) -> None:
        self._settings = settings
        self._runner = runner or subprocess.run
        self._probe = probe or V2MediaProbe(ffprobe_path=settings.ffprobe_path)
        self._encoder = encoder

    def render(
        self,
        inputs: ResolvedEditingInputs,
        output: EditingOutputSettingsV2,
        *,
        staging_path: Path,
        cancelled: Callable[[], bool] = lambda: False,
    ) -> EditingRenderResult:
        probes = tuple(self._require_video(item.path) for item in inputs.videos)
        width, height = _output_geometry(output, probes[0])
        fps = output.fps or probes[0].fps or 30.0
        encoder = self._encoder or self._configured_encoder()
        timeline_duration = _timeline_duration(inputs, probes)
        if cancelled():
            raise _error("editing_export_cancelled", "Editing Export was cancelled.")
        command = self._command(
            inputs,
            probes,
            width=width,
            height=height,
            fps=fps,
            encoder=encoder,
            timeline_duration=timeline_duration,
            staging_path=staging_path,
        )
        staging_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with render_writer(staging_path) as options:
                completed = self._runner(
                    command,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=3600,
                    **options,
                )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise _error(
                "editing_ffmpeg_failed",
                "Editing Export could not run the configured FFmpeg toolchain.",
            ) from error
        if completed.returncode != 0:
            raise _error(
                "editing_ffmpeg_failed",
                _safe_ffmpeg_error(completed.stderr or completed.stdout),
            )
        if cancelled():
            raise _error("editing_export_cancelled", "Editing Export was cancelled.")
        rendered = self._probe(staging_path, "video")
        if (
            rendered.error
            or rendered.width != width
            or rendered.height != height
            or not staging_path.is_file()
            or not _duration_matches(rendered.duration_seconds, timeline_duration, fps)
        ):
            raise _error(
                "editing_output_invalid",
                "Editing Export output failed media validation.",
            )
        return EditingRenderResult(
            output_path=staging_path,
            width=width,
            height=height,
            duration_seconds=rendered.duration_seconds or timeline_duration,
            ffmpeg_command=tuple(command),
            video_encoder=encoder,
        )

    def recover(
        self,
        inputs: ResolvedEditingInputs,
        output: EditingOutputSettingsV2,
        *,
        staging_path: Path,
    ) -> EditingRenderResult:
        """Validate and reuse a completed staging file after process restart."""

        probes = tuple(self._require_video(item.path) for item in inputs.videos)
        width, height = _output_geometry(output, probes[0])
        fps = output.fps or probes[0].fps or 30.0
        timeline_duration = _timeline_duration(inputs, probes)
        rendered = self._probe(staging_path, "video")
        if (
            rendered.error
            or rendered.width != width
            or rendered.height != height
            or not staging_path.is_file()
            or not _duration_matches(rendered.duration_seconds, timeline_duration, fps)
        ):
            raise _error(
                "editing_output_invalid",
                "Recovered Editing output failed media validation.",
            )
        return EditingRenderResult(
            output_path=staging_path,
            width=width,
            height=height,
            duration_seconds=rendered.duration_seconds or timeline_duration,
            ffmpeg_command=(),
            video_encoder=self._encoder or self._configured_encoder(),
        )

    def film_fingerprint_payload(self) -> dict[str, object]:
        """Reuse the tool identity across polls until a binary or its configuration changes."""
        key = (self._encoder, V2MediaToolchainCapabilityService(self._settings)._probe_key())
        cached = type(self)._film_identity
        if cached is None or cached[0] != key:
            cached = (key, self.fingerprint_payload())
            type(self)._film_identity = cached
        return cached[1]

    def fingerprint_payload(self) -> dict[str, object]:
        """Return non-secret renderer identity used by export idempotency."""

        snapshot = V2MediaToolchainCapabilityService(self._settings).snapshot()
        return {
            "contract": "agent-canvas-composition-renderer-v5",
            "ffmpeg_fingerprint": snapshot.ffmpeg_fingerprint,
            "ffprobe_fingerprint": snapshot.ffprobe_fingerprint,
            "video_encoder": self._encoder or snapshot.selected_video_encoder,
            "audio_encoder": snapshot.audio_encoder,
        }

    def _command(
        self,
        inputs: ResolvedEditingInputs,
        probes: tuple[V2MediaProbeResult, ...],
        *,
        width: int,
        height: int,
        fps: float,
        encoder: str,
        timeline_duration: float,
        staging_path: Path,
    ) -> list[str]:
        # FFmpeg otherwise waits for a standard input that the parent process is reading.
        command = [
            self._settings.ffmpeg_path,
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
        ]
        for item in inputs.videos:
            command.extend(local_media_input(item.path))
        if inputs.bgm is not None:
            command.extend(soundtrack_input(inputs.bgm.path))
        filters: list[str] = []
        video_inputs: list[str] = []
        audio_inputs: list[str] = []

        def append_gap(start: int, end: int) -> None:
            if start >= end:
                return
            index = len(video_inputs)
            filters.append(
                f"color=c=black:s={width}x{height}:r={fps:.6f},trim=end_frame={end - start},"
                f"format=yuv420p[vgap{index}]"
            )
            filters.append(
                f"anullsrc=r=48000:cl=stereo,atrim=end_sample={_samples(start, end, fps)}[agap{index}]"
            )
            video_inputs.append(f"[vgap{index}]")
            audio_inputs.append(f"[agap{index}]")

        render_items = sorted(
            zip(range(len(inputs.videos)), inputs.videos, probes, strict=True),
            key=lambda item: (
                _video_entry(item[1]).timeline_start_seconds
                if _video_entry(item[1]).timeline_start_seconds is not None
                else 0.0,
                _video_entry(item[1]).source_key,
                item[0],
            ),
        )
        total_frames = _frame_at(timeline_duration, fps)
        cursor = 0.0
        cursor_frame = 0
        for input_index, media, probe in render_items:
            entry = _video_entry(media)
            duration = _effective_duration(entry, probe, allow_padding=media.allow_clip_padding)
            start = entry.timeline_start_seconds
            if start is None:
                start = cursor
            if start < cursor - TIMELINE_EPSILON:
                raise _error(
                    "editing_timeline_overlap",
                    "Editing video inputs overlap on the fixed timeline.",
                )
            end = start + duration
            if end > timeline_duration + TIMELINE_EPSILON:
                raise _error(
                    "editing_timeline_out_of_bounds",
                    "Editing video inputs exceed the fixed timeline duration.",
                )
            start_frame = (
                cursor_frame if start <= cursor + TIMELINE_EPSILON else _frame_at(start, fps)
            )
            end_frame = (
                total_frames if end >= timeline_duration - TIMELINE_EPSILON else _frame_at(end, fps)
            )
            frames = end_frame - start_frame
            if duration + TIMELINE_EPSILON < 1 / fps or frames < 1:
                raise _error(
                    "editing_timeline_duration_invalid",
                    f"Editing video input {input_index + 1} must last at least one frame at {fps:g} fps.",
                )
            append_gap(cursor_frame, start_frame)
            piece_index = len(video_inputs)
            duration = frames / fps
            geometry = _geometry_filter(entry.fit_mode, width=width, height=height)
            # Bound the source before extending its last picture. fps selects the
            # picture visible at the in-point even when a still began much earlier.
            video_filters = []
            if entry.trim_end_seconds is not None:
                video_filters.append(f"trim=end={entry.trim_end_seconds:.6f}")
            video_filters.extend(
                (
                    "tpad=stop_mode=clone:stop=-1",
                    f"fps={fps:.6f}:start_time={entry.trim_start_seconds:.6f}",
                    f"trim=end_frame={frames}",
                    "setpts=PTS-STARTPTS",
                    geometry,
                    "setsar=1",
                    "format=yuv420p",
                )
            )
            if fade := _transition_fade(entry, duration):
                video_filters.append(fade)
            filters.append(f"[{input_index}:v:0]" + ",".join(video_filters) + f"[v{piece_index}]")
            native = native_audio_filters(entry, start_frame, end_frame, fps)
            if probe.has_audio and native:
                filters.append(f"[{input_index}:a:0]{native}[a{piece_index}]")
            else:
                samples = _samples(start_frame, end_frame, fps)
                filters.append(
                    f"anullsrc=r=48000:cl=stereo,atrim=end_sample={samples}[a{piece_index}]"
                )
            video_inputs.append(f"[v{piece_index}]")
            audio_inputs.append(f"[a{piece_index}]")
            cursor, cursor_frame = end, end_frame
        append_gap(cursor_frame, total_frames)
        # A combined concat pads the shorter stream at every cut. Keep each
        # stream on its own exact frame or sample clock instead.
        filters.append(
            "".join(video_inputs)
            + f"concat=n={len(video_inputs)}:v=1:a=0,settb=1/{fps:.6f},setpts=N[vout]"
        )
        filters.append(
            "".join(audio_inputs) + f"concat=n={len(audio_inputs)}:v=0:a=1,asetpts=N/SR/TB[acat]"
        )
        audio_label = "[acat]"
        if inputs.bgm is not None:
            track = soundtrack_filters(_bgm_entry(inputs.bgm), timeline_duration, fps)
            filters.append(f"[{len(probes)}:a:0]{track.filters}[bgm]")
            filters.append(
                "[acat][bgm]amix=inputs=2:duration=first:"
                "dropout_transition=0:normalize=0,"
                "alimiter=limit=0.95[amixed]"
            )
            audio_label = "[amixed]"
        command.extend(
            [
                "-filter_complex",
                ";".join(filters),
                "-map",
                "[vout]",
                "-map",
                audio_label,
                # Without the output cadence, MP4 can give the last packet zero duration.
                "-r",
                f"{fps:.6f}",
                "-c:v",
                encoder,
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
                "-f",
                "mp4",
                staging_path.as_posix(),
            ]
        )
        return command

    def _require_video(self, path: Path) -> V2MediaProbeResult:
        result = self._probe(path, "video")
        if result.error or not result.width or not result.height:
            raise _error(
                "editing_source_media_invalid",
                "An Editing video input failed media validation.",
            )
        return result

    def _configured_encoder(self) -> str:
        capabilities = V2MediaToolchainCapabilityService(self._settings).snapshot()
        if (
            not capabilities.selected_video_encoder
            or not capabilities.feature_flags.get("visual_composition", False)
            or not capabilities.feature_flags.get("source_audio", False)
        ):
            raise _error(
                "editing_ffmpeg_unsupported",
                "Required Editing FFmpeg capabilities are unavailable.",
            )
        return capabilities.selected_video_encoder


def _video_entry(media: ResolvedEditingMedia) -> EditingVideoEntryV2:
    if media.video_entry is not None:
        return media.video_entry
    if media.binding_id is not None:
        return EditingVideoEntryV2(binding_id=media.binding_id)
    return EditingVideoEntryV2(asset_id=media.asset.asset_id)


def _bgm_entry(media: ResolvedEditingMedia) -> EditingBgmEntryV2:
    if media.bgm_entry is not None:
        return media.bgm_entry
    if media.binding_id is not None:
        return EditingBgmEntryV2(binding_id=media.binding_id)
    return EditingBgmEntryV2(asset_id=media.asset.asset_id)


def _effective_duration(
    entry: EditingVideoEntryV2,
    probe: V2MediaProbeResult,
    *,
    allow_padding: bool = False,
) -> float:
    if (
        probe.duration_seconds is not None
        and entry.trim_start_seconds >= probe.duration_seconds - TIMELINE_EPSILON
    ):
        raise _error(
            "editing_timeline_duration_invalid",
            "Editing trim start exceeds the source media duration.",
        )
    end = entry.trim_end_seconds or probe.duration_seconds
    if end is None:
        raise _error(
            "editing_timeline_duration_invalid",
            "Editing needs a source duration or trim end to place the clip.",
        )
    tolerance = CODEX_CLIP_TOLERANCE if allow_padding else TIMELINE_EPSILON
    if probe.duration_seconds is not None and end > probe.duration_seconds + tolerance:
        raise _error(
            "editing_timeline_duration_invalid",
            "Editing trim end exceeds the source media duration.",
        )
    return end - entry.trim_start_seconds


def _timeline_duration(
    inputs: ResolvedEditingInputs,
    probes: tuple[V2MediaProbeResult, ...],
) -> float:
    if inputs.timeline_duration_seconds is not None:
        if inputs.timeline_duration_seconds <= TIMELINE_EPSILON:
            raise _error(
                "editing_timeline_duration_invalid",
                "Editing timeline duration must be positive.",
            )
        return inputs.timeline_duration_seconds
    return sum(probe.duration_seconds or 0.0 for probe in probes)


def _frame_at(seconds: float, fps: float) -> int:
    # Round half-frames forward so a one-frame interval between two ties stays one frame.
    return int(seconds * fps + 0.5 + 1e-9)


def _samples(start: int, end: int, fps: float) -> int:
    return round(end * 48000 / fps) - round(start * 48000 / fps)


def _duration_matches(actual: float | None, expected: float, fps: float) -> bool:
    # Containers and audio encoders may round the reported length by up to one frame.
    return actual is not None and abs(actual - expected) <= 1 / fps + 0.001


def _audio_trim(start: float, end: float | None) -> str:
    result = f"atrim=start={start:.6f}"
    if end is not None:
        result += f":end={end:.6f}"
    return f"{result},asetpts=PTS-STARTPTS"


def _transition_fade(entry: EditingVideoEntryV2, duration: float) -> str | None:
    length = min(duration, entry.transition_duration_seconds)
    if entry.transition == "fade" and length > 0:
        return f"fade=t=out:st={duration - length:.6f}:d={length:.6f}"
    return None


def native_audio_filters(
    entry: EditingVideoEntryV2, start_frame: int, end_frame: int, fps: float
) -> str | None:
    if not entry.preserve_native_audio or end_frame <= start_frame:
        return None
    samples = _samples(start_frame, end_frame, fps)
    filters = [
        _audio_trim(entry.trim_start_seconds, entry.trim_end_seconds),
        "aresample=48000",
        "aformat=sample_fmts=fltp:channel_layouts=stereo",
        f"apad=whole_len={samples}",
        f"atrim=end_sample={samples}",
        f"volume={entry.volume:.6f}",
    ]
    if fade := _transition_fade(entry, (end_frame - start_frame) / fps):
        filters.append(f"a{fade}")
    return ",".join(filters)


def soundtrack_input(path: Path) -> list[str]:
    return ["-stream_loop", "-1", *local_media_input(path)]


@dataclass(frozen=True)
class Soundtrack:
    start: float
    end: float
    filters: str


def soundtrack_filters(
    entry: EditingBgmEntryV2, timeline_duration: float, fps: float
) -> Soundtrack:
    duration = _frame_at(timeline_duration, fps) / fps
    start = entry.trim_start_seconds
    if entry.trim_end_seconds is not None:
        duration = min(duration, entry.trim_end_seconds - start)
    end = start + duration
    filters = [_audio_trim(start, end), f"volume={entry.volume:.6f}"]
    if entry.fade_in_seconds > 0:
        filters.append(f"afade=t=in:st=0:d={entry.fade_in_seconds:.6f}")
    if entry.fade_out_seconds > 0:
        fade_start = max(duration - entry.fade_out_seconds, 0.0)
        filters.append(f"afade=t=out:st={fade_start:.6f}:d={entry.fade_out_seconds:.6f}")
    filters.extend(("aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo"))
    return Soundtrack(start, end, ",".join(filters))


def _geometry_filter(mode: str, *, width: int, height: int) -> str:
    if mode == "fit":
        return (
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2"
        )
    return (
        f"scale={width}:{height}:force_original_aspect_ratio=increase,"
        f"crop={width}:{height}:(iw-ow)/2:(ih-oh)/2"
    )


def _output_geometry(
    settings: EditingOutputSettingsV2,
    first: V2MediaProbeResult,
) -> tuple[int, int]:
    if settings.resolution:
        try:
            width_text, height_text = settings.resolution.lower().split("x", 1)
            width, height = int(width_text), int(height_text)
        except (TypeError, ValueError) as error:
            raise _error(
                "editing_output_geometry_invalid",
                "Editing output resolution must use WIDTHxHEIGHT.",
            ) from error
    else:
        width, height = first.width or 0, first.height or 0
    if width < 2 or height < 2:
        raise _error(
            "editing_output_geometry_invalid",
            "Editing output geometry is invalid.",
        )
    return width - (width % 2), height - (height % 2)


def _safe_ffmpeg_error(value: str) -> str:
    detail = ffmpeg_failure_detail(value)
    return f"Editing FFmpeg failed: {detail}" if detail else "Editing FFmpeg failed."


def _error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_composition_renderer")
