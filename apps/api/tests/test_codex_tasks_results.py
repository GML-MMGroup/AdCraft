"""End-to-end publication, fencing, redo and restart at the real HTTP boundary."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from hashlib import sha256
import json
import subprocess
from threading import Barrier, Event, Timer

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select

from app.main import create_app
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.models import AssetRow, AssetVersionRow
from app.services import agent_canvas_codex_submission
from app.services.agent_canvas_execution_result_commit import (
    AgentCanvasExecutionResultCommitService,
)
from test_codex_tasks_helpers import AGENT, canvas as canvas


def _picture(canvas, pattern="testsrc2"):
    return subprocess.check_output(
        [
            canvas.settings.ffmpeg_path,
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"{pattern}=s=160x90",
            "-frames:v",
            "1",
            "-c:v",
            "png",
            "-f",
            "image2pipe",
            "-",
        ],
        timeout=15,
    )


def _versions(canvas):
    with canvas.runtime.database.engine.connect() as conn:
        return (
            conn.execute(select(AssetVersionRow).order_by(AssetVersionRow.created_at))
            .mappings()
            .all()
        )


def _submit(canvas, claim, data):
    result = canvas.submit(claim, data)
    assert result.status_code == 200, result.text
    receipt = result.json()
    assert receipt["task"]["status"] == "succeeded", receipt
    assert not receipt["replayed"]
    return receipt


def _check_error(response, code):
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == code, response.text
    return response.json()["detail"]["details"]


@pytest.mark.parametrize("own_file", [True, False])
def test_project_assets_use_the_upload_name_or_node_title(canvas, own_file):
    node = canvas.add("image")
    canvas.run(node)
    task = canvas.tasks()[0]
    claim = canvas.claim(task, own_file=own_file)
    execution = {
        "agent": AGENT,
        "method": "user_file" if own_file else "native_tool",
        "tool": "offline.tool",
    }
    response = canvas.client.post(
        f"{canvas.path(task)}/submit",
        data={
            "submission": json.dumps(
                {
                    "claim_id": claim["claim_id"],
                    "input_version": task["input_version"],
                    "execution": execution,
                    "review_note": "Reviewed",
                }
            )
        },
        files={"file": ("folder/产品.春季.png", _picture(canvas), "image/png")},
    )
    assert response.status_code == 200, response.text
    asset_id = response.json()["task"]["result"]["asset_id"]
    expected = "产品.春季.png" if own_file else task["title"]
    assets = canvas.client.get(f"{canvas.url}/assets").json()["assets"]
    assert next(a for a in assets if a["asset_id"] == asset_id)["display_name"] == expected
    with canvas.runtime.database.engine.connect() as conn:
        assert (
            conn.scalar(select(AssetRow.display_name).where(AssetRow.asset_id == asset_id))
            == expected
        )


def test_an_edit_in_progress_keeps_the_result_that_arrives_meanwhile(canvas, monkeypatch):
    node = canvas.add("image")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    picture = _picture(canvas)
    save = AgentCanvasWorkflowRepository.update_node
    receipts = []

    def save_after_the_result(*args, **kwargs):
        if not receipts:
            receipts.append(_submit(canvas, claim, picture))
        return save(*args, **kwargs)

    monkeypatch.setattr(AgentCanvasWorkflowRepository, "update_node", save_after_the_result)
    path = f"{canvas.url}/nodes/{node}"
    for changes in ({"title": "Renamed"}, {"title": "Renamed"}):
        etag = canvas.client.get(canvas.url).headers["etag"]
        response = canvas.client.patch(path, headers={"If-Match": etag}, json=changes)
        assert response.status_code == 200, response.text
    saved = canvas.client.get(path).json()
    assert (saved["title"], saved["status"]) == ("Renamed", "ready")
    assert saved["output_asset_version_id"] == receipts[0]["task"]["result"]["version_id"]


def test_picture_keyframe_clip_release_pins_versions_and_preserves_receipts(canvas, tmp_path):
    picture = canvas.add("image", prompt="A table at sunrise")
    frame = canvas.add("image", inputs=(picture,), shot=(1, 1))
    clip = canvas.add("video", inputs=(frame,), shot=(1, 1))
    execution = canvas.run(picture, frame, clip)["execution_id"]
    state = canvas.client.get(f"{canvas.url}/codex").json()
    assert state["connection"]["connected"] and state["queued_count"] == 2
    assert state["counts"] == {"waiting": 1}
    assert all(
        n["executor"] == "codex" and n["executor_source"] == "project" for n in state["nodes"]
    )
    waiting = {
        n["node_id"]: n["queued"]["waiting_for_node_ids"] for n in state["nodes"] if n["queued"]
    }
    assert waiting == {frame: [picture], clip: [frame]}
    (first,) = canvas.tasks()
    assert first["node_id"] == picture and first["brief"]["inputs"] == []
    png = _picture(canvas)
    for parent, child in ((picture, frame), (frame, clip)):
        (task,) = canvas.tasks()
        assert task["node_id"] == parent and task["status"] == "waiting"
        claim = canvas.claim(task)
        receipt = _submit(canvas, claim, png)
        assert receipt["released_node_ids"] == [child]
        assert canvas.submit(claim, png).json() == {**receipt, "replayed": True}
        result = receipt["task"]["result"]
        if parent == frame:
            assert "file_already_used" in {n["code"] for n in result["notices"]}
        (released,) = canvas.tasks()
        assert released["node_id"] == child and released["execution_id"] == execution
        brief = released["brief"]
        (source,) = brief["inputs"]
        assert source["source_node_id"] == parent
        assert source["version_id"] == result["version_id"]
        assert source["sha256"] == sha256(png).hexdigest()
        assert brief["scope"]["allowed_version_ids"] == [result["version_id"]]
        assert canvas.client.get(source["content_url"]).content == png
    path = tmp_path / "clip.mp4"
    subprocess.run(
        [
            canvas.settings.ffmpeg_path,
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=160x90:r=24",
            "-t",
            "1",
            "-c:v",
            "libx264",
            str(path),
        ],
        timeout=15,
        check=True,
    )
    result = _submit(canvas, canvas.claim(released), path.read_bytes())
    assert result["released_node_ids"] == []
    assert canvas.tasks() == []
    assert canvas.runtime.runtime_repository.get_execution(execution).status == "completed"
    rows = _versions(canvas)
    assert [r["source_node_id"] for r in rows] == [picture, frame, clip]
    assert all(r["provider"] == "codex" and r["model_id"] == "offline.tool" for r in rows)
    for source, target in zip(rows, rows[1:]):
        provenance = json.loads(target["metadata_json"])["generated_asset_provenance"]
        assert provenance["source_asset_version_ids"] == [source["version_id"]]
    listing = canvas.client.get(
        f"{canvas.url}/codex/tasks?status=all&node_id={clip}&limit=1"
    ).json()
    assert listing["tasks"] == [result["task"]]
    assert canvas.client.get(canvas.path(result["task"])).json()["brief"] == brief
    events = canvas.runtime.event_repository.list_after(canvas.workflow_id)
    assert {"asset_published", "node_ready", "execution_completed", "codex_task_updated"} <= {
        event.event_type for event in events
    }


def test_active_run_redo_only_replaces_one_asset_and_restart_keeps_redo(canvas):
    first = canvas.add("image")
    other = canvas.add("image")
    execution = canvas.run(first, other)["execution_id"]
    tasks = {t["node_id"]: t for t in canvas.tasks()}
    claim = canvas.claim(tasks[first])
    untouched = canvas.claim(tasks[other])["task"]
    png = _picture(canvas)
    original = _submit(canvas, claim, png)["task"]["result"]
    accepted = canvas.run(first)
    assert accepted["execution_id"] == execution and accepted["joined_node_ids"] == [first]
    redo = next(t for t in canvas.tasks() if t["node_id"] == first)
    assert redo["attempt_no"] == 2
    assert redo["brief"]["previous_result"]["version_id"] == original["version_id"]
    with TestClient(create_app(canvas.settings)) as restarted:
        assert restarted.get(canvas.path(redo)).json() == redo
        assert restarted.get(canvas.path(untouched)).json() == untouched
    changed = _picture(canvas, "testsrc")
    new = _submit(canvas, canvas.claim(redo), changed)["task"]["result"]
    assert new["asset_id"] == original["asset_id"] and new["version_no"] == 2
    assert new["version_id"] != original["version_id"]
    assert canvas.submit(claim, png).json()["task"]["result"] == original
    assert (
        canvas.runtime.workflows.get_node(canvas.workflow_id, first).output_asset_version_id
        == new["version_id"]
    )
    assert canvas.tasks() == [untouched]
    assert len(canvas.runtime.runtime_repository.list_members(execution)) == 2
    assert [r["version_no"] for r in _versions(canvas)] == [1, 2]
    for version, content in ((original, png), (new, changed)):
        assert (
            canvas.client.get(
                f"/api/v2/assets/{version['asset_id']}/content?v={version['version_id']}"
            ).content
            == content
        )
    canvas.run(first)
    third = next(t for t in canvas.tasks() if t["node_id"] == first)
    canvas.client.post(f"{canvas.path(third)}/cancel").raise_for_status()
    node = canvas.runtime.workflows.get_node(canvas.workflow_id, first)
    assert node.status == "ready" and node.output_asset_version_id == new["version_id"]
    assert canvas.tasks() == [untouched]


def test_a_repeat_during_publication_waits_for_the_same_receipt(canvas, monkeypatch):
    node = canvas.add("image")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    png = _picture(canvas)
    publishing, release = Event(), Event()
    commit = AgentCanvasExecutionResultCommitService.commit

    def slow_commit(self, command):
        publishing.set()
        assert release.wait(timeout=15)
        return commit(self, command)

    monkeypatch.setattr(AgentCanvasExecutionResultCommitService, "commit", slow_commit)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(canvas.submit, claim, png)
        assert publishing.wait(timeout=15)
        Timer(0.5, release.set).start()
        repeated = canvas.submit(claim, png).json()
        original = first.result().json()
    assert original["task"]["status"] == "succeeded" and not original["replayed"]
    assert original["task"]["result"]["version_id"]
    assert repeated == {**original, "replayed": True}
    assert len(_versions(canvas)) == 1


def test_parallel_retries_and_restart_store_one_version_and_reject_conflicts(canvas):
    node = canvas.add("image")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    png = _picture(canvas)
    start = Barrier(2)

    def send(_):
        start.wait(timeout=15)
        response = canvas.submit(claim, png)
        assert response.status_code == 200, response.text
        return response.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(pool.map(send, range(2)))
    assert sorted(r["replayed"] for r in receipts) == [False, True]
    original = next(r for r in receipts if not r["replayed"])
    assert original["task"]["status"] == "succeeded"
    assert {**original, "replayed": True} in receipts
    rows = _versions(canvas)
    assert len(rows) == 1
    workflows = canvas.runtime.workflows
    current = workflows.get_node(canvas.workflow_id, node)
    workflows.update_node(
        current.model_copy(
            update={
                "title": "Renamed after acceptance",
                "revision": current.revision + 1,
                "updated_at": datetime.now(timezone.utc),
            }
        ),
        expected_revision=workflows.get_workflow(canvas.workflow_id).revision,
        prompt_revision_intent="author",
    )
    assert (
        canvas.client.get(canvas.path(claim["task"])).json()["title"] == "Renamed after acceptance"
    )
    cursor = canvas.runtime.event_repository.max_seq(canvas.workflow_id)
    with TestClient(create_app(canvas.settings)) as restarted:
        request = {
            "claim_id": claim["claim_id"],
            "input_version": "0" * 64,
            "execution": original["task"]["result"]["execution"],
            "review_note": "Again",
        }
        replay = restarted.post(
            f"{canvas.path(claim['task'])}/submit",
            data={"submission": json.dumps(request)},
            files={"file": ("picture.png", png)},
        )
        assert replay.json() == {**original, "replayed": True}
    _check_error(
        canvas.submit(claim, b"other", input_version="0" * 64), "codex_task_already_finished"
    )
    assert canvas.runtime.event_repository.max_seq(canvas.workflow_id) == cursor
    assert _versions(canvas) == rows


@pytest.mark.parametrize("whole_run", [False, True])
def test_wrong_version_and_cancel_beat_bad_file_and_leave_no_result(canvas, whole_run):
    node = canvas.add("image")
    execution = canvas.run(node)["execution_id"]
    claim = canvas.claim(canvas.tasks()[0])
    _check_error(
        canvas.submit(claim, b"bad file", input_version="1" * 64), "codex_input_version_mismatch"
    )
    assert canvas.tasks() == [claim["task"]]
    if whole_run:
        canvas.client.post(f"{canvas.url}/runs/{execution}/cancel", json={}).raise_for_status()
    else:
        canvas.client.post(f"{canvas.path(claim['task'])}/cancel").raise_for_status()
    before = canvas.runtime.workflows.get_node(canvas.workflow_id, node)
    assert (
        _check_error(
            canvas.submit(claim, _picture(canvas), input_version="0" * 64), "codex_task_closed"
        )["status"]
        == "cancelled"
    )
    assert _versions(canvas) == []
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, node) == before
    assert not list(canvas.settings.media_data_dir.rglob("*.png"))


def test_accepted_file_recovers_after_commit_interruption_and_releases_downstream(
    canvas, monkeypatch
):
    source = canvas.add("image")
    target = canvas.add("video", inputs=(source,))
    canvas.run(source, target)
    claim = canvas.claim(canvas.tasks()[0])
    png = _picture(canvas)

    def interrupted(*args):
        raise RuntimeError("process interrupted before terminal commit")

    with monkeypatch.context() as patch:
        patch.setattr(AgentCanvasExecutionResultCommitService, "commit", interrupted)
        response = canvas.submit(claim, png)
        assert response.status_code == 200, response.text
        receipt = response.json()
        assert receipt["task"]["status"] == "publishing"
        assert _versions(canvas) == []
        assert canvas.submit(claim, png).json() == {**receipt, "replayed": True}
    with TestClient(create_app(canvas.settings)) as restarted:
        result = restarted.get(canvas.path(claim["task"])).json()
        assert result["status"] == "succeeded"
        (released,) = restarted.get(f"{canvas.url}/codex/tasks").json()["tasks"]
        assert released["node_id"] == target
        assert released["brief"]["inputs"][0]["version_id"] == result["result"]["version_id"]
    assert len(_versions(canvas)) == 1
    assert canvas.submit(claim, png).json()["replayed"]


def test_cancel_while_decoding_prevents_any_handoff_and_reports_successor(canvas, monkeypatch):
    node = canvas.add("image")
    canvas.run(node)
    claim = canvas.claim(canvas.tasks()[0])
    png = _picture(canvas)
    validate = agent_canvas_codex_submission.validate_result

    def cancel_before_acceptance(*args):
        result = validate(*args)
        canvas.client.post(f"{canvas.path(claim['task'])}/cancel").raise_for_status()
        return result

    monkeypatch.setattr(agent_canvas_codex_submission, "validate_result", cancel_before_acceptance)
    _check_error(canvas.submit(claim, png), "codex_task_closed")
    assert _versions(canvas) == []
    assert not any(
        path.is_file() for path in (canvas.settings.media_data_dir / "v2" / "runs").rglob("*")
    )
    canvas.run(node)
    (next_task,) = canvas.tasks()
    assert _check_error(canvas.submit(claim, png), "codex_task_closed") == {
        "status": "cancelled",
        "replacement_task_id": next_task["task_id"],
    }


def test_cancel_during_publication_ends_member_before_old_worker_returns(canvas, monkeypatch):
    node = canvas.add("text", content={"content": "Keep me"})
    execution = canvas.run(node)["execution_id"]
    claim = canvas.claim(canvas.tasks()[0])
    original_commit = AgentCanvasExecutionResultCommitService.commit
    observed = []

    def cancel_before_commit(service, command):
        if command.outcome == "succeeded":
            response = canvas.client.post(f"{canvas.path(claim['task'])}/cancel")
            response.raise_for_status()
            observed.append(canvas.runtime.runtime_repository.get_execution(execution).status)
        return original_commit(service, command)

    monkeypatch.setattr(AgentCanvasExecutionResultCommitService, "commit", cancel_before_commit)
    _check_error(canvas.submit(claim, text="Late"), "codex_task_closed")
    assert observed == ["cancelled"]
    assert not canvas.runtime.provider_recovery.recover_due_tasks()
    current = canvas.runtime.workflows.get_node(canvas.workflow_id, node)
    assert current.status == "ready" and current.structured_content == {"content": "Keep me"}
    assert not any(
        path.is_file() for path in (canvas.settings.media_data_dir / "v2" / "runs").rglob("*")
    )


def test_pending_text_recovery_preserves_newer_edit_and_ends_member(canvas, monkeypatch):
    node_id = canvas.add("text", content={"content": "Before"})
    execution = canvas.run(node_id)["execution_id"]
    claim = canvas.claim(canvas.tasks()[0])
    with monkeypatch.context() as patch:
        patch.setattr(
            AgentCanvasExecutionResultCommitService,
            "commit",
            lambda *_: pytest.fail("unexpected call"),
        )
        patch.setattr(
            agent_canvas_codex_submission.CodexResultRecovery, "recover", lambda *_: False
        )
        response = canvas.submit(claim, text="Already accepted")
        assert response.json()["task"]["status"] == "publishing"
    workflows = canvas.runtime.workflows
    workflow = workflows.get_workflow(canvas.workflow_id)
    node = workflows.get_node(canvas.workflow_id, node_id)
    workflows.update_node(
        node.model_copy(
            update={
                "revision": node.revision + 1,
                "updated_at": datetime.now(timezone.utc),
                "structured_content": {"content": "Newer edit"},
            }
        ),
        expected_revision=workflow.revision,
        prompt_revision_intent="author",
    )
    canvas.runtime.provider_recovery.recover_due_tasks()
    assert canvas.client.get(canvas.path(claim["task"])).json()["status"] == "superseded"
    _check_error(canvas.submit(claim, text="Already accepted"), "codex_task_closed")
    assert (
        workflows.get_node(canvas.workflow_id, node_id).structured_content["content"]
        == "Newer edit"
    )
    assert canvas.runtime.runtime_repository.get_execution(execution).status == "cancelled"
