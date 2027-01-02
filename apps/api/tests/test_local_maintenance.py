"""Maintenance waits for work in progress, not for work that Codex may take up weeks later."""

from datetime import datetime, timedelta, timezone

from sqlalchemy import insert, update

from app.persistence.models import (
    AgentCanvasCodexTaskRow,
    AgentCanvasExecutionMemberRow,
    AgentCanvasPromptPreparationOutboxRow,
)
from app.services.local_maintenance import inspect_local_installation
from test_codex_tasks_helpers import canvas as canvas


def active(canvas):
    report = inspect_local_installation(canvas.settings.media_data_dir)
    counts = {table: count for table, count in report["active_records"].items() if count}
    assert report["idle"] is not bool(counts)
    return counts


def write(canvas, statement):
    with canvas.runtime.database.engine.begin() as connection:
        assert connection.execute(statement).rowcount


def test_a_codex_task_counts_only_while_somebody_works_on_it(canvas):
    running = {"agent_canvas_executions": 1}
    assert active(canvas) == {}
    first, second = canvas.add("text"), canvas.add("text")
    canvas.run(first, second)
    tasks = canvas.tasks()
    assert active(canvas) == {}, "nobody has taken them over"
    canvas.claim(tasks[0])
    assert active(canvas) == running
    past = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    write(canvas, update(AgentCanvasCodexTaskRow).values(claim_expires_at=past))
    assert active(canvas) == {}, "the conversation is gone"
    # A provider works on another node of the same run.
    member = AgentCanvasExecutionMemberRow
    write(canvas, update(member).where(member.node_id == second).values(provider_task_id=None))
    assert active(canvas) == running


def test_a_queue_that_codex_has_paused_does_not_block_maintenance(canvas):
    now = datetime.now(timezone.utc).isoformat()
    node_id = canvas.add("image")
    outbox = AgentCanvasPromptPreparationOutboxRow
    write(
        canvas,
        insert(outbox).values(
            dispatch_id="dispatch",
            workflow_id=canvas.workflow_id,
            node_id=node_id,
            node_revision=1,
            operation_id="operation",
            logical_key="key",
            status="queued",
            attempt_count=0,
            max_attempts=3,
            available_at="9999-12-31T00:00:00+00:00",
            created_at=now,
            updated_at=now,
        ),
    )
    assert active(canvas) == {}
    canvas.executor("provider")
    assert active(canvas) == {"agent_canvas_prompt_preparation_outbox": 1}
    choice = f"{canvas.url}/nodes/{node_id}/executor"
    assert canvas.client.put(choice, json={"executor": "codex"}).status_code == 200
    assert active(canvas) == {}
    write(canvas, update(outbox).values(status="leased"))
    canvas.executor("codex")
    assert active(canvas) == {"agent_canvas_prompt_preparation_outbox": 1}, "it has started"
