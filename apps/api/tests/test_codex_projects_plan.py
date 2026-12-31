"""Transactional storyboard plan behavior through the public API."""

from concurrent.futures import ThreadPoolExecutor
from itertools import combinations
import json
from threading import Barrier

import pytest
from sqlalchemy import select

from app.persistence.models import AgentCanvasIdempotencyRow, AgentCanvasNodeTextVersionRow
from app.schemas.agent_canvas import CanvasBindingV2
from codex_projects_helpers import apply_plan
from codex_projects_helpers import project as project
from test_codex_acceptance import ROOT, clip, item, make, ok
from test_codex_projects_brief import _upload
from test_codex_projects_tasks import _claim, _export, _get, _ids, _plan, _run, _submit
from test_codex_tasks_helpers import canvas as canvas


pytestmark = pytest.mark.integration


@pytest.mark.media
def test_plan_is_idempotent_and_canvas_opens(project):
    client, _, workflow_id, settings = project
    url = f"/api/v2/workflows/{workflow_id}"
    _, asset = _upload(client, workflow_id, settings)
    upload = _add(client, url, source_asset_id=asset["asset_id"])
    example = ROOT / "plugins/adcraft-dev/fixtures/codex/plan.request.json"
    body = json.loads(example.read_text("utf-8").replace("node_upload", upload["node_id"]))
    first = client.post(f"{url}/codex/plan", json=body)
    second = client.post(f"{url}/codex/plan", json=body)
    assert first.status_code == second.status_code == 200
    assert second.json() == {**first.json(), "replayed": True}
    assert first.json()["shot_count"] == 6 and first.json()["planned_seconds"] == 30
    canvas = client.get(url)
    assert canvas.status_code == 200
    assert len(canvas.json()["nodes"]) == len(body["items"]) + 1
    editor = client.get(f"{url}/nodes/{_ids(first.json())['film']}")
    assert editor.status_code == 200 and editor.json()["node_type"] == "editing"
    assert "automatic_default_export" not in editor.json()["metadata"]
    noop = client.post(f"{url}/codex/plan", json={**body, "request_key": "repeat-example"})
    assert {row["action"] for row in noop.json()["items"]} == {"unchanged"}
    assert client.get(url).json() == canvas.json()


def test_invalid_plan_is_atomic(project):
    client, _, workflow_id, _ = project
    response = client.post(
        f"/api/v2/workflows/{workflow_id}/codex/plan",
        json={
            "request_key": "cycle",
            "items": [
                {
                    "item_key": "a",
                    "purpose": "picture",
                    "title": "A",
                    "prompt": "a",
                    "inputs": [{"item_key": "b"}],
                },
                {
                    "item_key": "b",
                    "purpose": "picture",
                    "title": "B",
                    "prompt": "b",
                    "inputs": [{"item_key": "a"}],
                },
            ],
        },
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "codex_plan_invalid"
    assert client.get(f"/api/v2/workflows/{workflow_id}").json()["nodes"] == []


def test_plan_inputs_bind_in_order(project):
    client, _, workflow_id, _ = project
    ids = apply_plan(
        client,
        workflow_id,
        [
            {"item_key": "picture", "purpose": "picture", "title": "Picture", "prompt": "p"},
            {
                "item_key": "clip",
                "purpose": "clip",
                "title": "Clip",
                "prompt": "c",
                "shot": {"number": 1, "seconds": 3},
                "inputs": [{"item_key": "picture"}],
            },
        ],
    )
    canvas = client.get(f"/api/v2/workflows/{workflow_id}").json()
    binding = next(item for item in canvas["bindings"] if item["target_node_id"] == ids["clip"])
    assert binding["source"]["source_node_id"] == ids["picture"]
    assert binding["input_role"] == "image_reference"


def _shot(n):
    return [
        item(
            f"frame{n}", "keyframe", "script", shot={"number": n, "seconds": 5}, aspect_ratio=None
        ),
        clip(n, 5, f"frame{n}", audio=True),
    ]


def _story(count):
    return [
        item("script", "script", text="A bottle"),
        item("music", "music", seconds=count * 5),
        *(part for n in range(1, count + 1) for part in _shot(n)),
        item("film", "film", *(f"clip{n}" for n in range(1, min(count, 19) + 1)), "music"),
    ]


def _nodes(canvas):
    return {node["node_id"]: node for node in canvas["nodes"]}


def _post(client, url, path, **body):
    response = client.post(
        f"{url}/{path}", headers={"If-Match": client.get(url).headers["etag"]}, json=body
    )
    assert response.status_code == 201, response.text
    return response.json()


def _add(client, url, kind="image", **values):
    return _post(
        client,
        url,
        "nodes",
        title="Manual",
        node_type=kind,
        creative_role=kind if kind in ("script", "editing") else f"general_{kind}",
        position={"x": 0, "y": 0},
        **values,
    )["node"]


def _bind(client, url, source, target):
    return _post(
        client,
        url,
        "bindings",
        source={"kind": "node_output", "source_node_id": source},
        input_role="image_reference",
        target_node_id=target,
        label="Keep this label",
    )["binding"]


def _invalid(client, url, *items):
    before = client.get(url).json()
    response = client.post(f"{url}/codex/plan", json={"request_key": "invalid", "items": items})
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "codex_plan_invalid"
    assert client.get(url).json() == before


def test_six_shots_concurrent_plan_partial_edit_replay_and_true_noop(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    path = f"{url}/codex/plan"
    body = dict(request_key="initial", items=_story(6), target_seconds=30, aspect_ratio="9:16")
    barrier = Barrier(2)

    def plan(_):
        barrier.wait(timeout=10)
        response = client.post(path, json=body)
        assert response.status_code == 200, response.text
        return response.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, replay = sorted(pool.map(plan, range(2)), key=lambda r: r["replayed"])
    assert first["replayed"] is False
    assert replay == {**first, "replayed": True}
    ids = {row["item_key"]: row["node_id"] for row in first["items"]}
    before = client.get(url).json()
    nodes = _nodes(before)
    assert len(nodes) == len(ids) == 15
    assert nodes[ids["frame3"]]["parameters"] == {"aspect_ratio": "9:16"}
    assert nodes[ids["clip3"]]["parameters"] == {
        "duration_seconds": 5,
        "aspect_ratio": "16:9",
        "generate_audio": True,
    }
    assert nodes[ids["music"]]["parameters"] == {"duration_seconds": 30}
    assert nodes[ids["script"]]["structured_content"] == {"content": "A bottle"}

    changed = dict(request_key="change", items=[clip(3, 6, "frame3")])
    update = client.post(path, json=changed).json()
    assert update["items"] == [{"item_key": "clip3", "node_id": ids["clip3"], "action": "updated"}]
    assert (update["shot_count"], update["planned_seconds"], update["target_seconds"]) == (
        6,
        31,
        30,
    )
    after = client.get(url).json()
    assert after["bindings"] == before["bindings"]
    assert after["layout_revision"] == before["layout_revision"]
    assert after["revision"] == before["revision"] + 1
    assert {key for key, node in _nodes(after).items() if nodes[key] != node} == {ids["clip3"]}
    assert _nodes(after)[ids["clip3"]]["parameters"] == {
        "duration_seconds": 6,
        "aspect_ratio": "16:9",
        "generate_audio": False,
    }
    events = client.get(f"{url}/events")
    assert events.status_code == 200
    noop = client.post(path, json={**changed, "request_key": "same-content"}).json()
    assert noop["items"][0]["action"] == "unchanged"
    assert noop["workflow_revision"] == after["revision"]
    assert client.post(path, json=body).json() == replay
    conflict = client.post(path, json={**changed, "request_key": "initial"})
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["detail"]["code"] == "idempotency_conflict"
    assert client.get(url).json() == after
    assert client.get(f"{url}/events").json() == events.json()

    settings = client.post(
        path,
        json={**changed, "request_key": "settings", "target_seconds": 31, "aspect_ratio": "1:1"},
    ).json()
    assert settings["workflow_revision"] == after["revision"] + 1
    assert settings["target_seconds"] == 31
    assert settings["items"][0]["action"] == "unchanged"
    apply_plan(client, workflow_id, [_shot(3)[0]])
    assert _nodes(client.get(url).json())[ids["frame3"]]["parameters"] == {"aspect_ratio": "1:1"}


def test_plan_keeps_existing_edges_and_changes_only_requested_inputs(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    ids = apply_plan(
        client, workflow_id, [item(k, "picture") for k in ("a", "b", "c")] + [clip(1, 5, "a", "b")]
    )
    original = {b["source"]["source_node_id"]: b for b in client.get(url).json()["bindings"]}
    other = _add(client, url)["node_id"]
    manual = _bind(client, url, other, ids["clip1"])
    instruction = "Keep the logo visible. " * 10
    apply_plan(
        client,
        workflow_id,
        [clip(1, 5, {"item_key": "b", "instruction": instruction}, "a", {"node_id": other})],
    )
    rows = {b["source"]["source_node_id"]: b for b in client.get(url).json()["bindings"]}
    assert rows[other] == manual
    assert len(rows) == 3
    for key in ("a", "b"):
        assert rows[ids[key]]["binding_id"] == original[ids[key]]["binding_id"]
    assert rows[ids["b"]]["label"] == instruction[:160]
    assert rows[ids["b"]]["metadata"]["instruction"] == instruction
    assert rows[ids["b"]]["order"] < rows[ids["a"]]["order"]
    apply_plan(client, workflow_id, [clip(1, 5, "c", "a")])
    rows = {b["source"]["source_node_id"]: b for b in client.get(url).json()["bindings"]}
    assert set(rows) == {other, ids["a"], ids["c"]}
    assert rows[other] == manual
    assert rows[ids["a"]]["binding_id"] == original[ids["a"]]["binding_id"]


def test_cycle_through_existing_node_unknown_input_wrong_type_and_input_limit(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    external = _add(client, url)["node_id"]
    keys = [f"pic{n}" for n in range(20)]
    ids = apply_plan(client, workflow_id, [item(k, "picture") for k in keys] + [clip(1)])
    _bind(client, url, ids["pic0"], external)
    _bind(client, url, external, ids["clip1"])
    extra = item("new", "picture")
    _invalid(client, url, extra, item("pic0", "picture", {"node_id": external}))
    _invalid(client, url, extra, item("pic0", "picture", "unknown"))
    _invalid(client, url, extra, item("pic0", "picture", "clip1"))
    _invalid(client, url, extra, clip(1, 5, *keys))
    _invalid(client, url, extra, item("bad", "picture", use_node_id=ids["clip1"]))


def test_plan_validates_editor_against_retained_and_proposed_inputs(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    soundtrack = item("score", "music", seconds=5)
    ids = apply_plan(client, workflow_id, [item("film", "film"), soundtrack])
    manual = _add(client, url, "audio")["node_id"]
    _invalid(client, url, item("film", "film", {"node_id": manual}))
    _invalid(client, url, clip(1, 5, "film"))
    competing = item("second", "music", seconds=5)
    _invalid(client, url, item("film", "film", "score", "second"), competing)
    _post(
        client,
        url,
        "bindings",
        source={"kind": "node_output", "source_node_id": ids["score"]},
        target_node_id=ids["film"],
        input_role="audio_reference",
    )
    _invalid(client, url, item("film", "film", "second"), competing)


def test_old_edges_of_other_nodes_do_not_block_a_plan(project):
    client, runtime, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    editor = _add(client, url, "editing")["node_id"]
    sound = _add(client, url, "audio")
    # The current rules refuse this sound, but an older canvas can still hold the edge.
    edge = CanvasBindingV2(
        binding_id="binding_old",
        workflow_id=workflow_id,
        source={"kind": "node_output", "source_node_id": sound["node_id"]},
        target_node_id=editor,
        input_role="audio_reference",
        order=0,
        created_at=sound["created_at"],
        updated_at=sound["created_at"],
    )
    revision = runtime.workflows.get_workflow(workflow_id).revision
    runtime.workflows.add_binding(edge, expected_revision=revision)
    apply_plan(client, workflow_id, [clip(1)])
    _invalid(client, url, item("film", "film", use_node_id=editor))


@pytest.mark.media
def test_plan_rejects_another_projects_image_and_trashed_workflow(project):
    client, runtime, workflow_id, settings = project
    url = f"/api/v2/workflows/{workflow_id}"
    other = client.post(
        "/api/v2/projects", headers={"Idempotency-Key": "second"}, json={"name": "Other"}
    ).json()
    _, asset = _upload(client, other["workflow_id"], settings)
    ref = {key: asset[key] for key in ("asset_id", "version_id")}
    _invalid(client, url, item("new", "picture"), item("bad", "picture", ref))
    body = {"request_key": "previous", "items": [clip(1)]}
    assert client.post(f"{url}/codex/plan", json=body).is_success
    own = f"/api/v2/projects/{client.get(url).json()['project_id']}"
    removed = client.delete(own, headers={"If-Match": client.get(own).headers["etag"]})
    assert removed.is_success, removed.text
    refused = client.post(f"{url}/codex/plan", json=body)
    assert refused.status_code == 404, refused.text
    purged = client.delete(f"{own}/permanent", headers={"If-Match": removed.headers["etag"]})
    assert purged.is_success, purged.text
    assert client.post(f"{url}/codex/plan", json=body).status_code == 404
    with runtime.database.engine.connect() as connection:
        assert (
            connection.scalar(
                select(AgentCanvasIdempotencyRow.record_id).where(
                    AgentCanvasIdempotencyRow.operation == f"codex_plan:{workflow_id}"
                )
            )
            is None
        )


def test_each_plan_parameter_is_an_edit_and_keeps_other_controls(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    manual = _add(client, url, "video", parameters={"seed": 42, "resolution": "720p"})
    adopted = dict(clip(1), use_node_id=manual["node_id"])
    music = item("music", "music", seconds=5)
    voice = item("voice", "voice", seconds=4)
    ids = apply_plan(client, workflow_id, [adopted, music, voice])
    updated = dict(adopted)
    for i, change in enumerate(
        (
            {"needs_audio": True},
            {"aspect_ratio": "1:1"},
            {"shot": {"number": 1, "seconds": 6}},
            {"shot": {"number": 2, "seconds": 6}},
            {"title": "New title"},
        )
    ):
        updated.update(change)
        response = client.post(
            f"{url}/codex/plan", json={"request_key": f"edit{i}", "items": [updated]}
        )
        assert response.status_code == 200, response.text
        assert response.json()["items"][0]["action"] == "updated"
    apply_plan(client, workflow_id, [dict(music, seconds=6), dict(voice, seconds=3)])
    nodes = _nodes(client.get(url).json())
    assert nodes[ids["clip1"]]["parameters"] == {
        "seed": 42,
        "resolution": "720p",
        "duration_seconds": 6,
        "aspect_ratio": "1:1",
        "generate_audio": True,
    }
    assert nodes[ids["voice"]]["parameters"] == {"duration_seconds": 3}
    assert nodes[ids["music"]]["parameters"] == {"duration_seconds": 6}
    assert nodes[ids["music"]]["structured_content"]["duration_seconds"] == 6


def test_adopt_script_keep_finished_then_replace_preserving_extra_keys(project):
    client, runtime, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    content = {"content": "Manual text", "title": "Manual heading"}
    script = _add(client, url, "script", structured_content=content)
    node = script["node_id"]
    adopted = item("script", "script", use_node_id=node, title="Manual", text="Manual text")
    first = client.post(
        f"{url}/codex/plan", json={"request_key": "adopt", "items": [adopted]}
    ).json()
    assert first["items"][0]["action"] == "unchanged"
    before = _nodes(client.get(url).json())[node]
    assert before["revision"] == script["revision"]
    assert before["metadata"]["codex_plan_item_key"] == "script"
    body = {
        "request_key": "change",
        "items": [{**adopted, "text": "Edited text", "title": "Updated"}],
    }
    kept = client.post(f"{url}/codex/plan", json=body).json()
    assert kept["items"][0]["action"] == "kept_finished"
    assert _nodes(client.get(url).json())[node] == before
    replaced = client.post(
        f"{url}/codex/plan", json={**body, "request_key": "replace", "replace_finished": True}
    ).json()
    assert replaced["items"][0]["action"] == "updated"
    assert _nodes(client.get(url).json())[node]["structured_content"] == {
        **content,
        "content": "Edited text",
    }
    versions = client.get(f"{url}/nodes/{node}/versions").json()["versions"]
    # The wire enum cannot represent manual edits. The durable row can.
    assert [(v["text"], v["origin"]) for v in versions] == [
        ("Edited text", "codex"),
        ("Manual text", "unknown"),
    ]
    with runtime.database.engine.connect() as connection:
        assert (
            connection.scalar(
                select(AgentCanvasNodeTextVersionRow.origin).where(
                    AgentCanvasNodeTextVersionRow.text_version_id == versions[1]["version_id"]
                )
            )
            == "user"
        )


def test_plan_text_versions_credit_only_the_agent_who_wrote_each_text(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}/nodes"
    writer = {"role": "storyboard", "label": "Script writer", "model": "writer-a"}
    editor = {"role": "main", "label": "Editor", "model": "writer-b"}
    script = item("script", "script", text="First draft")
    note = item("note", "note", text="Use a single take.")
    ids = apply_plan(client, workflow_id, [script, note], agent=writer)
    apply_plan(
        client,
        workflow_id,
        [dict(script, text="Final draft"), note],
        agent=editor,
        replace_finished=True,
    )
    path = f"{url}/{ids['script']}/versions"
    current, first = ok(client.get(path))["versions"]
    (unchanged,) = ok(client.get(f"{url}/{ids['note']}/versions"))["versions"]
    for version, author in ((current, editor), (first, writer), (unchanged, writer)):
        assert version["origin"] == "codex"
        assert version["execution"] == {
            "agent": author,
            "method": "model_text",
            "tool": None,
            "model": None,
        }
    restored = ok(
        client.post(
            f"{path}/{first['version_id']}/restore",
            json={"expected_current_version_id": current["version_id"]},
        )
    )
    assert restored["versions"]["versions"][0]["execution"] == first["execution"]


def test_script_history_distinguishes_boolean_from_numeric_edits(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    script = _add(client, url, "script", structured_content={"content": "Draft", "flag": True})
    node = script["node_id"]
    apply_plan(
        client,
        workflow_id,
        [item("script", "script", use_node_id=node, text="Ready")],
        replace_finished=True,
    )
    path = f"{url}/nodes/{node}"
    original = ok(client.get(f"{path}/versions"))["versions"][0]
    for text in ("Editing", "Ready"):
        ok(
            client.patch(
                path,
                headers={"If-Match": client.get(url).headers["etag"]},
                json={"structured_content": {"content": text, "flag": 1}},
            )
        )
    assert type(ok(client.get(path))["structured_content"]["flag"]) is int
    history = ok(client.get(f"{path}/versions"))["versions"]
    assert history[0]["version_id"] != original["version_id"]
    assert history[0]["origin"] == "unknown"
    assert history[1]["text"] == "Editing" and history[1]["origin"] == "unknown"
    assert history[2]["version_id"] == original["version_id"]
    restored = ok(
        client.post(
            f"{path}/versions/{original['version_id']}/restore",
            json={"expected_current_version_id": history[0]["version_id"]},
        )
    )
    assert restored["versions"]["versions"][1]["version_id"] == history[0]["version_id"]
    assert ok(client.get(path))["structured_content"]["flag"] is True


def test_delete_and_replan_shot(project):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    ids = apply_plan(client, workflow_id, _story(1))
    for key, remaining in (("clip1", 1), ("frame1", 0)):
        response = client.delete(
            f"{url}/nodes/{ids[key]}", headers={"If-Match": client.get(url).headers["etag"]}
        )
        assert response.status_code == 200, response.text
        summary = client.get(f"{url}/codex/brief").json()["plan"]
        assert summary["shot_count"] == remaining
        assert summary["planned_seconds"] == remaining * 5
        assert summary["item_count"] == remaining + 3
        assert len(client.get(f"{url}/film").json()["shots"]) == remaining
    again = apply_plan(client, workflow_id, _shot(1))
    assert again["clip1"] != ids["clip1"] and again["frame1"] != ids["frame1"]
    assert client.get(f"{url}/codex/brief").json()["plan"]["shot_count"] == 1


@pytest.mark.media
@pytest.mark.slow
def test_adopt_finished_editor_without_rewriting_user_request(canvas, tmp_path):
    key = _ids(_plan(canvas, clip(1, 1, audio=True)))["clip1"]
    _run(canvas, key)
    _submit(canvas, _claim(canvas, key), make(tmp_path / "old.mp4", seconds=1, audio=True))
    editor = _add(canvas.client, canvas.url, "editing")["node_id"]
    ok(canvas.client.post(canvas.url + "/film/assemble", json={"editing_node_id": editor}))
    _export(canvas, editor)
    before = _get(canvas, f"/nodes/{editor}")
    assert before["output_asset_id"]
    result = _plan(canvas, item("film", "film", "clip1", use_node_id=editor))
    assert result["items"][0]["action"] == "kept_finished"
    after = _get(canvas, f"/nodes/{editor}")
    assert after["metadata"]["codex_plan_item_key"] == "film"
    assert after["metadata"]["codex_plan_purpose"] == "film"
    assert "automatic_default_export" not in after["metadata"]
    for field in ("structured_content", "title", "output_asset_id", "revision"):
        assert before[field] == after[field]
    assert not _get(canvas)["bindings"]


@pytest.mark.parametrize("count", [1, 6, 22])
def test_plan_layout_no_overlap_and_append_below_existing_shots(project, count):
    client, _, workflow_id, _ = project
    url = f"/api/v2/workflows/{workflow_id}"
    manual = _add(client, url)
    # Reverse order, including an independent clip that comes before its keyframe.
    items = list(reversed(_story(count)))
    next(i for i in items if i["item_key"] == "clip1")["inputs"] = []
    ids = apply_plan(client, workflow_id, items)
    before = _nodes(client.get(url).json())
    assert before[manual["node_id"]]["position"] == manual["position"]
    ids.update(apply_plan(client, workflow_id, _shot(count + 1)))
    nodes = _nodes(client.get(url).json())
    assert all(nodes[k]["position"] == v["position"] for k, v in before.items())

    def box(node):
        x, y = node["position"]["x"], node["position"]["y"]
        w, h = {"script": (248, 500), "image": (360, 360)}.get(node["node_type"], (272, 184))
        return x, y, x + w, y + h

    for a, b in combinations(nodes.values(), 2):
        x, y, r, s = box(a)
        u, v, w, h = box(b)
        assert r + 60 <= u or w + 60 <= x or s + 60 <= v or h + 60 <= y, (a["title"], b["title"])
    positions = {key: nodes[node]["position"] for key, node in ids.items()}
    assert (
        positions["script"]["x"]
        < positions["frame1"]["x"]
        < positions["clip1"]["x"]
        < positions["film"]["x"]
    )
    for n in range(1, count + 2):
        frame, video = positions[f"frame{n}"], positions[f"clip{n}"]
        assert frame["x"] == positions["frame1"]["x"]
        assert video["x"] == positions["clip1"]["x"]
        assert frame["y"] == video["y"]
        if n > 1:
            assert frame["y"] > positions[f"frame{n - 1}"]["y"]
