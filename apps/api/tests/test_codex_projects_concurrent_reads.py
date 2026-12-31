"""A read of a project and a commit at the same moment must not wait for each other."""

from concurrent.futures import ThreadPoolExecutor
import sqlite3
from threading import Event
from time import monotonic, sleep
from uuid import uuid4

import pytest
from sqlalchemy import Engine, event

from app.api.v2.endpoints.agent_canvas import get_agent_canvas_runtime
from app.persistence.database import resolve_v2_database_path
from codex_projects_helpers import apply_plan, project as project
from test_codex_acceptance import clip, item, ok

BUSY_SECONDS = 5  # PRAGMA busy_timeout of the application.


@pytest.fixture
def reads(project):
    """A project with an explicit provider model, a waiting Codex task and a film."""
    client, runtime, wf, settings = project
    client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
    url = f"/api/v2/workflows/{wf}"
    ids = apply_plan(client, wf, [clip(), item("film", "film", "clip1")])
    model = {"model_selection_mode": "explicit", "model_ref": "fake:deterministic-image"}

    def post(path, body):
        headers = {"If-Match": client.get(url).headers["etag"], "Idempotency-Key": uuid4().hex}
        return ok(client.post(url + path, headers=headers, json=body))

    node = {"node_type": "image", "creative_role": "general_image", "title": "Provider picture"}
    post("/nodes", {**node, **model, "position": {"x": 0, "y": 0}, "generation_prompt": "Go"})
    run = {"scope": "selected_nodes", "node_ids": [ids["clip1"]], "source_action": "canvas_run"}
    post("/runs", run)
    task = ok(client.get(url + "/codex/tasks"))["tasks"][0]["task_id"]
    paths = {"node": ids["clip1"], "film": ids["film"], "task": task}
    database = resolve_v2_database_path(settings.media_data_dir)

    def commit(started):
        with sqlite3.connect(database, timeout=BUSY_SECONDS, isolation_level=None) as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute("UPDATE agent_canvas_workflows SET updated_at = updated_at")
            started.set()
            writer.execute("COMMIT")

    def read(path):
        started = Event()
        writers = []

        def interrupt(connection, cursor, statement, *_):
            if statement.lstrip().startswith("SELECT") and not writers:
                writers.append(pool.submit(commit, started))
                started.wait(BUSY_SECONDS)
                sleep(
                    0.2
                )  # The writer now waits for this read, and new readers wait for the writer.

        event.listen(Engine, "after_cursor_execute", interrupt)
        try:
            with ThreadPoolExecutor(1) as pool:
                before = monotonic()
                response = client.get(url + path.format(**paths))
                writers[0].result()
                return response, monotonic() - before
        finally:
            event.remove(Engine, "after_cursor_execute", interrupt)

    return read


@pytest.mark.parametrize(
    "path",
    [
        "",
        "/runtime",
        "/assets",
        "/agent-settings",
        "/outside-calls",
        "/codex",
        "/codex/brief",
        "/codex/tasks",
        "/codex/tasks/{task}",
        "/film",
        "/film?editing_node_id={film}",
        "/nodes/{node}/versions",
    ],
)
def test_a_commit_during_a_read_delays_neither(reads, path):
    response, seconds = reads(path)
    ok(response)
    assert seconds < BUSY_SECONDS / 2
