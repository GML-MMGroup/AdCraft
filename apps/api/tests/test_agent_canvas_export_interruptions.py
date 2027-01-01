"""Publication races and abrupt worker exits with real Editing exports."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import multiprocessing
import os
from threading import Event
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.main import _recover_agent_canvas_editing_exports
from app.persistence.agent_canvas_editing_repository import AgentCanvasEditingExportRepository
from app.persistence.models import AgentCanvasEditingExportRow as Export
from app.persistence.project_deletion_repository import storage_key_is_referenced
from app.services import v2_storage_adapter
from app.services.agent_canvas_editing_default_export import EditingDefaultExportCoordinator
from app.services.agent_canvas_export_files import ExportFiles, cleanup_exports
from app.services.v2_storage_adapter import StorageAdapter
from codex_boundary_support import make_link
from test_agent_canvas_editing_publication import _cut
from test_codex_acceptance import check_film, make, ok
from test_codex_projects_film import _queue_export
from test_codex_projects_tasks import _claim, _export, _get, _run, _submit, _versions
from test_codex_tasks_helpers import Canvas, canvas as canvas
from test_codex_tasks_publication import _content, _files, _purge

pytestmark = [pytest.mark.integration, pytest.mark.media, pytest.mark.slow]


@pytest.fixture(autouse=True)
def _control_recovery(monkeypatch):
    # The test controls exactly when another worker may claim the queued or expired job.
    monkeypatch.setattr(EditingDefaultExportCoordinator, "run_once", lambda self: None)


def _cancel_after_publish(canvas, editor, job, monkeypatch):
    runtime = canvas.runtime
    commits = runtime.editing_exports._commits
    commit = commits.commit
    cancel = AgentCanvasEditingExportRepository.request_cancel
    published, cancelled = Event(), Event()
    objects = []

    def wait_for_cancel(command):
        if command.outcome == "completed":
            key = command.prepared_object.storage_key
            path = StorageAdapter(canvas.settings.media_data_dir).resolve_local_path(key)
            assert path.is_file()
            objects.append(path)
            published.set()
            assert cancelled.wait(15)
        return commit(command)

    def request_cancel(repository, *args, **kwargs):
        result = cancel(repository, *args, **kwargs)
        cancelled.set()
        return result

    with monkeypatch.context() as patch, ThreadPoolExecutor(1) as pool:
        patch.setattr(commits, "commit", wait_for_cancel)
        patch.setattr(AgentCanvasEditingExportRepository, "request_cancel", request_cancel)
        worker = pool.submit(runtime.editing_exports.resume, job)
        assert published.wait(25)
        response = canvas.client.post(f"{canvas.url}/nodes/{editor}/exports/{job}/cancel")
        worker.result(timeout=15)
    assert response.status_code == 202, response.text
    assert response.json()["status"] == "cancelled"
    assert runtime.editing_export_repository.get(job).status == "cancelled"
    assert not _versions(canvas, editor)
    (path,) = objects
    return path


def test_http_cancel_removes_the_published_file(canvas, tmp_path, monkeypatch):
    _, editor = _cut(canvas, make(tmp_path / "clip.mp4", seconds=1.2))
    job = _queue_export(canvas.runtime, canvas.workflow_id, editor)
    path = _cancel_after_publish(canvas, editor, job, monkeypatch)
    assert not path.exists()


def test_cancellation_does_not_remove_a_replaced_render(canvas, tmp_path, monkeypatch):
    _, editor = _cut(canvas, make(tmp_path / "clip.mp4", seconds=1.2))
    runtime = canvas.runtime
    job = _queue_export(runtime, canvas.workflow_id, editor)
    files = ExportFiles(canvas.settings.media_data_dir, canvas.workflow_id, job)
    renderer = runtime.editing_exports._renderer
    run = renderer._runner

    def cancel_at_render(command, **kwargs):
        result = run(command, **kwargs)
        replacement = files.render.with_name("replacement")
        replacement.write_bytes(b"unknown")
        replacement.replace(files.render)
        runtime.editing_export_repository.request_cancel(job, now=datetime.now(timezone.utc))
        return result

    monkeypatch.setattr(renderer, "_runner", cancel_at_render)
    runtime.editing_exports.resume(job)
    assert runtime.editing_export_repository.get(job).status == "cancelled"
    assert files.render.read_bytes() == b"unknown"


def test_stale_export_removes_the_published_file(canvas, tmp_path, monkeypatch):
    source, editor = _cut(canvas, make(tmp_path / "clip.mp4", seconds=1.2))
    replacement = make(tmp_path / "new.mp4", number=2, seconds=1.2)
    runtime = canvas.runtime
    commits = runtime.editing_exports._commits
    commit = commits.commit
    objects = []

    def replace_clip(command):
        if command.outcome == "completed":
            key = command.prepared_object.storage_key
            path = StorageAdapter(canvas.settings.media_data_dir).resolve_local_path(key)
            assert path.is_file()
            objects.append(path)
            _run(canvas, source)
            _submit(canvas, _claim(canvas, source), replacement)
        return commit(command)

    monkeypatch.setattr(commits, "commit", replace_clip)
    job = _queue_export(runtime, canvas.workflow_id, editor)
    runtime.editing_exports.resume(job)
    result = runtime.editing_export_repository.get(job)
    assert result.status == "failed" and result.error.code == "editing_export_stale"
    assert not _versions(canvas, editor)
    (path,) = objects
    assert not path.exists()


def test_cancel_and_restart_keep_finished_shared_uploaded_and_unknown_files(
    canvas, tmp_path, monkeypatch
):
    video = make(tmp_path / "clip.mp4", seconds=1.2)
    _, editor = _cut(canvas, video)
    delivery = _export(canvas, editor)["export"]
    path = canvas.runtime.assets.resolve_asset_path(delivery["asset_id"])
    content = path.read_bytes()
    uploaded = ok(
        canvas.client.post(
            canvas.url + "/assets/upload",
            headers={"Idempotency-Key": uuid4().hex},
            data={"metadata": json.dumps({"media_type": "video", "title": "Uploaded"})},
            files={"file": ("uploaded.mp4", content, "video/mp4")},
        )
    )["asset"]
    assert uploaded["asset_id"] != delivery["asset_id"]
    assert canvas.runtime.assets.resolve_asset_path(uploaded["asset_id"]) == path
    unknown = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    unknown.write_bytes(content)
    other = Canvas(canvas.client, canvas.settings)
    try:
        _, second = _cut(other, video)
        job = _queue_export(other.runtime, other.workflow_id, second)
        assert _cancel_after_publish(other, second, job, monkeypatch) == path
        _recover_agent_canvas_editing_exports(canvas.settings)
        assert _content(canvas.client, delivery).content == content
        assert (
            canvas.runtime.assets.resolve_asset_path(uploaded["asset_id"]).read_bytes() == content
        )
        assert unknown.read_bytes() == content
    finally:
        other.runtime.database.dispose()


def _crash_worker(settings, job, boundary):
    # Only an abrupt exit bypasses finally blocks around the temporary file.
    runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    commits = runtime.editing_exports._commits
    commit = commits.commit
    flush = v2_storage_adapter._fsync_file

    def exit_after_flush(path):
        flush(path)
        os._exit(72)

    def exit_at_commit(command):
        assert command.outcome == "completed"
        if boundary == "cancel":
            runtime.editing_export_repository.request_cancel(job, now=datetime.now(timezone.utc))
        else:
            commit(command)
        os._exit(72)

    if boundary == "flush":
        v2_storage_adapter._fsync_file = exit_after_flush
    else:
        commits.commit = exit_at_commit
    runtime.editing_exports.resume(job)


@pytest.mark.parametrize("boundary", ["cancel", "flush", "commit"])
def test_startup_recovers_after_abrupt_exit(canvas, tmp_path, boundary):
    _, editor = _cut(canvas, make(tmp_path / "clip.mp4", seconds=1.2))
    runtime = canvas.runtime
    job = _queue_export(runtime, canvas.workflow_id, editor)
    before = set(_files(canvas, "assets/objects"))
    worker = multiprocessing.get_context("spawn").Process(
        target=_crash_worker, args=(canvas.settings, job, boundary)
    )
    worker.start()
    try:
        worker.join(timeout=35)
        assert worker.exitcode == 72
    finally:
        if worker.is_alive():
            worker.kill()
            worker.join()
        worker.close()

    runs = canvas.settings.media_data_dir / "v2" / "runs" / canvas.workflow_id
    work_dir = runs / "editing" / job
    assert (work_dir / "final.mp4.part").is_file()
    assert (work_dir / "final.mp4.part.meta.json").is_file()
    if boundary != "commit":
        with runtime.database.engine.connect() as conn:
            key = conn.scalar(select(Export.pending_storage_key).where(Export.export_id == job))
            assert key and storage_key_is_referenced(conn, key)
        target = StorageAdapter(canvas.settings.media_data_dir).resolve_local_path(key)
        assert target.exists() == (boundary == "cancel")
        active_files = set(_files(canvas, "v2/runs") + _files(canvas, "assets/objects"))
        _recover_agent_canvas_editing_exports(canvas.settings)
        assert set(_files(canvas, "v2/runs") + _files(canvas, "assets/objects")) == active_files
        with runtime.database.engine.begin() as conn:
            conn.execute(
                update(Export)
                .where(Export.export_id == job)
                .values(
                    lease_expires_at=(datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
                )
            )
    _recover_agent_canvas_editing_exports(canvas.settings)
    _recover_agent_canvas_editing_exports(canvas.settings)
    result = runtime.editing_export_repository.get(job)
    expected = before.copy()
    if boundary == "cancel":
        assert result.status == "cancelled"
        assert not _versions(canvas, editor)
    else:
        assert result.status == "completed"
        assert len(_versions(canvas, editor)) == 1
        assert _get(canvas, "/film")["state"] == "final"
        delivery = runtime.assets.resolve_asset_path(result.output_asset_id)
        check_film(delivery, [1], sound=False)
        expected.add(delivery)
    assert set(_files(canvas, "assets/objects")) == expected
    assert not work_dir.exists()
    assert not _files(canvas, runs / "staging")


def test_recovery_checks_the_writer_and_file_identity_even_after_commit(
    canvas, tmp_path, monkeypatch
):
    _, editor = _cut(canvas, make(tmp_path / "clip.mp4", seconds=1.2))
    runtime = canvas.runtime
    job = _queue_export(runtime, canvas.workflow_id, editor)
    commits = runtime.editing_exports._commits
    commit = commits.commit

    def stop_after_commit(command):
        commit(command)
        raise SystemExit

    monkeypatch.setattr(commits, "commit", stop_after_commit)
    with pytest.raises(SystemExit):
        runtime.editing_exports.resume(job)
    root = canvas.settings.media_data_dir
    files = ExportFiles(root, canvas.workflow_id, job)
    with files.lock:
        cleanup_exports(runtime.database, root)
        assert files.render.exists() and files.metadata.exists()
    replacement = files.render.with_name("replacement")
    replacement.write_bytes(b"unknown")
    replacement.replace(files.render)
    unknown = files.render.with_name("notes.txt")
    unknown.write_bytes(b"notes")
    cleanup_exports(runtime.database, root)
    assert files.render.read_bytes() == b"unknown"
    assert unknown.read_bytes() == b"notes"
    assert not files.metadata.exists()


def test_recovery_never_follows_a_redirected_job_directory(tmp_path):
    root, external = tmp_path / "media", tmp_path / "external"
    external.mkdir()
    job = "export_" + uuid4().hex
    path = root / "v2" / "runs" / "wf" / "editing" / job
    path.parent.mkdir(parents=True)
    make_link(path, external)
    with pytest.raises(OSError, match="cannot contain links"):
        ExportFiles(root, "wf", job)
    with pytest.raises(OSError):
        ExportFiles(root, "../external", job)
    assert not list(external.iterdir())


@pytest.mark.parametrize(
    "first, purge_first", [("cancelled", False), ("cancelled", True), ("completed", True)]
)
def test_last_cancel_releases_a_shared_publication(
    canvas, tmp_path, monkeypatch, first, purge_first
):
    video = make(tmp_path / "clip.mp4", seconds=1.2)
    _, editor = _cut(canvas, video)
    runtime = canvas.runtime
    job = _queue_export(runtime, canvas.workflow_id, editor)
    other = Canvas(canvas.client, canvas.settings)
    try:
        _, second = _cut(other, video)
        other_job = _queue_export(other.runtime, other.workflow_id, second)
        repository = runtime.editing_export_repository
        commits = runtime.editing_exports._commits
        commit = commits.commit
        objects = []

        def share_then_cancel(command):
            if command.outcome == "completed":
                now = datetime.now(timezone.utc)
                lease = repository.claim_lease(
                    other_job, owner_id="other", now=now, ttl=timedelta(minutes=1)
                )
                prepared = command.prepared_object
                repository.pin_publication(
                    lease, prepared.storage_key, digest=prepared.sha256, now=now
                )
                objects.append(
                    StorageAdapter(canvas.settings.media_data_dir).resolve_local_path(
                        prepared.storage_key
                    )
                )
                if first == "cancelled":
                    repository.request_cancel(job, now=now)
            return commit(command)

        monkeypatch.setattr(commits, "commit", share_then_cancel)
        runtime.editing_exports.resume(job)
        (path,) = objects
        assert path.is_file() and repository.get(job).status == first
        assert not ExportFiles(
            canvas.settings.media_data_dir, canvas.workflow_id, job
        ).render.exists()
        if purge_first:
            _purge(canvas)
            assert path.is_file()
        repository.request_cancel(other_job, now=datetime.now(timezone.utc))
        with runtime.database.engine.begin() as conn:
            conn.execute(
                update(Export)
                .where(Export.export_id == other_job)
                .values(
                    lease_expires_at=(datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
                )
            )
        runtime.editing_exports.resume(other_job)
        assert repository.get(other_job).status == "cancelled"
        if purge_first:
            for _ in range(2):
                cleanup_exports(runtime.database, canvas.settings.media_data_dir)
            _purge(other)
        assert not path.exists()
    finally:
        other.runtime.database.dispose()
