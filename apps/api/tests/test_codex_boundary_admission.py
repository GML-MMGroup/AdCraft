"""A paid node cannot silently join an executor-specific canvas run."""

from dataclasses import replace
import sqlite3

from fastapi.testclient import TestClient
import pytest

from app.main import create_app
from app.persistence.agent_canvas_runtime_repository import AgentCanvasRuntimeRepository
from app.persistence.database import resolve_v2_database_path
from codex_boundary_support import outside_calls, set_executor
from test_codex_boundary_media import (
    create_node,
    create_project,
    media as media,
    settings as settings,
)

pytestmark = [pytest.mark.integration, pytest.mark.media, pytest.mark.slow]


def project(media):
    client, workflow_id, _ = media
    return client, workflow_id, f"/api/v2/workflows/{workflow_id}"


def run(client, path, nodes, required, key="run", **options):
    return client.post(
        f"{path}/runs",
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": key},
        json={
            "scope": "selected_nodes" if nodes else "all_drafts",
            "node_ids": nodes,
            "source_action": "run",
            **({"require_executor": required} if required else {}),
            **options,
        },
    )


def assert_conflict(response, nodes, required):
    assert response.status_code == 409, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "node_executor_changed"
    assert sorted(detail["details"].pop("node_ids")) == sorted(nodes)
    assert detail["details"] == {
        "required": required,
        "executor": "provider" if required == "codex" else "codex",
    }


def test_takeover_reports_retained_pins_and_requires_confirmation(media):
    client, wf, path = project(media)
    node_id = create_node(client, wf, "image")
    create_node(client, wf, "image")
    target = f"{path}/nodes/{node_id}/executor"
    assert client.put(target, json={"executor": "provider"}).status_code == 200
    takeover = set_executor(client, wf)
    assert takeover["provider_node_ids"] == [node_id]
    settings = client.get(f"{path}/agent-settings").json()
    assert settings["provider_node_ids"] == [node_id] and settings["codex_node_ids"] == []
    state = client.get(f"{path}/codex").json()
    assert state["provider_node_ids"] == [node_id]
    assert [n["node_id"] for n in state["nodes"] if n["executor"] == "provider"] == [node_id]
    refused = client.put(target, json={"executor": "provider"})
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "provider_billing_confirmation_required"
    assert (
        client.put(
            target, json={"executor": "provider", "confirm_provider_billing": True}
        ).status_code
        == 200
    )
    assert client.put(target, json={"executor": "inherit"}).status_code == 200
    assert client.get(f"{path}/codex").json()["provider_node_ids"] == []
    assert client.put(target, json={"executor": "codex"}).status_code == 200
    settings = client.get(f"{path}/agent-settings").json()
    assert settings["provider_node_ids"] == [] and settings["codex_node_ids"] == [node_id]


def test_project_consent_must_be_a_json_boolean(media):
    client, wf, path = project(media)
    set_executor(client, wf)
    current = client.get(f"{path}/agent-settings")
    for value in ("on", 1, 0, "false"):
        result = client.patch(
            f"{path}/agent-settings",
            headers={"If-Match": current.headers["etag"]},
            json={"generation_executor": "provider", "confirm_provider_billing": value},
        )
        assert result.status_code == 422, result.text
    assert client.get(f"{path}/agent-settings").json() == current.json()


def test_node_consent_must_be_a_json_boolean(media):
    client, wf, path = project(media)
    node_id = create_node(client, wf, "image")
    set_executor(client, wf)
    for value in ("on", 1, 0, "false"):
        result = client.put(
            f"{path}/nodes/{node_id}/executor",
            json={"executor": "provider", "confirm_provider_billing": value},
        )
        assert result.status_code == 422, result.text
    assert client.get(f"{path}/codex").json()["nodes"][0]["executor"] == "codex"


@pytest.mark.parametrize("scope", ["all_drafts", "selected_nodes"])
def test_demand_is_atomic_even_if_choice_changes_after_preflight(
    media, settings, monkeypatch, scope
):
    client, wf, path = project(media)
    other = create_node(client, wf, "image")
    pinned = [create_node(client, wf, "image") for _ in range(2)]
    set_executor(client, wf)
    nodes = [other, *pinned] if scope == "selected_nodes" else []
    admit = AgentCanvasRuntimeRepository.start_or_join_execution

    def switch(self, command):
        for node_id in pinned:
            response = client.put(
                f"{path}/nodes/{node_id}/executor",
                json={"executor": "provider", "confirm_provider_billing": True},
            )
            assert response.status_code == 200, response.text
        return admit(self, command)

    with monkeypatch.context() as patch:
        patch.setattr(AgentCanvasRuntimeRepository, "start_or_join_execution", switch)
        result = run(client, path, nodes, "codex")
    assert media[2] == []
    assert_conflict(result, pinned, "codex")
    assert_conflict(run(client, path, nodes, "provider"), [other], "provider")
    with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
        for table in (
            "agent_canvas_execution_admissions",
            "agent_canvas_executions",
            "agent_canvas_execution_members",
            "agent_canvas_codex_tasks",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
        assert db.execute(
            "SELECT count(*) FROM workflow_events WHERE event_type='execution_queued'"
        ).fetchone() == (0,)
    assert outside_calls(client, wf)["calls"] == [] and media[2] == []
    for node_id in pinned:
        assert (
            client.put(f"{path}/nodes/{node_id}/executor", json={"executor": "inherit"}).status_code
            == 200
        )
    accepted = run(client, path, nodes, "codex")
    assert accepted.status_code == 202, accepted.text
    assert set(accepted.json()["accepted_node_ids"]) == {other, *pinned}
    assert len(client.get(f"{path}/codex/tasks").json()["tasks"]) == 3
    assert media[2] == []


def test_matching_provider_demand_still_reaches_transport(media):
    client, wf, path = project(media)
    node_id = create_node(client, wf, "image")
    response = run(client, path, [node_id], "provider")
    assert response.status_code == 202, response.text
    assert media[2] == ["submit"]
    assert outside_calls(client, wf)["sent_count"] == 1


def test_stale_choice_is_reported_before_model_validation(settings):
    with TestClient(create_app(replace(settings, image_generation_model=""))) as client:
        wf = create_project(client)
        path = f"/api/v2/workflows/{wf}"
        set_executor(client, wf)
        node_id = create_node(client, wf, "image")
        set_executor(client, wf, "provider")
        assert_conflict(run(client, path, [node_id], "codex"), [node_id], "codex")
        standard = run(client, path, [node_id], None)
        assert standard.json()["detail"]["code"] == "model_default_not_configured"
        assert outside_calls(client, wf)["calls"] == []


def test_omitting_demand_preserves_confirmed_mixed_runs(media):
    client, wf, path = project(media)
    provider = create_node(client, wf, "image")
    codex = create_node(client, wf, "image")
    response = client.put(f"{path}/nodes/{provider}/executor", json={"executor": "provider"})
    assert response.is_success
    set_executor(client, wf)
    response = run(client, path, [], None)
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "provider_billing_confirmation_required"
    assert response.json()["detail"]["details"] == {"node_ids": [provider]}
    assert not media[2] and not client.get(f"{path}/codex/tasks").json()["tasks"]
    response = run(client, path, [], None, confirm_provider_billing=True)
    assert response.status_code == 202, response.text
    assert set(response.json()["accepted_node_ids"]) == {provider, codex}
    assert media[2] == ["submit"]
    assert outside_calls(client, wf)["sent_under_codex_count"] == 0
    assert outside_calls(client, wf)["calls"][0]["node_id"] == provider
    assert [task["node_id"] for task in client.get(f"{path}/codex/tasks").json()["tasks"]] == [
        codex
    ]
