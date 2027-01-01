"""First-claim refresh, immutable input assignments and editable text history."""

from datetime import datetime, timezone
from hashlib import sha256
import json
import subprocess
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.persistence.models import AgentCanvasDocumentRow, AgentCanvasNodeTextVersionRow
from app.schemas.agent_canvas import CanvasBindingV2
from app.schemas.agent_canvas_runtime import NodeRunBindingSnapshotV2
from app.services.agent_canvas_codex_recovery import CodexResultRecovery
from test_codex_tasks_helpers import AGENT, SESSION, canvas as canvas


def _edit(canvas, node_id, **changes):
    workflow = canvas.runtime.workflows.get_workflow(canvas.workflow_id)
    node = next(item for item in workflow.nodes if item.node_id == node_id)
    canvas.runtime.workflows.update_node(
        node.model_copy(
            update={
                **changes,
                "updated_at": datetime.now(timezone.utc),
                "revision": node.revision + 1,
            }
        ),
        expected_revision=workflow.revision,
        prompt_revision_intent="author",
    )


def _task(canvas, node_id):
    return next(task for task in canvas.tasks() if task["node_id"] == node_id)


def _versions(canvas, node):
    return canvas.client.get(f"{canvas.url}/nodes/{node}/versions").json()["versions"]


def _patch_document(canvas, node, content):
    response = canvas.client.patch(
        f"{canvas.url}/nodes/{node}",
        headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        json={"structured_content": content},
    )
    assert response.status_code == 200, response.text


@pytest.mark.parametrize("kind", ["script", "text"])
def test_long_canvas_text_survives_history_but_stops_codex_before_admission(canvas, kind):
    source = canvas.add(kind)
    target = canvas.add("image", inputs=(source,))
    text = "字" * 60_000 + "😀"
    _patch_document(canvas, source, {"content": text})
    for node in (target, source):
        response = canvas.client.post(
            f"{canvas.url}/runs",
            headers={
                "Idempotency-Key": uuid4().hex,
                "If-Match": canvas.client.get(canvas.url).headers["etag"],
            },
            json={"scope": "selected_nodes", "node_ids": [node], "source_action": "run"},
        )
        assert response.status_code == 409, response.text[:500]
        error = response.json()["detail"]
        assert error["code"] == "codex_text_too_long"
        assert error["details"]["node_id"] == source
        assert error["details"]["limit"] == 60_000
    assert not canvas.runtime.runtime_repository.list_executions()
    _patch_document(canvas, source, {"content": text[1:]})
    canvas.run(target)
    assert canvas.claim(_task(canvas, target))["task"]["brief"]["inputs"][0]["text"] == text[1:]


def test_history_returns_full_canvas_text_even_above_assignment_limit(canvas):
    source = canvas.add("text")
    text = "字" * 60_000 + "😀"
    _patch_document(canvas, source, {"content": text})
    assert _versions(canvas, source)[0]["text"] == text
    _patch_document(canvas, source, {"content": "short"})
    assert _versions(canvas, source)[1]["text"] == text


@pytest.mark.parametrize("dependent", [True, False])
def test_unclaimed_task_is_blocked_only_while_text_is_too_long(canvas, dependent):
    source = canvas.add("script", content={"content": "before"})
    target = canvas.add("text", inputs=(source,)) if dependent else source
    canvas.run(target)
    task = _task(canvas, target)
    _patch_document(canvas, source, {"content": "a" * 60_001})
    state = canvas.client.get(f"{canvas.url}/codex").json()
    current = next(node for node in state["nodes"] if node["node_id"] == target)
    for view in (
        current["task"],
        _task(canvas, target),
        canvas.client.get(canvas.path(task)).json(),
    ):
        assert view["status"] == "blocked" and view["finished_at"] is None
        assert view["error"]["code"] == "codex_text_too_long"
        assert view["error"]["retryable"] and view["brief"] is None
    response = canvas.client.post(
        f"{canvas.path(task)}/claim", json={"session_id": SESSION, "agent": AGENT}
    )
    assert response.status_code == 409, response.text[:500]
    assert response.json()["detail"]["code"] == "codex_text_too_long"
    _patch_document(canvas, source, {"content": "after"})
    assert _task(canvas, target)["status"] == "waiting"
    brief = canvas.claim(task)["task"]["brief"]
    assert (brief["inputs"][0] if dependent else brief["previous_result"])["text"] == "after"


@pytest.mark.parametrize("empty", [{"content": " "}, {"metadata": {"caption": True}}])
def test_clearing_input_requeues_unclaimed_assignment_until_it_returns(canvas, empty):
    source = canvas.add("text", content={"content": "before"})
    target = canvas.add("script", inputs=(source,))
    canvas.run(target)
    task = _task(canvas, target)
    _patch_document(canvas, source, empty)
    response = canvas.client.post(
        f"{canvas.path(task)}/claim", json={"session_id": SESSION, "agent": AGENT}
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "binding_source_not_ready"
    canvas.runtime.provider_recovery.recover_due_tasks()
    listed = canvas.client.get(f"{canvas.url}/codex/tasks?node_id={target}").json()
    assert listed["tasks"] == []
    assert listed["queued"][0]["waiting_for_node_ids"] == [source]
    state = canvas.client.get(f"{canvas.url}/codex").json()
    assert state["queued_count"] == 1 and not state["counts"].get("waiting")
    assert canvas.client.get(canvas.path(task)).json()["brief"] is None
    _patch_document(canvas, source, {"content": "after"})
    assert canvas.client.get(f"{canvas.url}/codex").json()["queued_count"] == 0
    assert _task(canvas, target)["task_id"] == task["task_id"]
    assert canvas.claim(task)["task"]["brief"]["inputs"][0]["text"] == "after"


def test_long_input_after_admission_waits_without_failing_the_member(canvas):
    text = canvas.add("text", content={"text": "before"})
    pending = canvas.add("text")
    target = canvas.add("text", inputs=(text, pending))
    execution = canvas.run(pending, target)["execution_id"]
    _patch_document(canvas, text, {"text": "x" * 60_001})
    _publish(canvas, canvas.claim(_task(canvas, pending)), text="now ready")
    members = canvas.runtime.runtime_repository.list_members(execution)
    waiting = next(m for m in members if m.node_id == target)
    assert waiting.state == "waiting" and waiting.error.code == "codex_text_too_long"
    _patch_document(canvas, text, {"text": "after"})
    canvas.runtime.scheduler.resume(execution)
    task = canvas.claim(_task(canvas, target))["task"]
    assert [item["text"] for item in task["brief"]["inputs"]] == ["after", "now ready"]


def _bind_image(canvas, node, asset_id, version_id, index=0):
    now = datetime.now(timezone.utc)
    workflow = canvas.runtime.workflows.get_workflow(canvas.workflow_id)
    canvas.runtime.workflows.add_binding(
        CanvasBindingV2(
            binding_id=f"binding_{uuid4().hex}",
            workflow_id=canvas.workflow_id,
            source={
                "kind": "image_asset",
                "source_asset_id": asset_id,
                "source_asset_version_id": version_id,
            },
            input_role="image_reference",
            target_node_id=node,
            order=index,
            metadata={"instruction": f"Focus on detail {index}"},
            created_at=now,
            updated_at=now,
        ),
        expected_revision=workflow.revision,
    )


def _publish(canvas, claim, data=None, **fields):
    response = canvas.submit(claim, data, **fields)
    assert response.status_code == 200, response.text
    task = response.json()["task"]
    assert task["status"] == "succeeded", task
    return task["result"]


@pytest.mark.parametrize("kind", ["image", "video"])
def test_first_claim_recompiles_current_request_then_freezes_it_across_release(canvas, kind):
    node = canvas.add(kind, prompt="Original view", parameters={"aspect_ratio": "16:9"})
    canvas.run(node)
    waiting = _task(canvas, node)
    _edit(
        canvas,
        node,
        generation_prompt="A wide view of the coast",
        parameters={"aspect_ratio": "2:1"},
    )
    claimed = canvas.claim(waiting)
    task = claimed["task"]
    assignment = task["brief"]
    assert task["input_version"] != waiting["input_version"]
    assert assignment["request"] == "A wide view of the coast"
    assert assignment["request"] in assignment["full_prompt"]
    assert assignment["full_prompt"] != assignment["request"]
    assert assignment["negative_prompt"]
    assert assignment["output"]["aspect_ratio"] == "2:1"
    assert assignment["shot"] is None
    (member,) = canvas.runtime.runtime_repository.list_members(task["execution_id"])
    assert member.prompt_metadata["frozen_node"]["generation_prompt"] == assignment["request"]
    assert member.prompt_metadata["compiled_provider_prompt"]["prompt"] == assignment["full_prompt"]
    assert member.effective_parameters.effective["aspect_ratio"] == "2:1"
    if kind == "video":
        snapshot = canvas.runtime.runtime_repository.get_parameter_compilation_snapshot(
            member.parameter_compilation_snapshot_id
        )
        assert snapshot.run_intent_snapshot_id == member.run_intent_snapshot_id
        assert snapshot.semantic_extraction == "not_required"

    released = canvas.client.post(
        f"{canvas.path(task)}/release", json={"claim_id": claimed["claim_id"]}
    )
    assert released.status_code == 200, released.text
    _edit(canvas, node, generation_prompt="Later changes")
    reclaimed = canvas.claim(task)
    assert reclaimed["claim_id"] != claimed["claim_id"]
    assert reclaimed["task"]["brief"] == assignment
    assert reclaimed["task"]["input_version"] == task["input_version"]


@pytest.fixture
def picture(canvas, tmp_path):
    def render(source):
        path = tmp_path / "result.png"
        subprocess.run(
            [
                canvas.settings.ffmpeg_path,
                "-nostdin",
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                f"{source}=s=160x90",
                "-frames:v",
                "1",
                str(path),
            ],
            check=True,
            timeout=15,
        )
        return path.read_bytes()

    return render


def test_first_claim_refreshes_exact_media_version_and_keeps_it_after_another_redo(canvas, picture):
    first, second = picture("testsrc2"), picture("testsrc")
    source = canvas.add("image")
    note = canvas.add("text", content={"content": "Keep the horizon level."})
    target = canvas.add("image", inputs=(source, note), shot=(2, 3.5))
    canvas.run(source, target)
    version1 = _publish(canvas, canvas.claim(_task(canvas, source)), first)
    pending = _task(canvas, target)
    assert pending["brief"]["inputs"][0]["version_id"] == version1["version_id"]
    canvas.run(source)
    redo = canvas.claim(_task(canvas, source))
    assert redo["task"]["brief"]["scope"]["replaces_current_result"]
    assert redo["task"]["brief"]["previous_result"]["version_id"] == version1["version_id"]
    version2 = _publish(canvas, redo, second)

    accepted = canvas.claim(pending)
    assignment = accepted["task"]["brief"]
    assert accepted["task"]["input_version"] != pending["input_version"]
    assert assignment["shot"]["seconds"] == 3.5
    assert assignment["shot"]["number"] == 2
    assert assignment["output"]["duration_seconds"] is None
    image, text = assignment["inputs"]
    assert [image["order"], text["order"]] == [1, 2]
    assert image["label"] in {"参考图 1", "Reference 1"}
    assert image["origin"] == "codex"
    assert image["version_no"] == 2 and image["version_id"] == version2["version_id"]
    assert image["sha256"] == sha256(second).hexdigest()
    assert image["size_bytes"] == len(second)
    assert image["content_url"].endswith(f"?v={version2['version_id']}")
    assert text["text"] == "Keep the horizon level."
    assert text["version_id"] == _versions(canvas, note)[0]["version_id"]
    assert assignment["scope"]["allowed_version_ids"] == [
        version2["version_id"],
        text["version_id"],
    ]
    member = next(
        m
        for m in canvas.runtime.runtime_repository.list_members(pending["execution_id"])
        if m.node_id == target
    )
    assert member.resolved_input_manifest["delivered_asset_version_ids"] == [version2["version_id"]]
    canvas.run(source)
    _publish(canvas, canvas.claim(_task(canvas, source)), first)
    assert canvas.claim(pending)["task"]["brief"] == assignment
    assert canvas.client.get(image["content_url"]).content == second

    # Unlike a node-output binding, an explicit version stays pinned even before claim.
    pinned = canvas.add("image")
    _bind_image(canvas, pinned, version2["asset_id"], version2["version_id"])
    canvas.run(pinned)
    (fixed,) = canvas.claim(_task(canvas, pinned))["task"]["brief"]["inputs"]
    assert fixed["version_id"] == version2["version_id"]
    assert fixed["sha256"] == sha256(second).hexdigest()


def test_redo_uses_the_nodes_visible_version_of_a_shared_asset(canvas, picture):
    first = canvas.add("image")
    canvas.run(first)
    png = picture("testsrc2")
    original = _publish(canvas, canvas.claim(_task(canvas, first)), png)
    response = canvas.client.post(
        f"{canvas.url}/nodes",
        headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        json={
            "node_type": "image",
            "creative_role": "general_image",
            "title": "Other view",
            "generation_prompt": "Another view",
            "source_asset_id": original["asset_id"],
            "position": {"x": 400, "y": 0},
        },
    )
    assert response.status_code == 201, response.text
    other = response.json()["node"]["node_id"]
    canvas.run(other)
    shared = _publish(canvas, canvas.claim(_task(canvas, other)), png)
    assert shared["asset_id"] != original["asset_id"] and shared["version_no"] == 2
    canvas.run(first)
    redo = canvas.claim(_task(canvas, first))
    assert redo["task"]["brief"]["previous_result"]["version_id"] == original["version_id"]
    result = _publish(canvas, redo, picture("testsrc"))
    assert result["asset_id"] == original["asset_id"] and result["version_no"] == 2
    for node_id, version in ((first, result), (other, shared)):
        node = canvas.runtime.workflows.get_node(canvas.workflow_id, node_id)
        assert node.output_asset_version_id == version["version_id"]

    canvas.run(first)
    late = canvas.claim(_task(canvas, first))
    path = f"{canvas.url}/nodes/{first}/versions"
    restore = canvas.client.post(
        f"{path}/{original['version_id']}/restore",
        json={"expected_current_version_id": result["version_id"]},
    )
    assert restore.status_code == 200, restore.text
    response = canvas.submit(late, png)
    assert (
        response.status_code == 409 and response.json()["detail"]["code"] == "node_version_changed"
    )
    assert canvas.client.get(path).json() == restore.json()["versions"]


def test_structured_script_edit_cannot_reuse_a_text_only_version(canvas):
    script = canvas.add("script")
    canvas.run(script)
    saved = _publish(canvas, canvas.claim(_task(canvas, script)), text="Hello")
    document = {"content": "Hello", "total_duration_seconds": 8}
    _edit(canvas, script, structured_content=document)
    target = canvas.add("text", inputs=(script,))
    execution = canvas.run(target)["execution_id"]
    task = canvas.claim(_task(canvas, target))["task"]
    (member,) = canvas.runtime.runtime_repository.list_members(execution)
    (source,) = member.resolved_input_manifest["text_inputs"]
    assert source["source_structured_content"] == document
    (item,) = task["brief"]["inputs"]
    assert item["text"] == "Hello"
    assert item["version_id"] == _versions(canvas, script)[0]["version_id"]
    assert item["version_no"] == 2
    assert item["origin"] == "unknown"
    assert saved["text_version_id"] not in task["brief"]["scope"]["allowed_version_ids"]
    canvas.run(script)
    redo = canvas.claim(_task(canvas, script))
    previous = redo["task"]["brief"]["previous_result"]
    assert previous["version_id"] == item["version_id"] and previous["origin"] == "unknown"
    assert _publish(canvas, redo, text="Next")["version_no"] == 3


def test_claim_distinguishes_boolean_and_numeric_script_fields(canvas):
    script = canvas.add("script")
    target = canvas.add("text", inputs=(script,))
    canvas.run(script, target)
    original = _publish(
        canvas,
        canvas.claim(_task(canvas, script)),
        structured_content={"content": "Hello", "metadata": {"caption": True}},
    )
    waiting = _task(canvas, target)
    assert waiting["brief"]["inputs"][0]["version_id"] == original["text_version_id"]
    _edit(canvas, script, structured_content={"content": "Hello", "metadata": {"caption": 1}})
    task = canvas.claim(waiting)["task"]
    assert task["brief"]["inputs"][0]["version_id"] == _versions(canvas, script)[0]["version_id"]
    assert task["input_version"] != waiting["input_version"]


def test_boolean_to_number_patch_changes_the_script_version_and_fences_a_redo(canvas):
    script = canvas.add("script")
    canvas.run(script)
    original = _publish(
        canvas,
        canvas.claim(_task(canvas, script)),
        structured_content={"content": "Hello", "metadata": {"caption": True}},
    )
    canvas.run(script)
    claimed = canvas.claim(_task(canvas, script))
    document = {"content": "Hello", "metadata": {"caption": 1}}
    _patch_document(canvas, script, document)
    persisted = canvas.runtime.workflows.get_node(canvas.workflow_id, script)
    assert type(persisted.structured_content["metadata"]["caption"]) is int
    current = _versions(canvas, script)[0]["version_id"]
    assert current != original["text_version_id"]
    _patch_document(canvas, script, dict(reversed(document.items())))
    assert _versions(canvas, script)[0]["version_id"] == current
    response = canvas.submit(claimed, text="Late result")
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "node_version_changed"


@pytest.mark.parametrize("operation", ["create", "patch"])
@pytest.mark.parametrize("field", ["generation_prompt", "summary_prompt"])
def test_manual_prompt_limit_is_checked_before_saving(canvas, operation, field):
    path = f"{canvas.url}/nodes"
    values = {"generation_prompt": "Demo"}
    if operation == "create":
        values.update(
            node_type="script", creative_role="script", title="Script", position={"x": 0, "y": 0}
        )
        send = canvas.client.post
    else:
        path += f"/{canvas.add('script')}"
        send = canvas.client.patch
    headers = {"If-Match": canvas.client.get(canvas.url).headers["etag"]}
    limit = "文" * 32_767 + "🎬"
    error = send(path, json={**values, field: limit + "!"}, headers=headers)
    assert error.status_code == 422
    assert "prompt" in error.json()["detail"]["message"].lower()
    assert "32768" in error.json()["detail"]["message"]
    saved = send(path, json={**values, field: limit}, headers=headers)
    assert saved.status_code == (201 if operation == "create" else 200)
    assert saved.json()["node"][field] == limit


@pytest.mark.parametrize("field", ["generation_prompt", "summary_prompt"])
def test_connected_node_rejects_long_prompts(canvas, field):
    anchor = canvas.add("text")
    response = canvas.client.post(
        f"{canvas.url}/connected-nodes",
        headers={
            "If-Match": canvas.client.get(canvas.url).headers["etag"],
            "Idempotency-Key": uuid4().hex,
        },
        json={
            "anchor_node_id": anchor,
            "direction": "downstream",
            "node": {
                "node_type": "image",
                "creative_role": "general_image",
                "title": "Poster",
                "position": {"x": 100, "y": 10},
                field: "x" * 32_769,
            },
            "binding": {"input_role": "text_context"},
        },
    )
    assert response.status_code == 422, response.text[:300]
    assert response.json()["detail"]["code"] == "node_prompt_too_long"


def test_managed_video_prompt_overflow_names_the_prompt(canvas):
    node = canvas.add("video")
    response = canvas.client.patch(
        f"{canvas.url}/nodes/{node}",
        headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
        json={"generation_prompt": "A" * 32_767},
    )
    assert response.status_code == 422
    assert "prompt" in response.json()["detail"]["message"].lower()


def test_a_long_title_never_stops_the_work(canvas):
    source = canvas.add("text", content={"content": "One bowl of noodles"})
    node = canvas.add("text", inputs=(source,))
    title = "宜宾燃面" * 120
    for name in (source, node):
        _edit(canvas, name, title=title)
    canvas.run(node)
    for text in ("First", "Second"):
        (task,) = canvas.tasks()
        claim = canvas.claim(task)
        assert claim["task"]["title"] == title[:400]
        inputs = claim["task"]["brief"]["inputs"]
        assert [item["title"] for item in inputs] == [title[:400]] * len(inputs)
        assert canvas.submit(claim, text=text).status_code == 200
        for path in ("codex", "codex/brief", "film", f"nodes/{node}/versions"):
            response = canvas.client.get(f"{canvas.url}/{path}")
            assert response.status_code == 200, (path, response.text)
        canvas.run(node)
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, node).title == title


def test_text_versions_preserve_initial_text_and_feed_updated_document_to_downstream(canvas):
    source = canvas.add("text", content={"content": "Original editable text"})
    target = canvas.add("text", inputs=(source,))
    canvas.run(source, target)
    first = _publish(canvas, canvas.claim(_task(canvas, source)), text="First revision")
    assert first["version_no"] == 2
    waiting = _task(canvas, target)
    (initial_input,) = waiting["brief"]["inputs"]
    assert initial_input["text"] == "First revision"
    assert initial_input["version_id"] == first["text_version_id"]
    canvas.run(source)
    redo = canvas.claim(_task(canvas, source))
    assert redo["task"]["brief"]["previous_result"]["version_id"] == first["text_version_id"]
    second = _publish(canvas, redo, text="Second revision")
    assert second["version_no"] == 3
    updated = canvas.claim(waiting)
    assert updated["task"]["input_version"] != waiting["input_version"]
    (current,) = updated["task"]["brief"]["inputs"]
    assert current["text"] == "Second revision"
    assert current["version_id"] == second["text_version_id"]
    assert current["origin"] == "codex"
    with canvas.runtime.database.engine.connect() as connection:
        versions = (
            connection.execute(
                select(AgentCanvasNodeTextVersionRow)
                .where(AgentCanvasNodeTextVersionRow.node_id == source)
                .order_by(AgentCanvasNodeTextVersionRow.version_no)
            )
            .mappings()
            .all()
        )
        document = connection.scalar(
            select(AgentCanvasDocumentRow.content_json).where(
                AgentCanvasDocumentRow.node_id == source
            )
        )
    assert [json.loads(item["content_json"])["content"] for item in versions] == [
        "Original editable text",
        "First revision",
        "Second revision",
    ]
    assert [item["origin"] for item in versions] == ["user", "codex", "codex"]
    assert versions[-1]["task_id"] == redo["task"]["task_id"]
    assert json.loads(document)["content"] == "Second revision"


def test_chinese_script_is_kept_unchanged_and_reaches_the_next_task(canvas):
    script = canvas.add("script", prompt="写一段 30 秒的宜宾燃面广告脚本")
    frame = canvas.add("image", prompt="第 1 镜：热气升起", inputs=(script,), shot=(1, 4))
    canvas.run(script, frame)
    claim = canvas.claim(_task(canvas, script))
    assert claim["task"]["brief"]["request"] == "写一段 30 秒的宜宾燃面广告脚本"
    document = {
        "content": "第 1 镜：热气升起……\n“面要劲道，油要红亮。”🍜",
        "total_duration_seconds": 30,
    }
    result = _publish(canvas, claim, structured_content=document)
    node = canvas.runtime.workflows.get_node(canvas.workflow_id, script)
    assert node.structured_content == document
    assert canvas.submit(claim, structured_content=document).json()["replayed"]
    brief = _task(canvas, frame)["brief"]
    (text,) = brief["inputs"]
    assert document["content"] in text["text"]
    assert text["version_id"] == result["text_version_id"]
    assert brief["request"] == "第 1 镜：热气升起" and brief["shot"]["number"] == 1


def test_text_edited_after_claim_cannot_be_overwritten_by_a_late_result(canvas):
    node = canvas.add("text", content={"content": "First draft"})
    canvas.run(node)
    claim = canvas.claim(_task(canvas, node))
    _edit(canvas, node, structured_content={"content": "Saved locally after claim"})
    response = canvas.submit(claim, text="Late result")
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "node_version_changed"
    current = canvas.runtime.workflows.get_node(canvas.workflow_id, node)
    assert current.structured_content == {"content": "Saved locally after claim"}
    with canvas.runtime.database.engine.connect() as connection:
        assert connection.scalars(select(AgentCanvasNodeTextVersionRow.text_version_id)).all() == [
            claim["task"]["brief"]["previous_result"]["version_id"]
        ]


@pytest.mark.parametrize("when", ["before_submission", "before_publication"])
def test_same_words_restored_over_a_pending_edit_fence_the_redo(canvas, monkeypatch, when):
    node = canvas.add("text")
    for words in ("same", "second"):
        canvas.run(node)
        _publish(canvas, canvas.claim(_task(canvas, node)), text=words)
    _patch_document(canvas, node, {"content": "same"})
    edit, _, first = _versions(canvas, node)
    canvas.run(node)
    claim = canvas.claim(_task(canvas, node))
    if when == "before_publication":
        with monkeypatch.context() as patch:
            patch.setattr(CodexResultRecovery, "recover", lambda *_: False)
            response = canvas.submit(claim, text="overtaken")
            assert response.json()["task"]["status"] == "publishing"
    restored = canvas.client.post(
        f"{canvas.url}/nodes/{node}/versions/{first['version_id']}/restore",
        json={"expected_current_version_id": edit["version_id"]},
    )
    assert restored.status_code == 200, restored.text
    if when == "before_submission":
        response = canvas.submit(claim, text="overtaken")
        assert response.status_code == 409, response.text
        assert response.json()["detail"]["code"] == "node_version_changed"
    else:
        canvas.runtime.provider_recovery.recover_due_tasks()
    assert _versions(canvas, node) == restored.json()["versions"]["versions"]
    assert claim["task"]["brief"]["previous_result"]["version_id"] == edit["version_id"]
    task = canvas.client.get(canvas.path(claim["task"])).json()
    assert task["status"] == "superseded" and task["error"]["code"] == "node_version_changed"


@pytest.mark.parametrize(
    ("kind", "document"),
    [
        ("text", {"text": "First draft", "tags": ["original"]}),
        ("script", {"script_text": "First draft", "text": "Older", "scenes": [{"id": 1}]}),
    ],
)
def test_legacy_text_survives_first_redo_and_restores_raw_document(canvas, kind, document):
    source = canvas.add(kind, content=document)
    (old,) = _versions(canvas, source)
    assert old["text"] == "First draft" and old["origin"] == "unknown"
    (entry,) = canvas.client.get(f"{canvas.url}/codex/brief").json()["nodes"]
    assert entry["has_result"] and entry["version_id"] == old["version_id"]
    assert entry["excerpt"] == old["text"]
    canvas.run(source)
    claim = canvas.claim(_task(canvas, source))
    previous = claim["task"]["brief"]["previous_result"]
    assert previous["text"] == old["text"] and previous["version_id"] == old["version_id"]
    result = _publish(canvas, claim, text="Replacement")
    assert result["version_no"] == 2
    restored = canvas.client.post(
        f"{canvas.url}/nodes/{source}/versions/{old['version_id']}/restore",
        json={"expected_current_version_id": result["text_version_id"]},
    )
    assert restored.status_code == 200, restored.text
    node = canvas.client.get(f"{canvas.url}/nodes/{source}").json()
    assert node["structured_content"] == document and node["status"] == "ready"
    target = canvas.add("text", inputs=(source,))
    canvas.run(target)
    (item,) = canvas.claim(_task(canvas, target))["task"]["brief"]["inputs"]
    assert item["version_id"] == _versions(canvas, source)[0]["version_id"]
    assert item["text"] == "First draft"


@pytest.mark.parametrize(("kind", "key"), [("text", "text"), ("script", "script_text")])
def test_legacy_input_edit_before_claim_preserves_previous_identity(canvas, kind, key):
    source = canvas.add(kind)
    _patch_document(canvas, source, {key: "Original"})
    target = canvas.add("text", inputs=(source,))
    canvas.run(target)
    waiting = _task(canvas, target)
    (before,) = waiting["brief"]["inputs"]
    assert before["text"] == "Original" and before["version_id"]
    edited = {"content": None, key: "Edited" * 3000}
    _patch_document(canvas, source, edited)
    claimed = canvas.claim(waiting)["task"]
    assert claimed["input_version"] != waiting["input_version"]
    (after,) = claimed["brief"]["inputs"]
    assert after["text"] == edited[key]
    assert [v["version_id"] for v in _versions(canvas, source)] == [
        after["version_id"],
        before["version_id"],
    ]
    _patch_document(canvas, source, {**edited, "content": ""})
    assert _versions(canvas, source)[0]["text"] == ""


@pytest.mark.parametrize(("kind", "key"), [("text", "text"), ("script", "script_text")])
def test_legacy_text_in_live_and_frozen_provider_inputs(canvas, kind, key):
    source = canvas.add(kind, content={key: "Before"})
    target = canvas.add("text", inputs=(source,))
    bindings = canvas.runtime.bindings
    (live,) = bindings.snapshot_prompt_context(canvas.workflow_id, target)
    assert live.content == "Before"
    _patch_document(canvas, source, {key: "After"})
    snapshot = NodeRunBindingSnapshotV2(
        binding_id=live.binding_id,
        input_role="text_context",
        order=0,
        source_kind="node_output",
        source_id=source,
    )
    (frozen,) = bindings.resolve_frozen_run_input_resolution(
        canvas.workflow_id, target, (snapshot,), node_run_id="legacy"
    ).inputs
    assert frozen.content == "After" and frozen.content_hash != live.content_hash


def test_pending_script_identity_refreshes_at_claim_and_stays_in_result_history(canvas):
    script = canvas.add("script")
    canvas.run(script)
    _publish(canvas, canvas.claim(_task(canvas, script)), text="Hello")
    document = {"content": "Hello", "total_duration_seconds": 8}
    _patch_document(canvas, script, document)
    eight = _versions(canvas, script)[0]["version_id"]
    target = canvas.add("text", inputs=(script,))
    canvas.run(target)
    waiting = _task(canvas, target)
    _patch_document(canvas, script, {**document, "total_duration_seconds": 9})
    nine = _versions(canvas, script)[0]["version_id"]
    assert eight != nine
    claim = canvas.claim(waiting)
    stale = canvas.submit(claim, text="Earlier", input_version=waiting["input_version"])
    assert stale.status_code == 409, stale.text
    assert stale.json()["detail"]["code"] == "codex_input_version_mismatch"
    assert waiting["brief"]["inputs"][0]["version_id"] == eight
    assert claim["task"]["input_version"] != waiting["input_version"]
    (item,) = claim["task"]["brief"]["inputs"]
    assert (item["version_id"], item["version_no"], item["origin"]) == (nine, 3, "unknown")
    with canvas.runtime.database.engine.connect() as connection:
        stored = connection.scalar(
            select(AgentCanvasNodeTextVersionRow.content_json).where(
                AgentCanvasNodeTextVersionRow.text_version_id == nine
            )
        )
    assert json.loads(stored) == {**document, "total_duration_seconds": 9}
    _patch_document(canvas, script, {**document, "total_duration_seconds": 10})
    _publish(canvas, claim, text="Read at nine seconds")
    history = _versions(canvas, script)
    assert [v["version_no"] for v in history] == [4, 3, 2, 1]
    assert history[2]["version_id"] == eight
    assert history[1]["version_id"] == nine and history[1]["origin"] == "unknown"
    assert _versions(canvas, target)[0]["inputs"][0]["version_id"] == nine


def test_pending_script_redo_checks_the_whole_document_and_ignores_noop_edits(canvas):
    node = canvas.add("script")
    document = {"content": "Hello", "total_duration_seconds": 8}
    _patch_document(canvas, node, document)
    canvas.run(node)
    waiting = _task(canvas, node)
    _patch_document(canvas, node, {**document, "total_duration_seconds": 9})
    claim = canvas.claim(waiting)
    assert claim["task"]["input_version"] != waiting["input_version"]
    _patch_document(canvas, node, {"total_duration_seconds": 9, "content": "Hello"})
    assert len(_versions(canvas, node)) == 2
    assert _publish(canvas, claim, text="Hello")["version_no"] == 3
    canvas.run(node)
    redo = canvas.claim(_task(canvas, node))
    _patch_document(canvas, node, document)
    response = canvas.submit(redo, text="Late result")
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "node_version_changed"


def test_cleared_document_with_history_keeps_a_version_without_a_usable_result(canvas):
    node = canvas.add("text")
    canvas.run(node)
    _publish(canvas, canvas.claim(_task(canvas, node)), text="First")
    _patch_document(canvas, node, {})
    blank = _versions(canvas, node)[0]["version_id"]
    canvas.run(node)
    claim = canvas.claim(_task(canvas, node))
    brief = claim["task"]["brief"]
    assert not brief["scope"]["replaces_current_result"]
    assert brief["previous_result"]["version_id"] == blank
    _patch_document(canvas, node, {"content": "Newer"})
    assert _versions(canvas, node)[1]["version_id"] == blank


def test_all_uploaded_references_survive_the_default_eight_slot_provider_limit(canvas, picture):
    node = canvas.add("image", parameters={"aspect_ratio": "16:9"})
    data = picture("testsrc2")
    expected = []
    for index in range(9):
        upload = canvas.runtime.assets.upload_bytes(
            canvas.workflow_id,
            filename="product.png",
            mime_type="image/png",
            content=data,
            title=f"Reference {index}",
            media_type="image",
            idempotency_key=uuid4().hex,
        )
        expected.append(upload.version_id)
        _bind_image(canvas, node, upload.asset_id, upload.version_id, index)
    canvas.run(node)
    brief = canvas.claim(_task(canvas, node))["task"]["brief"]
    assert brief["scope"]["allowed_version_ids"] == expected
    assert [item["version_id"] for item in brief["inputs"]] == expected
    for index, item in enumerate(brief["inputs"]):
        assert item["origin"] == "user_upload"
        assert item["instruction"] == f"Focus on detail {index}"
        assert item["order"] == index + 1
