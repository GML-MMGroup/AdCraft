"""Only live provider pins affect cost warnings. They never authorize preparation."""

from datetime import datetime, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.main import create_app
from app.persistence.agent_canvas_auto_run_repository import AgentCanvasAutomaticRunRepository
from app.persistence.agent_run_repository import AgentRunRepository
from app.services.agent_canvas_outside_calls import CodexExecutorActive, OutsideCallGuard
from app.services.pi_agent_runtime_client import PiAgentRuntimeClient
from codex_boundary_support import outside_calls, set_executor
from test_codex_boundary import (
    create_node,
    new_project,
    queue_prompt,
    recorder as recorder,
    run,
    settings as settings,
    snapshot,
)

pytestmark = [pytest.mark.integration, pytest.mark.slow]


def pin(client, wf, node):
    client.put(
        f"/api/v2/workflows/{wf}/nodes/{node}/executor", json={"executor": "provider"}
    ).raise_for_status()


def test_deleted_pin_cannot_be_changed_or_admit_a_stale_operation(settings):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        base = f"/api/v2/workflows/{wf}"
        node = create_node(client, wf, "image")
        pin(client, wf, node)
        target = f"{base}/nodes/{node}"
        client.delete(
            target, headers={"If-Match": client.get(base).headers["etag"]}
        ).raise_for_status()
        set_executor(client, wf)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            with pytest.raises(CodexExecutorActive):
                OutsideCallGuard(runtime.database).check(
                    wf, operation="image", node_id=node, kind="image"
                )
            assert outside_calls(client, wf)["refused_count"] == 1
        finally:
            runtime.database.dispose()
        assert client.put(f"{target}/executor", json={"executor": "inherit"}).status_code == 404


def test_cost_warnings_drop_deleted_pins_and_restore_them_on_undo(settings):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        base = f"/api/v2/workflows/{wf}"
        live, removed = (create_node(client, wf, "image") for _ in range(2))
        for node in (live, removed):
            pin(client, wf, node)

        def warnings():
            return [
                client.get(f"{base}/{view}").json()["provider_node_ids"]
                for view in ("agent-settings", "codex")
            ]

        assert warnings() == [sorted((live, removed))] * 2
        target = f"{base}/nodes/{removed}"
        deletion = client.delete(target, headers={"If-Match": client.get(base).headers["etag"]})
        assert deletion.status_code == 200 and client.get(target).status_code == 404
        takeover = set_executor(client, wf)
        assert takeover["provider_node_ids"] == [live]
        assert warnings() == [[live], [live]]
        restored = client.post(
            f"{target}/restore",
            json={},
            headers={"If-Match": client.get(base).headers["etag"], "Idempotency-Key": "undo"},
        )
        assert restored.status_code == 200, restored.text
        assert warnings() == [sorted((live, removed))] * 2


@pytest.mark.parametrize("when", ["queued", "dispatch"])
def test_preparation_cannot_spend_a_retained_pin(settings, recorder, when):
    with (
        TestClient(create_app(settings)) as client,
        patch.object(PiAgentRuntimeClient, "health") as health,
    ):
        wf = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            node = queue_prompt(runtime, wf)
            pin(client, wf, node)
            create = AgentRunRepository.create_or_load

            def switch(self, *args, **kwargs):
                result = create(self, *args, **kwargs)
                set_executor(client, wf)
                return result

            worker = runtime.prompt_preparation_worker
            if when == "queued":
                set_executor(client, wf)
                cycle = worker.run_once()
                health.assert_not_called()
            else:
                with patch.object(AgentRunRepository, "create_or_load", switch):
                    cycle = worker.run_once()
            assert recorder == []
            assert cycle.failed == 1 and cycle.retried == 0
            preparation = runtime.workflows.get_node(wf, node).prompt_preparation
            assert preparation.status == "failed" and preparation.attempt_no == 0
            expected = (
                "provider_billing_confirmation_required"
                if when == "queued"
                else "codex_executor_active"
            )
            assert preparation.error.code == expected
            calls = outside_calls(client, wf)
            assert calls["sent_count"] == 0 and calls["refused_count"] == int(when == "dispatch")
            before = snapshot(settings)
            for _ in range(3):
                assert worker.run_once().claimed == 0
            assert before == snapshot(settings)
            retry = f"/api/v2/workflows/{wf}/nodes/{node}/prompt-preparation/retry"
            payload = {"operation_id": preparation.operation_id}
            assert client.post(retry, json=payload).status_code == 409
            assert outside_calls(client, wf)["refused_count"] == calls["refused_count"] + 1
            set_executor(client, wf, "provider")
            assert worker.run_once().claimed == 0 and recorder == []
            accepted = client.post(retry, json=payload)
            assert accepted.status_code == 202, accepted.text
            assert worker.run_once().completed == 1
            assert recorder == ["author_role_brief"]
        finally:
            runtime.database.dispose()


@pytest.mark.parametrize("prepare_first", [False, True])
def test_auto_run_cannot_defer_billing_behind_prompt_preparation(settings, recorder, prepare_first):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            node = queue_prompt(runtime, wf)
            pin(client, wf, node)
            runs = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
            command = runs.enqueue(
                workflow_id=wf,
                node_id=node,
                source_action_id="step",
                now=datetime.now(timezone.utc),
            )
            set_executor(client, wf)
            if prepare_first:
                assert runtime.prompt_preparation_worker.run_once().failed == 1
            cycle = runtime.auto_run_dispatcher.run_once()
            assert cycle.failed == 1 and cycle.retried == 0
            failed = runs.get(command.command_id)
            assert failed.last_error.code == "provider_billing_confirmation_required"
            assert failed.state == "failed"
            if not prepare_first:
                assert runtime.prompt_preparation_worker.run_once().failed == 1
            assert runtime.auto_run_dispatcher.run_once().claimed == 0
            assert not outside_calls(client, wf)["calls"] and not recorder
        finally:
            runtime.database.dispose()


def test_automatic_refusal_cannot_fail_an_existing_codex_task(settings, recorder):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "image")
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            runs = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
            command = runs.enqueue(
                workflow_id=wf,
                node_id=node,
                source_action_id="earlier",
                now=datetime.now(timezone.utc),
            )
            set_executor(client, wf)
            assert run(client, wf, node, "local")["status"] == "working"
            client.put(
                f"/api/v2/workflows/{wf}/nodes/{node}/executor",
                json={"executor": "provider", "confirm_provider_billing": True},
            ).raise_for_status()
            assert runtime.auto_run_dispatcher.run_once().failed == 1
            assert (
                runs.get(command.command_id).last_error.code
                == "provider_billing_confirmation_required"
            )
            current = runtime.workflows.get_node(wf, node)
            assert current.status == "working" and current.error is None
            assert not outside_calls(client, wf)["calls"] and not recorder
        finally:
            runtime.database.dispose()
