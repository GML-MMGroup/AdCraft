"""The choice between model providers and the user's own Codex conversation."""

from datetime import datetime, timezone
import sqlite3

from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import CheckConstraint, inspect

from app.core.config import PROJECT_ROOT, Settings
from app.main import create_app
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.persistence.database import create_v2_database, resolve_v2_database_path
from app.persistence.errors import V2PersistenceError
from app.persistence.event_repository import EventRepository
from app.persistence.models import Base

pytestmark = [pytest.mark.integration, pytest.mark.slow]

NOW = datetime(2026, 12, 30, tzinfo=timezone.utc)
BEFORE = "20261113_01"
AFTER = "20261230_01"


def alembic(path) -> Config:
    config = Config()
    config.set_main_option("script_location", str(PROJECT_ROOT / "alembic"))
    config.set_main_option("sqlalchemy.url", f"sqlite+pysqlite:///{path}")
    return config


@pytest.fixture(scope="module")
def app(tmp_path_factory):
    settings = Settings(
        media_data_dir=tmp_path_factory.mktemp("codex-settings") / "data",
        agent_runtime_mode="fake",
        media_mode="mock",
    )
    with TestClient(create_app(settings)) as client:
        yield client, settings


@pytest.fixture
def project(app, request):
    client, settings = app
    created = client.post(
        "/api/v2/projects", headers={"Idempotency-Key": request.node.name}, json={"name": "Noodles"}
    )
    assert created.status_code == 201, created.json()
    return client, settings, created.json()["workflow_id"], created.headers["etag"]


def patch(client, workflow_id, body, revision):
    return client.patch(
        f"/api/v2/workflows/{workflow_id}/agent-settings",
        headers={"If-Match": f'"{revision}"'},
        json=body,
    )


def test_existing_projects_keep_their_provider(tmp_path):
    path = tmp_path / "old.sqlite3"
    command.upgrade(alembic(path), BEFORE)
    with sqlite3.connect(path) as database:
        database.execute("PRAGMA foreign_keys=OFF")
        database.execute(
            "INSERT INTO agent_canvas_execution_settings VALUES ('wf', 'automatic', 4, 'a', 'b')"
        )
    command.upgrade(alembic(path), AFTER)
    with sqlite3.connect(path) as database:
        row = database.execute(
            "SELECT media_execution_mode, generation_executor, revision "
            "FROM agent_canvas_execution_settings"
        ).fetchone()
    assert row == ("automatic", "provider", 4)

    command.downgrade(alembic(path), BEFORE)
    with sqlite3.connect(path) as database:
        columns = [
            row[1] for row in database.execute("PRAGMA table_info(agent_canvas_execution_settings)")
        ]
        tables = {row[0] for row in database.execute("SELECT name FROM sqlite_master")}
    assert "generation_executor" not in columns
    assert not any("codex" in name for name in tables)


def test_downgrade_never_drops_codex_history(tmp_path):
    path = tmp_path / "used.sqlite3"
    command.upgrade(alembic(path), AFTER)
    with sqlite3.connect(path) as database:
        database.execute("PRAGMA foreign_keys=OFF")
        database.execute(
            "INSERT INTO agent_canvas_codex_tasks (task_id, workflow_id, execution_id, member_id, "
            "node_id, attempt_no, kind, status, input_version, brief_json, created_at, updated_at) "
            "VALUES ('t', 'w', 'e', 'm', 'n', 1, 'image', 'succeeded', 'v', '{}', 'a', 'a')"
        )
    with pytest.raises(RuntimeError, match="Restore a pre-upgrade backup"):
        command.downgrade(alembic(path), BEFORE)


def test_tables_match_their_models(app):
    _, settings = app
    database = create_v2_database(settings.media_data_dir)
    try:
        inspector = inspect(database.engine)
        names = [
            name
            for name in Base.metadata.tables
            if "codex" in name
            or name
            in {
                "agent_canvas_execution_settings",
                "agent_canvas_node_executors",
                "agent_canvas_outside_calls",
                "agent_canvas_node_text_versions",
            }
        ]
        assert len(names) == 7
        for name in names:
            table = Base.metadata.tables[name]
            migrated = {
                column["name"]: column["nullable"] for column in inspector.get_columns(name)
            }
            assert migrated == {column.name: column.nullable for column in table.columns}, name
            assert {index["name"] for index in inspector.get_indexes(name)} == {
                index.name for index in table.indexes
            }, name
            assert {check["name"] for check in inspector.get_check_constraints(name)} == {
                constraint.name
                for constraint in table.constraints
                if isinstance(constraint, CheckConstraint)
            }, name
    finally:
        database.dispose()


def test_choosing_codex_keeps_the_media_mode(project):
    client, settings, workflow_id, _ = project
    path = f"/api/v2/workflows/{workflow_id}/agent-settings"
    assert client.get(path).json()["generation_executor"] == "provider"
    assert patch(client, workflow_id, {"media_execution_mode": "automatic"}, 1).status_code == 200

    codex = patch(client, workflow_id, {"generation_executor": "codex"}, 2)
    assert codex.status_code == 200, codex.json()
    assert codex.json()["generation_executor"] == "codex"
    assert codex.json()["media_execution_mode"] == "automatic"
    assert codex.headers["etag"] == '"3"'

    manual = patch(client, workflow_id, {"media_execution_mode": "manual"}, 3)
    assert manual.json()["generation_executor"] == "codex"
    with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as database:
        payloads = [
            row[0]
            for row in database.execute(
                "SELECT payload_json FROM workflow_events WHERE workflow_id = ? "
                "AND event_type = 'agent_settings_updated' ORDER BY seq",
                (workflow_id,),
            )
        ]
    assert ["codex" in payload for payload in payloads] == [False, True, True]


def test_going_back_to_providers_needs_consent(project):
    client, _, workflow_id, _ = project
    client.get(f"/api/v2/workflows/{workflow_id}/agent-settings")
    assert patch(client, workflow_id, {"generation_executor": "codex"}, 1).status_code == 200
    refused = patch(client, workflow_id, {"generation_executor": "provider"}, 2)
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "provider_billing_confirmation_required"
    agreed = patch(
        client,
        workflow_id,
        {"generation_executor": "provider", "confirm_provider_billing": True},
        2,
    )
    assert agreed.json()["generation_executor"] == "provider"


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"confirm_provider_billing": True},
        {"generation_executor": "seedance"},
        {"generation_executor": None},
        {"media_execution_mode": None, "generation_executor": "codex"},
    ],
)
def test_unclear_settings_change_nothing(project, body):
    client, _, workflow_id, _ = project
    client.get(f"/api/v2/workflows/{workflow_id}/agent-settings")
    assert patch(client, workflow_id, body, 1).status_code == 422
    assert client.get(f"/api/v2/workflows/{workflow_id}/agent-settings").json()["revision"] == 1


def test_nodes_inherit_until_they_are_set_themselves(project):
    client, settings, workflow_id, etag = project
    created = client.post(
        f"/api/v2/workflows/{workflow_id}/nodes",
        headers={"If-Match": etag},
        json={
            "node_type": "text",
            "creative_role": "general_text",
            "title": "Note",
            "position": {"x": 0, "y": 0},
        },
    )
    assert created.status_code == 201, created.json()
    node_id = created.json()["node"]["node_id"]
    database = create_v2_database(settings.media_data_dir)
    try:
        choices = AgentCanvasExecutorRepository(database, EventRepository(database))

        def choose(choice, consent=False):
            return choices.set_node_choice(
                workflow_id, node_id, choice, confirm_provider_billing=consent, now=NOW
            )

        assert choices.resolve(workflow_id, node_id) == "provider"
        client.get(f"/api/v2/workflows/{workflow_id}/agent-settings")
        patch(client, workflow_id, {"generation_executor": "codex"}, 1)
        assert choices.resolve(workflow_id, node_id) == "codex"
        assert choices.node_choices(workflow_id) == {}

        with pytest.raises(V2PersistenceError) as refused:
            choose("provider")
        assert refused.value.code == "provider_billing_confirmation_required"
        assert choose("provider", True).executor == "provider"
        assert choose("provider").executor == "provider"  # Already agreed; nothing changes.
        assert choices.resolve(workflow_id, node_id) == "provider"
        assert choices.resolve(workflow_id) == "codex"
        assert choices.node_choices(workflow_id) == {node_id: "provider"}

        assert choose("inherit").executor == "codex"
        assert choices.node_choices(workflow_id) == {}
        with pytest.raises(V2PersistenceError) as unknown:
            choices.set_node_choice(
                workflow_id, "node_unknown", "codex", confirm_provider_billing=False, now=NOW
            )
        assert unknown.value.code == "node_not_found"
    finally:
        database.dispose()


def test_reading_the_executor_creates_no_settings(project):
    _, settings, workflow_id, _ = project
    database = create_v2_database(settings.media_data_dir)
    try:
        executors = AgentCanvasExecutorRepository(database, EventRepository(database))
        assert executors.resolve(workflow_id) == "provider"
        with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as connection:
            count = connection.execute(
                "SELECT count(*) FROM agent_canvas_execution_settings WHERE workflow_id = ?",
                (workflow_id,),
            ).fetchone()[0]
        assert count == 0
    finally:
        database.dispose()
