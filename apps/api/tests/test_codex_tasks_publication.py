"""Interruption and deletion at the boundaries of a real Codex publication."""

import os
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from app.main import create_app
from app.services import v2_storage_adapter
from app.services.agent_canvas_codex_recovery import CodexResultRecovery
from app.services.agent_canvas_execution_result_commit import (
    AgentCanvasExecutionResultCommitService,
)
from test_codex_tasks_helpers import Canvas, canvas as canvas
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
