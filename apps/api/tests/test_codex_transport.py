"""Exercise the last boundary with real encoders and network transports replaced offline."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
import sqlite3
from urllib import request as urllib_request
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime
from app.main import create_app
from app.persistence.database import create_v2_database, resolve_v2_database_path
from app.services.agent_canvas_media_transport import canvas_media
from app.services.agent_canvas_outside_calls import CodexExecutorActive, OutsideCallGuard
from app.services.agent_canvas_video_parameter_compiler import PiVideoParameterIntentGateway
from app.services.pi_agent_runtime_client import PiAgentRuntimeClient
from app.services.v2_structured_generation_runtime import StructuredGenerationRuntime
from app.services.v2_provider_executor import V2ProviderExecutor
from app.tools.real_media_provider import RealMediaProvider
from codex_boundary_support import outside_calls, set_executor
from test_codex_boundary import (
    create_node as draft,
    message,
    new_project,
    queue_prompt,
    run as run_text,
    settings as settings,
    video_intent,
)
from test_codex_boundary_brand_remake import admit_brand, denied, project
from test_codex_boundary_media import create_node, run

pytestmark = [pytest.mark.integration, pytest.mark.slow]


@pytest.mark.parametrize(
    "kind", ["chat", "text", "script", "prompt", "pinned_prompt", "compiler", "brand"]
)
def test_internal_agent_rechecks_each_physical_attempt(settings, monkeypatch, kind):
    observed = []
    paths = []
    headers = {"Authorization": "Bearer offline-test"}

    def agent(self, request):
        data = json.loads(request.content)
        run_id = data["run_id"]
        path = f"/internal/v1/agent-runs/{run_id}/outside-call"
        paths.append(path)
        config = "/internal/v1/agent-runtime-config/" + data["credential_ref"]
        params = {
            k: data[k]
            for k in ("run_id", "operation", "agent_name", "model_ref", "model_policy_id")
        }
        observed.append(client.get(config, headers=headers, params=params).status_code)
        observed.append(client.post(path).status_code)
        for _ in range(2):
            observed.append(client.post(path, headers=headers).status_code)
        if kind in ("chat", "brand", "pinned_prompt"):
            set_executor(client, wf)
        else:
            client.put(
                f"/api/v2/workflows/{wf}/nodes/{node}/executor", json={"executor": "codex"}
            ).raise_for_status()
        # A scope supplied by the caller must never override the persisted one.
        refusal = client.post(
            path, headers=headers, json={"workflow_id": "foreign", "node_id": "foreign"}
        )
        observed.append(refusal.status_code)
        observed.append(client.get(config, headers=headers, params=params).status_code)
        event = {
            "run_id": run_id,
            "agent_name": "video_agent",
            "event_type": "run_failed",
            "seq": 1,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "payload": {
                "code": "codex_executor_active",
                "message": "Paused",
                "retryable": False,
                "audit": {"model_submission_count": 2, "failure_boundary": "provider_admission"},
            },
        }
        return httpx.Response(200, content=json.dumps(event).encode() + b"\n")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", agent)
    with TestClient(create_app(settings)) as client:
        wf = project(client)[0] if kind == "brand" else new_project(client)
        node = None
        turn = {}
        if kind == "brand":
            db = create_v2_database(settings.media_data_dir)
            admit_brand(db, wf)
            db.dispose()
            denied(client.post(f"/api/v2/brand/decisions/{wf}/next-question"))
            with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
                assert db.execute(
                    "SELECT status,attempt_count FROM brand_continuations"
                ).fetchall() == [("queued", 0)]
        elif kind == "compiler":
            node = create_node(client, wf, "video")
            gateway = PiVideoParameterIntentGateway(StructuredGenerationRuntime(settings=settings))
            with pytest.raises(CodexExecutorActive):
                gateway.extract(video_intent(wf), node_id=node)
        elif kind in ("prompt", "pinned_prompt"):
            runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
            try:
                node = queue_prompt(runtime, wf)
                if kind == "pinned_prompt":
                    client.put(
                        f"/api/v2/workflows/{wf}/nodes/{node}/executor",
                        json={"executor": "provider"},
                    ).raise_for_status()
                with patch.object(PiAgentRuntimeClient, "health"):
                    cycle = runtime.prompt_preparation_worker.run_once()
                assert cycle.failed == 1 and cycle.retried == 0
                preparation = runtime.workflows.get_node(wf, node).prompt_preparation
                assert preparation.error.code == "codex_executor_active"
                assert preparation.attempt_no == 0
                with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
                    assert db.execute(
                        "SELECT status,attempt_count FROM agent_canvas_prompt_preparation_outbox"
                    ).fetchall() == [("failed", 0)]
            finally:
                runtime.database.dispose()
        elif kind == "chat":
            accepted = message(client, wf)
            turn = client.get(
                f"/api/v2/workflows/{wf}/chat/turns/{accepted.json()['turn_id']}"
            ).json()
        else:
            node = draft(client, wf, kind)
            turn = run_text(client, wf, node, "attempt")
        assert observed == [200, 401, 200, 200, 409, 409], turn
        assert client.post(paths[0], headers=headers).status_code == 503
        report = outside_calls(client, wf)
        assert report["sent_count"] == 2 and report["refused_count"] == 2, report
        assert {c["node_id"] for c in report["calls"]} == {node}
        if kind == "chat":
            assert turn["error_code"] == "codex_executor_active"
            assert turn["status"] == "failed"
            assert "retry" in turn["error_message"].lower() and turn["retryable"]
        elif kind in ("text", "script"):
            assert turn["status"] == "working", turn


@pytest.mark.parametrize(
    "sender", ["seedream", "seedance", "teamorouter", "tianpuyue", "volcengine", "callback"]
)
def test_switch_after_serialization_stops_media_transport(settings, monkeypatch, sender):
    kind = {"seedance": "video", "seedream": "image", "teamorouter": "image"}.get(sender, "audio")
    settings = replace(
        settings,
        teamorouter_api_key="offline",
        bgm_api_key="offline",
        bgm_callback_mode="auto" if sender == "callback" else "manual",
        bgm_callback_base_url="https://callback.invalid",
    )
    sent, prepared = [], []

    def record(*args, **kwargs):
        sent.append("network")
        raise OSError("offline")

    init = urllib_request.Request.__init__
    build = httpx.Client.build_request

    def switch():
        if not prepared:
            prepared.append(True)
            set_executor(client, wf)

    def encode(self, *args, **kwargs):
        init(self, *args, **kwargs)
        if self.get_method() == "POST":
            switch()

    def build_request(self, *args, **kwargs):
        request = build(self, *args, **kwargs)
        if request.url.host != "testserver" and request.method == "POST":
            switch()
        return request

    monkeypatch.setattr(urllib_request, "urlopen", record)
    monkeypatch.setattr(urllib_request.OpenerDirector, "open", record)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", record)
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        choice = (
            {"model_selection_mode": "explicit", "model_ref": "teamorouter:gpt-image-2"}
            if sender == "teamorouter"
            else {}
        )
        node = create_node(client, wf, kind, **choice)
        monkeypatch.setattr(urllib_request.Request, "__init__", encode)
        monkeypatch.setattr(httpx.Client, "build_request", build_request)
        if sender == "volcengine":
            music = replace(
                settings,
                bgm_provider="volcengine_ai_music",
                bgm_endpoint="https://open.volcengineapi.com",
                bgm_access_key_id="fake",
                bgm_secret_access_key="fake",
                bgm_submit_action="GenBGM",
            )
            try:
                V2ProviderExecutor(settings=music).execute_minimal(
                    workflow_id=wf,
                    slot_type="bgm",
                    media_type="audio",
                    provider_payload={
                        "provider_model_id": "bgm",
                        "node_id": node,
                        "prompt": "private",
                        "duration_seconds": 30,
                    },
                )
            except CodexExecutorActive:
                pass
        else:
            run(client, wf, node, "wire")
        assert prepared
        assert sent == []
        report = outside_calls(client, wf)
        assert report["refused_count"] == 1 and report["sent_count"] == 0, report
        assert report["calls"][0]["operation"] == (
            "callback_lease" if sender == "callback" else "generate"
        )


def test_counter_uses_executor_history_not_the_guards_own_label(settings):
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "image")
        target = f"/api/v2/workflows/{wf}/nodes/{node}/executor"

        def record(call_id):
            path = resolve_v2_database_path(settings.media_data_dir)
            with sqlite3.connect(path, timeout=60) as db:
                db.execute(
                    "INSERT INTO agent_canvas_outside_calls(call_id, workflow_id, node_id, kind, operation, decision, executor, created_at) VALUES (?, ?, ?, 'image','generate','sent','provider',?)",
                    (call_id, wf, node, datetime.now(timezone.utc).isoformat()),
                )

        record("before")
        client.put(target, json={"executor": "codex"}).raise_for_status()
        record("wrong-node")
        client.put(
            target, json={"executor": "inherit", "confirm_provider_billing": True}
        ).raise_for_status()
        set_executor(client, wf)
        record("wrong-project")
        client.put(
            target, json={"executor": "provider", "confirm_provider_billing": True}
        ).raise_for_status()
        record("allowed-pin")
        set_executor(client, wf, "provider")
        result = client.get(f"/api/v2/workflows/{wf}/outside-calls?limit=1").json()
        assert result["sent_count"] == 4
        assert result["sent_under_codex_count"] == 2, result


@pytest.mark.parametrize("switch", [False, True])
def test_admitted_callback_and_following_generation_have_distinct_decisions(
    settings, monkeypatch, switch
):
    settings = replace(settings, bgm_api_key="offline", bgm_callback_mode="auto")
    requests = []

    def transport(self, request):
        requests.append(request.url.host)
        if request.url.host == "webhook.site":
            if switch:
                set_executor(client, wf)
            now = datetime.now(timezone.utc)
            return httpx.Response(
                200,
                json={
                    "uuid": "00000000-0000-0000-0000-000000000001",
                    "created_at": now.isoformat(),
                    "expires_at": (now + timedelta(days=7)).isoformat(),
                },
            )
        raise httpx.ConnectError("offline")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", transport)
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "audio")
        run(client, wf, node, "callback")
        assert len(requests) == (1 if switch else 2)
        report = outside_calls(client, wf)
        assert [(c["operation"], c["decision"]) for c in report["calls"]] == [
            ("generate", "refused" if switch else "sent"),
            ("callback_lease", "sent"),
        ]
        # Identical wall-clock timestamps cannot reorder a decision and a switch.
        if switch:
            with sqlite3.connect(resolve_v2_database_path(settings.media_data_dir)) as db:
                db.execute(
                    "UPDATE agent_canvas_outside_calls SET created_at = (SELECT max(created_at) FROM workflow_events)"
                )
            assert outside_calls(client, wf)["sent_count"] == 1


def test_segments_sent_by_worker_threads_keep_the_admission_of_their_node(settings, monkeypatch):
    sent = []

    def record(*args, **kwargs):
        sent.append(args)
        raise OSError("offline")

    monkeypatch.setattr(urllib_request, "urlopen", record)
    segments = [
        {"order": order, "scene_id": f"shot-{order}", "prompt": "private", "duration_seconds": 5}
        for order in (1, 2, 3)
    ]
    with TestClient(create_app(settings)) as client:
        wf = new_project(client)
        node = create_node(client, wf, "video")
        set_executor(client, wf)
        db = create_v2_database(settings.media_data_dir)
        try:
            with (
                canvas_media(
                    OutsideCallGuard(db), wf, node_id=node, kind="video", provider="volcengine_ark"
                ),
                pytest.raises(CodexExecutorActive),
            ):
                RealMediaProvider(settings).generate_storyboard_video({"segments": segments}, wf)
        finally:
            db.dispose()
        assert sent == []
        report = outside_calls(client, wf)
        assert report["refused_count"] == len(segments) and report["sent_count"] == 0
