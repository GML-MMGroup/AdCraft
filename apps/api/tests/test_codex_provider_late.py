"""Provider text history and publication after the author has changed an output."""

from unittest.mock import Mock, patch

import pytest

from app.api.v2.endpoints.agent_canvas import get_agent_canvas_runtime
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.schemas.agent_canvas_runtime import ResolvedModelExecutionV1
from app.services.agent_canvas_node_execution import NodeExecutionOutcome
from test_canvas_regeneration import image_graph as image_graph
from test_codex_tasks_brief import (
    _bind_image,
    _patch_document,
    _publish,
    _task,
    _versions,
    picture as picture,
)
from test_codex_tasks_helpers import canvas as canvas


@pytest.fixture
def provider(canvas, monkeypatch):
    runtime = canvas.runtime
    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    monkeypatch.setitem(
        canvas.client.app.dependency_overrides, get_agent_canvas_runtime, lambda: runtime
    )
    scheduler = runtime.scheduler
    monkeypatch.setattr(runtime.nodes._model_selection, "validate_authoring", lambda *a, **kw: None)
    monkeypatch.setattr(
        scheduler._model_resolution,
        "resolve",
        lambda *_: ResolvedModelExecutionV1(
            model_ref="offline:writer",
            provider_id="offline",
            provider_model_id="writer",
            provider_protocol="test",
            capability="text",
            credential_revision=1,
            catalog_revision=1,
        ),
    )
    monkeypatch.setattr(scheduler._dispatcher, "prepare", lambda context: context)
    dispatch = Mock(return_value=NodeExecutionOutcome(structured_content={"content": "Paid"}))
    monkeypatch.setattr(scheduler._dispatcher, "execute", dispatch)
    return dispatch


def _restore(canvas, node, version, current):
    response = canvas.client.post(
        f"{canvas.url}/nodes/{node}/versions/{version['version_id']}/restore",
        json={"expected_current_version_id": current["version_id"]},
    )
    assert response.status_code == 200, response.text
    return response.json()["versions"]["versions"][0]


def test_media_restored_after_admission_stays_current(image_graph):
    runtime, workflow, (node, _, _), _, request, run = image_graph
    run("first", [node])
    first = runtime.workflows.get_node(workflow, node).output_asset_version_id
    run("second", [node])
    second = runtime.workflows.get_node(workflow, node).output_asset_version_id
    with patch.object(runtime.scheduler, "resume"):
        queued = run("third", [node])[node]
    path = f"/nodes/{node}/versions"
    restored = request(
        f"{path}/{first}/restore", {"expected_current_version_id": second}, "restore"
    )["versions"]["versions"][0]
    runtime.scheduler.resume(queued.execution_id)
    assert runtime.runtime_repository.get_execution(queued.execution_id).status == "completed"
    assert (
        runtime.workflows.get_node(workflow, node).output_asset_version_id == restored["version_id"]
    )
    history = request(path, None, "read", "GET")["versions"]
    assert len(history) == 4 and not history[0]["is_current"]
    assert history[0]["origin"] == "provider"
    selected = request(
        f"{path}/{history[0]['version_id']}/restore",
        {"expected_current_version_id": restored["version_id"]},
        "use-late",
    )
    assert (
        selected["versions"]["versions"][0]["restored_from_version_id"] == history[0]["version_id"]
    )


def test_two_late_results_do_not_move_the_current_version(canvas, provider):
    node = canvas.add("text", content={"text": "Before"})
    canvas.executor("provider")
    scheduler = canvas.runtime.scheduler
    commit = scheduler._result_committer.commit
    saved = []

    def finish(command):
        _patch_document(canvas, node, {"content": "Paid" if not saved else ""})
        saved.append(_versions(canvas, node)[0])
        return commit(command)

    with patch.object(scheduler._result_committer, "commit", finish):
        for index in range(2):
            canvas.run(node)
            versions = _versions(canvas, node)
            assert [v["version_id"] for v in versions if v["is_current"]] == [
                saved[index]["version_id"]
            ]
            assert versions[0]["origin"] == "provider"
    assert canvas.runtime.workflows.get_node(canvas.workflow_id, node).status == "draft"
    assert [v["version_no"] for v in versions] == [5, 4, 3, 2, 1]
    assert _restore(canvas, node, versions[2], saved[-1])["text"] == "Paid"


@pytest.mark.parametrize("kind", ["text", "script"])
def test_each_provider_result_preserves_its_model_and_the_previous_edit(canvas, provider, kind):
    node = canvas.add(kind)
    canvas.run(node)
    _publish(canvas, canvas.claim(_task(canvas, node)), text="Paid")
    canvas.executor("provider")
    _patch_document(canvas, node, {"content": "Before"})
    edit, original = _versions(canvas, node)
    canvas.run(node)
    first = _versions(canvas, node)[0]
    canvas.run(node)
    assert provider.call_count == 2
    history = _versions(canvas, node)
    assert [v["origin"] for v in history] == ["provider", "provider", "unknown", "codex"]
    second, previous, saved_edit, saved_original = history
    assert [v["version_id"] for v in (previous, saved_edit, saved_original)] == [
        v["version_id"] for v in (first, edit, original)
    ]
    for result in (second, previous):
        assert (result["provider"], result["model_id"], result["text"]) == (
            "offline",
            "writer",
            "Paid",
        )
    current = _restore(canvas, node, edit, second)
    assert current["text"] == "Before"
    for result in (previous, second):
        current = _restore(canvas, node, result, current)
        assert current["restored_from_version_id"] == result["version_id"]
        assert current["origin"] == "provider" and current["model_id"] == "writer"


@pytest.mark.parametrize("kind", ["text", "script"])
def test_provider_version_keeps_the_inputs_used_before_a_later_edit(
    canvas, provider, picture, kind
):
    key = "script_text" if kind == "script" else "text"
    brief = canvas.add(kind, content={key: "First brief"})
    node = canvas.add(kind, inputs=(brief,))
    still = canvas.runtime.assets.upload_bytes(
        canvas.workflow_id,
        filename="product.png",
        mime_type="image/png",
        content=picture("testsrc2"),
        title="Product photo",
        media_type="image",
        idempotency_key="product",
    )
    _bind_image(canvas, node, still.asset_id, still.version_id, index=1)
    canvas.run(node)
    _publish(canvas, canvas.claim(_task(canvas, node)), text="First draft")
    original = _versions(canvas, node)[0]
    assert [item["version_id"] for item in original["inputs"]] == [
        _versions(canvas, brief)[0]["version_id"],
        still.version_id,
    ]

    canvas.executor("provider")
    commit = canvas.runtime.scheduler._result_committer.commit

    def finish(command):
        _patch_document(canvas, brief, {"content": "Next brief"})
        return commit(command)

    with patch.object(canvas.runtime.scheduler._result_committer, "commit", finish):
        canvas.run(node)
    first = _versions(canvas, node)[0]
    assert first["origin"] == "provider" and first["inputs"] == original["inputs"]
    canvas.run(node)
    second = _versions(canvas, node)[0]
    assert second["inputs"][0]["version_id"] == _versions(canvas, brief)[0]["version_id"]
    assert second["inputs"] != first["inputs"]
    assert _restore(canvas, node, first, second)["inputs"] == first["inputs"]


@pytest.mark.parametrize("kind", ["text", "script"])
@pytest.mark.parametrize("change", ["edit", "restore", "waiting"])
def test_late_provider_result_keeps_the_authors_version(canvas, provider, kind, change):
    runtime = canvas.runtime
    source = canvas.add("text") if change == "waiting" else None
    node = canvas.add(kind, inputs=(source,) if source else ())
    _patch_document(canvas, node, {"content": "Original"})
    original = _versions(canvas, node)[0]
    canvas.executor("provider")
    if source:
        AgentCanvasExecutorRepository(runtime.database, runtime.event_repository).set_node_choice(
            canvas.workflow_id, source, "codex", confirm_provider_billing=False
        )
        execution = canvas.run(source, node)["execution_id"]
        provider.assert_not_called()
        _patch_document(canvas, node, {"content": "Edited"})
        edit = current = _versions(canvas, node)[0]
        _publish(canvas, canvas.claim(_task(canvas, source)), text="Input")
    else:
        scheduler = runtime.scheduler
        with patch.object(scheduler, "resume"):
            execution = canvas.run(node)["execution_id"]
        commit = scheduler._result_committer.commit
        visible = []

        def finish(command):
            assert runtime.workflows.get_node(canvas.workflow_id, node).status == "working"
            _patch_document(canvas, node, {"content": "Edited"})
            visible.append(_versions(canvas, node)[0])
            if change == "restore":
                visible.append(_restore(canvas, node, original, visible[0]))
            return commit(command)

        with patch.object(scheduler._result_committer, "commit", finish):
            scheduler.resume(execution)
        edit, current = visible[0], visible[-1]
    provider.assert_called_once()
    assert runtime.runtime_repository.get_execution(execution).status == "completed"
    result = runtime.workflows.get_node(canvas.workflow_id, node)
    assert result.status == "ready" and result.structured_content == {"content": current["text"]}
    history = _versions(canvas, node)
    assert [v["version_id"] for v in history if v["is_current"]] == [current["version_id"]]
    late = history[0]
    assert (late["origin"], late["model_id"], late["text"]) == ("provider", "writer", "Paid")
    canvas.executor("codex")
    child = canvas.add("text", inputs=(node,))
    canvas.run(child)
    (item,) = canvas.claim(_task(canvas, child))["task"]["brief"]["inputs"]
    assert (item["text"], item["version_id"]) == (current["text"], current["version_id"])
    paid = _restore(canvas, node, late, current)
    assert paid["is_current"] and paid["origin"] == "provider"
    assert _restore(canvas, node, edit, paid)["text"] == "Edited"
