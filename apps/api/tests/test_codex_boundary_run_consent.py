"""A project handover invalidates implicit consent, including during admission."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import sqlite3
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.main import create_app
from app.persistence.agent_canvas_auto_run_repository import AgentCanvasAutomaticRunRepository
from app.persistence.agent_canvas_runtime_repository import AgentCanvasRuntimeRepository
from app.persistence.database import resolve_v2_database_path
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_runtime import CanvasRunRequestV2
from app.schemas.agent_runtime import AgentCommandPlanCreateV2
from app.services.agent_canvas_guided_media_review import GuidedMediaPlanActionService
from app.services.agent_canvas_runtime import _fingerprint
from codex_boundary_support import outside_calls, set_executor
from test_codex_boundary_admission import project, run
from test_codex_boundary_media import (
    create_node,
    create_project,
    media as media,
    settings as settings,
)

pytestmark = [pytest.mark.integration, pytest.mark.media, pytest.mark.slow]
BILLING = "provider_billing_confirmation_required"


def pin(client, path, node):
    client.put(f"{path}/nodes/{node}/executor", json={"executor": "provider"}).raise_for_status()
    return node


def rejected(result, nodes):
    assert result.status_code == 409, result.text
    detail = result.json()["detail"]
    assert detail["code"] == BILLING
    assert sorted(detail["details"]["node_ids"]) == sorted(nodes)
    assert list(detail["details"]) == ["node_ids"]


@pytest.mark.parametrize(
    "required,number,all_drafts",
    [("provider", 1, False), (None, 2, False), ("provider", 2, True), (None, 1, True)],
)
def test_project_switch_after_preflight_does_not_admit_retained_provider_pins(
    media, settings, monkeypatch, required, number, all_drafts
):
    client, wf, path = project(media)
    pins = [pin(client, path, create_node(client, wf, "image")) for _ in range(number)]
    nodes = [] if all_drafts else pins
    admit = AgentCanvasRuntimeRepository.start_or_join_execution

    def switch(self, command):
        set_executor(client, wf)
        return admit(self, command)

    with monkeypatch.context() as patch:
        patch.setattr(AgentCanvasRuntimeRepository, "start_or_join_execution", switch)
        result = run(client, path, nodes, required)
    assert not media[2]
    rejected(result, pins)
    with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
        for table in (
            "agent_canvas_execution_admissions",
            "agent_canvas_executions",
            "agent_canvas_execution_members",
            "agent_canvas_codex_tasks",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
    assert not outside_calls(client, wf)["calls"]
    for value in ("on", "true", 1, 0, None):
        assert run(client, path, nodes, required, confirm_provider_billing=value).status_code == 422
    rejected(run(client, path, nodes, required, confirm_provider_billing=False), pins)
    accepted = run(client, path, nodes, required, confirm_provider_billing=True)
    assert accepted.status_code == 202, accepted.text
    assert media[2] == ["submit"] * number
    replay = run(client, path, nodes, required, confirm_provider_billing=True)
    assert replay.json()["execution_id"] == accepted.json()["execution_id"]
    assert media[2] == ["submit"] * number
    rejected(run(client, path, pins, required, key="retry", retry_failed=True), pins)
    assert media[2] == ["submit"] * number
    assert (
        run(
            client,
            path,
            pins,
            required,
            key="retry",
            retry_failed=True,
            confirm_provider_billing=True,
        ).status_code
        == 202
    )
    assert media[2] == ["submit"] * (2 * number)


def test_consent_covers_the_inputs_that_the_user_saw(media):
    client, wf, path = project(media)
    paid = pin(client, path, create_node(client, wf, "image"))
    set_executor(client, wf)
    text = {"node_type": "text", "creative_role": "general_text", "parameters": {}}
    script = create_node(
        client, wf, "image", **text, structured_content={"content": "The sky is blue."}
    )
    bound = client.post(
        f"{path}/bindings",
        headers={"If-Match": client.get(path).headers["etag"]},
        json={
            "source": {"kind": "node_output", "source_node_id": script},
            "target_node_id": paid,
            "input_role": "text_context",
        },
    )
    assert bound.status_code == 201, bound.text
    (binding,) = bound.json()["workflow"]["bindings"]

    def seen():
        source = client.get(f"{path}/nodes/{script}").json()
        return {binding["binding_id"]: [source["revision"], source["output_asset_version_id"]]}

    def confirmed(key, inputs):
        fields = {"key": key, "confirm_provider_billing": True, "expected_inputs": inputs}
        return run(client, path, [paid], "provider", **fields)

    question = seen()
    client.patch(
        f"{path}/nodes/{script}",
        headers={"If-Match": client.get(path).headers["etag"]},
        json={"structured_content": {"content": "The sky is red."}},
    ).raise_for_status()
    # Without a connection the question would have listed no inputs at all.
    for key, inputs in (("changed", question), ("connected", {})):
        refused = confirmed(key, inputs)
        assert refused.status_code == 412, refused.text
        assert refused.json()["detail"]["code"] == "node_revision_conflict"
    assert not media[2]
    accepted = confirmed("current", seen())
    assert accepted.status_code == 202, accepted.text
    assert media[2] == ["submit"]


def test_consent_before_provider_validation(settings):
    with TestClient(create_app(replace(settings, image_generation_model=""))) as client:
        wf = create_project(client)
        path = f"/api/v2/workflows/{wf}"
        set_executor(client, wf)
        node = create_node(client, wf, "image")
        client.put(
            f"{path}/nodes/{node}/executor",
            json={"executor": "provider", "confirm_provider_billing": True},
        ).raise_for_status()
        rejected(run(client, path, [node], "provider"), [node])
        checked = run(client, path, [node], "provider", confirm_provider_billing=True)
        assert checked.json()["detail"]["code"] == "model_default_not_configured"
        assert not outside_calls(client, wf)["calls"]


def test_joining_an_execution_needs_fresh_consent(media):
    client, wf, path = project(media)
    paid = pin(client, path, create_node(client, wf, "image"))
    local = create_node(client, wf, "image")
    set_executor(client, wf)
    started = run(client, path, [local], "codex", key="local")
    rejected(run(client, path, [paid], "provider"), [paid])
    assert not media[2]
    joined = run(client, path, [paid], "provider", confirm_provider_billing=True)
    assert joined.status_code == 202, joined.text
    assert joined.json()["execution_id"] == started.json()["execution_id"]
    assert media[2] == ["submit"]


def test_auto_run_reports_missing_consent_once(media, settings):
    client, wf, path = project(media)
    paid = pin(client, path, create_node(client, wf, "image"))
    runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    try:
        commands = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
        command = commands.enqueue(
            workflow_id=wf,
            node_id=paid,
            source_action_id="guided-step",
            now=datetime.now(timezone.utc),
        )
        set_executor(client, wf)
        cycle = runtime.auto_run_dispatcher.run_once()
        assert cycle.failed == 1 and cycle.submitted == cycle.retried == 0
        failure = commands.get(command.command_id)
        assert failure.state == "failed" and failure.last_error.code == BILLING
        assert runtime.workflows.get_node(wf, paid).error.code == BILLING
        set_executor(client, wf, "provider")
        for _ in range(3):
            assert runtime.auto_run_dispatcher.run_once().claimed == 0
        assert not media[2] and not outside_calls(client, wf)["calls"]
    finally:
        runtime.database.dispose()


def test_guided_retry_cannot_infer_consent(media, settings):
    client, wf, path = project(media)
    paid = pin(client, path, create_node(client, wf, "image"))
    runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    try:
        record = SimpleNamespace(node_id=paid, node_revision=1, materialization_id="previous")
        plan = SimpleNamespace(content=SimpleNamespace(planned_nodes=[record]))
        actions = GuidedMediaPlanActionService(
            workflows=runtime.workflows,
            plan_reader=SimpleNamespace(list_plans=lambda wf: SimpleNamespace(items=[plan])),
            plan_writer=runtime.working_documents,
            nodes=runtime.nodes,
            run_service=runtime.run_service,
        )
        set_executor(client, wf)
        with pytest.raises(V2PersistenceError) as exc:
            actions.retry(
                SimpleNamespace(interaction_id="review", workflow_id=wf, content=record),
                SimpleNamespace(action="retry"),
                idempotency_key="review",
            )
        assert exc.value.code == BILLING
        assert exc.value.details == {"node_ids": [paid]}
        assert runtime.runtime_repository.get_active_execution(wf) is None
        assert not media[2] and not outside_calls(client, wf)["calls"]
    finally:
        runtime.database.dispose()


def test_command_reports_missing_consent_in_timeline_and_never_retries(media, settings):
    client, wf, path = project(media)
    paid = pin(client, path, create_node(client, wf, "image"))
    runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
    try:
        turn = runtime.conversation_repository.create_user_turn(
            wf,
            text="Run the image",
            mentioned_node_ids=(paid,),
            mentioned_image_asset_ids=(),
            video_skill_run_id=None,
            idempotency_key="message",
        )
        plan = AgentCommandPlanCreateV2(
            workflow_id=wf,
            conversation_id=turn.conversation_id,
            source_turn_id=turn.turn_id,
            context_snapshot_id="snapshot",
            base_workflow_revision=runtime.workflows.get_workflow(wf).revision,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            risk="external_effect",
            confirmation_required=False,
            operations=(
                {
                    "operation_type": "request_node_run",
                    "operation_id": "run",
                    "node": {"kind": "node_id", "node_id": paid},
                },
            ),
        )
        set_executor(client, wf)
        result = runtime.commands.submit(plan=plan, idempotency_key="command")
        assert result.receipt.run_queue_errors == (BILLING,)
        assert not result.receipt.queued_execution_ids
        timeline = client.get(f"{path}/chat/timeline").json()
        receipt = next(
            item["action_receipt"] for item in timeline["items"] if item["action_receipt"]
        )
        assert receipt["run_queue_errors"] == [BILLING]
        assert receipt["operation_results"][0]["status"] == "failed"
        set_executor(client, wf, "provider")
        assert runtime.commands.recover_applying_plans() == ()
        assert (
            runtime.commands.submit(plan=plan, idempotency_key="command").receipt == result.receipt
        )
        assert runtime.runtime_repository.get_active_execution(wf) is None
        assert not media[2] and not outside_calls(client, wf)["calls"]
    finally:
        runtime.database.dispose()


def test_run_fingerprint_preserves_requests_before_billing_field():
    request = CanvasRunRequestV2(scope="all_drafts", source_action="run")
    digest = sha256(
        b'{"scope":"all_drafts","node_ids":[],"retry_failed":false,"source_action":"run"}'
    ).hexdigest()
    assert _fingerprint(request) == digest
    assert _fingerprint(request.model_copy(update={"confirm_provider_billing": True})) != digest
