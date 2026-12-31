"""A deleted node can outlive the plan item that once belonged to it."""

from uuid import uuid4

import pytest

from codex_projects_helpers import apply_plan, project as project
from test_codex_acceptance import clip, item, ok
from test_codex_projects_film import _assemble, _clip, _export, _get, _plan, _publish, _tone


pytestmark = pytest.mark.integration


def _delete(client, url, node):
    return ok(
        client.delete(f"{url}/nodes/{node}", headers={"If-Match": client.get(url).headers["etag"]})
    )


def _undo(client, url, node):
    return ok(
        client.post(
            f"{url}/nodes/{node}/restore",
            headers={"If-Match": client.get(url).headers["etag"], "Idempotency-Key": uuid4().hex},
            json={},
        )
    )


@pytest.mark.media
@pytest.mark.parametrize("replacement, occupied", [("alt-clip2", False), ("new-clip-2", True)])
def test_undo_cannot_reclaim_a_replanned_shot(project, tmp_path, replacement, occupied):
    client, runtime, wf, settings = project
    url = f"/api/v2/workflows/{wf}"
    ids = _plan(client, wf, [1, 1, 1])
    footage = _clip(settings, tmp_path, 1.2)
    for key in ("clip-1", "clip-2", "clip-3"):
        _publish(runtime, wf, ids[key], footage)
    _assemble(client, wf)
    _export(client, runtime, wf, ids["film"])
    assert _get(client, wf)["state"] == "final"
    old = ids["clip-2"]
    previous = ok(client.get(f"{url}/nodes/{old}"))
    _delete(client, url, old)
    new = apply_plan(client, wf, [dict(clip(2, 1), item_key=replacement)])[replacement]
    if occupied:
        _publish(runtime, wf, new, _clip(settings, tmp_path, 1.2, color="blue"))
        _assemble(client, wf)
    restored = _undo(client, url, old)
    shot = _get(client, wf)["shots"][1]
    assert shot["clip_node_id"] == new
    if not occupied:
        assert _get(client, wf)["missing_shot_numbers"] == [2]
    assert restored["node"]["output_asset_version_id"] == previous["output_asset_version_id"]
    assert "codex_plan_item_key" not in restored["node"]["metadata"]
    connected = any(
        edge["source"]["source_node_id"] == old and edge["target_node_id"] == ids["film"]
        for edge in restored["workflow"]["bindings"]
    )
    assert connected == (not occupied)
    apply_plan(client, wf, [item("extra", "note", text="New direction")])
    assert ok(client.get(url + "/codex/brief"))["plan"]["item_count"] == 5


def test_undo_replaced_plan_items_keeps_results_without_plan_membership(project):
    client, _, wf, _ = project
    url = f"/api/v2/workflows/{wf}"
    shot = {"number": 1, "seconds": 1}
    originals = [
        item("note", "note", text="My old note"),
        item("script", "script", text="My old script"),
        item("music", "music", seconds=1),
        item("frame", "keyframe", shot=shot),
        item("film", "film", "music"),
    ]
    old = apply_plan(client, wf, originals)
    for node in old.values():
        _delete(client, url, node)
    new = apply_plan(
        client,
        wf,
        [
            item("note", "note", text="New note"),
            item("script", "script", text="New script"),
            item("music", "music", seconds=1),
            item("other-frame", "keyframe", shot=shot),
            item("other-film", "film", "music"),
        ],
    )
    for node in reversed(old.values()):
        restored = _undo(client, url, node)["node"]
        assert "codex_plan_item_key" not in restored["metadata"]
        assert "codex_plan_purpose" not in restored["metadata"]
    brief = ok(client.get(url + "/codex/brief"))
    assert {n["item_key"]: n["node_id"] for n in brief["nodes"] if n["item_key"]} == new
    for key in ("note", "script"):
        node = ok(client.get(f"{url}/nodes/{old[key]}"))
        assert node["structured_content"]["content"] == f"My old {key}"
    apply_plan(client, wf, [item("extra", "note", text="Another direction")])


@pytest.mark.media
def test_restored_music_cannot_displace_the_replacement_on_the_cut(project, tmp_path):
    client, runtime, wf, settings = project
    url = f"/api/v2/workflows/{wf}"
    ids = _plan(client, wf, [1], music=True)
    _publish(runtime, wf, ids["clip-1"], _clip(settings, tmp_path, 1))
    _publish(runtime, wf, ids["music"], _tone(settings, tmp_path))
    _assemble(client, wf)
    _delete(client, url, ids["music"])
    new = apply_plan(
        client,
        wf,
        [
            item("music", "music", seconds=1),
            item("film", "film", "clip-1", "music"),
        ],
    )
    _publish(runtime, wf, new["music"], _tone(settings, tmp_path, frequency=880))
    _assemble(client, wf)
    before = ok(client.get(f"{url}/nodes/{ids['film']}"))
    restored = _undo(client, url, ids["music"])
    assert len(restored["skipped_binding_ids"]) == 1
    assert _get(client, wf)["sound"]["music_node_id"] == new["music"]
    assert ok(client.get(f"{url}/nodes/{ids['film']}")) == before
    apply_plan(client, wf, [item("extra", "note", text="Another direction")])
