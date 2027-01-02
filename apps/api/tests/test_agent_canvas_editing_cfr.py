"""Exercise Editing's encoded timeline with the actual local FFmpeg toolchain."""

from array import array
from dataclasses import replace
from fractions import Fraction
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest

from app.core.config import Settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import ProjectAssetSummaryV2
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingManifestV2,
    EditingOutputSettingsV2,
    EditingVideoEntryV2,
)
from app.services.agent_canvas_composition_renderer import (
    AgentCanvasCompositionRenderer,
    _safe_ffmpeg_error,
)
from app.services.agent_canvas_editing import ResolvedEditingInputs, ResolvedEditingMedia
from app.services.agent_canvas_editing_export import _fingerprint
from app.services.video_editing import _ffmpeg_error
from app.tools.ffmpeg import FfmpegTool


pytestmark = [pytest.mark.integration, pytest.mark.media]


def run_tool(command: list[str]) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(command, capture_output=True, text=True, timeout=60, check=False)
    assert result.returncode == 0, result.stderr
    return result


def decode(ffmpeg: str, path: Path, *args: str) -> bytes:
    return subprocess.run(
        [ffmpeg, "-v", "error", "-i", str(path), *args, "-"],
        capture_output=True,
        check=True,
        timeout=60,
    ).stdout


def pixels(ffmpeg: str, path: Path) -> bytes:
    return decode(ffmpeg, path, "-an", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo")


@pytest.fixture(scope="module")
def media_tools() -> tuple[str, str]:
    tools = []
    for variable, executable in (("FFMPEG_PATH", "ffmpeg"), ("FFPROBE_PATH", "ffprobe")):
        configured = os.environ.get(variable)
        resolved = shutil.which(configured or executable)
        if resolved is None:
            if configured:
                pytest.fail(f"{variable} does not identify an executable: {configured}")
            pytest.skip(f"Install {executable} or configure {variable} for real media tests.")
        tools.append(resolved)
    encoders = run_tool([tools[0], "-hide_banner", "-encoders"]).stdout
    if "libx264 " not in encoders:
        pytest.skip("These real H.264 regression tests require an FFmpeg build with libx264.")
    return tools[0], tools[1]


def create_source(ffmpeg: str, destination: Path, *, fps: int, seconds: int) -> None:
    run_tool(
        [
            ffmpeg,
            "-hide_banner",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"color=c=blue:s=64x64:r={fps}:d={seconds},"
            f"drawbox=color=red:t=fill:enable='eq(n,{fps * seconds - 1})'",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=220:sample_rate=48000:duration={seconds}",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            "-pix_fmt",
            "yuv420p",
            str(destination),
        ]
    )


def resolved_inputs(source: Path, *, clip_count: int) -> ResolvedEditingInputs:
    videos = []
    duration = 15 // clip_count
    for index in range(clip_count):
        asset = ProjectAssetSummaryV2(
            asset_id=f"asset_source_{index}",
            workflow_id="workflow_test",
            media_type="video",
            source_type="upload",
            display_name=f"Source {index}",
            mime_type="video/mp4",
            status="ready",
            duration_seconds=duration,
            checksum=sha256(source.read_bytes()).hexdigest(),
        )
        videos.append(
            ResolvedEditingMedia(
                asset=asset,
                path=source,
                video_entry=EditingVideoEntryV2(
                    asset_id=asset.asset_id,
                    timeline_start_seconds=index * duration,
                    trim_end_seconds=duration,
                    preserve_native_audio=clip_count == 1,
                ),
            )
        )
    return ResolvedEditingInputs(
        videos=tuple(videos),
        bgm=None,
        skipped=(),
        timeline_duration_seconds=15,
    )


@pytest.mark.parametrize(
    ("log", "reason"),
    [
        (
            "ffmpeg version 7.1\n  built with gcc\n  configuration: --enable-gpl\n"
            "  libavcodec 61.1 / 61.1\nInput #0, mov, from 'secret film.mov':\n"
            "[vost#0:0 @ 001122] Unknown encoder 'bad'\nConversion failed!",
            "Unknown encoder 'bad'",
        ),
        (r"C:\Users\secret folder\file.mp4: Permission denied", "Permission denied"),
        ("/tmp/secret shot: Invalid data found when processing input", "Invalid data"),
        ("[mov @ 123] Cannot open '/secret/media clip.mp4' for writing", "Cannot open"),
        ("[Errno 2] No such file or directory: 'C:/secret/ffmpeg.exe'", "No such file"),
        (
            "Error opening output file '/tmp/secret movie.mp4'.\nError opening output files: No space left on device",
            "No space left on device",
        ),
        (
            "[out#0 @ 0x123] Error writing trailer of file:/home/secret/movie.mp4: Input/output error",
            "Input/output error",
        ),
        ("ffmpeg version 7.1\n  configuration: secret", "Editing FFmpeg failed."),
        ("", "Editing FFmpeg failed."),
    ],
)
def test_ffmpeg_reports_the_reason_without_local_paths(log: str, reason: str) -> None:
    message = _safe_ffmpeg_error(log)
    assert reason in message
    assert "secret" not in message and "version" not in message


def test_failed_exports_explain_the_error(tmp_path: Path, media_tools: tuple[str, str]) -> None:
    ffmpeg, ffprobe = media_tools
    source = tmp_path / "secret shot.mp4"
    create_source(ffmpeg, source, fps=10, seconds=15)
    with pytest.raises(V2PersistenceError, match="Unknown encoder.*nonexistent_encoder") as exc:
        AgentCanvasCompositionRenderer(
            Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe), encoder="nonexistent_encoder"
        ).render(
            resolved_inputs(source, clip_count=1),
            EditingOutputSettingsV2(fps=30),
            staging_path=tmp_path / "private output.mp4",
        )
    assert exc.value.code == "editing_ffmpeg_failed"
    result = FfmpegTool(ffmpeg).trim_video(tmp_path / "secret missing.mp4", source, 0, 1)
    assert "ffmpeg version" not in result.stderr
    message = _ffmpeg_error(result)
    assert "No such file" in message and "secret" not in message and "version" not in message


def assert_cfr_media(destination: Path, ffprobe: str, *, fps: int, seconds: float) -> None:
    duration = Fraction(str(seconds))
    frame_count = duration * fps
    assert frame_count.denominator == 1, "Test timelines must end on a frame boundary."
    # count_frames decodes the stream; nb_frames alone only reads container metadata.
    inspected = run_tool(
        [
            ffprobe,
            "-v",
            "error",
            "-count_frames",
            "-show_streams",
            "-show_format",
            "-show_frames",
            "-show_entries",
            "frame=media_type,best_effort_timestamp",
            "-of",
            "json",
            str(destination),
        ]
    )
    assert not inspected.stderr
    metadata = json.loads(inspected.stdout)
    video = next(stream for stream in metadata["streams"] if stream["codec_type"] == "video")
    audio = next(stream for stream in metadata["streams"] if stream["codec_type"] == "audio")
    assert int(video["nb_read_frames"]) == frame_count
    assert int(video["nb_frames"]) == frame_count
    assert Fraction(video["r_frame_rate"]) == fps
    assert Fraction(video["avg_frame_rate"]) == fps
    assert float(video["duration"]) == pytest.approx(seconds, abs=1e-6)
    assert float(audio["duration"]) == pytest.approx(seconds, abs=1e-6)
    assert float(metadata["format"]["duration"]) == pytest.approx(seconds, abs=1e-6)
    time_base = Fraction(video["time_base"])
    frames = [frame for frame in metadata["frames"] if frame["media_type"] == "video"]
    assert len(frames) == frame_count
    assert all(
        int(frame["best_effort_timestamp"]) * time_base == Fraction(index, fps)
        for index, frame in enumerate(frames)
    )

    packets = json.loads(
        run_tool(
            [
                ffprobe,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_packets",
                "-show_entries",
                "packet=pts,duration",
                "-of",
                "json",
                str(destination),
            ]
        ).stdout
    )["packets"]
    assert len(packets) == frame_count
    assert all(int(packet.get("duration", 0)) > 0 for packet in packets)
    last_presented = max(packets, key=lambda packet: int(packet["pts"]))
    assert int(last_presented["duration"]) * time_base == Fraction(1, fps)
    assert (int(last_presented["pts"]) + int(last_presented["duration"])) * time_base == duration


@pytest.mark.parametrize("fps", [24, 30])
@pytest.mark.parametrize(
    "clip_count", [3, 1], ids=["three-five-second-clips", "one-fifteen-second-clip"]
)
def test_editing_export_preserves_complete_cfr_timeline(
    tmp_path: Path,
    media_tools: tuple[str, str],
    fps: int,
    clip_count: int,
) -> None:
    ffmpeg, ffprobe = media_tools
    source = tmp_path / "source.mp4"
    create_source(ffmpeg, source, fps=fps, seconds=15 // clip_count)
    renderer = AgentCanvasCompositionRenderer(
        Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe),
        encoder="libx264",
    )
    result = renderer.render(
        resolved_inputs(source, clip_count=clip_count),
        EditingOutputSettingsV2(resolution="64x64", fps=fps),
        staging_path=tmp_path / "editing.mp4",
    )
    assert_cfr_media(result.output_path, ffprobe, fps=fps, seconds=15)
    # Every clip ends with exactly one red frame. A duplicate or black padding
    # can pass the timestamp checks while losing the actual end of the cut.
    frames = pixels(ffmpeg, result.output_path)
    red_frames = [index for index, red in enumerate(frames[::3]) if red > 200]
    clip_frames = fps * 15 // clip_count
    assert red_frames == list(range(clip_frames - 1, fps * 15, clip_frames))


def test_trimmed_clip_with_gaps_and_bgm_keeps_frame_aligned_timeline(
    tmp_path: Path,
    media_tools: tuple[str, str],
) -> None:
    ffmpeg, ffprobe = media_tools
    source = tmp_path / "source.mp4"
    create_source(ffmpeg, source, fps=24, seconds=2)
    original = resolved_inputs(source, clip_count=1).videos[0]
    video = ResolvedEditingMedia(
        asset=original.asset.model_copy(update={"duration_seconds": 2}),
        path=source,
        video_entry=EditingVideoEntryV2(
            asset_id=original.asset.asset_id,
            timeline_start_seconds=0.25,
            trim_start_seconds=0.5,
            trim_end_seconds=1.5,
            preserve_native_audio=True,
        ),
    )
    music_path = tmp_path / "bgm.wav"
    run_tool([ffmpeg, "-v", "error", "-i", str(source), "-vn", str(music_path)])
    music = ResolvedEditingMedia(
        asset=ProjectAssetSummaryV2(
            asset_id="asset_bgm",
            media_type="audio",
            source_type="upload",
            display_name="Synthetic BGM",
            mime_type="audio/wav",
            status="ready",
            checksum=sha256(music_path.read_bytes()).hexdigest(),
        ),
        path=music_path,
        bgm_entry=EditingBgmEntryV2(
            asset_id="asset_bgm", trim_end_seconds=1.5, fade_in_seconds=0.1, fade_out_seconds=0.1
        ),
    )
    renderer = AgentCanvasCompositionRenderer(
        Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe), encoder="libx264"
    )
    result = renderer.render(
        ResolvedEditingInputs(
            videos=(video,), bgm=music, skipped=(), timeline_duration_seconds=1.5
        ),
        EditingOutputSettingsV2(resolution="64x64", fps=24),
        staging_path=tmp_path / "trimmed.mp4",
    )
    assert_cfr_media(result.output_path, ffprobe, fps=24, seconds=1.5)
    for index, arg in enumerate(result.ffmpeg_command):
        if arg == "-i":
            assert result.ffmpeg_command[index - 2 : index] == ("-protocol_whitelist", "file")


def test_fractional_cuts_keep_every_shot_on_its_cumulative_frame(
    tmp_path: Path,
    media_tools: tuple[str, str],
) -> None:
    ffmpeg, ffprobe = media_tools
    blue, green = tmp_path / "blue.mp4", tmp_path / "green.mp4"
    create_source(ffmpeg, blue, fps=30, seconds=1)
    run_tool(
        [
            ffmpeg,
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=lime:s=64x64:r=24:d=1",
            "-c:v",
            "libx264",
            str(green),
        ]
    )
    videos = []
    for i, item in enumerate(resolved_inputs(blue, clip_count=9).videos):
        videos.append(
            replace(
                item,
                path=green if i % 2 else blue,
                allow_clip_padding=True,
                video_entry=EditingVideoEntryV2(
                    asset_id=item.asset.asset_id,
                    timeline_start_seconds=i * 1.018,
                    trim_end_seconds=1.018 if i < 8 else 0.1,
                ),
            )
        )
    result = AgentCanvasCompositionRenderer(
        Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe), encoder="libx264"
    ).render(
        ResolvedEditingInputs(
            videos=tuple(videos), bgm=None, skipped=(), timeline_duration_seconds=8.244
        ),
        EditingOutputSettingsV2(fps=30),
        staging_path=tmp_path / "cut.mp4",
    )
    rgb = pixels(ffmpeg, result.output_path)
    assert len(rgb) == 247 * 3
    is_green = [g > 200 for g in rgb[1::3]]
    assert [i for i in range(1, 247) if is_green[i] != is_green[i - 1]] == [
        31,
        61,
        92,
        122,
        153,
        183,
        214,
        244,
    ]
    assert min(rgb[-7::3]) > 200
    audio = array("h", decode(ffmpeg, result.output_path, "-vn", "-ac", "1", "-f", "s16le"))
    assert max(audio[243 * 1600 : 244 * 1600 - 200]) < 100
    assert max(audio[244 * 1600 + 200 : 245 * 1600]) > 1000


def test_one_frame_trim_of_last_picture_survives_fractional_gaps(
    tmp_path: Path,
    media_tools: tuple[str, str],
) -> None:
    ffmpeg, ffprobe = media_tools
    source = tmp_path / "still.mp4"
    create_source(ffmpeg, source, fps=1, seconds=1)
    item = resolved_inputs(source, clip_count=1).videos[0]
    video = replace(
        item,
        video_entry=EditingVideoEntryV2(
            asset_id=item.asset.asset_id,
            timeline_start_seconds=0.047,
            trim_start_seconds=1 - 1 / 30,
            trim_end_seconds=1,
        ),
    )
    result = AgentCanvasCompositionRenderer(
        Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe), encoder="libx264"
    ).render(
        ResolvedEditingInputs(
            videos=(video,), bgm=None, skipped=(), timeline_duration_seconds=0.116
        ),
        EditingOutputSettingsV2(fps=30),
        staging_path=tmp_path / "cut.mp4",
    )
    assert [red > 200 for red in pixels(ffmpeg, result.output_path)[::3]] == [False, True, False]


def test_subframe_clip_is_refused_even_when_rounding_would_give_one_frame(
    tmp_path: Path,
    media_tools: tuple[str, str],
) -> None:
    ffmpeg, ffprobe = media_tools
    source = tmp_path / "source.mp4"
    create_source(ffmpeg, source, fps=30, seconds=1)
    item = resolved_inputs(source, clip_count=1).videos[0]
    video = replace(
        item,
        video_entry=EditingVideoEntryV2(
            asset_id=item.asset.asset_id,
            timeline_start_seconds=0,
            trim_end_seconds=0.025,
        ),
    )
    with pytest.raises(V2PersistenceError, match="one frame") as exc:
        AgentCanvasCompositionRenderer(
            Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe), encoder="libx264"
        ).render(
            ResolvedEditingInputs(
                videos=(video,), bgm=None, skipped=(), timeline_duration_seconds=1
            ),
            EditingOutputSettingsV2(),
            staging_path=tmp_path / "cut.mp4",
        )
    assert exc.value.code == "editing_timeline_duration_invalid"


@pytest.mark.parametrize("use_bgm", [False, True], ids=["native", "soundtrack"])
def test_trimmed_fade_starts_at_the_cut_for_picture_and_sound(
    tmp_path: Path,
    media_tools: tuple[str, str],
    use_bgm: bool,
) -> None:
    ffmpeg, ffprobe = media_tools
    source = tmp_path / "source.mp4"
    create_source(ffmpeg, source, fps=30, seconds=2)
    item = resolved_inputs(source, clip_count=1).videos[0]
    video = replace(
        item,
        video_entry=EditingVideoEntryV2(
            asset_id=item.asset.asset_id,
            trim_start_seconds=1,
            trim_end_seconds=2,
            transition="fade",
            transition_duration_seconds=0.2,
            preserve_native_audio=not use_bgm,
        ),
    )
    bgm = None
    if use_bgm:
        bgm = replace(
            item,
            video_entry=None,
            bgm_entry=EditingBgmEntryV2(
                asset_id="soundtrack",
                trim_start_seconds=1,
                trim_end_seconds=2,
                volume=1,
                fade_in_seconds=0.2,
                fade_out_seconds=0.2,
            ),
        )
    result = AgentCanvasCompositionRenderer(
        Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe), encoder="libx264"
    ).render(
        ResolvedEditingInputs(videos=(video,), bgm=bgm, skipped=(), timeline_duration_seconds=1),
        EditingOutputSettingsV2(fps=30),
        staging_path=tmp_path / "cut.mp4",
    )
    rgb = pixels(ffmpeg, result.output_path)
    assert len(rgb) == 30 * 3
    assert min(rgb[2 : 24 * 3 : 3]) > 200
    assert 0 < max(rgb[-3:]) < 80
    samples = array("h", decode(ffmpeg, result.output_path, "-vn", "-ac", "1", "-f", "s16le"))
    assert max(samples[12000:36000]) > 1500
    assert max(samples[47000:48000]) < 1000
    if use_bgm:
        assert max(samples[:1000]) < 1000


def test_cfr_renderer_invalidates_legacy_export_fingerprint(
    media_tools: tuple[str, str],
) -> None:
    ffmpeg, ffprobe = media_tools
    renderer = AgentCanvasCompositionRenderer(
        Settings(ffmpeg_path=ffmpeg, ffprobe_path=ffprobe),
        encoder="libx264",
    )
    # Keep the toolchain, manifest and resolved inputs unchanged: only the renderer
    # contract should prevent reuse of a completed export with a zero-duration tail.
    payload = renderer.fingerprint_payload()

    manifest = EditingManifestV2(timeline_duration_seconds=15).model_dump(mode="json")
    inputs = ResolvedEditingInputs(videos=(), bgm=None, skipped=(), timeline_duration_seconds=15)
    current = _fingerprint(manifest, inputs, payload)
    assert current == _fingerprint(manifest, inputs, payload)
    for version in (2, 3, 4):
        legacy_payload = {**payload, "contract": f"agent-canvas-composition-renderer-v{version}"}
        assert current != _fingerprint(manifest, inputs, legacy_payload)
