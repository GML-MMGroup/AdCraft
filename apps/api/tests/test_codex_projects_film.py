"""Film acceptance against the public API, real SQLite versions and local FFmpeg."""

from datetime import datetime, timedelta, timezone
from fractions import Fraction
from itertools import accumulate
import json
from pathlib import Path
import subprocess
import time
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, insert, select, update

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.main import create_app
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.models import (
    AgentCanvasCodexPlanItemRow,
    AgentCanvasCodexTaskRow,
    AgentCanvasEditingExportRow,
    AgentCanvasNodeRow,
    AssetVersionRow,
)
from app.schemas.agent_canvas_editing import EditingExportRequestV2
from app.services.persistence_bootstrap import PersistenceBootstrapService
from app.services import agent_canvas_film_sources
from app.services import agent_canvas_asset_reference_resolver
from app.services import v2_storage_adapter
from codex_projects_helpers import apply_plan
from codex_projects_helpers import project as project


pytestmark = [pytest.mark.integration, pytest.mark.media]


def _tool(*command):
    result = subprocess.run(command, capture_output=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return result.stdout


def _clip(settings, folder, seconds, *, fps=25, color="red", audio=False):
    path = folder / f"{uuid4().hex}.mp4"
    # Keep motion in the edges and a known colour in the centre of every frame.
    source = (
        f"testsrc2=size=96x64:rate={fps}:duration={seconds},"
        f"drawbox=x=20:y=12:w=56:h=40:color={color}:t=fill"
    )
    tone = ["-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}"] if audio else []
    _tool(
        settings.ffmpeg_path,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        source,
        *tone,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        str(path),
    )
    return path


def _publish(runtime, wf, node_id, path: Path, **metadata):
    node = runtime.workflows.get_node(wf, node_id)
    asset = runtime.assets.publish_generated_bytes(
        wf,
        node_id=node_id,
        execution_id=uuid4().hex,
        filename=path.name,
        mime_type="video/mp4" if path.suffix == ".mp4" else "audio/wav",
        content=path.read_bytes(),
        fingerprint=uuid4().hex,
        publication_metadata={"provider": "codex", "model_id": "test-fixture", **metadata},
    )
    runtime.workflows.update_node(
        node.model_copy(
            update={
                "output_asset_id": asset.asset_id,
                "status": "ready",
                "revision": node.revision + 1,
                "updated_at": datetime.now(timezone.utc),
            }
        ),
        expected_revision=runtime.workflows.get_workflow(wf).revision,
    )
    return asset


def _plan(client, wf, seconds, *, music=False, keyframes=False):
    items = [
        {
            "purpose": "clip",
            "item_key": f"clip-{index}",
            "title": f"Shot {index}",
            "shot": {"number": index, "seconds": length},
            "prompt": "Move the camera.",
        }
        for index, length in enumerate(seconds, 1)
    ]
    if music:
        items.append(
            {
                "purpose": "music",
                "item_key": "music",
                "title": "Score",
                "seconds": sum(seconds),
                "prompt": "Music.",
            }
        )
    items.append(
        {
            "purpose": "film",
            "item_key": "film",
            "title": "Edit",
            "inputs": [{"item_key": item["item_key"]} for item in reversed(items)],
        }
    )
    if keyframes:
        for index, length in enumerate(seconds, 1):
            key = f"frame-{index}"
            items[index - 1]["inputs"] = [{"item_key": key}]
            items.append(
                {
                    "purpose": "keyframe",
                    "item_key": key,
                    "title": key,
                    "shot": {"number": index, "seconds": length},
                    "prompt": "Grid.",
                }
            )
    return apply_plan(client, wf, items, target_seconds=sum(seconds))


def _get(client, wf):
    response = client.get(f"/api/v2/workflows/{wf}/film")
    assert response.status_code == 200, response.text
    return response.json()


def _assemble(client, wf, **options):
    response = client.post(f"/api/v2/workflows/{wf}/film/assemble", json=options)
    assert response.status_code == 200, response.text
    return response.json()


def _problems(film):
    return {problem["code"] for problem in film["problems"] if problem["severity"] == "blocking"}


def _export(client, runtime, wf, editor):
    path = f"/api/v2/workflows/{wf}/nodes/{editor}"
    node = client.get(path).json()
    revision = node["structured_content"]["manifest"]["manifest_revision"]
    accepted = client.post(
        f"{path}/export",
        json={"expected_manifest_revision": revision},
        headers={"Idempotency-Key": uuid4().hex},
    )
    assert accepted.status_code == 202, accepted.text
    assert accepted.json()["skipped_inputs"] == []
    exported = runtime.editing_export_repository.get(accepted.json()["export_id"])
    assert exported.status == "completed", exported.error
    return runtime.assets.resolve_asset_path(exported.output_asset_id)


def test_missing_shots_keep_their_slots_and_require_an_explicit_preview(project, tmp_path):
    client, runtime, wf, settings = project
    assert "no_shots" in _problems(_get(client, wf))
    ids = _plan(client, wf, [1, 2, 1], music=True)
    _publish(runtime, wf, ids["clip-2"], _clip(settings, tmp_path, 2.1))
    with runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == ids["clip-3"])
            .values(status="working")
        )
    before = _get(client, wf)
    assert before["missing_shot_numbers"] == [1, 3]
    assert {"music_missing", "clip_missing", "clip_not_ready", "clip_not_on_timeline"} <= _problems(
        before
    )
    refusal = client.post(f"/api/v2/workflows/{wf}/film/assemble", json={})
    assert refusal.status_code == 409
    assert refusal.json()["detail"]["code"] == "film_shots_missing"
    assert refusal.json()["detail"]["details"]["missing_shot_numbers"] == [1, 3]
    assert _get(client, wf) == before
    preview = _assemble(client, wf, allow_incomplete=True)["film"]
    assert preview["timeline_seconds"] == 2.0
    assert preview["shots"][1]["timeline_start_seconds"] == 1.0
    assert {
        "sound_missing",
        "timeline_gap",
        "timeline_length_wrong",
        "export_missing",
    } <= _problems(preview)
    assert preview["sound"]["silent"] and preview["state"] == "incomplete"
    _export(client, runtime, wf, ids["film"])
    assert _get(client, wf)["state"] == "preview"
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 0.8))
    assert "clip_too_short" in _problems(_get(client, wf))


def test_manual_changes_detect_wrong_length_order_and_old_exports(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1, 1])
    for key in ("clip-1", "clip-2"):
        _publish(runtime, wf, ids[key], _clip(settings, tmp_path, 1.2, audio=True))
    assert _assemble(client, wf)["film"]["sound"]["shots_with_sound"] == [1, 2]
    editor = ids["film"]
    path = f"/api/v2/workflows/{wf}"
    manifest = client.get(f"{path}/nodes/{editor}").json()["structured_content"]["manifest"]
    first, second = manifest["video_entries"]
    first.update(timeline_start_seconds=1.0, trim_end_seconds=0.5)
    second.update(timeline_start_seconds=0.0)
    manifest["timeline_duration_seconds"] = 1.5
    changed = client.patch(
        f"{path}/nodes/{editor}",
        json={"structured_content": {"manifest": manifest}},
        headers={"If-Match": client.get(path).headers["etag"]},
    )
    assert changed.is_success, changed.text
    _export(client, runtime, wf, editor)
    preview = _get(client, wf)
    assert preview["state"] == "preview"
    assert {
        "clip_length_wrong",
        "clip_order_wrong",
        "timeline_length_wrong",
        "export_length_wrong",
    } <= _problems(preview)
    fixed = _assemble(client, wf)["film"]
    assert "export_outdated" in _problems(fixed)
    assert fixed["state"] == "preview" and not fixed["export"]["is_current"]


def test_a_film_that_is_finished_during_an_edit_is_kept(project, tmp_path, monkeypatch):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1])
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1.2, audio=True))
    _assemble(client, wf)
    path = f"/api/v2/workflows/{wf}"
    editor = f"{path}/nodes/{ids['film']}"
    manifest = client.get(editor).json()["structured_content"]["manifest"]
    manifest["video_entries"][0]["volume"] = 0.5
    save = AgentCanvasWorkflowRepository.update_node
    exports = [ids["film"]]

    def save_after_the_export(*args, **kwargs):
        if exports:
            _export(client, runtime, wf, exports.pop())
        return save(*args, **kwargs)

    monkeypatch.setattr(AgentCanvasWorkflowRepository, "update_node", save_after_the_export)
    changed = client.patch(
        editor,
        json={"structured_content": {"manifest": manifest}},
        headers={"If-Match": client.get(path).headers["etag"]},
    )
    assert changed.is_success, changed.text
    node = client.get(editor).json()
    assert node["structured_content"]["manifest"]["video_entries"][0]["volume"] == 0.5
    film = _get(client, wf)
    assert node["output_asset_id"] and node["output_asset_id"] == film["export"]["asset_id"]
    assert _problems(film) == {"export_outdated"}


def test_local_composition_is_never_final_and_silent_film_is_blocked(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1])
    asset = _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1.2))
    now = datetime.now(timezone.utc).isoformat()
    with runtime.database.engine.begin() as conn:
        conn.execute(
            insert(AgentCanvasCodexTaskRow).values(
                workflow_id=wf,
                node_id=ids["clip-1"],
                attempt_no=1,
                task_id="local",
                execution_id="run",
                member_id="member",
                status="succeeded",
                kind="video",
                input_version="a" * 64,
                brief_json="{}",
                created_at=now,
                updated_at=now,
                version_id=asset.version_id,
                asset_id=asset.asset_id,
                result_json=json.dumps(
                    {
                        "execution": {
                            "method": "local_composition",
                            "agent": {"role": "video", "label": "fixture"},
                            "tool": "ffmpeg",
                        },
                        "submitted_at": now,
                        "asset_id": asset.asset_id,
                        "version_id": asset.version_id,
                    }
                ),
            )
        )
    assembly = _assemble(client, wf)["film"]
    assert assembly["shots"][0]["clip_method"] == "local_composition"
    assert _problems(assembly) == {"clip_is_local_composition", "export_missing"}
    assert any(
        problem["code"] == "sound_missing" and problem["severity"] == "notice"
        for problem in assembly["problems"]
    )
    _export(client, runtime, wf, ids["film"])
    assert _get(client, wf)["state"] == "preview"


def test_director_storyboard_uses_connected_clips_in_binding_order(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1, 1], keyframes=True)
    for key in ("clip-1", "clip-2"):
        _publish(runtime, wf, ids[key], _clip(settings, tmp_path, 1, audio=True))
    with runtime.database.engine.begin() as conn:
        conn.execute(
            delete(AgentCanvasCodexPlanItemRow).where(AgentCanvasCodexPlanItemRow.workflow_id == wf)
        )
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.workflow_id == wf)
            .values(metadata_json="{}")
        )
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id.in_([ids["frame-1"], ids["frame-2"]]))
            .values(creative_role="storyboard_sequence")
        )
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id.in_([ids["clip-1"], ids["clip-2"]]))
            .values(creative_role="storyboard_video")
        )
    film = _assemble(client, wf, editing_node_id=ids["film"])["film"]
    assert [shot["clip_node_id"] for shot in film["shots"]] == [ids["clip-2"], ids["clip-1"]]
    assert [shot["keyframe_node_id"] for shot in film["shots"]] == [ids["frame-2"], ids["frame-1"]]
    assert film["state"] == "ready_to_export"


def test_implicit_editor_and_silent_audio_track(project, tmp_path):
    client, runtime, wf, settings = project
    ids = apply_plan(
        client,
        wf,
        [
            {
                "item_key": "shot",
                "purpose": "clip",
                "title": "First shot",
                "prompt": "Tracking.",
                "shot": {"number": 1, "seconds": 1},
                "needs_audio": True,
            }
        ],
    )
    path = tmp_path / "silent.mp4"
    _tool(
        settings.ffmpeg_path,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=64x64:d=1",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=d=1",
        "-c:v",
        "libx264",
        str(path),
    )
    _publish(runtime, wf, ids["shot"], path)
    assert not _get(client, wf)["editing_node_id"]
    film = _assemble(client, wf)["film"]
    assert film["editing_node_id"] and film["shots"][0]["clip_has_audio"]
    assert film["sound"]["silent"]
    assert _problems(film) == {"sound_missing", "export_missing"}
    assert not _assemble(client, wf)["changed"]


def test_a6_six_shots_export_reopen_and_redo(project, tmp_path):
    client, runtime, wf, settings = project
    seconds = [4, 4, 5, 6, 6, 5]
    ids = _plan(client, wf, seconds, music=True)
    colors = ["red", "lime", "blue", "yellow", "magenta", "cyan"]
    media = []
    for index, (duration, fps, color) in enumerate(
        zip(seconds, [24, 25, 30, 48, 50, 60], colors, strict=True), 1
    ):
        # The second clip is one frame short. The other five overrun their slots.
        length = duration - 0.04 if index == 2 else duration + 0.05
        source = _clip(settings, tmp_path, length, fps=fps, color=color)
        media.append(_publish(runtime, wf, ids[f"clip-{index}"], source))
    assert all(
        asset.duration_seconds != duration for asset, duration in zip(media, seconds, strict=True)
    )
    assert _assemble(client, wf)["film"]["state"] == "incomplete"
    music = tmp_path / "test.wav"
    _tool(
        settings.ffmpeg_path,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=660:duration=30",
        str(music),
    )
    _publish(runtime, wf, ids["music"], music)
    assembly = _assemble(client, wf)
    assert assembly["changed"] and assembly["film"]["state"] == "ready_to_export"
    assert assembly["film"]["sound"]["music_on_timeline"]
    assert not _assemble(client, wf)["changed"]
    output = _export(client, runtime, wf, ids["film"])
    report = json.loads(
        _tool(
            settings.ffprobe_path,
            "-v",
            "error",
            "-count_frames",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            str(output),
        )
    )
    video = next(s for s in report["streams"] if s["codec_type"] == "video")
    audio = next(s for s in report["streams"] if s["codec_type"] == "audio")
    fps = int(Fraction(video["avg_frame_rate"]))
    assert fps == 30 and int(video["nb_read_frames"]) == fps * 30
    for stream in [video, audio, report["format"]]:
        assert float(stream["duration"]) == pytest.approx(30, abs=1 / fps)
    frames = _tool(
        settings.ffmpeg_path,
        "-v",
        "error",
        "-i",
        str(output),
        "-an",
        "-vf",
        "crop=16:16,scale=1:1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
    )
    # Check every picture, including both frames around every boundary.
    rgb = [tuple(channel > 128 for channel in frames[i : i + 3]) for i in range(0, len(frames), 3)]
    cuts = [i for i in range(1, len(rgb)) if rgb[i] != rgb[i - 1]]
    assert cuts == [time * fps for time in accumulate(seconds[:-1])]
    assert [rgb[i] for i in [0, *cuts]] == [
        (1, 0, 0),
        (0, 1, 0),
        (0, 0, 1),
        (1, 1, 0),
        (1, 0, 1),
        (0, 1, 1),
    ]

    app = create_app(settings=settings)
    app.state.settings = settings
    app.state.v2_persistence_state = PersistenceBootstrapService(settings).bootstrap()
    reopened = TestClient(app)
    try:
        final = _get(reopened, wf)
        assert final["state"] == "final", final["problems"]
        assert final["problems"] == [] and final["export"]["is_current"]
        canvas = reopened.get(f"/api/v2/workflows/{wf}").json()
        editor = next(node for node in canvas["nodes"] if node["node_id"] == ids["film"])
        assert editor["output_asset_id"] == final["export"]["asset_id"]
        assert [
            v["trim_end_seconds"] for v in editor["structured_content"]["manifest"]["video_entries"]
        ] == seconds
        assert (
            reopened.get(
                f"/api/v2/assets/{editor['output_asset_id']}/content?v={final['export']['version_id']}"
            ).content
            == output.read_bytes()
        )
    finally:
        reopened.close()

    # An identical file with a new version ID must still invalidate the old export.
    with runtime.database.engine.begin() as conn:
        old = (
            conn.execute(
                select(AssetVersionRow).where(AssetVersionRow.version_id == media[2].version_id)
            )
            .mappings()
            .one()
        )
        conn.execute(insert(AssetVersionRow).values({**old, "version_no": 2, "version_id": "redo"}))
    redo = _assemble(client, wf)
    assert not redo["changed"]
    assert redo["film"]["state"] == "preview"
    assert _problems(redo["film"]) == {"export_outdated"}
    assert redo["film"]["shots"][2]["clip_version_id"] == "redo"
    assert redo["film"]["shots"][1] == final["shots"][1]
    _export(client, runtime, wf, ids["film"])
    assert _get(client, wf)["state"] == "final"


def test_repeated_film_checks_use_immutable_facts(project, tmp_path, monkeypatch):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1], music=True)
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1.1, audio=True))
    music = tmp_path / "music.wav"
    _tool(settings.ffmpeg_path, "-v", "error", "-f", "lavfi", "-i", "sine=d=1", str(music))
    _publish(runtime, wf, ids["music"], music)
    _assemble(client, wf)
    _export(client, runtime, wf, ids["film"])
    started = time.perf_counter()
    first = _get(client, wf)
    first_seconds = time.perf_counter() - started

    def fail(*args, **kwargs):
        raise AssertionError("film polling must not probe or hash immutable media")

    monkeypatch.setattr(agent_canvas_film_sources.subprocess, "run", fail)
    monkeypatch.setattr(v2_storage_adapter, "_sha256", fail)
    monkeypatch.setattr(agent_canvas_asset_reference_resolver, "_sha256", fail)
    started = time.perf_counter()
    second = _get(client, wf)
    second_seconds = time.perf_counter() - started
    assert second == first
    assert second_seconds <= first_seconds * 2 + 0.5


def _tone(settings, folder, seconds=1, *, frequency=440):
    path = folder / f"{uuid4().hex}.wav"
    source = f"sine=frequency={frequency}:duration={seconds}"
    _tool(settings.ffmpeg_path, "-v", "error", "-f", "lavfi", "-i", source, str(path))
    return path


def _one_shot(client, wf, **sounds):
    """Plan one shot, its sounds by item key, and a film that names them all as inputs."""
    items = [
        {
            "item_key": "clip",
            "purpose": "clip",
            "title": "Shot",
            "prompt": "Move.",
            "shot": {"number": 1, "seconds": 1},
        },
        *(
            {"item_key": key, "purpose": kind, "title": key, "prompt": "Hello", "seconds": 1}
            for key, kind in sounds.items()
        ),
    ]
    inputs = [{"item_key": item["item_key"]} for item in items]
    items.append({"item_key": "film", "purpose": "film", "title": "Film", "inputs": inputs})
    return apply_plan(client, wf, items, target_seconds=1)


def _severity(film, code):
    return [problem["severity"] for problem in film["problems"] if problem["code"] == code]


def _queue_export(runtime, wf, editor):
    content = runtime.editing_nodes.content(wf, editor)
    return runtime.editing_exports.start(
        wf,
        editor,
        EditingExportRequestV2(expected_manifest_revision=content.manifest.manifest_revision),
        idempotency_key=uuid4().hex,
    ).export_id


def test_exporting_requires_the_current_cut_and_never_promotes_an_old_export(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _one_shot(client, wf)
    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1))
    assert not _assemble(client, wf)["film"]["exporting"]
    first = _queue_export(runtime, wf, ids["film"])
    film = _get(client, wf)
    assert film["exporting"] and _severity(film, "export_missing") == ["notice"]
    runtime.editing_exports.resume(first)
    film = _get(client, wf)
    assert not film["exporting"] and film["state"] == "final"

    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1, color="lime"))
    assert _severity(_get(client, wf), "export_outdated") == ["blocking"]
    second = _queue_export(runtime, wf, ids["film"])
    film = _get(client, wf)
    assert film["exporting"] and _severity(film, "export_outdated") == ["notice"]
    assert film["state"] == "preview" and not film["export"]["is_current"]

    # The manifest revision is unchanged, but the queued job has the wrong source version.
    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1, color="blue"))
    film = _get(client, wf)
    assert not film["exporting"] and _severity(film, "export_outdated") == ["blocking"]
    runtime.editing_exports.resume(second)
    assert runtime.editing_export_repository.get(second).status == "failed"
    assert not _get(client, wf)["exporting"]


def test_restoring_an_editor_with_a_shared_export_keeps_the_imported_video(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _one_shot(client, wf)
    url = f"/api/v2/workflows/{wf}"
    editor = f"{url}/nodes/{ids['film']}"
    exports = []
    for color in ("red", "lime"):
        _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1, color=color))
        _assemble(client, wf)
        _export(client, runtime, wf, ids["film"])
        exports.append(_get(client, wf)["export"])
    first, second = exports
    imported = client.post(
        f"{editor}/import-export",
        headers={"If-Match": client.get(url).headers["etag"], "Idempotency-Key": uuid4().hex},
        json={"export_id": second["export_id"], "position": {"x": 400, "y": 0}},
    )
    assert imported.status_code == 201, imported.text
    video = imported.json()["node"]["node_id"]
    restored = client.post(
        f"{editor}/versions/{first['version_id']}/restore",
        json={"expected_current_version_id": second["version_id"]},
    )
    assert restored.status_code == 200, restored.text
    current = next(v for v in restored.json()["versions"]["versions"] if v["is_current"])
    assert current["kind"] == "video" and current["asset_id"] != second["asset_id"]
    assert (
        client.get(f"{url}/nodes/{video}").json()["output_asset_version_id"] == second["version_id"]
    )
    assert _get(client, wf)["state"] == "preview"


def test_interrupted_export_recovers_after_its_lease_expires_after_restart(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _one_shot(client, wf)
    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1))
    _assemble(client, wf)
    job = _queue_export(runtime, wf, ids["film"])
    now = datetime.now(timezone.utc)
    lease = runtime.editing_export_repository.claim_lease(
        job, owner_id="interrupted", now=now, ttl=timedelta(hours=1)
    )
    reopened = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    try:
        reopened.editing_exports.resume_active()
        reopened.editing_default_exports.run_once()
        reopened.editing_export_repository.assert_current_lease(lease, now=now)
        running = _get(client, wf)
        with runtime.database.engine.begin() as conn:
            conn.execute(
                update(AgentCanvasEditingExportRow)
                .where(AgentCanvasEditingExportRow.export_id == job)
                .values(lease_expires_at=(now - timedelta(seconds=1)).isoformat())
            )
        reopened.editing_default_exports.run_once()
        assert reopened.editing_export_repository.get(job).status == "completed"
        assert running["exporting"] and _severity(running, "export_missing") == ["notice"]
        film = _get(client, wf)
        assert not film["exporting"] and film["state"] == "final"
    finally:
        reopened.database.dispose()


def test_voice_and_music_share_the_single_sound_track(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _one_shot(client, wf, narration="voice")
    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1.1, audio=True))
    film = _assemble(client, wf)["film"]
    # The clip's own sound does not replace the planned voice.
    assert film["sound"]["shots_with_sound"] == [1] and film["state"] == "incomplete"
    assert _severity(film, "voice_missing") == ["blocking"]
    _publish(runtime, wf, ids["narration"], _tone(settings, tmp_path, frequency=937))
    film = _assemble(client, wf)["film"]
    assert film["sound"]["music_node_id"] == ids["narration"]
    assert film["sound"]["music_on_timeline"] and film["state"] == "ready_to_export"

    ids = _one_shot(client, wf, narration="voice", score="music")
    film = _assemble(client, wf)["film"]
    assert film["sound"]["music_node_id"] == ids["score"]
    assert _severity(film, "music_missing") == ["blocking"]
    assert _severity(film, "voice_missing") == ["blocking"]
    _publish(runtime, wf, ids["score"], _tone(settings, tmp_path, frequency=220))
    _assemble(client, wf)
    _export(client, runtime, wf, ids["film"])
    film = _get(client, wf)
    assert film["state"] == "preview" and _severity(film, "voice_missing") == ["blocking"]
    message = next(p["message"] for p in film["problems"] if p["code"] == "voice_missing")
    assert all(term in message for term in ("score", "narration", "mix", "remove"))
    assert ids["score"] not in message and ids["narration"] not in message


@pytest.mark.parametrize("kind", ["voice", "music"])
def test_mix_has_to_name_the_other_planned_sound(project, tmp_path, kind):
    client, runtime, wf, settings = project
    ids = _one_shot(client, wf, line1=kind)
    ids.update(
        apply_plan(
            client,
            wf,
            [
                {
                    "item_key": "line2",
                    "purpose": kind,
                    "title": "Line two",
                    "prompt": "Hello",
                    "seconds": 1,
                }
            ],
        )
    )
    _publish(runtime, wf, ids["clip"], _clip(settings, tmp_path, 1.1))
    first = _publish(runtime, wf, ids["line1"], _tone(settings, tmp_path))
    film = _assemble(client, wf)["film"]
    assert film["sound"]["music_on_timeline"]
    assert _severity(film, f"{kind}_missing") == ["blocking"]
    second = _publish(runtime, wf, ids["line2"], _tone(settings, tmp_path, frequency=937))
    film = _assemble(client, wf)["film"]
    assert film["sound"]["music_node_id"] == ids["line1"]
    assert _severity(film, f"{kind}_missing") == ["blocking"]
    _publish(
        runtime,
        wf,
        ids["line1"],
        _tone(settings, tmp_path, frequency=330),
        codex_contains_version_ids=[first.version_id],
    )
    assert _severity(_assemble(client, wf)["film"], f"{kind}_missing") == ["blocking"]
    _publish(
        runtime,
        wf,
        ids["line1"],
        _tone(settings, tmp_path, frequency=660),
        codex_contains_version_ids=[first.version_id, second.version_id],
    )
    film = _assemble(client, wf)["film"]
    assert not _severity(film, f"{kind}_missing") and film["state"] == "ready_to_export"


def test_assembly_keeps_manual_settings_and_only_disables_other_clips(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1, 1], music=True)
    for key in ("clip-1", "clip-2"):
        _publish(runtime, wf, ids[key], _clip(settings, tmp_path, 1.6, audio=True))
    _publish(runtime, wf, ids["music"], _tone(settings, tmp_path, 3))
    assert _assemble(client, wf)["film"]["state"] == "ready_to_export"
    path = f"/api/v2/workflows/{wf}"
    uploaded = client.post(
        f"{path}/assets/upload",
        headers={"Idempotency-Key": "extra"},
        files={"file": ("a.mp4", _clip(settings, tmp_path, 1).read_bytes(), "video/mp4")},
        data={"metadata": json.dumps({"media_type": "video", "title": "Extra"})},
    )
    assert uploaded.status_code == 201, uploaded.text

    editor = f"{path}/nodes/{ids['film']}"
    manifest = client.get(editor).json()["structured_content"]["manifest"]
    first, second = manifest["video_entries"]
    first.update(volume=0.3, trim_start_seconds=0.4, trim_end_seconds=1.4)
    first["timeline_start_seconds"] = 1.0
    second.update(enabled=False, volume=0.6)
    extra = {**second, "binding_id": None, "asset_id": uploaded.json()["asset"]["asset_id"]}
    extra.update(enabled=True, timeline_start_seconds=0.0, trim_end_seconds=1.0)
    manifest["video_entries"] = [second, extra, first]
    music = manifest["bgm"]
    music.update(enabled=False, volume=0.5, fade_out_seconds=0.5, trim_end_seconds=2.0)
    changed = client.patch(
        editor,
        json={"structured_content": {"manifest": manifest}},
        headers={"If-Match": client.get(path).headers["etag"]},
    )
    assert changed.is_success, changed.text
    assert {"clip_not_on_timeline", "timeline_length_wrong", "music_missing"} <= _problems(
        _get(client, wf)
    )

    result = _assemble(client, wf)
    assert result["changed"] and result["film"]["state"] == "ready_to_export"
    placed = client.get(editor).json()["structured_content"]["manifest"]
    assert placed["video_entries"] == [
        {**first, "timeline_start_seconds": 0.0},
        {**second, "enabled": True, "timeline_start_seconds": 1.0},
        {**extra, "enabled": False},
    ]
    assert placed["bgm"] == {**music, "enabled": True}
    assert not _assemble(client, wf)["changed"]

    # Only a take that no longer reaches the chosen end goes back to its beginning.
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1.2, audio=True))
    _assemble(client, wf)
    entry = client.get(editor).json()["structured_content"]["manifest"]["video_entries"][0]
    assert entry["trim_start_seconds"] == 0.0 and entry["trim_end_seconds"] == 1.0
    assert entry["volume"] == 0.3


def test_assembly_preserves_a_manual_cut_to_the_end_of_the_clip(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1])
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 2))
    _assemble(client, wf)
    path = f"/api/v2/workflows/{wf}"
    editor = f"{path}/nodes/{ids['film']}"
    manifest = client.get(editor).json()["structured_content"]["manifest"]
    manifest["video_entries"][0].update(trim_start_seconds=1.0, trim_end_seconds=None)
    changed = client.patch(
        editor,
        json={"structured_content": {"manifest": manifest}},
        headers={"If-Match": client.get(path).headers["etag"]},
    )
    assert changed.is_success, changed.text
    assert _get(client, wf)["state"] == "ready_to_export"
    assert not _assemble(client, wf)["changed"]
    entry = client.get(editor).json()["structured_content"]["manifest"]["video_entries"][0]
    assert entry["trim_start_seconds"] == 1.0 and entry["trim_end_seconds"] is None

    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1.5))
    assert _assemble(client, wf)["changed"]
    entry = client.get(editor).json()["structured_content"]["manifest"]["video_entries"][0]
    assert entry["trim_start_seconds"] == 0.0 and entry["trim_end_seconds"] == 1.0


def test_silent_unrequested_film_can_be_final_with_a_notice(project, tmp_path):
    client, runtime, wf, settings = project
    ids = _plan(client, wf, [1])
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1.1))
    assembled = _assemble(client, wf)["film"]
    assert assembled["sound"]["silent"]
    assert any(
        problem["code"] == "sound_missing" and problem["severity"] == "notice"
        for problem in assembled["problems"]
    )
    _export(client, runtime, wf, ids["film"])
    final = _get(client, wf)
    assert final["state"] == "final"
    assert any(
        problem["code"] == "sound_missing" and problem["severity"] == "notice"
        for problem in final["problems"]
    )
