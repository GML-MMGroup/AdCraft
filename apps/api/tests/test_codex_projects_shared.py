"""Shared sources and node-local publication through the canvas APIs."""

from hashlib import sha256
import json
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.models import AgentCanvasNodeRow, AssetVersionRow
from app.schemas.v2_asset_library import AssetRecordCreate, AssetVersionCreate
from app.services.v2_storage_adapter import StorageAdapter
from test_agent_canvas_editor_export_evidence import _state
from test_codex_acceptance import clip, item, make, ok
from test_codex_projects_tasks import _claim, _export, _ids, _plan, _submit
from test_codex_tasks_helpers import AGENT, Canvas, canvas as canvas
from test_codex_tasks_publication import _purge


pytestmark = [pytest.mark.integration, pytest.mark.media]


def _create(canvas, kind, title, **fields):
    return ok(
        canvas.client.post(
            canvas.url + "/nodes",
            headers={"If-Match": canvas.client.get(canvas.url).headers["etag"]},
            json={
                "node_type": kind,
                "creative_role": "editing" if kind == "editing" else f"general_{kind}",
                "title": title,
                "position": {"x": 0, "y": 0},
                **fields,
            },
        )
    )["node"]["node_id"]


def _publish(canvas, node, picture, review="Checked"):
    canvas.run(node)
    claim = canvas.claim(next(t for t in canvas.tasks() if t["node_id"] == node))
    task = ok(canvas.submit(claim, picture, review_note=review))["task"]
    assert task["status"] == "succeeded", task
    return task["result"]


def _versions(canvas, node):
    return ok(canvas.client.get(f"{canvas.url}/nodes/{node}/versions"))["versions"]


def _restore(canvas, node, target, current):
    return canvas.client.post(
        f"{canvas.url}/nodes/{node}/versions/{target}/restore",
        json={"expected_current_version_id": current},
    )


@pytest.mark.parametrize("source", ["clip", "export", "browser"])
def test_local_preview_survives_library_copy_restore_and_export(canvas, tmp_path, source):
    client = canvas.client
    film = item("film", "film", "clip1")
    ids = _ids(_plan(canvas, dict(clip(1, 1), prompt="Private prompt"), film))
    canvas.run(ids["clip1"])
    result = _submit(
        canvas,
        _claim(canvas, ids["clip1"]),
        make(tmp_path / "preview.mp4", seconds=1),
        execution={"agent": AGENT, "method": "native_tool", "tool": "本地 FFmpeg 合成"},
        review_note="Private review",
    )
    assert result["execution"]["method"] == "local_composition"
    with canvas.runtime.database.engine.connect() as conn:
        metadata = conn.scalar(
            select(AssetVersionRow.metadata_json).where(
                AssetVersionRow.version_id == result["version_id"]
            )
        )
    assert json.loads(metadata)["codex_preview_only"] is True
    ok(client.post(canvas.url + "/film/assemble", json={}))
    exported = _export(canvas, ids["film"], expected_state="preview")["export"]
    if source == "browser":
        render = make(tmp_path / "browser.mp4", seconds=1, variant=1)
        exported = ok(
            client.post(
                canvas.url + "/assets/upload",
                headers={"Idempotency-Key": uuid4().hex},
                data={"metadata": json.dumps({"media_type": "video", "title": "Browser cut"})},
                files={"file": ("render.mp4", render.read_bytes(), "video/mp4")},
            )
        )["asset"]
        state = _state(
            [{"id": "one", "assetId": result["asset_id"], "versionId": result["version_id"]}]
        )
        state["snapshot"]["project"]["metadata"]["id"] = f"{canvas.workflow_id}:{ids['film']}"
        state["export"]["assetId"] = exported["asset_id"]
        ok(
            client.patch(
                f"{canvas.url}/nodes/{ids['film']}",
                headers={"If-Match": client.get(canvas.url).headers["etag"]},
                json={"parameters": {"cutia_editor_v1": state}},
            )
        )
    if source == "export":
        imported = ok(
            client.post(
                f"{canvas.url}/nodes/{ids['film']}/import-export",
                headers={
                    "If-Match": client.get(canvas.url).headers["etag"],
                    "Idempotency-Key": uuid4().hex,
                },
                json={"export_id": exported["export_id"], "position": {"x": 400, "y": 0}},
            )
        )["node"]
        assert imported["output_asset_id"] == exported["asset_id"]
    other = Canvas(client, canvas.settings)
    try:
        asset = result if source == "clip" else exported
        node = _create(
            other,
            "video",
            "Copy",
            source_asset_id=asset["asset_id"],
            generation_prompt="New version",
        )
        (seed,) = _versions(other, node)
        assert seed["origin"] == "library" and not seed["execution"]
        assert "Private" not in json.dumps(seed)
        editor = _ids(_plan(other, dict(clip(1, 1), use_node_id=node), film))["film"]
        ok(client.post(other.url + "/film/assemble", json={}))
        check = _export(other, editor, expected_state="preview")
        assert check["shots"][0]["clip_method"] == "local_composition"
        assert "clip_is_local_composition" in {p["code"] for p in check["problems"]}
        other.run(node)
        fresh = _submit(
            other, _claim(other, node), make(tmp_path / "new.mp4", seconds=1, variant=2)
        )
        _export(other, editor)
        ok(_restore(other, node, seed["version_id"], fresh["version_id"]))
        restored = _export(other, editor, expected_state="preview")
        assert restored["shots"][0]["clip_method"] == "local_composition"
        assert "Private" not in json.dumps(_versions(other, node))
    finally:
        other.runtime.database.dispose()


def test_borrowed_picture_never_follows_or_exposes_the_other_project(canvas, tmp_path):
    client = canvas.client
    owner = _create(canvas, "image", "Original", generation_prompt="Private direction A")
    first = make(tmp_path / "first.png").read_bytes()
    second = make(tmp_path / "second.png", variant=1).read_bytes()
    v1 = _publish(canvas, owner, first, "Private review A")
    other = Canvas(client, canvas.settings)
    try:
        borrowed = _create(
            other,
            "image",
            "Borrowed",
            source_asset_id=v1["asset_id"],
            generation_prompt="A different view",
        )
        initial = ok(client.get(other.url + "/codex/brief"))
        seed = initial["nodes"][0]["version_id"]
        assert seed != v1["version_id"]
        ok(
            client.patch(
                f"{canvas.url}/nodes/{owner}",
                headers={"If-Match": client.get(canvas.url).headers["etag"]},
                json={"generation_prompt": "Private revision A"},
            )
        )
        v2 = _publish(canvas, owner, second, "Private revision review A")
        brief = ok(client.get(other.url + "/codex/brief"))
        assert brief == initial
        assert [v["version_id"] for v in _versions(canvas, owner)] == [
            v2["version_id"],
            v1["version_id"],
        ]
        (source,) = _versions(other, borrowed)
        assert source["is_current"] and source["version_id"] == seed
        assert client.get(source["content_url"]).content == first
        assert (
            source["origin"]
            == brief["nodes"][0]["origin"]
            == brief["materials"][0]["origin"]
            == "library"
        )
        assert not any(
            source[k]
            for k in (
                "prompt",
                "task_id",
                "execution",
                "inputs",
                "review_note",
                "model_id",
                "provider",
            )
        )
        assert "Private" not in json.dumps([brief, source])
        forbidden = _restore(other, borrowed, v2["version_id"], seed)
        assert forbidden.status_code == 404
        assert not ok(_restore(other, borrowed, seed, seed))["changed"]
        before = _versions(canvas, owner)
        local = _publish(other, borrowed, second)
        assert local["asset_id"] not in {v1["asset_id"], v2["asset_id"]}
        assert [v["version_id"] for v in _versions(other, borrowed)] == [local["version_id"], seed]
        restored = ok(_restore(other, borrowed, seed, local["version_id"]))["versions"]["versions"][
            0
        ]
        assert restored["asset_id"] == local["asset_id"]
        assert restored["origin"] == "library" and not restored["prompt"]
        assert "Private" not in json.dumps(_versions(other, borrowed))
        assert client.get(restored["content_url"]).content == first
        assert _versions(canvas, owner) == before
        v3 = _publish(canvas, owner, first)
        assert v3["asset_id"] == v2["asset_id"]
        assert _versions(other, borrowed)[0] == restored
    finally:
        other.runtime.database.dispose()


def test_restore_splits_a_shared_asset_without_copying_bytes(canvas, tmp_path):
    owner = _create(canvas, "image", "Original", generation_prompt="First picture")
    v1 = _publish(canvas, owner, make(tmp_path / "first.png").read_bytes())
    v2 = _publish(canvas, owner, make(tmp_path / "second.png", variant=1).read_bytes())
    other = _create(canvas, "image", "Copy", source_asset_id=v2["asset_id"])
    url = f"{canvas.url}/nodes/{other}"
    before = ok(canvas.client.get(url))
    versions = ok(_restore(canvas, owner, v1["version_id"], v2["version_id"]))["versions"][
        "versions"
    ]
    restored = versions[0]
    assert restored["asset_id"] != v2["asset_id"]
    assert [v["version_id"] for v in versions[1:]] == [v2["version_id"], v1["version_id"]]
    assert ok(canvas.client.get(url)) == before
    assert [v["version_id"] for v in _versions(canvas, other)] == [v2["version_id"]]
    assert _restore(canvas, other, v1["version_id"], v2["version_id"]).status_code == 404
    with canvas.runtime.database.engine.connect() as conn:
        keys = conn.scalars(
            select(AssetVersionRow.storage_key).where(
                AssetVersionRow.version_id.in_([v1["version_id"], restored["version_id"]])
            )
        ).all()
    assert len(keys) == 2 and keys[0] == keys[1]
    redo = ok(_restore(canvas, owner, v2["version_id"], restored["version_id"]))
    assert redo["versions"]["versions"][0]["asset_id"] == restored["asset_id"]


def test_legacy_foreign_source_is_private_even_after_the_owner_moves_on(canvas, tmp_path):
    owner = _create(canvas, "image", "Original", generation_prompt="Private prompt")
    first = make(tmp_path / "first.png").read_bytes()
    v1 = _publish(canvas, owner, first, "Private note")
    other = Canvas(canvas.client, canvas.settings)
    try:
        node = _create(other, "image", "Earlier import", generation_prompt="My view")
        # Ordinary source nodes created before source pinning held only the asset ID.
        with canvas.runtime.database.engine.begin() as conn:
            conn.execute(
                update(AgentCanvasNodeRow)
                .where(AgentCanvasNodeRow.node_id == node)
                .values(output_asset_id=v1["asset_id"], status="ready")
            )
        original = _versions(other, node)
        assert len(original) == 1 and original[0]["origin"] == "library"
        assert "Private" not in json.dumps(original)
        assert ok(canvas.client.get(other.url + "/codex/brief"))["nodes"][0]["origin"] == "library"
        v2 = _publish(canvas, owner, make(tmp_path / "other.png", variant=1).read_bytes())
        assert v2["asset_id"] != v1["asset_id"]
        assert _versions(other, node) == original
        local = _publish(other, node, first)
        assert local["asset_id"] not in (v1["asset_id"], v2["asset_id"])
        current, seed = _versions(other, node)
        assert seed["origin"] == "library" and current["version_id"] == local["version_id"]
        restore = ok(_restore(other, node, seed["version_id"], local["version_id"]))
        assert "Private" not in json.dumps(restore)
        assert restore["versions"]["versions"][0]["origin"] == "library"
    finally:
        other.runtime.database.dispose()


def test_legacy_shared_node_keeps_its_initial_picture_when_it_publishes(canvas, tmp_path):
    owner = _create(canvas, "image", "Original", generation_prompt="Owner")
    first = _publish(canvas, owner, make(tmp_path / "first.png").read_bytes())
    copy = _create(canvas, "image", "Earlier copy", generation_prompt="Other view")
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AgentCanvasNodeRow)
            .where(AgentCanvasNodeRow.node_id == copy)
            .values(output_asset_id=first["asset_id"], status="ready")
        )
    before = _versions(canvas, copy)
    assert [v["version_id"] for v in before] == [first["version_id"]]
    local = _publish(canvas, copy, make(tmp_path / "second.png", variant=1).read_bytes())
    assert local["asset_id"] != first["asset_id"]
    assert [v["version_id"] for v in _versions(canvas, copy)] == [
        local["version_id"],
        first["version_id"],
    ]


def _upload(canvas, picture):
    return ok(
        canvas.client.post(
            canvas.url + "/assets/upload",
            headers={"Idempotency-Key": uuid4().hex},
            data={"metadata": json.dumps({"media_type": "image", "title": "Photo"})},
            files={"file": ("photo.png", picture, "image/png")},
        )
    )["asset"]


def test_legacy_copies_show_only_the_selected_version_and_their_own_results(canvas, tmp_path):
    canvas.executor("provider")
    other = Canvas(canvas.client, canvas.settings)
    other.executor("provider")
    library = V2AssetLibraryRepository(canvas.runtime.database)
    storage = StorageAdapter(canvas.settings.media_data_dir)
    original = _upload(canvas, make(tmp_path / "v1.png").read_bytes())
    asset = original["asset_id"]

    def publish(node, number):
        path = make(tmp_path / f"v{number}.png", variant=number)
        data = path.read_bytes()
        checksum = sha256(data).hexdigest()
        library.create_asset_version(
            AssetRecordCreate(
                asset_id=asset, media_type="image", source_type="generated", display_name="Photo"
            ),
            AssetVersionCreate(
                version_id=f"v{number}",
                asset_id=asset,
                mime_type="image/png",
                storage_key=storage.publish_verified_file(path, checksum, "png"),
                sha256=checksum,
                size_bytes=len(data),
                source_workflow_id=canvas.workflow_id,
                source_node_id=node,
                provider="offline",
                prompt=f"Private {number}",
            ),
        )
        return data

    def history(project, node):
        versions = _versions(project, node)
        assert versions[0]["is_current"]
        return [v["version_id"] for v in versions]

    try:
        owner = _create(canvas, "image", "Owner", source_asset_id=asset)
        selected = publish(owner, 2)
        local = _create(canvas, "image", "Local", source_asset_id=asset)
        foreign = _create(other, "image", "Foreign", source_asset_id=asset)
        assert history(canvas, owner) == ["v2", original["version_id"]]
        publish(owner, 3)
        assert history(canvas, owner) == ["v3", "v2", original["version_id"]]
        assert [history(canvas, local), history(other, foreign)] == [["v2"], ["v2"]]
        publish(local, 4)
        assert history(canvas, local) == ["v4", "v2"]
        assert history(canvas, owner) == ["v3", "v2", original["version_id"]]
        restored = ok(_restore(canvas, local, "v2", "v4"))["versions"]["versions"]
        assert [v["version_id"] for v in restored[1:]] == ["v4", "v2"]
        _purge(canvas)
        assert history(other, foreign) == ["v2"]
        (borrowed,) = _versions(other, foreign)
        assert not borrowed["prompt"] and borrowed["origin"] == "library"
        assert other.client.get(borrowed["content_url"]).content == selected
    finally:
        other.runtime.database.dispose()


@pytest.mark.parametrize("pinned", [True, False], ids=["new", "legacy"])
def test_the_users_upload_stays_in_the_history_after_its_asset_was_shared(canvas, tmp_path, pinned):
    pictures = [make(tmp_path / f"{n}.png", variant=n).read_bytes() for n in range(3)]
    photo = _upload(canvas, pictures[0])
    node = _create(
        canvas,
        "image",
        "Product",
        source_asset_id=photo["asset_id"],
        generation_prompt="A clean product picture",
    )
    if not pinned:
        with canvas.runtime.database.engine.begin() as conn:
            conn.execute(
                update(AgentCanvasNodeRow)
                .where(AgentCanvasNodeRow.node_id == node)
                .values(metadata_json="{}")
            )
    second = _publish(canvas, node, pictures[1])
    assert second["asset_id"] == photo["asset_id"]
    copy = _create(canvas, "image", "Copy", source_asset_id=photo["asset_id"])
    third = _publish(canvas, node, pictures[2])
    assert third["asset_id"] != photo["asset_id"]
    history = [third["version_id"], second["version_id"], photo["version_id"]]
    assert [v["version_id"] for v in _versions(canvas, node)] == history
    assert [v["version_id"] for v in _versions(canvas, copy)] == [second["version_id"]]

    versions = ok(_restore(canvas, node, photo["version_id"], third["version_id"]))["versions"]
    restored, *earlier = versions["versions"]
    assert [v["version_id"] for v in earlier] == history
    assert restored["is_current"] and restored["asset_id"] == third["asset_id"]
    assert canvas.client.get(restored["content_url"]).content == pictures[0]
    assert [v["version_id"] for v in _versions(canvas, copy)] == [second["version_id"]]


def test_a_library_picture_takes_no_results_of_a_project(canvas, tmp_path):
    picture = make(tmp_path / "library.png").read_bytes()
    photo = _upload(canvas, picture)
    with canvas.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AssetVersionRow)
            .where(AssetVersionRow.version_id == photo["version_id"])
            .values(source_workflow_id=None)
        )
    node = _create(
        canvas,
        "image",
        "From the library",
        source_asset_id=photo["asset_id"],
        generation_prompt="Another light",
    )
    result = _publish(canvas, node, make(tmp_path / "own.png", variant=1).read_bytes())
    assert result["asset_id"] != photo["asset_id"]
    assert [v["version_id"] for v in _versions(canvas, node)] == [
        result["version_id"],
        photo["version_id"],
    ]
    with canvas.runtime.database.engine.connect() as conn:
        library = conn.scalars(
            select(AssetVersionRow.version_id).where(AssetVersionRow.asset_id == photo["asset_id"])
        ).all()
    assert library == [photo["version_id"]]


def test_browser_export_origin_is_bound_to_the_imported_version(canvas, tmp_path):
    client = canvas.client
    video = make(tmp_path / "render.mp4", seconds=1)
    asset = ok(
        client.post(
            canvas.url + "/assets/upload",
            headers={"Idempotency-Key": uuid4().hex},
            data={"metadata": json.dumps({"media_type": "video", "title": "Cut"})},
            files={"file": ("render.mp4", video.read_bytes(), "video/mp4")},
        )
    )["asset"]
    editor = _create(
        canvas,
        "editing",
        "Browser edit",
        parameters={"cutia_editor_v1": {"export": {"assetId": asset["asset_id"]}}},
    )
    imported = ok(
        client.post(
            f"{canvas.url}/nodes/{editor}/import-export",
            headers={
                "If-Match": client.get(canvas.url).headers["etag"],
                "Idempotency-Key": uuid4().hex,
            },
            json={
                "editor_asset_id": asset["asset_id"],
                "editor_version_id": asset["version_id"],
                "position": {"x": 400, "y": 0},
            },
        )
    )["node"]["node_id"]
    film = ok(
        client.post(
            canvas.url + "/codex/plan",
            json={
                "request_key": "cut",
                "items": [
                    {
                        "item_key": "film",
                        "purpose": "film",
                        "title": "Film",
                        "inputs": [{"node_id": imported}],
                    }
                ],
            },
        )
    )["items"][0]["node_id"]
    brief = ok(client.get(canvas.url + "/codex/brief"))
    check = ok(client.get(canvas.url + "/film", params={"editing_node_id": film}))
    assert check["export"] is None and check["state"] != "final"
    assert _versions(canvas, imported)[0]["origin"] == "editing_export"
    assert next(n for n in brief["nodes"] if n["node_id"] == imported)["origin"] == "editing_export"
    assert (
        next(m for m in brief["materials"] if m["asset_id"] == asset["asset_id"])["origin"]
        == "editing_export"
    )
    assert check["shots"][0]["clip_origin"] == "editing_export"
    plain = _create(canvas, "video", "Upload", source_asset_id=asset["asset_id"])
    assert _versions(canvas, plain)[0]["origin"] == "user_upload"
    brief = ok(client.get(canvas.url + "/codex/brief"))
    origins = {node["node_id"]: node["origin"] for node in brief["nodes"]}
    assert origins[plain] == "user_upload" and origins[imported] == "editing_export"
