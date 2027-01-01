"""Files owned by a single Editing export, including publication across a restart."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat

from filelock import FileLock, Timeout
from sqlalchemy import Connection, func, select, update

from app.core.links import owned_path
from app.persistence.database import V2Database
from app.persistence.errors import V2PersistenceError
from app.persistence.models import AgentCanvasEditingExportRow as Export
from app.persistence.project_deletion_repository import storage_key_is_referenced
from app.schemas.agent_canvas_editing_authority import FencedLeaseTokenV2
from app.services.v2_storage_adapter import StorageAdapter


_TERMINAL = ("completed", "failed", "cancelled")


@contextmanager
def render_writer(path: Path) -> Iterator[dict]:
    # POSIX permits unlinking an open file. Let FFmpeg inherit the lock in case its
    # parent dies before the child closes the render. Windows denies that unlink.
    if os.name == "posix":
        import fcntl

        with path.open("ab") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield {"pass_fds": (stream.fileno(),)}
    else:
        yield {}


def _identity(path: Path) -> str | None:
    try:
        entry = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(entry.st_mode) or not entry.st_ino or entry.st_nlink != 1:
        raise OSError("Not a private export file.")
    if os.name == "posix":
        import fcntl

        with path.open("rb") as stream:
            fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
    return f"{entry.st_dev}:{entry.st_ino}"


class ExportFiles:
    def __init__(self, root: Path, workflow_id: str, export_id: str):
        if not re.fullmatch(r"[A-Za-z0-9_-]+", workflow_id) or not re.fullmatch(
            r"export_[a-f0-9]{32}", export_id
        ):
            raise OSError("Invalid export directory.")
        self.root = root.resolve()
        self.workflow_id = workflow_id
        self.export_id = export_id
        parent = ("v2", "runs", workflow_id, "editing")
        self.lock = FileLock(owned_path(root, *parent, f"{export_id}.lock"), timeout=0)
        self.render = owned_path(root, *parent, export_id, "final.mp4.part")
        self.metadata = owned_path(root, *parent, export_id, "final.mp4.part.meta.json")
        self.copy = owned_path(root, *parent, export_id, "publish.tmp")

    @property
    def paths(self) -> tuple[Path, ...]:
        return self.render, self.metadata, self.copy

    def reserve(self, database: V2Database, lease: FencedLeaseTokenV2) -> None:
        """Remember file IDs before writing. Rename preserves the ID of our publication copy."""
        with database.engine.connect() as conn:
            conn.exec_driver_sql("BEGIN IMMEDIATE")
            job = (
                (Export.export_id == self.export_id)
                & (Export.workflow_id == self.workflow_id)
                & (Export.status == "exporting")
                & (Export.lease_generation == lease.generation)
                & (Export.lease_owner_id == lease.owner_id)
            )
            row = conn.execute(select(Export.work_files_json).where(job)).one_or_none()
            if row is None:
                raise V2PersistenceError("stale_editing_export_lease", "Export ownership changed.")
            files = json.loads(row.work_files_json or "{}")
            self.render.parent.mkdir(parents=True, exist_ok=True)
            existing = {path: _identity(path) for path in self.paths}
            if any(
                identity and files.get(path.name) != identity for path, identity in existing.items()
            ):
                raise OSError("Unexpected file in export directory.")
            for path, identity in existing.items():
                if identity:
                    continue
                if path == self.copy and files.get("digest"):
                    # A previous attempt may have already renamed the copy into storage.
                    key = StorageAdapter.content_storage_key(files["digest"], "mp4")
                    if _identity(owned_path(self.root, *Path(key).parts)) == files.get(path.name):
                        continue
                path.touch(exist_ok=False)
                files[path.name] = _identity(path)
            conn.execute(update(Export).where(job).values(work_files_json=json.dumps(files)))
            conn.commit()

    def remove(self, conn: Connection, files: dict, status: str) -> None:
        retry = False
        for path in self.paths:
            identity = _identity(path)
            if identity and identity == files.get(path.name):
                if storage_key_is_referenced(conn, path.relative_to(self.root).as_posix()):
                    retry = True
                elif (
                    _identity(owned_path(self.root, *path.relative_to(self.root).parts)) == identity
                ):
                    path.unlink()
        try:
            self.render.parent.rmdir()
        except OSError:
            # Never recursively delete a directory that might contain unrelated files.
            pass
        # Never adopt a pre-existing content object just because the bytes matched.
        if status != "completed" and (digest := files.get("digest")):
            storage = StorageAdapter(self.root)
            key = storage.content_storage_key(digest, "mp4")
            target = owned_path(self.root, *Path(key).parts)
            identity = _identity(target)
            if (
                identity
                and identity in (files.get(self.copy.name), files.get("shared_publication"))
                and storage.content_exists(key, digest)
            ):
                if (
                    not storage_key_is_referenced(conn, key)
                    and _identity(owned_path(self.root, *Path(key).parts)) == identity
                ):
                    target.unlink()
                else:
                    # The first project can be deleted before the other exporters finish.
                    # Pass on proof of the published file, keeping each private copy separate.
                    conn.execute(
                        update(Export)
                        .where(Export.pending_storage_key == key)
                        .values(
                            work_files_json=func.json_set(
                                func.coalesce(Export.work_files_json, "{}"),
                                "$.digest",
                                digest,
                                "$.shared_publication",
                                identity,
                            )
                        )
                    )
        if not retry:
            conn.execute(
                update(Export)
                .where(Export.export_id == self.export_id)
                .values(work_files_json=None)
            )


def cleanup_exports(database: V2Database, root: Path) -> None:
    """Retry terminal jobs only. An expired lease alone does not mean the writer is gone."""
    pending = Export.status.in_(_TERMINAL) & Export.work_files_json.is_not(None)
    with database.engine.connect() as conn:
        jobs = conn.execute(select(Export.workflow_id, Export.export_id).where(pending)).all()
    for workflow, export in jobs:
        try:
            files = ExportFiles(root, workflow, export)
            with files.lock, database.engine.connect() as conn:
                # Serialize reference checks and unlink with uploads, reservations and project deletion.
                conn.exec_driver_sql("BEGIN IMMEDIATE")
                row = conn.execute(
                    select(Export.work_files_json, Export.status).where(
                        pending, Export.workflow_id == workflow, Export.export_id == export
                    )
                ).one_or_none()
                if row:
                    files.remove(conn, json.loads(row.work_files_json), row.status)
                conn.commit()
        except (Timeout, OSError, V2PersistenceError, ValueError):
            # A writer or an open Windows handle can outlive the SQL commit. Retry on restart.
            continue
