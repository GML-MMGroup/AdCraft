"""A user can confirm local media while Codex owns the project."""

from dataclasses import replace
from datetime import datetime, timezone

from fastapi.testclient import TestClient
import pytest

from app.api.v2.endpoints.agent_canvas import create_agent_canvas_runtime, get_agent_canvas_runtime
from app.main import _recover_agent_canvas_guided_media_resumes, create_app
from app.persistence.agent_canvas_guided_interaction_repository import (
    AgentCanvasGuidedInteractionRepository,
)
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from app.schemas.agent_canvas_guided_interactions import GuidanceAwaitingV2, GuidedInteractionV1
from app.schemas.agent_working_documents import (
    StoryboardProductionPlanContentV2,
    StoryboardProductionPlanContentV3,
)
from chat_media_helpers import add_output
from codex_boundary_support import outside_calls, set_executor
from test_agent_canvas_guided_product_probe_api import png_bytes
from test_codex_boundary import new_project, recorder as recorder, settings as settings

pytestmark = [pytest.mark.integration, pytest.mark.slow]


def _open_review(runtime, workflow_id, *, grid, editable=False):
    prompt = "Original direction" if editable else None
    if grid:
        ref = add_output(
            runtime,
            workflow_id,
            creative_role="storyboard_sequence",
            generation_prompt=prompt,
            content=png_bytes(0, 128, 0) if editable else None,
            metadata={"sequence_index": 1},
            structured_content={
                "sequence_summary": "Product",
                "narrative_goal": "Opening",
                "style": {"style_prompt": "Watercolor", "source": "user"},
                "panels": [
                    {
                        "panel_index": index,
                        "beat": f"Beat {index}",
                        "composition": "Center",
                        "camera": "Wide",
                        "subject_action": "Moving",
                        "continuity_from_previous": "Same scene",
                    }
                    for index in range(1, 5)
                ],
            },
        )
        record = {"node_role": "storyboard_grid", "sequence_id": "s1"}
    else:
        ref = add_output(
            runtime, workflow_id, "audio", creative_role="bgm", generation_prompt=prompt
        )
        record = {"node_role": "bgm"}
    session = runtime.conversation_repository.create_guidance_session(
        workflow_id,
        goal=CreativeGoalV2(
            requested_output="video", delivery_scope="generated_media", summary="Review"
        ),
        element_decisions=(),
        active_style_skill_run_id=None,
    )
    plan = runtime.working_documents.get_or_create_storyboard_plan(
        workflow_id=workflow_id,
        guidance_session_id=session.session_id,
        agent_run_id="previous-plan",
        content=StoryboardProductionPlanContentV2(
            narrative_outline="Product shot",
            global_parameters={
                "aspect_ratio": "16:9",
                "total_duration_seconds": 5,
                "segment_count": 1,
            },
            segments=[
                {
                    "sequence_id": "s1",
                    "order": 1,
                    "start_seconds": 0,
                    "end_seconds": 5,
                    "narrative_goal": "Product",
                    "start_state": "Ready",
                    "end_state": "Done",
                }
            ],
            segment_materializations=[
                {"sequence_id": "s1", "status": "materialized", "generation_prompt": "Product"}
            ],
            rows=[
                {
                    "sequence_id": "s1",
                    "shot_index": index,
                    "panel_index": index,
                    "content_beat": f"Beat {index}",
                    "camera_description": "Wide",
                }
                for index in range(1, 5)
            ],
            node_records=[{**record, "node_id": ref["node_id"]}],
        ),
    )
    if editable:
        runtime.working_documents.commit_content_mutation(
            workflow_id=workflow_id,
            agent_run_id="materialization",
            document_id=plan.document_id,
            expected_revision=plan.revision,
            operation="materialize",
            idempotency_key="materialize",
            next_content=StoryboardProductionPlanContentV3(
                narrative_outline=plan.content.narrative_outline,
                requirement_revision_id="requirement",
                requirement_revision_no=1,
                global_parameters=plan.content.global_parameters,
                segments=plan.content.segments,
                rows=plan.content.rows,
                planned_nodes=[
                    {
                        **record,
                        "node_id": ref["node_id"],
                        "node_revision": 1,
                        "materialization_id": "previous",
                    }
                ],
            ),
        )
    now = datetime.now(timezone.utc)
    common = dict(
        workflow_id=workflow_id,
        session_id=session.session_id,
        checkpoint_id="checkpoint",
        interaction_id="review",
        kind="media_review",
        created_at=now,
    )
    return AgentCanvasGuidedInteractionRepository(
        runtime.database, runtime.event_repository
    ).open_with_awaiting(
        GuidedInteractionV1(
            **common,
            status="open",
            response_locale="en",
            expected_session_revision=session.revision,
            revision=1,
            title="Review",
            context="Review",
            updated_at=now,
            content={
                "content_kind": "media_review",
                "node_id": ref["node_id"],
                "node_revision": 1,
                "asset_id": ref["asset_id"],
                "asset_version_id": ref["version_id"],
                "summary": "Review",
            },
            allowed_actions=("accept", "retry", "replace") if editable else ("accept",),
            submit_path=f"/api/v2/workflows/{workflow_id}/chat/interactions/review/submit",
        ),
        GuidanceAwaitingV2(
            **common,
            awaiting_id="waiting",
            requires_user_action=True,
            resume_policy="submit_interaction",
            stage=session.journey.stage,
            stage_revision=session.journey.stage_revision,
        ),
    )


@pytest.mark.parametrize("grid", [False, True], ids=["bgm", "first-grid"])
def test_local_confirmation_defers_delivery_until_provider_is_selected(settings, recorder, grid):
    settings = replace(settings, video_generation_api_key=None, video_generation_model="")
    with TestClient(create_app(settings)) as client:
        workflow_id = new_project(client)
        runtime = create_agent_canvas_runtime(settings, bootstrap_model_policy=False)
        client.app.dependency_overrides[get_agent_canvas_runtime] = lambda: runtime
        try:
            review = _open_review(runtime, workflow_id, grid=grid)
            set_executor(client, workflow_id)

            def accept():
                return client.post(
                    review.submit_path,
                    headers={"Idempotency-Key": "accept"},
                    json={
                        "submission_kind": "media_review",
                        "action": "accept",
                        "expected_session_revision": review.expected_session_revision,
                        "expected_interaction_revision": review.revision,
                    },
                )

            response = accept()
            assert response.status_code == 202, response.text
            result = response.json()
            deliveries = runtime.guided_media_resume_deliveries
            delivery = deliveries.get_for_submission(result["submission_id"])
            assert delivery.confirmation_id == result["receipt_id"]
            assert delivery.status == "queued" and delivery.attempt_no == 0
            assert accept().json()["replayed"]
            if grid:
                # Grid 1 creates a local video draft. Its prompt can be finalized
                # before the deferred delivery asks for the next journey step.
                (video_id,) = result["created_node_ids"]
                path = f"/api/v2/workflows/{workflow_id}"
                edited = client.patch(
                    f"{path}/nodes/{video_id}",
                    json={"generation_prompt": "Move slowly toward the product."},
                    headers={"If-Match": client.get(path).headers["etag"]},
                )
                assert edited.status_code == 200, edited.text
            worker = runtime.guided_media_resume_worker
            before = runtime.event_repository.list_after(workflow_id)
            assert any(event.event_type == "guided_media_confirmed" for event in before)
            for _ in range(3):
                assert worker.run_one(delivery.delivery_id).claimed == 0
                assert worker.run_once().claimed == 0
                _recover_agent_canvas_guided_media_resumes(settings)
            assert deliveries.list_for_workflow(workflow_id) == (delivery,)
            assert runtime.event_repository.list_after(workflow_id) == before
            assert recorder == [] and outside_calls(client, workflow_id)["calls"] == []

            set_executor(client, workflow_id, "provider")
            resumed = worker.run_once()
            assert resumed.claimed == resumed.completed == 1
            assert deliveries.get(delivery.delivery_id).status == "completed"
            assert worker.run_one(delivery.delivery_id).claimed == 0
        finally:
            runtime.database.dispose()
