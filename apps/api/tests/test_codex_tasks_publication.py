"""Interruption and deletion at the boundaries of a real Codex publication."""

import os
from contextlib import closing
import shutil
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select

from app.main import create_app
from app.persistence.models import AgentCanvasCodexTaskRow
from app.services import agent_canvas_codex_validation, v2_storage_adapter
from app.services.agent_canvas_codex_recovery import CodexResultRecovery
from app.services.agent_canvas_execution_result_commit import (
    AgentCanvasExecutionResultCommitService,
)
from test_codex_tasks_helpers import AGENT, Canvas, canvas as canvas
from test_codex_tasks_results import _check_error, _picture, _submit, _versions


def _claim_picture(canvas):
    canvas.run(canvas.add("image"))
    return canvas.claim(canvas.tasks()[0])


def _purge(canvas):
    workflow = canvas.runtime.workflows.get_workflow(canvas.workflow_id)
    url = f"/api/v2/projects/{workflow.project_id}"
    client = canvas.client
    removed = client.delete(url, headers={"If-Match": client.get(url).headers["etag"]})
    removed.raise_for_status()
    client.delete(
        f"{url}/permanent", headers={"If-Match": removed.headers["etag"]}
    ).raise_for_status()


def _content(client, result):
    return client.get(f"/api/v2/assets/{result['asset_id']}/content?v={result['version_id']}")


def _files(canvas, directory):
    return [p for p in (canvas.settings.media_data_dir / directory).rglob("*") if p.is_file()]


def test_deleting_another_project_during_publication_keeps_the_shared_object(canvas, monkeypatch):
    png = _picture(canvas)
    _submit(canvas, _claim_picture(canvas), png)
    other = Canvas(canvas.client, canvas.settings)
    try:
        claim = _claim_picture(other)
        commit = AgentCanvasExecutionResultCommitService.commit

        def delete_then_commit(service, command):
            _purge(canvas)
            return commit(service, command)

        monkeypatch.setattr(AgentCanvasExecutionResultCommitService, "commit", delete_then_commit)
        result = _submit(other, claim, png)["task"]["result"]
        response = _content(other.client, result)
        assert response.status_code == 200, response.text
        assert response.content == png
    finally:
        other.runtime.database.dispose()


@pytest.mark.parametrize("cancel", ["task", "run", "run_then_purge_after_interruption"])
def test_cancelling_prepared_media_leaves_no_object_or_handoff(canvas, monkeypatch, cancel):
    png = _picture(canvas)
    claim = _claim_picture(canvas)
    task = claim["task"]
    commit = AgentCanvasExecutionResultCommitService.commit

    def cancel_then_commit(service, command):
        if command.outcome == "succeeded":
            if cancel != "task":
                url = f"{canvas.url}/runs/{task['execution_id']}/cancel"
                canvas.client.post(url, json={}).raise_for_status()
            else:
                canvas.client.post(f"{canvas.path(task)}/cancel").raise_for_status()
        return commit(service, command)

    monkeypatch.setattr(AgentCanvasExecutionResultCommitService, "commit", cancel_then_commit)
    if cancel == "run_then_purge_after_interruption":
        monkeypatch.setattr(CodexResultRecovery, "_discard", lambda *_: None)
    _check_error(canvas.submit(claim, png), "codex_task_closed")
    closed = canvas.client.get(canvas.path(task)).json()
    assert closed["status"] == "cancelled" and closed["result"] is None
    assert not _versions(canvas)
    if cancel == "run_then_purge_after_interruption":
        assert _files(canvas, "assets/objects") and _files(canvas, "v2/runs")
        _purge(canvas)
    else:
        with TestClient(create_app(canvas.settings)) as restarted:
            assert restarted.get(canvas.path(task)).json()["status"] == "cancelled"
    assert not _files(canvas, "assets/objects")
    assert not _files(canvas, "v2/runs")


@pytest.mark.parametrize("other_status", ["publishing", "succeeded"])
def test_cancellation_keeps_another_tasks_identical_bytes(canvas, monkeypatch, other_status):
    png = _picture(canvas)
    canvas.run(canvas.add("image"), canvas.add("image"))
    keep, cancel = [canvas.claim(task) for task in canvas.tasks()]
    commit = AgentCanvasExecutionResultCommitService.commit

    def interrupt(service, command):
        if command.outcome == "succeeded":
            if command.provider_task_id == cancel["task"]["task_id"]:
                canvas.client.post(f"{canvas.path(cancel['task'])}/cancel").raise_for_status()
            elif other_status == "publishing":
                raise RuntimeError("interrupted before publication")
        return commit(service, command)

    with monkeypatch.context() as patch:
        patch.setattr(AgentCanvasExecutionResultCommitService, "commit", interrupt)
        assert canvas.submit(keep, png).json()["task"]["status"] == other_status
        _check_error(canvas.submit(cancel, png), "codex_task_closed")
        (obj,) = _files(canvas, "assets/objects")
        assert obj.read_bytes() == png
    with TestClient(create_app(canvas.settings)) as restarted:
        result = restarted.get(canvas.path(keep["task"])).json()["result"]
        assert _content(restarted, result).content == png
        assert len(_versions(canvas)) == 1
        assert not _files(canvas, "v2/runs")


def test_restart_discards_handoff_when_acceptance_rolled_back(canvas, monkeypatch):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    replace = os.replace

    def interrupt(source, target):
        replace(source, target)
        if Path(target).name == claim["task"]["task_id"]:
            raise RuntimeError("interrupted after handoff rename")

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", interrupt)
        with pytest.raises(RuntimeError, match="interrupted after handoff rename"):
            canvas.submit(claim, png)
    assert _files(canvas, "v2/runs")
    with TestClient(create_app(canvas.settings)) as restarted:
        assert restarted.get(canvas.path(claim["task"])).json()["status"] == "claimed"
        assert not _files(canvas, "v2/runs")
        assert not _versions(canvas)
    _submit(canvas, claim, png)


def test_restart_recovers_a_publishing_handoff_from_the_previous_layout(canvas, monkeypatch):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    with monkeypatch.context() as patch:
        patch.setattr(CodexResultRecovery, "recover", lambda *_: False)
        assert canvas.submit(claim, png).json()["task"]["status"] == "publishing"
    (handoff,) = _files(canvas, "v2/runs")
    legacy = canvas.settings.media_data_dir / "v2" / "runs" / "codex" / claim["task"]["task_id"]
    legacy.parent.mkdir(exist_ok=True)
    handoff.replace(legacy)
    with TestClient(create_app(canvas.settings)) as restarted:
        task = restarted.get(canvas.path(claim["task"])).json()
        assert task["status"] == "succeeded"
        assert _content(restarted, task["result"]).content == png
        assert not _files(canvas, "v2/runs")


def test_cancel_after_verified_copy_prevents_late_object_rename(canvas, monkeypatch):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    sync = v2_storage_adapter._fsync_file

    def interrupt(path):
        sync(path)
        canvas.client.post(f"{canvas.path(claim['task'])}/cancel").raise_for_status()

    monkeypatch.setattr(v2_storage_adapter, "_fsync_file", interrupt)
    _check_error(canvas.submit(claim, png), "codex_task_closed")
    assert not _versions(canvas)
    assert not _files(canvas, "assets/objects")
    assert not _files(canvas, "v2/runs")


@pytest.mark.parametrize("cancel", ["task", "run"])
def test_regular_recovery_discards_cancelled_handoff_after_copy_closes(canvas, monkeypatch, cancel):
    claim = _claim_picture(canvas)
    task = claim["task"]
    copied = []

    def cancel_during_copy(source, destination):
        with source.open("rb") as reader, destination.open("wb") as writer:
            shutil.copyfileobj(reader, writer)
            copied.append(source)
            if cancel == "task":
                response = canvas.client.post(f"{canvas.path(task)}/cancel")
            else:
                response = canvas.client.post(
                    f"{canvas.url}/runs/{task['execution_id']}/cancel", json={}
                )
            response.raise_for_status()
            if os.name == "nt":
                assert source.is_file()

    monkeypatch.setattr(shutil, "copyfile", cancel_during_copy)
    _check_error(canvas.submit(claim, _picture(canvas)), "codex_task_closed")
    assert len(copied) == 1
    for _ in range(2):
        canvas.runtime.provider_recovery.recover_due_tasks()
    assert not _versions(canvas)
    assert not _files(canvas, "assets/objects")
    assert not _files(canvas, "v2/runs")
    task_row = AgentCanvasCodexTaskRow
    with canvas.runtime.database.engine.connect() as conn:
        assert conn.execute(
            select(task_row.status, task_row.result_json, task_row.result_digest).where(
                task_row.task_id == task["task_id"]
            )
        ).one() == ("cancelled", None, None)


@pytest.mark.parametrize("cleanup", ["restart", "permanent_deletion"])
def test_completed_handoff_disappears_even_if_discard_was_interrupted(canvas, monkeypatch, cleanup):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    with monkeypatch.context() as patch:
        patch.setattr(CodexResultRecovery, "_discard", lambda *_: None)
        result = _submit(canvas, claim, png)["task"]["result"]
    assert _files(canvas, "v2/runs")
    if cleanup == "permanent_deletion":
        _purge(canvas)
        assert not _files(canvas, "assets/objects")
    else:
        with TestClient(create_app(canvas.settings)) as restarted:
            assert _content(restarted, result).content == png
    assert not _files(canvas, "v2/runs")


def test_duplicate_notice_is_local_to_the_submitting_project(canvas):
    png = _picture(canvas)
    _submit(canvas, _claim_picture(canvas), png)
    other = Canvas(canvas.client, canvas.settings)
    try:
        for repeated in (False, True):
            result = _submit(other, _claim_picture(other), png)["task"]["result"]
            codes = {notice["code"] for notice in result["notices"]}
            assert ("file_already_used" in codes) is repeated
    finally:
        other.runtime.database.dispose()


def test_publication_sql_failure_logs_only_task_and_error_class(canvas, caplog):
    canvas.run(canvas.add("text", prompt="private_prompt_marker"))
    claim = canvas.claim(canvas.tasks()[0])
    task_id = claim["task"]["task_id"]
    engine = canvas.runtime.database.engine
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "CREATE TRIGGER stop_publication BEFORE INSERT ON agent_canvas_node_text_versions "
            "BEGIN SELECT RAISE(ABORT, 'publication interrupted'); END"
        )
    response = canvas.submit(
        claim,
        text="private_text_marker",
        review_note="private_review_marker",
        execution={"agent": AGENT, "method": "model_text"},
    )
    assert response.json()["task"]["status"] == "publishing"
    canvas.runtime.provider_recovery.recover_due_tasks()
    with engine.begin() as conn:
        conn.exec_driver_sql("DROP TRIGGER stop_publication")
    canvas.runtime.provider_recovery.recover_due_tasks()
    assert canvas.client.get(canvas.path(claim["task"])).json()["status"] == "succeeded"
    assert task_id in caplog.text and "V2PersistenceError" in caplog.text
    for marker in (
        "private_prompt_marker",
        "private_text_marker",
        "private_review_marker",
        "parameters:",
        "Traceback",
        str(Path(__file__).resolve().parents[1]),
    ):
        assert marker not in caplog.text


@pytest.mark.parametrize("purge", [False, True])
def test_staging_fsync_allows_other_writers_and_survives_cleanup(canvas, monkeypatch, purge):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    sync = os.fsync
    staged = []

    def during_sync(descriptor):
        sync(descriptor)
        if staged:
            return
        with closing(
            sqlite3.connect(canvas.runtime.database.engine.url.database, timeout=0)
        ) as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.commit()
        (path,) = canvas.settings.media_data_dir.rglob("*.tmp")
        staged.append(path)
        canvas.runtime.provider_recovery.codex.sweep_handoffs()
        if purge:
            canvas.client.post(f"{canvas.path(claim['task'])}/cancel").raise_for_status()
            _purge(canvas)
        assert path.is_file()

    monkeypatch.setattr(os, "fsync", during_sync)
    response = canvas.submit(claim, png)
    assert staged and not staged[0].exists()
    if purge:
        assert response.status_code == 404, response.text
        assert not _versions(canvas)
    else:
        assert response.json()["task"]["status"] == "succeeded"
        assert _content(canvas.client, response.json()["task"]["result"]).content == png


def test_crashed_staging_file_is_swept_on_restart(canvas, monkeypatch):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    abandoned = []
    unlink = Path.unlink

    def interrupt(descriptor):
        (path,) = canvas.settings.media_data_dir.rglob("*.tmp")
        abandoned.append(path)
        raise RuntimeError("interrupt staging")

    def leave_staging(path, *args, **kwargs):
        if path not in abandoned:
            return unlink(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "fsync", interrupt)
        patch.setattr(Path, "unlink", leave_staging)
        with pytest.raises(RuntimeError, match="interrupt staging"):
            canvas.submit(claim, png)
    assert abandoned[0].exists()
    with TestClient(create_app(canvas.settings)) as restarted:
        assert restarted.get(canvas.path(claim["task"])).json()["status"] == "claimed"
        assert not abandoned[0].exists()
    _submit(canvas, claim, png)


def test_only_the_decoded_file_is_renamed_into_the_handoff(canvas, monkeypatch):
    claim = _claim_picture(canvas)
    probed = []
    measure = agent_canvas_codex_validation._measure
    replace = os.replace

    def observe_probe(settings, path, *args):
        probed.append(path)
        return measure(settings, path, *args)

    def observe_rename(source, destination):
        if Path(destination).name == claim["task"]["task_id"]:
            assert probed == [source]
        replace(source, destination)

    monkeypatch.setattr(agent_canvas_codex_validation, "_measure", observe_probe)
    monkeypatch.setattr(os, "replace", observe_rename)
    _submit(canvas, claim, _picture(canvas))
    assert probed and not probed[0].exists()


def test_staging_failure_keeps_paths_out_of_server_logs_and_allows_retry(
    canvas, monkeypatch, caplog
):
    claim = _claim_picture(canvas)
    png = _picture(canvas)
    private = str(canvas.settings.media_data_dir / "sensitive")

    def fail_sync(descriptor):
        raise OSError(private)

    with monkeypatch.context() as patch:
        patch.setattr(os, "fsync", fail_sync)
        response = canvas.submit(claim, png)
    assert response.status_code == 503
    assert claim["task"]["task_id"] in caplog.text and "OSError" in caplog.text
    assert private not in caplog.text and private not in response.text
    assert not _files(canvas, "v2/runs")
    _submit(canvas, claim, png)
