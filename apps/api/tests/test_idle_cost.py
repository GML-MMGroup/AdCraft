"""AdCraft runs all day. Without work it must not write, and a request must not start it anew."""

from datetime import datetime, timedelta, timezone
import ssl
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import func, select, update

from app import main
from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.persistence.agent_canvas_editing_default_export_repository import DEFAULT_EXPORT_INTENT
from app.persistence.database import create_v2_database, resolve_v2_database_path
from app.persistence.models import AgentCanvasEditingDefaultExportRow, AgentCanvasNodeRow
from app.schemas.agent_runtime import AgentRunRequest
from app.services.agent_request_admission import drop_abandoned_remakes
from app.services.brand_continuation import BrandContinuationWorker
from app.services.project_permanent_deletion import ProjectPermanentDeletionService

from test_codex_boundary import create_node, new_project, settings

__all__ = ["settings"]
pytestmark = [pytest.mark.integration, pytest.mark.slow]


def cycle(settings):
    """Everything that the background loops do once."""
    main._recover_agent_canvas_continuations(settings)
    main._recover_agent_canvas_guided_media_resumes(settings)
    main._recover_agent_canvas_provider_tasks(settings)
    runtime = create_agent_canvas_runtime(settings)
    try:
        runtime.guided_final_completion.reconcile_saved_editor_exports()
        runtime.editing_default_exports.run_once()
        BrandContinuationWorker(runtime.database, settings=settings).run_once()
        drop_abandoned_remakes(runtime.database)
        ProjectPermanentDeletionService(runtime.database, settings.media_data_dir).recover_pending()
    finally:
        runtime.database.dispose()


def test_a_cycle_without_work_writes_nothing(settings):
    job, node = AgentCanvasEditingDefaultExportRow, AgentCanvasNodeRow
    with TestClient(main.create_app(settings=settings)) as client:
        cut = {"creative_role": "editing", "generation_prompt": None}
        editor = create_node(client, new_project(client), "editing", **cut)
    database = create_v2_database(settings.media_data_dir)
    with database.engine.begin() as connection:
        intent = func.json_set(node.metadata_json, "$." + DEFAULT_EXPORT_INTENT, func.json("true"))
        connection.execute(update(node).where(node.node_id == editor).values(metadata_json=intent))
    cycle(settings)
    path = resolve_v2_database_path(settings.media_data_dir)
    with database.engine.connect() as connection:
        assert connection.scalar(select(job.status).where(job.node_id == editor)) == "waiting"
    stored = path.read_bytes()
    cycle(settings)
    assert path.read_bytes() == stored
    # A cut that has waited for a while goes behind the others.
    earlier = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()
    with database.engine.begin() as connection:
        connection.execute(update(job).values(updated_at=earlier))
    cycle(settings)
    with database.engine.connect() as connection:
        assert connection.scalar(select(job.updated_at)) > earlier
    database.dispose()


def test_a_request_repeats_no_work_of_the_start(settings):
    with TestClient(main.create_app(settings=settings)) as client:
        wf = new_project(client)
        create_node(client, wf, "image")
        repeated = AssertionError("done at the start")
        with (
            patch.object(AgentRunRequest, "model_json_schema", side_effect=repeated),
            patch.object(ssl, "create_default_context", side_effect=repeated),
        ):
            create_node(client, wf, "image")
