"""Isolated API, SQLite and media storage for project tool integration tests."""

from shutil import copyfile
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.core.config import Settings
from app.main import create_app
from app.persistence.database import resolve_v2_database_path
from app.services.persistence_bootstrap import PersistenceBootstrapService


@pytest.fixture
def project(tmp_path_factory):
    settings = Settings(
        media_data_dir=tmp_path_factory.mktemp("cx"),
        agent_runtime_mode="fake",
        media_mode="real",
    )
    app = create_app(settings)
    app.state.settings = settings
    # Reuse only the empty migrated database within one pytest worker. Each project
    # starts with its own files and bootstrap, without running background recovery.
    template = tmp_path_factory.getbasetemp() / "codex-empty.sqlite3"
    database = resolve_v2_database_path(settings.media_data_dir)
    if template.exists():
        database.parent.mkdir(parents=True, exist_ok=True)
        copyfile(template, database)
    app.state.v2_persistence_state = PersistenceBootstrapService(settings).bootstrap()
    if not template.exists():
        copyfile(database, template)
    runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    client = TestClient(app)
    try:
        created = client.post(
            "/api/v2/projects",
            headers={"Idempotency-Key": uuid4().hex},
            json={"name": "Noodles"},
        )
        assert created.status_code == 201, created.text
        workflow_id = created.json()["workflow_id"]
        selected = client.patch(
            f"/api/v2/workflows/{workflow_id}/agent-settings",
            headers={"If-Match": '"1"'},
            json={"generation_executor": "codex"},
        )
        assert selected.status_code == 200, selected.text
        yield client, runtime, workflow_id, settings
    finally:
        runtime.database.dispose()
        client.close()


def apply_plan(client, workflow_id, items, **extra):
    response = client.post(
        f"/api/v2/workflows/{workflow_id}/codex/plan",
        json={"request_key": uuid4().hex, "items": items, **extra},
    )
    assert response.status_code == 200, response.text
    return {item["item_key"]: item["node_id"] for item in response.json()["items"]}
