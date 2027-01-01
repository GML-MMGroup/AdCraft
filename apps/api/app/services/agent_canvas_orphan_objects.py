"""Grace-period cleanup for unreferenced content-addressed media objects."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.database import V2Database
from app.persistence.project_deletion_repository import storage_key_is_referenced
from app.services.agent_canvas_export_files import leave_to_exporters


def remove_unreferenced_object(database: V2Database, storage_key: str, path: Path) -> bool:
    """Keep the deletion check and unlink serialized with new publication references."""
    with database.engine.connect() as connection:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        referenced = storage_key_is_referenced(connection, storage_key)
        if referenced:
            leave_to_exporters(connection, storage_key, path)
        else:
            path.unlink(missing_ok=True)
        connection.commit()
        return not referenced


class AgentCanvasOrphanObjectCleanup:
    """Delete only old content objects that have no immutable Asset version."""

    def __init__(
        self,
        data_dir: Path,
        assets: V2AssetLibraryRepository,
        *,
        grace_period: timedelta = timedelta(hours=24),
    ) -> None:
        self._data_dir = data_dir
        self._assets = assets
        self._grace_period = grace_period

    def run(self, *, now: datetime | None = None) -> tuple[str, ...]:
        timestamp = _utc(now or datetime.now(timezone.utc))
        cutoff = timestamp - self._grace_period
        root = self._data_dir / "assets" / "objects" / "sha256"
        if not root.is_dir():
            return ()
        removed: list[str] = []
        for path in sorted(root.glob("*/*/*")):
            if not path.is_file() or path.is_symlink():
                continue
            modified = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
            if modified >= cutoff:
                continue
            storage_key = path.relative_to(self._data_dir).as_posix()
            if remove_unreferenced_object(self._assets.database, storage_key, path):
                removed.append(storage_key)
        return tuple(removed)


def _utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)
