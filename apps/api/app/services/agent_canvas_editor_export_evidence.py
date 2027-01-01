"""Read saved browser-editor delivery facts without inferring them from video titles."""

from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
import math

from app.schemas.agent_canvas import CanvasNodeV2


@dataclass(frozen=True)
class SavedEditorExport:
    asset_id: str
    snapshot_digest: str
    has_unexported_changes: bool
    video_inputs: tuple[tuple[str, str], ...]
    local_composition: bool

    @property
    def export_id(self) -> str:
        identity = f"{self.asset_id}:{self.snapshot_digest}"
        return "editor_export_" + sha256(identity.encode()).hexdigest()[:32]


def _media(item: dict[str, object], *, versioned: bool) -> dict[str, object]:
    # Renders made before clips were pinned name only the asset. They stay comparable.
    keys = (
        ("id", "assetId", "versionId") if versioned and "versionId" in item else ("id", "assetId")
    )
    return {key: item[key] for key in keys}


def _time(value: object) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def saved_timeline(node: CanvasNodeV2) -> dict | None:
    """Return the page's baseline, even when the editor was copied with its old project ID."""
    try:
        snapshot = node.parameters["cutia_editor_v1"]["snapshot"]
        project = snapshot["project"]
        scenes = project["scenes"]
        settings = project["settings"]
        size = settings["canvasSize"]
        manifest = snapshot["manifest"]
        timing = manifest.get("timing", [])
        if (
            type(snapshot["schemaVersion"]) is not int
            or snapshot["schemaVersion"] != 1
            or not project["metadata"]["id"]
            or not all(_time(v) and v > 0 for v in (settings["fps"], size["width"], size["height"]))
            or not isinstance(scenes, list)
            or not any(scene["id"] == project["currentSceneId"] for scene in scenes)
            or not isinstance(snapshot["media"], list)
            or not all(
                isinstance(item["id"], str)
                and isinstance(item["assetId"], str)
                and isinstance(item["url"], str)
                and item["type"] in ("image", "video", "audio")
                for item in snapshot["media"]
            )
            or type(manifest["revision"]) is not int
            or not isinstance(timing, list)
            or not all(
                isinstance(item["id"], str)
                and all(
                    _time(item[field])
                    for field in ("startTime", "duration", "trimStart", "trimEnd")
                )
                for item in timing
            )
            or not isinstance(manifest["clips"], list)
            or not all(
                isinstance(clip["referenceId"], str) and isinstance(clip["assetId"], str)
                for clip in manifest["clips"]
            )
        ):
            return None
        for scene in scenes:
            if not isinstance(scene["tracks"], list):
                return None
            for track in scene["tracks"]:
                if not isinstance(track["elements"], list) or not all(
                    isinstance(element["id"], str)
                    and _time(element["startTime"])
                    and _time(element["duration"])
                    for element in track["elements"]
                ):
                    return None
        return manifest
    except (KeyError, TypeError, AttributeError, OverflowError):
        return None


def _scene_media(scene: dict, media: dict) -> tuple[set[str], bool]:
    """Overlays are fine. A scene with an interval without visible footage is a preview."""
    videos = set()
    spans = []
    extent = 0.0
    for track in scene["tracks"]:
        for element in track["elements"]:
            start, duration = element.get("startTime", 0), element["duration"]
            if not _time(start) or not _time(duration) or not duration:
                continue
            extent = max(extent, start + duration)
            if (
                element["type"] == "video"
                and element.get("mediaId") in media
                and not track.get("hidden")
                and not element.get("hidden")
                and element.get("opacity", 1) != 0
            ):
                videos.add(element["mediaId"])
                spans.append((start, start + duration))
    end = 0.0
    for start, stop in sorted(spans):
        if start > end + 1e-6:
            break
        end = max(end, stop)
    return videos, not videos or end + 1e-6 < extent


def saved_editor_export(
    node: CanvasNodeV2, *, allow_copy: bool = False
) -> SavedEditorExport | None:
    """A saved export is a historical delivery, even after later timeline edits."""
    if node.node_type != "editing":
        return None
    try:
        state = node.parameters["cutia_editor_v1"]
        snapshot, exported = state["snapshot"], state["export"]
        project = snapshot["project"]
        if snapshot["schemaVersion"] != 1 or (
            not allow_copy and project["metadata"]["id"] != f"{node.workflow_id}:{node.node_id}"
        ):
            return None
        asset_id = exported["assetId"]
        if not isinstance(asset_id, str) or not asset_id or len(asset_id) > 160:
            return None
        rendered = json.loads(exported["snapshotKey"])
        media = {item["id"]: item["assetId"] for item in rendered["media"]}
        versioned = {item["id"] for item in rendered["media"] if "versionId" in item}
        scene = next(
            item for item in rendered["scenes"] if item["id"] == rendered["currentSceneId"]
        )
        videos, local = _scene_media(scene, media)
        video_inputs = tuple(
            (item["assetId"], item["versionId"])
            for item in rendered["media"]
            if item["id"] in videos
            and isinstance(item.get("assetId"), str)
            and isinstance(item.get("versionId"), str)
        )
        if len(video_inputs) != len(videos):
            video_inputs = ()
        current = {
            "scenes": [{"id": item["id"], "tracks": item["tracks"]} for item in project["scenes"]],
            "currentSceneId": project["currentSceneId"],
            "settings": project["settings"],
            "media": [
                _media(item, versioned=item["id"] in versioned) for item in snapshot["media"]
            ],
        }
        digest = sha256(
            json.dumps(rendered, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
        ).hexdigest()
        return SavedEditorExport(asset_id, digest, current != rendered, video_inputs, local)
    except (
        KeyError,
        TypeError,
        ValueError,
        StopIteration,
        AttributeError,
        OverflowError,
        RecursionError,
    ):
        return None
