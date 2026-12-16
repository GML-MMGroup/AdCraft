"""Normalize legacy direct Agent Canvas asset bindings to immutable versions."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.database import create_v2_database
from app.persistence.schema import upgrade_v2_schema
from app.services.agent_canvas_asset_reference_normalization import (
    AgentCanvasAssetReferenceNormalizationService,
)
from app.services.agent_canvas_asset_reference_resolver import AgentCanvasAssetReferenceResolver


def normalize_agent_canvas_asset_references(data_dir: Path) -> dict[str, object]:
    """Run the bounded, idempotent direct-binding normalization command."""

    database = create_v2_database(data_dir)
    try:
        upgrade_v2_schema(database)
        assets = V2AssetLibraryRepository(database)
        resolver = AgentCanvasAssetReferenceResolver(data_dir, assets)
        report = AgentCanvasAssetReferenceNormalizationService(database, resolver).normalize()
        return {
            "migration_name": report.migration_name,
            "scanned": report.scanned,
            "backfilled": report.backfilled,
            "already_normalized": report.already_normalized,
            "disabled": report.disabled,
            "audit": list(report.audit),
        }
    finally:
        database.dispose()


def main() -> int:
    """Run normalization against one selected V2 data root."""

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    arguments = parser.parse_args()
    print(json.dumps(normalize_agent_canvas_asset_references(arguments.data_dir), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
