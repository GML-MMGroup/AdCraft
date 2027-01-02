"""Publication, reuse and concurrent source changes with real editor exports."""

from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import sqlite3
from uuid import uuid4

from alembic import command
import pytest
from sqlalchemy import delete, insert, select, update

from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.models import (
    AgentCanvasEditingExportCommitRow as Commit,
    AgentCanvasEditingExportRow as Export,
    AssetVersionRow as Version,
)
from app.persistence.project_deletion_repository import storage_key_is_referenced
from app.services.agent_canvas_composition_renderer import AgentCanvasCompositionRenderer
from app.services.agent_canvas_editing_commit import AgentCanvasEditingExportCommitService
from app.services.agent_canvas_orphan_objects import AgentCanvasOrphanObjectCleanup
from app.services.v2_storage_adapter import StorageAdapter
from test_codex_acceptance import clip, item, make, ok
from test_codex_executor_settings import BEFORE, AFTER, alembic
from test_codex_projects_film import _queue_export
from test_codex_projects_tasks import _claim, _export, _get, _ids, _plan, _run, _submit, _versions
from test_codex_tasks_helpers import Canvas, canvas as canvas
from test_codex_tasks_publication import _content, _purge

pytestmark = [pytest.mark.integration, pytest.mark.media]


def test_pending_export_key_migration_round_trip(tmp_path):
    path = tmp_path / "editor.sqlite3"
    config = alembic(path)
    command.upgrade(config, BEFORE)
    for migrate, target in [
        (command.upgrade, AFTER),
        (command.downgrade, BEFORE),
        (command.upgrade, AFTER),
    ]:
        migrate(config, target)
        with sqlite3.connect(path) as db:
            columns = {
                row[1] for row in db.execute("PRAGMA table_info(agent_canvas_editing_exports)")
            }
        assert ("pending_storage_key" in columns) == (target == AFTER)
        assert ("work_files_json" in columns) == (target == AFTER)


def _cut(canvas, video):
    nodes = _ids(_plan(canvas, clip(1, 1), item("film", "film", "clip1")))
    source = nodes["clip1"]
    _run(canvas, source)
    _submit(canvas, _claim(canvas, source), video)
    ok(canvas.client.post(canvas.url + "/film/assemble", json={}))
    return source, nodes["film"]


def _start(canvas, editor, revision=None):
    if revision is None:
        revision = _get(canvas, f"/nodes/{editor}")["structured_content"]["manifest"][
            "manifest_revision"
        ]
    return ok(
        canvas.client.post(
            f"{canvas.url}/nodes/{editor}/export",
            headers={"Idempotency-Key": uuid4().hex},
            json={"expected_manifest_revision": revision},
        )
    )["export_id"]


def test_purging_another_project_cannot_unlink_an_export_between_prepare_and_commit(
    canvas, tmp_path, monkeypatch
):
    video = make(tmp_path / "blue.mp4", seconds=1.2)
    _, a = _cut(canvas, video)
    exported = _export(canvas, a)["export"]
    original = _content(canvas.client, exported).content
    other = Canvas(canvas.client, canvas.settings)
    try:
        _, b = _cut(other, video)
        commit = AgentCanvasEditingExportCommitService.commit
        exists = []

        def purge(service, command):
            if command.outcome == "completed":
                path = StorageAdapter(canvas.settings.media_data_dir).resolve_local_path(
                    command.prepared_object.storage_key
                )
                assert path.read_bytes() == original
                _purge(canvas)
                exists.append(path.exists())
            return commit(service, command)

        monkeypatch.setattr(AgentCanvasEditingExportCommitService, "commit", purge)
        job = _start(other, b)
        assert exists == [True]
        assert other.runtime.editing_export_repository.get(job).status == "completed"
        film = _get(other, "/film")
        assert film["state"] == "final"
        assert _content(other.client, film["export"]).content == original
        assert _start(other, b) == job
    finally:
        other.runtime.database.dispose()


@pytest.mark.parametrize("ending", ["failed", "cancelled", "restart"])
def test_pending_export_reference_is_released_at_terminal_commit(
    canvas, tmp_path, monkeypatch, ending
):
    _, editor = _cut(canvas, make(tmp_path / "video.mp4", seconds=1.2))
    commit = AgentCanvasEditingExportCommitService.commit
    runtime = canvas.runtime
    jobs = []

    class Interrupted(BaseException):
        pass

    def interrupt(service, command):
        if command.outcome == "completed":
            key = command.prepared_object.storage_key
            with runtime.database.engine.connect() as conn:
                jobs.append((command.export_id, key, storage_key_is_referenced(conn, key)))
            if ending == "restart":
                raise Interrupted()
            if ending == "cancelled":
                runtime.editing_export_repository.request_cancel(
                    command.export_id, now=datetime.now(timezone.utc)
                )
            raise ValueError("Injected before commit")
        return commit(service, command)

    with monkeypatch.context() as patch:
        patch.setattr(AgentCanvasEditingExportCommitService, "commit", interrupt)
        if ending == "restart":
            job = _queue_export(runtime, canvas.workflow_id, editor)
            with pytest.raises(Interrupted):
                runtime.editing_exports.resume(job)
        else:
            _start(canvas, editor)
    ((job, key, protected),) = jobs
    assert protected
    if ending == "restart":
        with runtime.database.engine.begin() as conn:
            conn.execute(
                update(Export)
                .where(Export.export_id == job)
                .values(
                    lease_expires_at=(datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
                )
            )
        runtime.editing_exports.resume_active()
    assert runtime.editing_export_repository.get(job).status == (
        "completed" if ending == "restart" else ending
    )
    with runtime.database.engine.connect() as conn:
        assert (
            conn.scalar(select(Export.pending_storage_key).where(Export.export_id == job)) is None
        )
        assert storage_key_is_referenced(conn, key) == (ending == "restart")


def test_an_export_accepted_before_an_update_is_finished(canvas, tmp_path, monkeypatch):
    _, editor = _cut(canvas, make(tmp_path / "video.mp4", seconds=1.2))
    identity = AgentCanvasCompositionRenderer.fingerprint_payload

    def earlier(renderer):
        return {**identity(renderer), "contract": "agent-canvas-composition-renderer-v4"}

    with monkeypatch.context() as before:
        before.setattr(AgentCanvasCompositionRenderer, "fingerprint_payload", earlier)
        job = _queue_export(canvas.runtime, canvas.workflow_id, editor)
    canvas.runtime.editing_exports.resume(job)
    export = canvas.runtime.editing_export_repository.get(job)
    assert export.status == "completed", export.error


@pytest.mark.parametrize("cause", ["restore", "missing_file", "missing_receipt"])
def test_reuse_requires_the_current_export_version_and_its_file(canvas, tmp_path, cause):
    source, editor = _cut(canvas, make(tmp_path / "red.mp4", seconds=1.2))
    first = _export(canvas, editor)["export"]
    _run(canvas, source)
    _submit(canvas, _claim(canvas, source), make(tmp_path / "green.mp4", number=2, seconds=1.2))
    green = _export(canvas, editor)["export"]
    assert _start(canvas, editor) == green["export_id"]
    revision = _get(canvas, f"/nodes/{editor}")["structured_content"]["manifest"][
        "manifest_revision"
    ]
    expected = _content(canvas.client, green).content
    if cause == "restore":
        ok(
            canvas.client.post(
                f"{canvas.url}/nodes/{editor}/versions/{first['version_id']}/restore",
                json={"expected_current_version_id": green["version_id"]},
            )
        )
        assert not ok(canvas.client.post(canvas.url + "/film/assemble", json={}))["changed"]
    elif cause == "missing_receipt":
        with canvas.runtime.database.engine.begin() as conn:
            conn.execute(delete(Commit).where(Commit.export_id == green["export_id"]))
    else:
        canvas.runtime.assets.resolve_asset_path(green["asset_id"]).unlink()
    new_job = _start(canvas, editor, revision)
    assert new_job != green["export_id"]
    film = _get(canvas, "/film")
    assert film["state"] == "final" and film["export"]["export_id"] == new_job
    assert _content(canvas.client, film["export"]).content == expected
    assert _start(canvas, editor) == new_job


@pytest.mark.parametrize("provider, prior", [(False, False), (False, True), (True, False)])
def test_clip_redo_before_export_commit_cannot_publish_the_old_picture(
    canvas, tmp_path, monkeypatch, provider, prior
):
    source, editor = _cut(canvas, make(tmp_path / "red.mp4", seconds=1.2))
    if prior:
        _export(canvas, editor)
        _run(canvas, source)
        _submit(canvas, _claim(canvas, source), make(tmp_path / "other.mp4", number=3, seconds=1.2))
    previous = _versions(canvas, editor)
    replacement = make(tmp_path / "green.mp4", number=2, seconds=1.2)
    commit = AgentCanvasEditingExportCommitService.commit
    replaced = []

    def redo(service, command):
        if command.outcome == "completed":
            _run(canvas, source)
            replaced.append(_submit(canvas, _claim(canvas, source), replacement))
            if provider:
                canvas.executor("provider")
        return commit(service, command)

    with monkeypatch.context() as patch:
        patch.setattr(AgentCanvasEditingExportCommitService, "commit", redo)
        job = _start(canvas, editor)
    assert len(replaced) == 1
    result = canvas.runtime.editing_export_repository.get(job)
    if provider:
        assert result.status == "completed"
        assert _versions(canvas, editor)[0]["asset_id"] == result.output_asset_id
        assert _get(canvas, f"/nodes/{editor}")["structured_content"]["dirty"]
        assert _get(canvas, "/film")["state"] == "preview"
        return
    assert result.status == "failed"
    assert result.error.code == "editing_export_stale"
    assert _versions(canvas, editor) == previous
    assert _get(canvas, f"/nodes/{editor}")["structured_content"]["dirty"]
    assert _get(canvas, "/film")["state"] != "final"
    _export(canvas, editor)


@pytest.mark.parametrize("cleanup", ["library", "orphan"])
def test_object_cleanup_respects_pending_exports(canvas, tmp_path, monkeypatch, cleanup):
    _, editor = _cut(canvas, make(tmp_path / "video.mp4", seconds=1.2))
    commit = AgentCanvasEditingExportCommitService.commit
    observed = []

    def cleanup_then_commit(service, command):
        if command.outcome == "completed":
            root = canvas.settings.media_data_dir
            path = StorageAdapter(root).resolve_local_path(command.prepared_object.storage_key)
            if cleanup == "library":
                asset = ok(
                    canvas.client.post(
                        canvas.url + "/assets/upload",
                        headers={"Idempotency-Key": uuid4().hex},
                        data={"metadata": json.dumps({"media_type": "video", "title": "Copy"})},
                        files={"file": ("copy.mp4", path.read_bytes(), "video/mp4")},
                    )
                )["asset"]
                canvas.runtime.assets.delete_asset(asset["asset_id"])
            else:
                AgentCanvasOrphanObjectCleanup(
                    root,
                    V2AssetLibraryRepository(canvas.runtime.database),
                    grace_period=timedelta(0),
                ).run()
            observed.append(path.exists())
        return commit(service, command)

    monkeypatch.setattr(AgentCanvasEditingExportCommitService, "commit", cleanup_then_commit)
    _start(canvas, editor)
    assert observed == [True]


def test_export_uses_the_visible_input_even_when_a_newer_take_is_staged(canvas, tmp_path):
    source, editor = _cut(canvas, make(tmp_path / "selected.mp4", seconds=1.2))
    selected = _versions(canvas, source)[0]
    storage = StorageAdapter(canvas.settings.media_data_dir)
    staged = make(tmp_path / "staged.mp4", number=2, seconds=1.2)
    digest = sha256(staged.read_bytes()).hexdigest()
    size = staged.stat().st_size
    key = storage.publish_verified_file(staged, digest, "mp4")
    with canvas.runtime.database.engine.begin() as conn:
        initial = (
            conn.execute(select(Version).where(Version.version_id == selected["version_id"]))
            .mappings()
            .one()
        )
        conn.execute(
            insert(Version).values(
                {
                    **initial,
                    "version_id": "staged",
                    "version_no": 2,
                    "storage_key": key,
                    "sha256": digest,
                    "size_bytes": size,
                }
            )
        )
    assert _get(canvas, f"/nodes/{source}")["output_asset_version_id"] == selected["version_id"]
    manifest = canvas.runtime.editing_nodes.content(canvas.workflow_id, editor).manifest
    (media,) = canvas.runtime.editing_exports._inputs.resolve(
        canvas.workflow_id, editor, manifest
    ).videos
    assert media.asset.version_id == selected["version_id"]
    assert media.path.read_bytes() == _content(canvas.client, selected).content
    _export(canvas, editor)

    # An asset-only entry selects the latest file independently of the pinned node.
    direct = manifest.model_dump(mode="json")
    direct["video_entries"][0].update(binding_id=None, asset_id=selected["asset_id"])
    ok(
        canvas.client.patch(
            f"{canvas.url}/nodes/{editor}",
            headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
            json={"structured_content": {"manifest": direct}},
        )
    )
    _start(canvas, editor)
    film = _get(canvas, "/film")
    assert film["export"]["is_current"]
    assert "clip_not_on_timeline" in {p["code"] for p in film["problems"]}
