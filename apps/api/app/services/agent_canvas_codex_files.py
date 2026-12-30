"""Owned paths for a Codex handoff and its shared media object."""

from __future__ import annotations

import json
from pathlib import Path
import re

from app.services.v2_storage_adapter import StorageAdapter

MEDIA_SUFFIX = {
    "video/mp4": "mp4",
    "audio/wav": "wav",
    "audio/mpeg": "mp3",
    "image/png": "png",
    "image/jpeg": "jpg",
}


def handoff_path(data_dir: Path, workflow_id: str, task_id: str) -> Path:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", workflow_id) or not re.fullmatch(
        r"cxt_[a-f0-9]{32}", task_id
    ):
        raise ValueError("Invalid Codex handoff identity.")
    path = data_dir.resolve() / "v2" / "runs" / workflow_id / "codex" / task_id
    if path.resolve() != path:
        raise ValueError("Codex handoffs cannot follow links.")
    return path


def media_object_key(result_json: str) -> str | None:
    media = json.loads(result_json).get("media")
    if media:
        return StorageAdapter.content_storage_key(media["sha256"], MEDIA_SUFFIX[media["mime_type"]])
    return None
