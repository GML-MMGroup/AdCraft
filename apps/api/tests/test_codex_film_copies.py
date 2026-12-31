"""Provider-era project copies must resolve the same take for film and export."""

from uuid import uuid4

import pytest
from sqlalchemy import update

from app.persistence.errors import V2PersistenceError
from app.persistence.models import AssetVersionRow
from app.schemas.agent_canvas_editing import EditingManifestV2, EditingVideoEntryV2
from test_codex_acceptance import clip, item, make, ok, refused
from test_codex_projects_shared import _create, _publish
from test_codex_projects_tasks import _export, _get, _ids, _plan
from test_codex_tasks_helpers import Canvas, canvas as canvas
from test_codex_tasks_publication import _purge


pytestmark = [pytest.mark.integration, pytest.mark.media]


@pytest.fixture
def borrowed(canvas, tmp_path):
    owner = _ids(_plan(canvas, clip(1, 1)))["clip1"]
    _publish(canvas, owner, make(tmp_path / "first.mp4", seconds=1.2).read_bytes())
    selected = _publish(
        canvas, owner, make(tmp_path / "second.mp4", seconds=1.2, variant=1).read_bytes()
    )
    other = Canvas(canvas.client, canvas.settings)
    try:
        other.executor("provider")
        node = _create(other, "video", "Copy", source_asset_id=selected["asset_id"])
        other.executor("codex")
        editor = _ids(
            _plan(other, dict(clip(1, 1), use_node_id=node), item("film", "film", "clip1"))
        )["film"]
        yield other, editor, selected
    finally:
        other.runtime.database.dispose()


@pytest.mark.parametrize("purged", [False, True])
def test_export_a_foreign_video_copied_before_switching_to_codex(canvas, borrowed, purged):
    other, editor, selected = borrowed
    if purged:
        _purge(canvas)
    assembled = ok(other.client.post(other.url + "/film/assemble", json={}))["film"]
    assert assembled["state"] == "ready_to_export"
    assert assembled["shots"][0]["clip_version_id"] == selected["version_id"]
    assert _export(other, editor)["export"]["is_current"]
    assert _export(other, editor)["shots"][0]["clip_version_id"] == selected["version_id"]

    # The binding authorizes only this take. A direct asset ID could follow another take.
    workflow = other.runtime.workflows.get_workflow(other.workflow_id)
    with pytest.raises(V2PersistenceError, match="current Project"):
        other.runtime.editing_nodes.update_manifest(
            other.workflow_id,
            editor,
            EditingManifestV2(video_entries=(EditingVideoEntryV2(asset_id=selected["asset_id"]),)),
            expected_revision=workflow.revision,
        )


def test_foreign_copy_cannot_fall_through_to_an_unselected_newer_version(borrowed):
    other, editor, selected = borrowed
    film = ok(other.client.post(other.url + "/film/assemble", json={}))["film"]
    # Simulate an old library whose original versions disappeared. The only
    # remaining ready take postdates the borrowed node and has never been selected.
    with other.runtime.database.engine.begin() as conn:
        conn.execute(
            update(AssetVersionRow)
            .where(AssetVersionRow.asset_id == selected["asset_id"])
            .values(created_at="2099-01-01T00:00:00+00:00")
        )
    assert not _get(other, f"/nodes/{film['shots'][0]['clip_node_id']}")["output_asset_version_id"]
    checked = _get(other, "/film")
    assert checked["state"] == "incomplete"
    assert checked["missing_shot_numbers"] == [1]
    manifest = _get(other, f"/nodes/{editor}")["structured_content"]["manifest"]
    response = other.client.post(
        f"{other.url}/nodes/{editor}/export",
        headers={"Idempotency-Key": uuid4().hex},
        json={"expected_manifest_revision": manifest["manifest_revision"]},
    )
    refused(response, "no_exportable_media")
