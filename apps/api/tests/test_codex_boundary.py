"""Offline integration coverage for the canvas director and the Pi dispatch boundary."""

from datetime import datetime, timedelta, timezone
import sqlite3
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.core.config import Settings
from app.main import (
    _recover_agent_canvas_chat_turns,
    _recover_agent_canvas_continuations,
    _recover_agent_canvas_guided_media_resumes,
    _recover_agent_canvas_provider_tasks,
    create_app,
)
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.persistence.database import resolve_v2_database_path
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeErrorV2
from app.schemas.agent_runtime import AgentRuntimeEvent
from app.services.pi_agent_runtime_client import (
    PiAgentRunOutcome,
    PiAgentRuntimeClient,
    PiAgentRuntimeError,
)
from codex_boundary_support import (
    block_sockets,
    busy_database,
    cancel_codex_task,
    outside_calls,
    set_executor,
)

pytestmark = [pytest.mark.integration, pytest.mark.slow]


@pytest.fixture
def settings(tmp_path, monkeypatch):
    block_sockets(monkeypatch)
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    return Settings(
        media_data_dir=tmp_path / "data",
        agent_runtime_base_url="https://agent.invalid",
        agent_runtime_internal_token="offline-test",
        agent_canvas_prompt_preparation_concurrency=1,
        v2_provider_task_poll_interval_seconds=3600,
        media_mode="real",
        llm_api_key="offline-test",
        llm_base_url="https://ark.cn-beijing.volces.com/api/v3",
        skip_audio_agents=True,
        image_generation_api_key="offline-test",
        image_generation_endpoint="https://image.invalid/generate",
        video_generation_api_key="offline-test",
        video_generation_endpoint="https://video.invalid/contents/generations/tasks",
    )


@pytest.fixture
def recorder(monkeypatch, settings):
    from codex_boundary_support import admit_agent_send

    sent = []

    def dispatch(self, request, **kwargs):
        admit_agent_send(settings, request)
        sent.append(request.operation)
        values = {
            "decide_turn_intent": {
                "mode": "ordinary_conversation",
                "objective": "greet",
                "ordinary_intent": {
                    "intent_kind": "freeform_reply",
                    "assistant_message": "private draft",
                },
            },
            "workflow_conversation": {"answer_kind": "general", "message": "private response"},
            "execute_canvas_text": {"content": "private text"},
            "execute_canvas_script": {"content": "private script"},
            "compile_video_parameters": {"status": "no_explicit_controls"},
            "author_role_brief": {
                "role_variant": "free_image",
                "prompt": "private",
                "editable_prompt": "private",
            },
        }
        if request.operation not in values:
            raise PiAgentRuntimeError("agent_provider_timeout", "Offline response")
        event = AgentRuntimeEvent(
            run_id=request.run_id,
            seq=1,
            agent_name=request.agent_name,
            event_type="run_completed",
            created_at=datetime.now(timezone.utc),
            payload={"value": values[request.operation]},
        )
        return PiAgentRunOutcome(event, 1)

    monkeypatch.setattr(PiAgentRuntimeClient, "run", dispatch)
    return sent


def new_project(client):
    response = client.post(
        "/api/v2/projects", json={"name": "Director"}, headers={"Idempotency-Key": "project"}
    )
    assert response.status_code == 201, response.text
    return response.json()["workflow_id"]


def message(client, wf, key="same-key"):
    return client.post(
        f"/api/v2/workflows/{wf}/chat/messages",
        json={"text": "private prompt"},
        headers={"Idempotency-Key": key},
    )


def director_requests(wf):
    rev = {"expected_session_revision": 1, "expected_interaction_revision": 1}
    return {
        "messages": {"text": "private prompt"},
        "guidance/advance": {
            "precondition": {
                "workflow_id": wf,
                "workflow_revision": 1,
                "session_id": "s",
                "session_revision": 1,
                "session_status": "active",
                "journey_stage": "intake",
                "journey_stage_status": "ready",
                "journey_stage_revision": 1,
                "source_id": "a",
                "requirement_revision_id": "r",
                "requirement_digest": "1" * 64,
                "active_action_digest": "2" * 64,
                "owner_state_digest": "3" * 64,
                "authority_digest": "sha256:" + "4" * 64,
            }
        },
        "decision-bundles/b/answers": {"action": "skip_bundle", "expected_revision": 1},
        "turns/t/retry": {"expected_session_revision": 0, "expected_workflow_revision": 1},
        "interactions/i/submit": {**rev, "submission_kind": "concept_choice", "action": "defer"},
        "interactions/m/submit": {**rev, "submission_kind": "media_review", "action": "retry"},
        "proposals/p/actions": {
            "action": "select_option",
            "action_id": "a",
            "expected_session_revision": 1,
            "option_id": "o",
        },
        "command-plans/p/actions": {"action": "confirm"},
        "guided-actions/a/apply": {"confirmed": True},
    }


def snapshot(settings):
    with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
        return {
            table: db.execute(f"SELECT * FROM {table}").fetchall()
            for table in (
                "workflow_events",
                "agent_runs",
                "agent_canvas_idempotency",
                "agent_canvas_chat_turns",
                "agent_canvas_command_plans",
                "agent_canvas_continuation_outbox",
                "agent_canvas_prompt_preparation_outbox",
                "agent_canvas_guided_media_resume_deliveries",
                "agent_canvas_post_ready_effects",
                "agent_canvas_automatic_run_commands",
            )
        }


def test_director_preflight_and_reusable_key(settings, recorder):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        base = f"/api/v2/workflows/{wf}"
        set_executor(client, wf)
        before = snapshot(settings)
        bodies = director_requests(wf)
        for path, body in bodies.items():
            response = client.post(
                f"{base}/chat/{path}", json=body, headers={"Idempotency-Key": "same-key"}
            )
            assert response.status_code == 409, (path, response.text)
            assert response.json()["detail"]["code"] == "codex_executor_active"
        for role in ("character", "scene"):
            answer = client.post(
                f"{base}/guided/product-inputs",
                headers={"Idempotency-Key": "same-key"},
                json={
                    "source_role": role,
                    "input_kind": "multiview",
                    "asset_versions": [{"asset_id": "a", "version_id": "v"}],
                    "interaction_id": "i",
                    "expected_session_revision": 1,
                    "expected_interaction_revision": 1,
                    "expected_guidance_revision": 1,
                    **({"occurrence_id": "character"} if role == "character" else {}),
                },
            )
            assert answer.status_code == 409, answer.text
            assert answer.json()["detail"]["code"] == "codex_executor_active"
        assert before == snapshot(settings)
        assert recorder == []
        report = outside_calls(client, wf)
        assert report["sent_count"] == 0 and report["refused_count"] == len(bodies) + 2
        assert all(call["executor"] == "codex" for call in report["calls"])
        set_executor(client, wf, "provider")
        accepted = message(client, wf)
        assert accepted.status_code == 202, accepted.text
        turn = client.get(f"{base}/chat/turns/{accepted.json()['turn_id']}").json()
        assert turn["status"] == "completed", turn
        assert message(client, wf).json()["replayed"]
        assert recorder == ["decide_turn_intent", "workflow_conversation"]
        page = client.get(f"{base}/outside-calls?limit=1").json()
        assert page["sent_count"] == 2 and page["refused_count"] == report["refused_count"]
        assert len(page["calls"]) == 1 and page["calls"][0]["operation"] == recorder[-1]
        assert page["calls"][0]["executor"] == "provider"
        report = outside_calls(client, wf)
        for private in ("private", "offline-test", "https://", "same-key"):
            assert private not in str(report)
        assert client.get(f"{base}/outside-calls?limit=0").status_code == 422
        assert client.get("/api/v2/workflows/unknown/outside-calls").status_code == 404


@pytest.mark.parametrize("locale, retry_text", [("en-US", "retry"), ("zh-CN", "重试")])
def test_change_during_turn_stops_the_second_dispatch(
    settings, recorder, monkeypatch, locale, retry_text
):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        base = f"/api/v2/workflows/{wf}"
        send = PiAgentRuntimeClient.run

        def switch(self, request, **kwargs):
            result = send(self, request, **kwargs)
            set_executor(client, wf)
            return result

        with monkeypatch.context() as context:
            context.setattr(PiAgentRuntimeClient, "run", switch)
            accepted = client.post(
                f"{base}/chat/messages",
                json={"text": "private prompt", "response_locale": locale},
                headers={"Idempotency-Key": "same-key"},
            )
        assert accepted.status_code == 202, accepted.text
        url = f"{base}/chat/turns/{accepted.json()['turn_id']}"
        turn = client.get(url).json()
        assert turn["status"] == "failed" and turn["error_code"] == "codex_executor_active", turn
        assert (
            turn["retryable"]
            and turn["operation_failure"]["actionable_failure"]["retry_scope"] == "turn"
        )
        assert turn["operation_failure"]["message"] == turn["error_message"]
        assert "Codex" in turn["error_message"] and retry_text in turn["error_message"].lower()
        assert recorder == ["decide_turn_intent"]
        report = outside_calls(client, wf)
        assert [(c["operation"], c["decision"]) for c in report["calls"]] == [
            ("workflow_conversation", "refused"),
            ("decide_turn_intent", "sent"),
        ]
        with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
            assert db.execute(
                "SELECT count(*) FROM agent_runs WHERE status='running'"
            ).fetchone() == (0,)
        retry_args = {
            "headers": {"Idempotency-Key": "same-retry"},
            "json": {"expected_session_revision": 0, "expected_workflow_revision": 1},
        }
        assert client.post(f"{url}/retry", **retry_args).status_code == 409
        set_executor(client, wf, "provider")
        _recover_agent_canvas_chat_turns(settings)
        assert client.get(url).json()["status"] == "failed"
        assert recorder == ["decide_turn_intent"]
        retry = client.post(f"{url}/retry", **retry_args)
        assert retry.status_code == 202, retry.text
        retried = client.get(f"{base}/chat/turns/{retry.json()['turn_id']}")
        assert retried.json()["status"] == "completed", retried.text
        assert recorder == ["decide_turn_intent", "decide_turn_intent", "workflow_conversation"]


def cycles(settings):
    for _ in range(3):
        _recover_agent_canvas_chat_turns(settings)
        _recover_agent_canvas_continuations(settings)
        _recover_agent_canvas_guided_media_resumes(settings)
        _recover_agent_canvas_provider_tasks(settings)


def test_restart_keeps_queued_turns_dormant_and_resumes_in_order(settings, recorder):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
        try:
            with patch.object(runtime.accepted_background, "run"):
                turns = [message(client, wf, key).json()["turn_id"] for key in ("one", "two")]
            set_executor(client, wf)
        finally:
            runtime.database.dispose()
    before = snapshot(settings)
    with TestClient(create_app(settings)) as client:
        cycles(settings)
        assert before == snapshot(settings)
        assert recorder == [] and outside_calls(client, wf)["calls"] == []
        set_executor(client, wf, "provider")
        _recover_agent_canvas_continuations(settings)
        assert recorder == ["decide_turn_intent", "workflow_conversation"] * 2
        assert outside_calls(client, wf)["sent_count"] == 4
        for turn in turns:
            response = client.get(f"/api/v2/workflows/{wf}/chat/turns/{turn}")
            assert response.json()["status"] == "completed", response.text


def test_applying_command_pauses_across_startup_until_billing_confirmed(settings, recorder):
    from app.persistence.agent_canvas_command_repository import AgentCanvasCommandRepository
    from app.schemas.agent_runtime import AgentCommandPlanCreateV2

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        turn_id = message(client, wf).json()["turn_id"]
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            turn = runtime.conversations.get_turn(turn_id)
            plans = AgentCanvasCommandRepository(runtime.database, runtime.event_repository)
            plan, _ = plans.create_or_get_plan(
                AgentCommandPlanCreateV2(
                    workflow_id=wf,
                    conversation_id=turn.conversation_id,
                    source_turn_id=turn_id,
                    context_snapshot_id="snapshot",
                    base_workflow_revision=runtime.workflows.get_workflow(wf).revision,
                    expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
                    risk="reversible_authoring",
                    confirmation_required=False,
                    operations=(
                        {
                            "operation_type": "create_draft_node",
                            "operation_id": "op",
                            "node_type": "text",
                            "creative_role": "general_text",
                            "title": "Interrupted draft",
                            "placement_hint": {"intent": "append_flow"},
                        },
                    ),
                ),
                idempotency_key="interrupted",
            )
            assert plan.status == "applying"
            set_executor(client, wf)
        finally:
            runtime.database.dispose()
    before = snapshot(settings)
    with TestClient(create_app(settings)) as client:
        assert before == snapshot(settings)
        set_executor(client, wf, "provider")
        nodes = client.get(f"/api/v2/workflows/{wf}").json()["nodes"]
        assert [node["title"] for node in nodes] == ["Interrupted draft"]
        assert recorder == ["decide_turn_intent", "workflow_conversation"]
        assert outside_calls(client, wf)["sent_count"] == 2


def test_resolution_and_audit_errors_deny_dispatch(settings, recorder):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        error = V2PersistenceError("agent_settings_unavailable", "offline")
        with patch.object(AgentCanvasExecutorRepository, "resolve", side_effect=error):
            assert message(client, wf).status_code == 503
        assert outside_calls(client, wf)["refused_count"] == 1
        with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
            db.execute(
                "CREATE TRIGGER fail_audit BEFORE INSERT ON agent_canvas_outside_calls "
                "BEGIN SELECT RAISE(FAIL, 'offline'); END"
            )
        accepted = message(client, wf)
        turn = client.get(f"/api/v2/workflows/{wf}/chat/turns/{accepted.json()['turn_id']}")
        assert turn.json()["error_code"] == "agent_runtime_unavailable", turn.text
        assert recorder == [] and outside_calls(client, wf)["sent_count"] == 0


def create_node(client, wf, kind, **overrides):
    path = f"/api/v2/workflows/{wf}"
    response = client.post(
        f"{path}/nodes",
        headers={"If-Match": client.get(path).headers["etag"]},
        json={
            "node_type": kind,
            "creative_role": "script" if kind == "script" else f"general_{kind}",
            "title": kind,
            "generation_prompt": "private prompt",
            "position": {"x": 0, "y": 0},
            **overrides,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["node"]["node_id"]


def run(client, wf, node_id, key, *, retry=False):
    path = f"/api/v2/workflows/{wf}"
    response = client.post(
        f"{path}/runs",
        headers={"If-Match": client.get(path).headers["etag"], "Idempotency-Key": key},
        json={
            "scope": "selected_nodes",
            "node_ids": [node_id],
            "retry_failed": retry,
            "source_action": "retry_failed" if retry else "node_run",
        },
    )
    assert response.status_code == 202, response.text
    return client.get(f"{path}/nodes/{node_id}").json()


@pytest.mark.parametrize("kind", ["text", "script"])
def test_node_dispatch_uses_latest_choice_and_billing_consent(settings, recorder, kind):
    from app.persistence.agent_run_repository import AgentRunRepository

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, kind)
        path = f"/api/v2/workflows/{wf}/nodes/{node}/executor"
        operation = f"execute_canvas_{kind}"
        create = AgentRunRepository.create_or_load

        def switch_after_acceptance(self, *args, **kwargs):
            result = create(self, *args, **kwargs)
            response = client.put(path, json={"executor": "codex"})
            assert response.json() == {
                "workflow_id": wf,
                "node_id": node,
                "choice": "codex",
                "executor": "codex",
            }
            return result

        with patch.object(AgentRunRepository, "create_or_load", switch_after_acceptance):
            result = run(client, wf, node, "refusal")
        assert recorder == []
        report = outside_calls(client, wf)
        assert report["refused_count"] == 1 and report["sent_count"] == 0, result
        refusal = report["calls"][0]
        assert refusal["node_id"] == node and refusal["operation"] == operation
        assert result["status"] == "working", result
        cancel_codex_task(client, wf, node)
        refused = client.put(path, json={"executor": "inherit"})
        assert refused.status_code == 409
        assert refused.json()["detail"]["code"] == "provider_billing_confirmation_required"
        allowed = client.put(path, json={"executor": "inherit", "confirm_provider_billing": True})
        assert allowed.json()["executor"] == "provider"
        result = run(client, wf, node, "allowed", retry=True)
        assert recorder == [operation], result
        report = outside_calls(client, wf)
        assert report["sent_count"] == 1, report
        assert all(item["node_id"] == node for item in report["calls"])
        assert result["status"] == "ready", result
        assert "private" not in str(report)
        set_executor(client, wf)
        before = snapshot(settings)
        assert before["agent_canvas_post_ready_effects"]
        for _ in range(3):
            _recover_agent_canvas_provider_tasks(settings)
        assert snapshot(settings) == before
        set_executor(client, wf, "provider")
        _recover_agent_canvas_provider_tasks(settings)
        assert (
            snapshot(settings)["agent_canvas_post_ready_effects"]
            != before["agent_canvas_post_ready_effects"]
        )


def test_automatic_run_waits_for_provider(settings, recorder):
    from app.persistence.agent_canvas_auto_run_repository import AgentCanvasAutomaticRunRepository

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "video")
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            commands = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
            command = commands.enqueue(
                workflow_id=wf,
                node_id=node,
                source_action_id="action",
                now=datetime.now(timezone.utc),
            )
            set_executor(client, wf)
            before = snapshot(settings)
            for _ in range(3):
                assert runtime.auto_run_dispatcher.run_once().claimed == 0
            assert snapshot(settings) == before and recorder == []
            assert outside_calls(client, wf)["calls"] == []
            set_executor(client, wf, "provider")
            with patch("app.tools.real_media_provider.urllib_request.urlopen", side_effect=OSError):
                assert runtime.auto_run_dispatcher.run_once().submitted == 1
            assert commands.get(command.command_id).state == "submitted"
            assert recorder == []
            assert outside_calls(client, wf)["sent_count"] == 1
        finally:
            runtime.database.dispose()


@pytest.mark.parametrize("status", ["working", "failed"])
def test_refused_automatic_run_keeps_the_state_of_the_other_run(settings, recorder, status):
    from app.persistence.agent_canvas_auto_run_repository import AgentCanvasAutomaticRunRepository

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "image")
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            now = datetime.now(timezone.utc)
            other = runtime.workflows.set_node_runtime_state(
                wf,
                node,
                status=status,
                updated_at=now,
                event_type="node_state_changed",
                execution_id="another-run",
                error=CanvasNodeErrorV2(
                    code="provider_quota_exhausted", message="Top up the account.", retryable=False
                )
                if status == "failed"
                else None,
            )
            commands = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
            command = commands.enqueue(
                workflow_id=wf, node_id=node, source_action_id="late-command", now=now
            )
            assert runtime.auto_run_dispatcher.run_once().failed == 1
            assert commands.get(command.command_id).last_error.code == (
                "node_already_working" if status == "working" else "failed_node_retry_required"
            )
            assert runtime.workflows.get_node(wf, node) == other
            assert recorder == []
        finally:
            runtime.database.dispose()


@pytest.mark.parametrize("working", [False, True])
def test_automatic_run_waits_until_a_cancellation_is_done(settings, recorder, monkeypatch, working):
    from app.persistence.agent_canvas_auto_run_repository import AgentCanvasAutomaticRunRepository

    monkeypatch.setattr("app.main._recover_agent_canvas_provider_tasks", lambda *a, **kw: None)
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        stopped, planned = create_node(client, wf, "image"), create_node(client, wf, "video")
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            now = datetime.now(timezone.utc)
            runs = runtime.runtime_repository
            execution = runs.create_execution(
                workflow_id=wf,
                scope="selected_nodes",
                node_ids=(stopped,),
                idempotency_key="run",
                request_fingerprint="run",
                now=now,
            ).execution_id
            if working:
                planned = stopped
                runtime.workflows.set_node_runtime_state(
                    wf,
                    planned,
                    status="working",
                    updated_at=now,
                    event_type="node_started",
                    execution_id=execution,
                )
            runs.request_cancel(execution, now=now)
            commands = AgentCanvasAutomaticRunRepository(runtime.database, runtime.event_repository)
            command_id = commands.enqueue(
                workflow_id=wf, node_id=planned, source_action_id="guided-step", now=now
            ).command_id
            dispatcher = runtime.auto_run_dispatcher
            cycle = dispatcher.run_once()
            waiting = commands.get(command_id)
            assert (cycle.retried, cycle.failed) == (1, 0), waiting.last_error
            assert waiting.state == "pending" and waiting.attempt_count == 0
            assert waiting.last_error.code == "execution_cancelling"
            for minute in (1, 2):
                monkeypatch.setattr(
                    dispatcher, "_clock", lambda m=minute: now + timedelta(minutes=m)
                )
                assert dispatcher.run_once().retried == 1
                assert commands.get(command_id).attempt_count == 0
                assert runtime.workflows.get_node(wf, planned).status == (
                    "working" if working else "draft"
                )

            runtime.scheduler.resume(execution)
            monkeypatch.setattr(dispatcher, "_clock", lambda: now + timedelta(minutes=3))
            monkeypatch.setattr(dispatcher, "_resume_execution", lambda execution_id: None)
            assert dispatcher.run_once().submitted == 1
            assert commands.get(command_id).execution_id != execution
            assert dispatcher.run_once().claimed == 0
            assert recorder == []
        finally:
            runtime.database.dispose()


def video_intent(wf):
    from app.schemas.agent_operation_contexts import VideoParameterIntentContextV3

    return VideoParameterIntentContextV3(
        context_kind="video_parameter_intent_v3",
        workflow_id=wf,
        unresolved_fields=("duration_seconds",),
        sources=({"source_ref": "source_1", "text": "private directions"},),
        capability={
            "supported_parameters": ["duration_seconds"],
            "supports_native_audio": True,
            "capability_revision": 1,
        },
    )


def test_parameter_intent_has_node_scope_and_guards_the_pi_send(settings, recorder):
    from app.services.agent_canvas_outside_calls import CodexExecutorActive
    from app.services.agent_canvas_video_parameter_compiler import PiVideoParameterIntentGateway
    from app.services.v2_structured_generation_runtime import StructuredGenerationRuntime

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "video")
        gateway = PiVideoParameterIntentGateway(StructuredGenerationRuntime(settings=settings))
        context = video_intent(wf)
        path = f"/api/v2/workflows/{wf}/nodes/{node}/executor"
        assert client.put(path, json={"executor": "codex"}).status_code == 200
        with pytest.raises(CodexExecutorActive):
            gateway.extract(context, node_id=node)
        assert recorder == []
        set_executor(client, wf)
        choice = client.put(path, json={"executor": "provider", "confirm_provider_billing": True})
        assert choice.json()["executor"] == "provider"
        gateway.extract(context, node_id=node)
        assert recorder == ["compile_video_parameters"]
        calls = outside_calls(client, wf)["calls"]
        assert [(c["node_id"], c["decision"]) for c in calls] == [(node, "sent"), (node, "refused")]
        assert "private" not in str(calls)

        # A persisted default from a mock installation cannot reach the real Pi client.
        with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
            db.execute(
                "UPDATE model_defaults SET model_ref='fake:deterministic-text' "
                "WHERE default_key='agent'"
            )
        with pytest.raises(V2PersistenceError) as rejected:
            gateway.extract(context, node_id=node)
        assert rejected.value.details["reason"] == "agent_model_unavailable"
        assert recorder == ["compile_video_parameters"]
        assert outside_calls(client, wf)["calls"] == calls


def queue_prompt(runtime, wf, *, summary="private direction", prompt=None):
    from app.schemas.agent_canvas import CanvasNodeV2
    from app.schemas.agent_canvas_progressive_authoring import StageAuthoringContextV1

    now = datetime.now(timezone.utc)
    node = CanvasNodeV2(
        node_id="node_prepare",
        workflow_id=wf,
        node_type="image",
        creative_role="general_image",
        title="Product",
        status="draft",
        summary_prompt=summary,
        generation_prompt=prompt,
        position={"x": 0, "y": 0},
        revision=1,
        created_at=now,
        updated_at=now,
        prompt_preparation={"status": "queued", "attempt_no": 0, "updated_at": now},
    )
    context = StageAuthoringContextV1(
        workflow_id=wf,
        session_id="session",
        session_revision=1,
        stage="product",
        creative_goal={
            "requested_output": "image",
            "delivery_scope": "generated_media",
            "summary": "Product",
        },
        internal_skill_ref="product",
    )
    with runtime.database.engine.begin() as tx:
        runtime.workflows.add_node_with_bindings_in_transaction(
            tx, node, (), expected_revision=1, prompt_context=context.model_dump(mode="json")
        )
    return node.node_id


@pytest.mark.parametrize("switch_during", [False, True])
def test_prompt_worker_resumes_or_finishes_interrupted_attempt(settings, recorder, switch_during):
    from app.persistence.agent_run_repository import AgentRunRepository

    with (
        TestClient(create_app(settings)) as client,
        patch.object(PiAgentRuntimeClient, "health") as health,
    ):
        wf = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            node = queue_prompt(runtime, wf)
            set_executor(client, wf)
            before = snapshot(settings)
            assert before["agent_canvas_prompt_preparation_outbox"]
            worker = runtime.prompt_preparation_worker
            for _ in range(3):
                assert not worker.run_once().claimed
            assert snapshot(settings) == before
            assert recorder == [] and outside_calls(client, wf)["calls"] == []
            health.assert_not_called()
            set_executor(client, wf, "provider")
            create = AgentRunRepository.create_or_load

            def mid_preparation(self, *args, **kwargs):
                result = create(self, *args, **kwargs)
                if switch_during:
                    set_executor(client, wf)
                return result

            with patch.object(AgentRunRepository, "create_or_load", mid_preparation):
                cycle = worker.run_once()
            report = outside_calls(client, wf)
            prepared = runtime.workflows.get_node(wf, node).prompt_preparation
            assert cycle.claimed == 1 and cycle.retried == 0, prepared
            if switch_during:
                assert prepared.status == "failed" and cycle.failed == 1, prepared
                assert prepared.error.code == "codex_executor_active", prepared
                assert report["refused_count"] == 1 and recorder == []
                assert not worker.run_once().claimed
            else:
                assert prepared.status == "ready" and cycle.completed == 1, prepared
                assert report["sent_count"] == 1 and recorder == ["author_role_brief"]
        finally:
            runtime.database.dispose()


def test_a_busy_database_only_delays_the_director(settings, recorder):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        with busy_database(settings.media_data_dir):
            refused = message(client, wf)
        assert refused.status_code == 503, refused.text
        assert refused.json()["detail"]["code"] == "outside_calls_unavailable"
        with busy_database(settings.media_data_dir, free=1):
            accepted = message(client, wf)
        assert accepted.status_code == 202, accepted.text
        url = f"/api/v2/workflows/{wf}/chat/turns/{accepted.json()['turn_id']}"
        turn = client.get(url).json()
        assert turn["status"] == "failed" and turn["retryable"], turn
        assert turn["error_code"] == "agent_runtime_unavailable", turn
        assert "Codex" not in turn["error_message"] and recorder == []
        again = client.post(
            f"{url}/retry",
            json={"expected_session_revision": 0, "expected_workflow_revision": 1},
            headers={"Idempotency-Key": "again"},
        )
        assert again.status_code == 202, again.text
        assert recorder == ["decide_turn_intent", "workflow_conversation"]


def test_a_busy_database_only_delays_a_prompt(settings, recorder):
    with (
        TestClient(create_app(settings)) as client,
        patch.object(PiAgentRuntimeClient, "health"),
    ):
        wf = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        try:
            node = queue_prompt(runtime, wf)
            worker = runtime.prompt_preparation_worker
            with busy_database(settings.media_data_dir):
                cycle = worker.run_once()
            waiting = runtime.workflows.get_node(wf, node).prompt_preparation
            assert cycle.retried == 1 and waiting.error is None, waiting
            assert len(snapshot(settings)["agent_runs"]) == 1 and recorder == []
            later = datetime.now(timezone.utc) + timedelta(minutes=1)
            with patch.object(worker, "_clock", lambda: later):
                cycle = worker.run_once()
            prepared = runtime.workflows.get_node(wf, node).prompt_preparation
            assert cycle.completed == 1 and prepared.status == "ready", prepared
            assert recorder == ["author_role_brief"]
        finally:
            runtime.database.dispose()


def test_guided_continuation_does_not_claim_or_probe_until_resumed(settings, recorder):
    from test_agent_canvas_guided_interaction_recovery import GuidedGateway, drain, session, submit

    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        base = f"/api/v2/workflows/{wf}"
        setup = create_agent_canvas_runtime(
            settings, bootstrap_model_policy=False, video_agent_gateway_override=GuidedGateway()
        )
        client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: setup
        try:
            assert message(client, wf).status_code == 202
            drain(setup)
            card = session(client, base)["interaction"]
            question = card["content"]["questions"][0]
            answer = [
                {
                    "answer_kind": "option",
                    "question_id": question["question_id"],
                    "option_id": question["options"][0]["option_id"],
                }
            ]
            set_executor(client, wf)
            before = snapshot(settings)
            assert submit(client, card, "answer", answers=answer).status_code == 409
            assert snapshot(settings) == before
            set_executor(client, wf, "provider")
            assert submit(client, card, "answer", answers=answer).status_code == 202
            assert any(
                d.status == "queued"
                for d in setup.continuation_outbox.list_nonterminal_for_workflow(wf)
            )
            set_executor(client, wf)
        finally:
            setup.database.dispose()
    before = snapshot(settings)
    with (
        patch.object(PiAgentRuntimeClient, "health") as health,
        TestClient(create_app(settings)) as client,
    ):
        for _ in range(3):
            _recover_agent_canvas_continuations(settings)
            assert client.get(f"{base}/chat/timeline").status_code == 200
            assert client.get(f"{base}/creative-session").status_code == 200
        assert before == snapshot(settings)
        health.assert_not_called()
        assert recorder == []
        assert outside_calls(client, wf)["refused_count"] == 1
        set_executor(client, wf, "provider")

        # Pause the delivery after its lease was acquired, just before the model send.
        from app.persistence.agent_run_repository import AgentRunRepository

        create = AgentRunRepository.create_or_load

        def interrupt(self, *args, **kwargs):
            result = create(self, *args, **kwargs)
            set_executor(client, wf)
            return result

        with patch.object(AgentRunRepository, "create_or_load", interrupt):
            _recover_agent_canvas_continuations(settings)
        health.assert_called()
        assert recorder == []
        assert outside_calls(client, wf)["refused_count"] == 2
        with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
            assert db.execute(
                "SELECT status, attempt_count, lease_owner FROM agent_canvas_continuation_outbox "
                "WHERE status NOT IN ('completed', 'superseded')"
            ).fetchall() == [("queued", 0, None)]
        set_executor(client, wf, "provider")
        _recover_agent_canvas_continuations(settings)
        assert recorder
        report = outside_calls(client, wf)
        assert report["sent_count"] == len(recorder)
