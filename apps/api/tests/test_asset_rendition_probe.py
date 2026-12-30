"""Restrictions on local media after it reaches the canvas."""

from pathlib import Path
import subprocess

import pytest

from app.services.agent_canvas_assets import deterministic_media_facts_probe
from app.services.agent_canvas_film_sources import _audible, _probe_cached
from app.services.v2_asset_renditions import V2AssetRenditionService
from app.services.v2_final_composition_renderer import V2MediaProbe
from test_agent_canvas_editing_cfr import create_source, media_tools as media_tools, run_tool


def test_probe_timeout_returns_a_media_error(monkeypatch):
    def expire(command, **options):
        raise subprocess.TimeoutExpired(command, options.get("timeout"))

    monkeypatch.setattr(subprocess, "run", expire)
    path = Path("unreadable.mp4")
    result = V2MediaProbe()(path, "video")
    assert result.path == path and result.media_type == "video"
    assert result.error and "timed out" in result.error


@pytest.mark.integration
@pytest.mark.media
def test_publication_film_and_renditions_use_bounded_local_inputs(
    tmp_path, media_tools, monkeypatch
):
    ffmpeg, ffprobe = media_tools
    video = tmp_path / "clip.mp4"
    image = tmp_path / "still.png"
    create_source(ffmpeg, video, fps=24, seconds=1)
    run_tool([ffmpeg, "-v", "error", "-i", str(video), "-frames:v", "1", str(image)])
    calls = []
    run = subprocess.run

    def record(command, **options):
        calls.append((command, options.get("timeout")))
        return run(command, **options)

    monkeypatch.setattr(subprocess, "run", record)
    assert deterministic_media_facts_probe(image, "image").width == 64
    assert _probe_cached(ffprobe, video, "video").has_audio
    assert _audible(ffmpeg, video, 0.1, 0.8)
    renditions = V2AssetRenditionService(tmp_path, ffmpeg_path=ffmpeg)
    for source, kind, media in ((image, "preview", "image"), (video, "poster", "video")):
        result = renditions.ensure(
            source, asset_id=kind, version_id="v1", media_type=media, kind=kind
        )
        assert result.path.is_file()
    assert len(calls) == 5
    for command, timeout in calls:
        index = command.index("-i") if "-i" in command else len(command) - 1
        assert command[index - 2 : index] == ["-protocol_whitelist", "file"]
        assert timeout and 0 < timeout <= 30
