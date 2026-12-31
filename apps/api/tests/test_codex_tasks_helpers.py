"""An offline installation with real storage, HTTP, workers and no configured model."""

from contextvars import ContextVar
from datetime import datetime, timezone
import json
import socket
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import insert

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.api.v2.etag import workflow_etag
from app.core.config import Settings
from app.main import create_app
from app.persistence.models import AgentCanvasCodexPlanItemRow
from app.schemas.agent_canvas import CanvasBindingV2, CanvasNodeV2

SESSION = "cxs_offline001"
AGENT = {"role": "main", "label": "Offline conversation"}


def report(session_id=SESSION, **abilities):
    return {
        "session_id": session_id,
        "abilities": {
            key: abilities.get(key, {"state": "available"})
            for key in ("text", "image", "video", "audio", "reference_input", "file_return")
        },
    }


def block_network(monkeypatch):
    attempts = []
    pair = ContextVar("socketpair", default=False)
    socketpair = socket.socketpair
    connect = socket.socket.connect

    def local_pair(*args, **kwargs):
        token = pair.set(True)
        try:
            return socketpair(*args, **kwargs)
        finally:
            pair.reset(token)

    def reject(*args, **kwargs):
        attempts.append(True)
        raise AssertionError("Codex runs must not contact providers.")

    def guarded(sock, address):
        if not pair.get():
            reject()
        return connect(sock, address)

    monkeypatch.setattr(socket, "socketpair", local_pair)
    monkeypatch.setattr(socket.socket, "connect", guarded)
    monkeypatch.setattr(socket, "create_connection", reject)
    return attempts


@pytest.fixture
def canvas(tmp_path_factory, monkeypatch):
    attempts = block_network(monkeypatch)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    settings = Settings(
        # Leave room for the full content hash and atomic storage suffix on Windows.
        media_data_dir=tmp_path_factory.mktemp("cx"),
        agent_runtime_mode="real",
        media_mode="real",
        llm_front_desk_model="",
        llm_team_model="",
        image_generation_model="",
        video_generation_model="",
        bgm_model=None,
    )
    with TestClient(create_app(settings)) as client:
        installation = Canvas(client, settings)
        try:
            yield installation
        finally:
            installation.runtime.database.dispose()
    assert not attempts


class Canvas:
    def __init__(self, client, settings):
        self.client = client
        self.settings = settings
        self.runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        response = client.post(
            "/api/v2/projects",
            json={"name": "Offline canvas"},
            headers={"Idempotency-Key": uuid4().hex},
        )
        assert response.status_code == 201, response.text
        self.workflow_id = response.json()["workflow_id"]
        self.url = f"/api/v2/workflows/{self.workflow_id}"
        self.executor("codex")
        assert client.post("/api/v2/codex/sessions", json=report()).status_code == 200

    def executor(self, choice):
        path = f"{self.url}/agent-settings"
        current = self.client.get(path)
        result = self.client.patch(
            path,
            headers={"If-Match": current.headers["etag"]},
            json={"generation_executor": choice, "confirm_provider_billing": True},
        )
        assert result.status_code == 200, result.text

    def add(self, kind, *, parameters=None, shot=None, prompt="Demo", inputs=(), content=None):
        # Node authoring without provider defaults belongs to the separate boundary package.
        now = datetime.now(timezone.utc)
        node_id = f"node_{uuid4().hex}"
        workflow = self.runtime.workflows.get_workflow(self.workflow_id)
        node = CanvasNodeV2(
            workflow_id=self.workflow_id,
            node_id=node_id,
            node_type=kind,
            creative_role="script" if kind == "script" else f"general_{kind}",
            title=kind,
            status="draft",
            generation_prompt=prompt,
            position={"x": 0, "y": 0},
            parameters=parameters or {},
            structured_content=content or {},
            revision=1,
            created_at=now,
            updated_at=now,
        )
        workflow = self.runtime.workflows.add_node(node, expected_revision=workflow.revision)
        for index, source in enumerate(inputs):
            source_kind = self.runtime.workflows.get_node(self.workflow_id, source).node_type
            workflow = self.runtime.workflows.add_binding(
                CanvasBindingV2(
                    binding_id=f"binding_{uuid4().hex}",
                    workflow_id=self.workflow_id,
                    source={"kind": "node_output", "source_node_id": source},
                    input_role="text_context"
                    if source_kind in {"script", "text"}
                    else f"{source_kind}_reference",
                    target_node_id=node_id,
                    order=index,
                    created_at=now,
                    updated_at=now,
                ),
                expected_revision=workflow.revision,
            )
        if shot:
            with self.runtime.database.engine.begin() as connection:
                connection.execute(
                    insert(AgentCanvasCodexPlanItemRow).values(
                        workflow_id=self.workflow_id,
                        item_key=node_id,
                        node_id=node_id,
                        purpose="clip" if kind == "video" else "keyframe",
                        shot_number=shot[0],
                        shot_seconds=shot[1],
                        created_at=now.isoformat(),
                        updated_at=now.isoformat(),
                    )
                )
        return node_id

    def run(self, *node_ids, confirm_provider_billing=False):
        revision = self.runtime.workflows.get_workflow(self.workflow_id).revision
        response = self.client.post(
            f"{self.url}/runs",
            headers={
                "Idempotency-Key": uuid4().hex,
                "If-Match": workflow_etag(self.workflow_id, revision),
            },
            json={
                "scope": "selected_nodes",
                "node_ids": node_ids,
                "retry_failed": True,
                "source_action": "run",
                **({"confirm_provider_billing": True} if confirm_provider_billing else {}),
            },
        )
        assert response.status_code == 202, response.text
        return response.json()

    def tasks(self):
        response = self.client.get(f"{self.url}/codex/tasks")
        assert response.status_code == 200, response.text
        return response.json()["tasks"]

    def path(self, task):
        return f"{self.url}/codex/tasks/{task['task_id']}"

    def claim(self, task, session=SESSION, **changes):
        response = self.client.post(
            f"{self.path(task)}/claim", json={"session_id": session, "agent": AGENT, **changes}
        )
        assert response.status_code == 200, response.text
        return response.json()

    def submit(self, claim, data=None, **fields):
        task = claim["task"]
        submission = {
            "claim_id": claim["claim_id"],
            "input_version": task["input_version"],
            "execution": {
                "agent": AGENT,
                "tool": "offline.tool",
                "method": "model_text" if task["kind"] == "text" else "native_tool",
            },
            "review_note": "Reviewed",
            **fields,
        }
        return self.client.post(
            f"{self.path(task)}/submit",
            data={"submission": json.dumps(submission)},
            files={"file": ("ignored.dat", data, "application/octet-stream")}
            if data is not None
            else None,
        )
