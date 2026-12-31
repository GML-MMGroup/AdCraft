"""Exercise Brand decisions and both direct remake transports without a network."""

import asyncio
from datetime import datetime, timezone
import json
from types import SimpleNamespace

from codex_boundary_support import block_sockets, outside_calls, set_executor, small_video
from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import func, insert, select

from app.api.v2.endpoints import brand_mode
from app.core.config import Settings
from app.main import _poll_brand_continuations, create_app
from app.persistence.agent_canvas_conversation_repository import _ensure_conversation
from app.persistence.brand_continuation_repository import BrandContinuationRepository
from app.persistence.database import create_v2_database
from app.persistence.models import (
    AgentCanvasChatEntryRow,
    AgentCanvasGuidedInteractionRow,
    AgentCanvasGuidedInteractionSubmissionRow,
    AgentRunRow,
    BrandContinuationRow,
    BrandFactRow,
    BrandFormGenerationLeaseRow,
)
from app.schemas.agent_runtime import AgentRuntimeEvent
from app.services import canvas_remake_preparation, remake_script, v2_structured_generation_runtime
from app.services.agent_canvas_conversation import AgentConversationService
from app.services.brand_continuation import BrandContinuationWorker
from app.services.brand_slot_schema import slots_for_stage
from app.services.pi_agent_runtime_client import PiAgentRunOutcome, PiAgentRuntimeClient
from app.services.provider_model_catalog import ProviderModelCatalogService

pytestmark = [pytest.mark.integration, pytest.mark.slow]


@pytest.fixture
def settings(tmp_path, monkeypatch):
    block_sockets(monkeypatch)
    monkeypatch.setattr("app.services.provider_model_bootstrap.PROJECT_ROOT", tmp_path)
    return Settings(
        media_data_dir=tmp_path / "data",
        media_mode="real",
        agent_runtime_mode="real",
        agent_runtime_base_url="https://agent.invalid",
        agent_runtime_internal_token="offline-token",
        llm_api_key="offline-secret",
        llm_base_url="https://ark.cn-beijing.volces.com/api/v3",
        video_generation_api_key="offline-secret",
        video_generation_endpoint="https://ark.cn-beijing.volces.com/api/v3",
        v2_provider_task_poll_interval_seconds=60,
    )


def project(client, mode="brand"):
    result = client.post(
        "/api/v2/projects",
        headers={"Idempotency-Key": "boundary"},
        json={"name": "Demo", "mode": mode},
    )
    assert result.status_code == 201, result.text
    return result.json()["workflow_id"], result.headers["etag"]


def denied(result):
    assert result.status_code == 409, result.text
    assert result.json()["detail"]["code"] == "codex_executor_active", result.text


def admit_brand(database, workflow_id):
    # Seed the persisted production gate from an earlier, successful chat.
    now = datetime.now(timezone.utc).isoformat()
    with database.engine.begin() as connection:
        conversation_id = _ensure_conversation(connection, workflow_id, now)
        connection.execute(
            insert(AgentCanvasChatEntryRow).values(
                entry_id="entry_brand",
                conversation_id=conversation_id,
                workflow_id=workflow_id,
                sequence_no=1,
                entry_type="message",
                speaker="adcraft_video_agent",
                content="Ready",
                metadata_json=json.dumps({"intent_mode": "guided_production"}),
                created_at=now,
            )
        )


@pytest.fixture
def brand_sends(monkeypatch, settings):
    from codex_boundary_support import admit_agent_send

    sent = []

    def send(self, request, **kwargs):
        admit_agent_send(settings, request)
        sent.append(request.operation)
        if request.operation == "decide_turn_intent":
            value = {
                "mode": "guided_production",
                "production_readiness": "ready",
                "objective": "Advertise tea",
                "assistant_message": "Start a tea campaign.",
                "response_locale": "en",
            }
        else:
            stage = request.context.input_payload["stage"]
            cards = [
                {
                    "stage": stage,
                    "stage_revision": 1,
                    "card_id": f"test-{slot.slot_id}",
                    "target_slot_id": slot.slot_id,
                    "question": slot.question,
                    "options": [{"option_id": str(i), "label": f"Option {i}"} for i in range(3)],
                }
                for slot in slots_for_stage(stage)
            ]
            value = {"form_cards": cards}
        return PiAgentRunOutcome(
            terminal_event=AgentRuntimeEvent(
                seq=1,
                run_id=request.run_id,
                agent_name=request.agent_name,
                event_type="run_completed",
                created_at=datetime.now(timezone.utc),
                payload={"value": value},
            ),
            last_seq=1,
        )

    monkeypatch.setattr(PiAgentRuntimeClient, "run", send)
    return sent


def test_brand_director_rejects_before_admission_then_accepts_same_request(settings, brand_sends):
    with TestClient(create_app(settings)) as client:
        workflow_id, _ = project(client)
        database = create_v2_database(settings.media_data_dir)
        admit_brand(database, workflow_id)
        set_executor(client, workflow_id)
        base = f"/api/v2/brand/decisions/{workflow_id}"
        skill = {"skill_id": "demo", "version": "1"}
        option = {"card_id": "card", "option_id": "one"}
        requests = {
            "next-question": {"retry_failed": True},
            "select-skills": {
                "card_id": "card",
                "expected_stage_revision": 1,
                "creative_methods": [skill],
                "audiovisual_style": skill,
                "confirm": True,
            },
            "select-slot": {**option, "value_text": "private"},
            "select-hypothesis": {"hypothesis_id": "one"},
            "select-treatment": {**option, "selected_label": "private"},
            "lock-treatment": {"confirm": True},
        }
        for action, body in requests.items():
            denied(client.post(f"{base}/{action}", json=body))
        view = client.get("/api/v2/brand/decisions", params={"workflow_id": workflow_id})
        assert view.status_code == 200, view.text
        assert brand_sends == []
        with database.engine.connect() as connection:
            for table in (BrandContinuationRow, BrandFormGenerationLeaseRow, AgentRunRow):
                assert connection.scalar(select(func.count()).select_from(table)) == 0
        database.dispose()
        report = outside_calls(client, workflow_id)
        assert report["refused_count"] == len(requests)
        assert report["sent_count"] == 0
        assert "private" not in json.dumps(report)
        set_executor(client, workflow_id, "provider")
        for _ in range(2):
            response = client.post(f"{base}/next-question", json=requests["next-question"])
            assert response.status_code == 200, response.text
        assert brand_sends == ["brand_slot_form"]
        assert outside_calls(client, workflow_id)["sent_count"] == 1


@pytest.mark.parametrize("retained_pin", [False, True])
def test_remake_rechecks_at_both_senders_after_local_preparation(
    settings, monkeypatch, tmp_path, retained_pin
):
    sent = []

    switch_at_agent = False

    def post(self, request):
        operation = request.url.path.rsplit("/", 1)[-1]
        run_id = json.loads(request.content)["runId"]
        if switch_at_agent:
            set_executor(client, workflow_id)
        allowed = client.post(
            f"/internal/v1/agent-runs/{run_id}/outside-call",
            headers={"Authorization": request.headers["Authorization"]},
        )
        if switch_at_agent:
            denied(allowed)
            return httpx.Response(409, json={"code": "codex_executor_active"})
        assert allowed.status_code == 200, allowed.text
        sent.append(operation)
        return httpx.Response(
            200,
            request=request,
            json=(
                {"shots": [{"start": 0, "end": 5, "description": "Private result"}]}
                if operation == "remake-script"
                else {"base_prompt": "Private result", "matches": []}
            ),
        )

    # This installation exposes the legacy vision model. Its sender is still
    # protected when the default installation no longer offers the model.
    get_model = ProviderModelCatalogService.get_model

    def available_model(self, model_ref):
        if model_ref == canvas_remake_preparation.VISION_MODEL:
            return SimpleNamespace(
                availability="available",
                provider_id="volcengine_ark",
                provider_model_id="vision",
            )
        return get_model(self, model_ref)

    monkeypatch.setattr(ProviderModelCatalogService, "get_model", available_model)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", post)
    with TestClient(create_app(settings)) as client:
        workflow_id, etag = project(client, "creation")
        path = f"/api/v2/workflows/{workflow_id}"
        set_executor(client, workflow_id)
        upload = client.post(
            f"{path}/assets/upload",
            headers={"Idempotency-Key": "upload"},
            files={"file": ("sample.mp4", small_video(tmp_path / "sample.mp4"), "video/mp4")},
            data={"metadata": json.dumps({"media_type": "video", "title": "Video"})},
        )
        assert upload.status_code == 201, upload.text
        asset = upload.json()["asset"]
        script = {
            "asset_id": asset["asset_id"],
            "version_id": asset["version_id"],
            "segment": "opening",
            "locale": "en",
            "direction": "Private request",
        }
        video = {
            "node_type": "video",
            "creative_role": "general_video",
            "title": "Clip",
            "position": {"x": 0, "y": 0},
        }
        source = client.post(
            f"{path}/nodes",
            headers={"If-Match": etag},
            json={**video, "source_asset_id": asset["asset_id"]},
        )
        assert source.status_code == 201, source.text
        target = client.post(
            f"{path}/nodes",
            headers={"If-Match": source.headers["etag"]},
            json={
                **video,
                "model_selection_mode": "explicit",
                "model_ref": f"volcengine_ark:{settings.video_generation_model}",
                "summary_prompt": "Private summary",
                "structured_content": {"remake": {"stage": "draft"}},
            },
        )
        assert target.status_code == 201, target.text
        node = target.json()["node"]["node_id"]
        bound = client.post(
            f"{path}/bindings",
            headers={"If-Match": target.headers["etag"]},
            json={
                "source": {
                    "kind": "node_output",
                    "source_node_id": source.json()["node"]["node_id"],
                },
                "target_node_id": node,
                "input_role": "video_reference",
            },
        )
        assert bound.status_code == 201, bound.text
        script_path = f"{path}/remake-script"
        vision_path = f"{path}/nodes/{node}/remake"
        if retained_pin:
            set_executor(client, workflow_id, "provider")
            client.put(
                f"{path}/nodes/{node}/executor", json={"executor": "provider"}
            ).raise_for_status()
            set_executor(client, workflow_id)
        denied(client.post(script_path, json=script))
        denied(client.post(vision_path, json={}))
        assert outside_calls(client, workflow_id)["refused_count"] == 2
        set_executor(client, workflow_id, "provider")

        def read(*args):
            set_executor(client, workflow_id)
            return 0, 5, "16:9", "clip"

        def sample(*args):
            changed = client.put(f"{path}/nodes/{node}/executor", json={"executor": "codex"})
            assert changed.status_code == 200
            return 5, "16:9", [0]

        monkeypatch.setattr(remake_script, "_read_clip", read)
        monkeypatch.setattr(canvas_remake_preparation, "sample_times", sample)
        monkeypatch.setattr(canvas_remake_preparation, "video_frame", lambda *args: b"frame")
        denied(client.post(script_path, json=script))
        set_executor(client, workflow_id, "provider")
        denied(client.post(vision_path, json={}))
        assert sent == []
        refused = outside_calls(client, workflow_id)
        assert refused["refused_count"] == 4 and refused["sent_count"] == 0
        assert refused["calls"][0]["node_id"] == node
        trace = settings.media_data_dir / "v2" / "runs" / workflow_id / "trace.json"
        entries = json.loads(trace.read_text(encoding="utf-8"))
        assert "Private" not in str(entries)
        assert [entry["operation"] for entry in entries] == ["remake_script", "remake_vision"]
        for entry in entries:
            assert set(entry) == {"operation", "error", "finished_at"}
            assert entry["error"] == "codex_executor_active"

        changed = client.put(
            f"{path}/nodes/{node}/executor",
            json={
                "executor": "provider" if retained_pin else "inherit",
                "confirm_provider_billing": True,
            },
        )
        assert changed.status_code == 200
        monkeypatch.setattr(remake_script, "_read_clip", lambda *args: (0, 5, "16:9", "clip"))
        monkeypatch.setattr(
            canvas_remake_preparation, "sample_times", lambda *args: (5, "16:9", [0])
        )
        switch_at_agent = True
        denied(client.post(script_path, json=script))
        set_executor(client, workflow_id, "provider")
        denied(client.post(vision_path, json={}))
        assert "Private" not in trace.read_text(encoding="utf-8")
        assert outside_calls(client, workflow_id)["refused_count"] == 6 and not sent
        set_executor(client, workflow_id, "provider")
        switch_at_agent = False
        for _ in range(2):
            result = client.post(script_path, json=script)
            assert result.status_code == 200, result.text
            result = client.post(vision_path, json={})
            assert result.status_code == 200, result.text
        assert sent == ["remake-script", "remake-vision"]
        report = outside_calls(client, workflow_id)
        assert report["sent_count"] == 2
        assert {row["kind"] for row in report["calls"]} == {"analysis"}
        assert all(
            value not in json.dumps(report)
            for value in ("Private", "https://", "offline-token", "offline-secret")
        )


def switch_before_send(client, workflow_id, patch):
    freeze = v2_structured_generation_runtime._freeze_agent_model

    def switch(*args, **kwargs):
        request = freeze(*args, **kwargs)
        set_executor(client, workflow_id)
        return request

    patch.setattr(v2_structured_generation_runtime, "_freeze_agent_model", switch)


def test_brand_answer_keeps_form_and_idempotency_key_on_refusal(settings, brand_sends, monkeypatch):
    with TestClient(create_app(settings)) as client:
        workflow_id, _ = project(client)
        database = create_v2_database(settings.media_data_dir)
        admit_brand(database, workflow_id)
        result = client.post(f"/api/v2/brand/decisions/{workflow_id}/next-question")
        assert result.status_code == 200, result.text
        form = result.json()
        with database.engine.connect() as connection:
            row = connection.execute(select(AgentCanvasGuidedInteractionRow)).mappings().one()
        request = {
            "submission_kind": "brand_form",
            "form_id": form["form_id"],
            "expected_interaction_revision": row["revision"],
            "expected_session_revision": row["expected_session_revision"],
            "answers": [
                {
                    "question_id": item["question_id"],
                    "selected_option_id": item["custom_option_id"],
                    "custom_text": "Private answer",
                }
                for item in form["rows"]
            ],
        }

        def submit():
            return client.post(
                row["submit_path"], json=request, headers={"Idempotency-Key": "brand-answer"}
            )

        with monkeypatch.context() as patch:
            switch_before_send(client, workflow_id, patch)
            denied(submit())
        denied(submit())
        with database.engine.connect() as connection:
            for table in (AgentCanvasGuidedInteractionSubmissionRow, BrandFactRow):
                assert connection.scalar(select(func.count()).select_from(table)) == 0
            assert connection.scalar(select(AgentCanvasGuidedInteractionRow.status)) == "open"
        assert outside_calls(client, workflow_id)["refused_count"] == 2
        assert brand_sends == ["brand_slot_form"]
        set_executor(client, workflow_id, "provider")
        accepted = submit()
        assert accepted.status_code == 202, accepted.text
        with database.engine.connect() as connection:
            count = connection.scalar(select(func.count()).select_from(BrandFactRow))
            assert count == len(request["answers"])
        database.dispose()
        # Initial form, custom answer classification and the next form.
        assert brand_sends == ["brand_slot_form"] * 3
        assert outside_calls(client, workflow_id)["sent_count"] == 3


class ThreeCycles:
    """Expire three poll intervals immediately without sleeping."""

    def __init__(self):
        self.remaining = 3

    def is_set(self):
        return not self.remaining

    async def wait(self):
        self.remaining -= 1
        raise asyncio.TimeoutError


@pytest.mark.parametrize("switch_at", ["completed_chat", "question_preflight"])
def test_first_brand_question_survives_switch_after_chat(
    settings, brand_sends, monkeypatch, switch_at
):
    with TestClient(create_app(settings)) as client:
        workflow_id, _ = project(client)
        database = create_v2_database(settings.media_data_dir)
        early = client.post(f"/api/v2/brand/decisions/{workflow_id}/next-question")
        assert early.json()["detail"]["code"] == "brand_guided_production_required"
        with database.engine.connect() as connection:
            assert connection.scalar(select(func.count()).select_from(BrandContinuationRow)) == 0
        if switch_at == "completed_chat":
            complete = AgentConversationService._complete_turn

            def complete_then_switch(*args, **kwargs):
                result = complete(*args, **kwargs)
                set_executor(client, workflow_id)
                return result

            monkeypatch.setattr(AgentConversationService, "_complete_turn", complete_then_switch)
        else:
            question = brand_mode.post_next_question

            def switch_then_ask(*args, **kwargs):
                set_executor(client, workflow_id)
                return question(*args, **kwargs)

            monkeypatch.setattr(brand_mode, "post_next_question", switch_then_ask)
        path = f"/api/v2/workflows/{workflow_id}/chat"
        accepted = client.post(
            f"{path}/messages",
            headers={"Idempotency-Key": "brand-start"},
            json={"text": "Create an ad for tea, aimed at busy parents."},
        )
        assert accepted.status_code == 202, accepted.text
        turn = client.get(f"{path}/turns/{accepted.json()['turn_id']}")
        assert turn.json()["status"] == "completed", turn.text
        assert brand_mode._has_guided_production_turn(database, workflow_id)
        asyncio.run(_poll_brand_continuations(settings, ThreeCycles()))
        with database.engine.connect() as connection:
            queued = connection.execute(select(BrandContinuationRow)).mappings().one()
            assert queued["status"] == "queued" and queued["attempt_count"] == 0
        assert brand_sends == ["decide_turn_intent"]
        report = outside_calls(client, workflow_id)
        assert report["refused_count"] == int(switch_at == "question_preflight")
        set_executor(client, workflow_id, "provider")
        asyncio.run(_poll_brand_continuations(settings, ThreeCycles()))
        assert brand_sends == ["decide_turn_intent", "brand_slot_form"]
        assert outside_calls(client, workflow_id)["sent_count"] == 2
        assert BrandContinuationRepository(database).get(queued["work_id"])["status"] == "completed"
        database.dispose()


def test_brand_switch_before_send_releases_leases_then_resumes_after_restart(
    settings, brand_sends, monkeypatch
):
    with TestClient(create_app(settings)) as client:
        workflow_id, _ = project(client)
        database = create_v2_database(settings.media_data_dir)
        admit_brand(database, workflow_id)
        with monkeypatch.context() as patch:
            switch_before_send(client, workflow_id, patch)
            denied(client.post(f"/api/v2/brand/decisions/{workflow_id}/next-question"))
        with database.engine.connect() as connection:
            queued = connection.execute(select(BrandContinuationRow)).mappings().one()
            assert queued["status"] == "queued" and queued["lease_until"] == 0
            assert (
                connection.scalar(select(func.count()).select_from(BrandFormGenerationLeaseRow))
                == 0
            )
            assert connection.scalar(select(AgentRunRow.status)) == "failed"
        database.dispose()
        report = outside_calls(client, workflow_id)
        assert report["refused_count"] == 1 and report["sent_count"] == 0
        assert report["calls"][0]["operation"] == "brand_slot_form"
    with TestClient(create_app(settings)) as client:
        database = create_v2_database(settings.media_data_dir)
        worker = BrandContinuationWorker(database, settings=settings)
        repository = BrandContinuationRepository(database)
        asyncio.run(_poll_brand_continuations(settings, ThreeCycles()))
        assert worker.run_workflow(workflow_id) is None
        assert repository.get(queued["work_id"]) == queued
        assert outside_calls(client, workflow_id) == report
        assert brand_sends == []
        set_executor(client, workflow_id, "provider")
        asyncio.run(_poll_brand_continuations(settings, ThreeCycles()))
        assert repository.get(queued["work_id"])["status"] == "completed"
        database.dispose()
        assert brand_sends == ["brand_slot_form"]
        assert outside_calls(client, workflow_id)["sent_count"] == 1
