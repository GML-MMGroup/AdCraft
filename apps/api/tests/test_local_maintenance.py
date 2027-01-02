"""Maintenance waits for work in progress, not for what Codex or a person does weeks later."""

from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace

import pytest
from sqlalchemy import insert, update

from app.core.config import get_settings
from app.persistence.models import (
    AgentCanvasCodexTaskRow,
    AgentCanvasExecutionMemberRow,
    AgentCanvasNodeRow,
    AgentCanvasPromptPreparationOutboxRow,
)
from app.services.local_maintenance import inspect_local_installation
from test_agent_canvas_guided_interaction_recovery import (
    guided_api as guided_api,
    preparing_world as preparing_world,
)
from test_codex_tasks_helpers import canvas as canvas
from test_guided_draft_recovery import fail_prompt, media_mode, message, reach_draft


def active(canvas):
    report = inspect_local_installation(canvas.settings.media_data_dir)
    counts = {table: count for table, count in report["active_records"].items() if count}
    assert report["idle"] is not bool(counts)
    return counts


def write(canvas, statement):
    with canvas.runtime.database.engine.begin() as connection:
        assert connection.execute(statement).rowcount


def queue_prompt(canvas, node_id, *, inputs=()):
    now = datetime.now(timezone.utc).isoformat()
    write(
        canvas,
        insert(AgentCanvasPromptPreparationOutboxRow).values(
            dispatch_id=f"dispatch-{node_id}",
            workflow_id=canvas.workflow_id,
            node_id=node_id,
            node_revision=1,
            operation_id="operation",
            logical_key=node_id,
            source_snapshot_json=json.dumps({"bindings": inputs}),
            status="queued",
            attempt_count=0,
            max_attempts=3,
            available_at="9999-12-31T00:00:00+00:00",
            created_at=now,
            updated_at=now,
        ),
    )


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
    node_id = canvas.add("image")
    queue_prompt(canvas, node_id)
    assert active(canvas) == {}
    canvas.executor("provider")
    assert active(canvas) == {"agent_canvas_prompt_preparation_outbox": 1}
    choice = f"{canvas.url}/nodes/{node_id}/executor"
    assert canvas.client.put(choice, json={"executor": "codex"}).status_code == 200
    assert active(canvas) == {}
    write(canvas, update(AgentCanvasPromptPreparationOutboxRow).values(status="leased"))
    canvas.executor("codex")
    assert active(canvas) == {"agent_canvas_prompt_preparation_outbox": 1}, "it has started"


def test_a_prompt_that_needs_repair_does_not_block_maintenance(canvas):
    canvas.executor("provider")
    waiting = {"agent_canvas_prompt_preparation_outbox": 1}
    main, view = canvas.add("image"), canvas.add("image")
    main_input = {"source_node_id": main, "metadata": {"reference_purpose": "scene_main_identity"}}
    queue_prompt(canvas, view, inputs=[{"source_node_id": main, "metadata": {}}, main_input])
    assert active(canvas) == waiting
    node = AgentCanvasNodeRow
    of_main, of_view = (update(node).where(node.node_id == item) for item in (main, view))
    write(canvas, of_main.values(prompt_preparation_json='{"status": "failed"}'))
    assert active(canvas) == {}, "its Main has no prompt"
    write(canvas, of_main.values(prompt_preparation_json='{"status": "ready"}'))
    assert active(canvas) == waiting
    deleted = json.dumps({"_deleted_at": "2027-01-01T00:00:00+00:00"})
    write(canvas, of_main.values(metadata_json=deleted))
    assert active(canvas) == {}, "its Main is deleted"
    write(canvas, of_main.values(metadata_json="{}"))
    write(canvas, of_view.values(metadata_json=deleted))
    assert active(canvas) == {}, "it is deleted itself"

    outbox = AgentCanvasPromptPreparationOutboxRow
    now = datetime.now(timezone.utc)
    for expires_in, expected in ((timedelta(minutes=1), waiting), (timedelta(seconds=-1), {})):
        expires_at = (now + expires_in).isoformat()
        write(canvas, update(outbox).values(status="leased", lease_expires_at=expires_at))
        assert active(canvas) == expected


@pytest.mark.parametrize("automatic", [False, True])
def test_a_failed_draft_does_not_hold_up_an_update(preparing_world, automatic):
    client, runtime, _, _ = preparing_world
    installation = SimpleNamespace(settings=client.app.dependency_overrides[get_settings]())
    assert active(installation) == {"agent_canvas_continuation_outbox": 1}
    if automatic:
        media_mode(preparing_world, "automatic")
    reach_draft(preparing_world, "product")
    prompt = {"agent_canvas_prompt_preparation_outbox": 1}
    if automatic:
        assert active(installation) == {**prompt, "agent_canvas_automatic_run_commands": 1}
        assert runtime.auto_run_dispatcher.run_once().retried == 1
    assert active(installation) == prompt, "the director and the run only wait for it"
    fail_prompt(runtime, "agent_provider_transport_failed")
    runtime.continuation_worker.run_once()
    assert active(installation) == {}
    message(preparing_world, "continue", "resume")
    assert active(installation) == prompt
