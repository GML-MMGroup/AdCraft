"""Owned paths for a Codex handoff and its shared media object."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
from uuid import uuid4

from filelock import FileLock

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


@contextmanager
def staging_lock(temporary: Path) -> Iterator[None]:
    # The Windows file handle must close before rename. Keep a separate lock
    # through the rename so a second server starting up cannot reap live bytes.
    marker = temporary.with_suffix(".lock")
    acquired = FileLock(marker).acquire(blocking=False)
    try:
        with acquired:
            yield
    finally:
        if os.name != "nt":
            marker.unlink(missing_ok=True)


@contextmanager
def temporary_handoff(data_dir: Path, task_id: str) -> Iterator[Path]:
    # Project deletion owns the workflow directory, even during a slow upload.
    folder = data_dir.resolve() / "v2" / "runs" / "codex"
    if folder.resolve() != folder:
        raise ValueError("Codex staging cannot follow links.")
    folder.mkdir(parents=True, exist_ok=True)
    temporary = folder / f"{task_id}.{uuid4().hex}.tmp"
    with staging_lock(temporary):
        try:
            yield temporary
        finally:
            temporary.unlink(missing_ok=True)


def media_object_key(result_json: str) -> str | None:
    media = json.loads(result_json).get("media")
    if media:
        return StorageAdapter.content_storage_key(media["sha256"], MEDIA_SUFFIX[media["mime_type"]])
    return None
