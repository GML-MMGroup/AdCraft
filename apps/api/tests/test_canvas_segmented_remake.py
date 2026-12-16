import json
import subprocess
from types import SimpleNamespace

import pytest

from app.services.canvas_remake_segments import plan_remake, cut_segment
from app.services.canvas_remake_frames import probe_video

FAST = "volcengine_ark:doubao-seedance-2-0-fast-260128"
SETTINGS = SimpleNamespace(ffmpeg_path="ffmpeg", ffprobe_path="ffprobe")


def model(ref=FAST, maximum=15):
    return SimpleNamespace(
        model_ref=ref,
        display_name="Seedance Fast",
        capability_metadata={
            "accepted_input_types": ["video"],
            "duration_range_seconds": [4, maximum],
            "supports_native_audio": True,
            "default_parameters": {"resolution": "720p"},
        },
    )


@pytest.mark.parametrize(
    ("seconds", "generated"),
    [
        (15.2, [15]),
        (15.201, [8, 8]),
        (16, [8, 8]),
        (29.51263, [15, 15]),
        (30, [15, 15]),
        (31, [11, 10, 10]),
        (46.2, [12, 12, 12, 11]),
    ],
)
def test_contiguous_balanced_segments(seconds, generated):
    plan = plan_remake(seconds, "9:16", model())
    assert [part.output_seconds for part in plan.segments] == generated
    cursor = 0
    for part in plan.segments:
        assert part.start_seconds == cursor
        assert 0 < part.end_seconds - cursor <= 15.2
        cursor = part.end_seconds
    assert cursor == seconds


def test_current_model_limits():
    assert len(plan_remake(29.5, "16:9", model("other:long", 30)).segments) == 1
    assert len(plan_remake(29.5, "16:9", model("other:short", 10)).segments) == 3
    with pytest.raises(ValueError):
        plan_remake(float("inf"), "16:9", model())


@pytest.mark.slow
@pytest.mark.media
def test_frame_accurate_cut_preserves_audio_and_orientation(tmp_path):
    source = tmp_path / "original.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=red:s=180x320:r=30:d=15[red];color=blue:s=180x320:r=30:d=14.5[blue];[red][blue]concat=n=2:v=1:a=0",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=29.5",
            "-c:v",
            "libx264",
            "-g",
            "250",
            "-c:a",
            "aac",
            str(source),
        ],
        check=True,
    )
    plan = plan_remake(*probe_video(source, SETTINGS), model())
    assert plan.aspect_ratio == "9:16"
    assert plan.output_resolution == "720x1280"
    for i, part in enumerate(plan.segments):
        result = tmp_path / f"clip-{i}.mp4"
        result.write_bytes(cut_segment(source, part, SETTINGS))
        seconds, aspect = probe_video(result, SETTINGS)
        assert aspect == "9:16"
        assert seconds == pytest.approx([15, 14.5][i], abs=0.05)
        data = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type",
                "-of",
                "json",
                str(result),
            ]
        )
        assert [s["codec_type"] for s in json.loads(data)["streams"]] == ["video", "audio"]
        pixel = subprocess.check_output(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                str(result),
                "-frames:v",
                "1",
                "-vf",
                "scale=1:1",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "-",
            ]
        )
        assert pixel[i * 2] > 220


def test_editor_trims_only_remake_inputs_and_is_idempotent():
    from unittest.mock import Mock
    from app.schemas.agent_canvas import CanvasBindingSourceNodeV2
    from app.schemas.agent_canvas_editing import EditingNodeContentV2
    from app.services.agent_canvas_editing_default_export import EditingDefaultExportCoordinator

    bindings = [
        SimpleNamespace(
            binding_id=f"b{i}",
            enabled=True,
            metadata=metadata,
            source=CanvasBindingSourceNodeV2(kind="node_output", source_node_id=f"n{i}"),
        )
        for i, metadata in enumerate(
            [{"remake_duration_seconds": 14.51263}, {}, {"remake_duration_seconds": 15}]
        )
    ]
    content = EditingNodeContentV2.model_validate(
        {"manifest": {"video_entries": [{"binding_id": b.binding_id} for b in bindings]}}
    )
    editor = SimpleNamespace(node_id="edit", structured_content=content.model_dump())
    workflow = SimpleNamespace(
        workflow_id="wf",
        revision=1,
        bindings=bindings,
        nodes=[editor]
        + [SimpleNamespace(node_id=f"n{i}", output_asset_id=f"a{i}") for i in range(3)],
    )
    coordinator = Mock()
    coordinator._asset.side_effect = lambda key: SimpleNamespace(
        duration_seconds={"a0": 15, "a1": 10, "a2": 14.99}[key]
    )
    assert EditingDefaultExportCoordinator._prepare_timeline(coordinator, workflow, "edit")
    manifest = coordinator._nodes.update_manifest.call_args.args[2]
    assert manifest.timeline_duration_seconds == pytest.approx(39.50263)
    assert [e.timeline_start_seconds for e in manifest.video_entries] == pytest.approx(
        [0, 14.51263, 24.51263]
    )
    assert manifest.video_entries[0].trim_end_seconds == pytest.approx(14.51263)
    assert manifest.video_entries[1].trim_end_seconds is None
    editor.structured_content = {"manifest": manifest.model_dump()}
    assert not EditingDefaultExportCoordinator._prepare_timeline(coordinator, workflow, "edit")


@pytest.mark.integration
def test_clip_endpoint_revalidates_the_plan_and_reuses_existing_media(monkeypatch):
    from unittest.mock import Mock

    from fastapi import HTTPException
    from app.api.v2.endpoints import agent_canvas
    from app.schemas.agent_canvas import ProjectAssetSummaryV2
    from app.services.canvas_remake_segments import RemakeClipRequest

    runtime = Mock()
    cached = ProjectAssetSummaryV2(
        asset_id="part",
        version_id="v1",
        media_type="video",
        source_type="upload",
        display_name="Remake 1/2",
        status="ready",
        mime_type="video/mp4",
        media_url="/api/v2/assets/part/content",
        checksum="a" * 64,
    )
    runtime.assets.find_uploaded_asset.return_value = cached
    monkeypatch.setattr(
        agent_canvas, "_remake_source_plan", lambda *_: (None, plan_remake(29.5, "9:16", model()))
    )
    cut = Mock(side_effect=AssertionError("An immutable clip should only be encoded once"))
    monkeypatch.setattr(agent_canvas, "cut_segment", cut)
    request = RemakeClipRequest(
        asset_id="source", version_id="v1", model_ref=FAST, count=2, index=0
    )
    for patch in [{"count": 3}, {"index": 2}, {"model_ref": "changed"}]:
        with pytest.raises(HTTPException) as error:
            agent_canvas.create_remake_clip(
                "workflow", request.model_copy(update=patch), runtime, SETTINGS
            )
        assert error.value.status_code == 409
    runtime.assets.find_uploaded_asset.assert_not_called()
    assert agent_canvas.create_remake_clip("workflow", request, runtime, SETTINGS).asset == cached
    cut.assert_not_called()
    runtime.assets.upload_bytes.assert_not_called()
