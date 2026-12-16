"""Audit or apply the durable project-cover authority backfill."""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from pathlib import Path

from app.core.config import get_settings
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.database import create_v2_database
from app.persistence.event_repository import EventRepository
from app.persistence.project_repository import ProjectRepository
from app.services.project_cover_authority import ProjectCoverAuthorityService
from app.services.project_cover_renditions import ProjectCoverRenditionPrewarmer
from app.services.v2_asset_renditions import V2AssetRenditionService


def main(
    argv: Sequence[str] | None = None,
    *,
    data_dir_override: Path | None = None,
) -> int:
    """Default to a read-only audit; mutate only with an explicit apply flag."""

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--max-projects", type=int)
    parser.add_argument("--apply", action="store_true")
    arguments = parser.parse_args(argv)
    if arguments.max_projects is not None and arguments.max_projects < 1:
        parser.error("--max-projects must be greater than zero")

    settings = get_settings()
    data_dir = data_dir_override or arguments.data_dir or settings.media_data_dir
    database = create_v2_database(data_dir)
    try:
        projects = ProjectRepository(database)
        service = ProjectCoverAuthorityService(
            projects,
            V2AssetLibraryRepository(database),
            AgentCanvasWorkflowRepository(database, projects, EventRepository(database)),
            (
                ProjectCoverRenditionPrewarmer(
                    data_dir,
                    V2AssetRenditionService(data_dir, ffmpeg_path=settings.ffmpeg_path),
                )
                if arguments.apply
                else None
            ),
        )
        result = service.backfill(
            apply=arguments.apply,
            max_projects=arguments.max_projects,
        )
        print(result.model_dump_json(indent=2))
        return 0
    finally:
        database.dispose()


if __name__ == "__main__":
    raise SystemExit(main())
