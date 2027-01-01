"""Operator diagnostics are independent of the content-free admission record."""

from datetime import datetime, timezone
import os

from fastapi.testclient import TestClient
import pytest

from app.main import create_app
from app.persistence.agent_run_repository import AgentRunRepository
from app.persistence.database import create_v2_database
from codex_boundary_support import outside_calls
from test_codex_boundary import message, new_project, recorder as recorder, settings as settings


@pytest.mark.integration
def test_model_call_publication_without_directory_handles(settings, recorder, monkeypatch):
    with TestClient(create_app(settings), raise_server_exceptions=False) as client:
        workflow_id = new_project(client)
        assert message(client, workflow_id).status_code == 202
        assert recorder
        database = create_v2_database(settings.media_data_dir)
        try:
            run = AgentRunRepository(database).list_for_workflow(workflow_id)[0]
        finally:
            database.dispose()
        before = outside_calls(client, workflow_id)
        monkeypatch.delattr(os, "O_DIRECTORY", raising=False)
        headers = {"Authorization": f"Bearer {settings.agent_runtime_internal_token}"}
        path = "/internal/v1/agent-model-calls"
        for phase in ("request", "outcome"):
            body = {
                "run_id": run.run_id,
                "call_id": "mcall-offline",
                "phase": phase,
                "stage": "initial",
                "recorded_at": datetime.now(timezone.utc).isoformat(),
                "boundary": "sdk_response",
                "payload": {"phase": phase},
            }
            for _ in range(2):
                response = client.post(path, headers=headers, json=body)
                assert response.status_code == 200, response.text
                assert response.json()["recorded"]
            conflict = client.post(path, headers=headers, json={**body, "payload": {}})
            assert conflict.status_code == 409
        listing = f"/internal/v1/workflows/{workflow_id}/agent-model-calls"
        (item,) = client.get(listing, headers=headers).json()["items"]
        assert item["status"] == "completed"
        detail = client.get(f"{listing}/mcall-offline", headers=headers).json()
        assert detail["request"]["payload"] == {"phase": "request"}
        assert detail["outcome"]["payload"] == {"phase": "outcome"}
        assert outside_calls(client, workflow_id) == before
