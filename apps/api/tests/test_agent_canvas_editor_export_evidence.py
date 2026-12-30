"""The browser editor's saved render against the timeline it was made from."""

from datetime import datetime, timezone
import json

import pytest

from app.schemas.agent_canvas import CanvasNodeV2
from app.services.agent_canvas_editor_export_evidence import saved_editor_export


def _media(**pins):
    return [
        {"id": key, "assetId": f"asset_{key}", "url": "/ignored", **({"versionId": v} if v else {})}
        for key, v in pins.items()
    ]


def _state(media, *, rendered=None, trim=0):
    clip = {"id": "clip", "type": "video", "mediaId": "one", "duration": 4, "trimStart": trim}
    scenes = [{"id": "main", "tracks": [{"id": "video", "type": "video", "elements": [clip]}]}]
    project = {
        "metadata": {"id": "workflow:editor"},
        "scenes": [{**scenes[0], "name": "Main"}],
        "currentSceneId": "main",
        "settings": {"fps": 30},
    }
    key = {
        "scenes": json.loads(json.dumps(scenes).replace(f'"trimStart": {trim}', '"trimStart": 0')),
        "currentSceneId": "main",
        "settings": {"fps": 30},
        "media": [
            {k: item[k] for k in ("id", "assetId", "versionId") if k in item}
            for item in (media if rendered is None else rendered)
        ],
    }
    return {
        "snapshot": {"schemaVersion": 1, "project": project, "media": media},
        "export": {"assetId": "film", "snapshotKey": json.dumps(key)},
    }


def _changed(state):
    now = datetime.now(timezone.utc)
    node = CanvasNodeV2(
        node_id="editor",
        workflow_id="workflow",
        node_type="editing",
        creative_role="editing",
        title="Film",
        status="draft",
        parameters={"cutia_editor_v1": state},
        position={"x": 0, "y": 0},
        revision=1,
        created_at=now,
        updated_at=now,
    )
    saved = saved_editor_export(node)
    assert saved is not None and saved.asset_id == "film"
    return saved.has_unexported_changes


@pytest.mark.parametrize("version", ["v1", None], ids=["pinned", "asset only"])
def test_an_unchanged_timeline_matches_its_render(version):
    assert not _changed(_state(_media(one=version)))
    assert _changed(_state(_media(one=version), trim=1))


def test_a_newer_take_of_a_clip_is_an_unexported_change():
    assert _changed(_state(_media(one="v2"), rendered=_media(one="v1")))


def test_renders_from_before_the_version_was_recorded_stay_current():
    assert not _changed(_state(_media(one="v2"), rendered=_media(one=None)))
