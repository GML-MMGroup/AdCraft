"""The handoff reports existing decisions and evidence without answering a live question."""

from datetime import datetime, timezone
import json
import subprocess

import pytest
from sqlalchemy import func, select

from codex_projects_helpers import apply_plan
from codex_projects_helpers import project as project
from app.persistence.agent_canvas_executor_repository import AgentCanvasExecutorRepository
from app.persistence.agent_canvas_requirement_repository import AgentCanvasRequirementRepository
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.models import WorkflowEventRow
from app.schemas.agent_canvas import CanvasNodeV2
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from app.schemas.agent_canvas_guided_interactions import (
    GuidanceAwaitingV2,
    GuidedChoiceOptionV1,
    GuidedInteractionV1,
    GuidedQuestionnaireV1,
    GuidedQuestionV1,
)
from app.schemas.agent_canvas_requirements import (
    AspectRatioControlV1,
    DurationSecondsControlV1,
    ProductCountControlV1,
    RequirementDirectiveV1,
    RequirementElementPresenceV1,
    RequirementLedgerV1,
)
from app.schemas.v2_asset_library import AssetRecordCreate, AssetVersionCreate


pytestmark = pytest.mark.integration


def _brief(client, workflow_id):
    response = client.get(f"/api/v2/workflows/{workflow_id}/codex/brief")
    assert response.status_code == 200, response.text
    return response.json()


def test_brief_empty_and_unknown_project(project):
    client, _, workflow_id, _ = project
    brief = _brief(client, workflow_id)
    canvas = client.get(f"/api/v2/workflows/{workflow_id}").json()
    assert brief["project_id"] == canvas["project_id"]
    assert brief["workflow_revision"] == canvas["revision"]
    assert brief["generation_executor"] == "codex"
    assert brief["media_execution_mode"] == "manual"
    assert brief["target_seconds"] is brief["aspect_ratio"] is brief["open_question"] is None
    assert brief["materials"] == brief["facts"] == brief["nodes"] == []
    assert brief["plan"] == {
        "exists": False,
        "item_count": 0,
        "shot_count": 0,
        "planned_seconds": 0,
    }
    response = client.get("/api/v2/workflows/missing/codex/brief")
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "workflow_not_found"


def _guided_project(runtime, workflow_id):
    now = datetime.now(timezone.utc)
    session = runtime.conversation_repository.create_guidance_session(
        workflow_id,
        goal=CreativeGoalV2(
            requested_output="video",
            delivery_scope="generated_media",
            summary="An ad for our new noodles",
        ),
        element_decisions=(),
        active_style_skill_run_id=None,
        response_locale="en-US",
    )
    # Seed the durable ledger at the handoff point. No director or model is configured.
    repository = AgentCanvasRequirementRepository(runtime.database)
    control = {"source_kind": "user_message", "created_revision_no": 2}
    answered = RequirementLedgerV1(
        hard_controls=(
            DurationSecondsControlV1(
                source_kind="decision_bundle_answer",
                source_bundle_id="intake",
                source_question_id="production_duration_seconds",
                source_option_id="duration_seconds_30",
                value=30,
                source_text="30 seconds",
                created_revision_no=2,
            ),
            ProductCountControlV1(value=1, source_text="One bowl", **control),
            AspectRatioControlV1(value="16:9", source_text="16:9", **control),
        ),
        active_directives=(
            RequirementDirectiveV1(
                directive_id="req_focus",
                source_text="Only the food is in focus",
                normalized_meaning="Keep the background soft",
                scope_kind="global",
                strength="hard",
                **control,
            ),
        ),
        element_presence=(
            RequirementElementPresenceV1(
                element_kind="prop", presence="exclude", source_text="No props", **control
            ),
        ),
    )
    accepted = tuple(
        RequirementDirectiveV1(
            directive_id=f"req_{capability}",
            source_kind="accepted_proposal",
            source_proposal_id=f"proposal_{capability}",
            source_text=meaning,
            normalized_meaning=meaning,
            scope_kind="capability",
            capability_ids=(capability,),
            strength="hard",
            created_revision_no=3,
        )
        for capability, meaning in (
            ("world_setting", "Steam turns into golden light"),
            ("product_design", "Red glaze on the ceramic bowl"),
        )
    )
    with runtime.database.engine.begin() as connection:
        previous = repository.append_in_transaction(
            connection,
            workflow_id=workflow_id,
            expected_revision_no=1,
            next_ledger=answered,
            source_kind="decision_bundle_answer",
            created_at=now,
        )
        repository.append_in_transaction(
            connection,
            workflow_id=workflow_id,
            expected_revision_no=previous.revision_no,
            next_ledger=answered.model_copy(
                update={"active_directives": (*answered.active_directives, *accepted)}
            ),
            source_kind="proposal_selection",
            created_at=now,
        )
    identity = dict(
        workflow_id=workflow_id,
        interaction_id="question",
        session_id=session.session_id,
        checkpoint_id="concept",
        created_at=now,
    )
    runtime.guided_interactions.open_interaction(
        GuidedInteractionV1(
            **identity,
            kind="clarification_questionnaire",
            status="open",
            expected_session_revision=session.revision,
            revision=1,
            updated_at=now,
            title="Direction",
            context="Choose the opening.",
            response_locale="en-US",
            content=GuidedQuestionnaireV1(
                questions=(
                    GuidedQuestionV1(
                        question_id="opening",
                        prompt="How should the ad open?",
                        options=tuple(
                            GuidedChoiceOptionV1(option_id=title, title=title, summary=title)
                            for title in ("Steam", "Chopsticks")
                        ),
                    ),
                )
            ),
            allowed_actions=("answer",),
            submit_path="/submit",
        ),
        GuidanceAwaitingV2(
            **identity,
            awaiting_id="wait",
            kind="clarification",
            requires_user_action=True,
            resume_policy="submit_interaction",
            stage=session.journey.stage,
            stage_revision=session.journey.stage_revision,
        ),
    )


def _upload(client, workflow_id, settings):
    image = subprocess.check_output(
        [
            settings.ffmpeg_path,
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=32x18",
            "-frames:v",
            "1",
            "-c:v",
            "png",
            "-f",
            "image2pipe",
            "-",
        ],
        timeout=15,
    )
    upload = client.post(
        f"/api/v2/workflows/{workflow_id}/assets/upload",
        files={"file": ("product.png", image, "image/png")},
        data={"metadata": json.dumps({"media_type": "image", "title": "Noodles"})},
        headers={"Idempotency-Key": "brief-upload"},
    )
    assert upload.status_code == 201, upload.text
    return image, upload.json()["asset"]


@pytest.mark.media
def test_guided_handoff_keeps_answered_facts_upload_and_open_question(project):
    client, runtime, workflow_id, settings = project
    _guided_project(runtime, workflow_id)
    image, asset = _upload(client, workflow_id, settings)
    now = datetime.now(timezone.utc)
    node = CanvasNodeV2(
        node_id=f"{workflow_id}_product",
        workflow_id=workflow_id,
        node_type="image",
        creative_role="product",
        title="Noodles",
        status="ready",
        execution_mode="source_only",
        output_asset_id=asset["asset_id"],
        metadata={"source_version_id": asset["version_id"]},
        position={"x": 0, "y": 0},
        revision=1,
        created_at=now,
        updated_at=now,
    )
    runtime.workflows.add_node(
        node, expected_revision=runtime.workflows.get_workflow(workflow_id).revision
    )
    events = (
        select(func.count())
        .select_from(WorkflowEventRow)
        .where(WorkflowEventRow.workflow_id == workflow_id)
    )
    with runtime.database.engine.connect() as connection:
        before = connection.scalar(events)
    prior = runtime.conversation_repository.get_guidance_session(workflow_id)
    brief = _brief(client, workflow_id)
    assert brief["language"] == "en"
    assert brief["target_seconds"] == 30 and brief["aspect_ratio"] == "16:9"
    facts = {item["key"]: (item["value"], item["decided_by"]) for item in brief["facts"]}
    assert facts["duration_seconds"] == ("30 s", "user")
    assert facts["goal"] == ("An ad for our new noodles", "user")
    assert facts["req_focus"] == ("Keep the background soft", "user")
    assert facts["world_setting"] == ("Steam turns into golden light", "accepted_proposal")
    assert facts["product"] == ("Red glaze on the ceramic bowl", "accepted_proposal")
    assert facts["product_count"] == ("1", "user")
    assert facts["prop_presence"] == ("exclude", "user")
    assert brief["open_question"] == {
        "interaction_id": "question",
        "question": "How should the ad open?",
        "options": ["Steam", "Chopsticks"],
    }
    (material,) = brief["materials"]
    (product,) = brief["nodes"]
    assert material["node_id"] == product["node_id"] == node.node_id
    assert material["creative_role"] == product["creative_role"] == "product"
    assert material["version_id"] == product["version_id"]
    assert product["has_result"] and product["origin"] == "user_upload"
    assert material["origin"] == "user_upload"
    assert material["asset_id"] == asset["asset_id"]
    assert material["version_id"] == asset["version_id"]
    assert material["version_no"] == 1
    assert material["content_url"].endswith(f"/content?v={asset['version_id']}")
    assert client.get(material["content_url"]).content == image
    assert _brief(client, workflow_id) == brief
    assert runtime.conversation_repository.get_guidance_session(workflow_id) == prior
    with runtime.database.engine.connect() as connection:
        assert connection.scalar(events) == before


@pytest.mark.media
def test_brief_reflects_existing_plan_pinned_reference_and_node_choices(project):
    client, runtime, workflow_id, settings = project
    image, asset = _upload(client, workflow_id, settings)
    reference = {"asset_id": asset["asset_id"], "version_id": asset["version_id"]}
    ids = apply_plan(
        client,
        workflow_id,
        [
            {"item_key": "note", "purpose": "note", "title": "Style", "text": "Warm light"},
            {
                "item_key": "frame",
                "purpose": "keyframe",
                "title": "Frame",
                "prompt": "Steam" * 500,
                "shot": {"number": 1, "seconds": 4},
                "inputs": [{"item_key": "note"}, reference],
            },
        ],
        target_seconds=4,
        aspect_ratio="9:16",
    )
    AgentCanvasExecutorRepository(runtime.database, runtime.event_repository).set_node_choice(
        workflow_id,
        ids["frame"],
        "provider",
        confirm_provider_billing=True,
        now=datetime.now(timezone.utc),
    )
    repository = V2AssetLibraryRepository(runtime.database)
    original = repository.find_version(**reference)
    for number in (2, 3):
        repository.create_asset_version(
            AssetRecordCreate(
                asset_id=original.asset_id,
                media_type="image",
                source_type="generated",
                display_name="New version",
            ),
            AssetVersionCreate(
                asset_id=original.asset_id,
                version_id=f"{original.asset_id}_{number}",
                storage_key=original.storage_key,
                sha256=original.sha256,
                size_bytes=original.size_bytes,
                mime_type=original.mime_type,
                source_workflow_id=workflow_id,
                provider="codex",
            ),
        )
    brief = _brief(client, workflow_id)
    materials = {item["version_no"]: item for item in brief["materials"]}
    assert set(materials) == {1, 3}
    assert materials[3]["origin"] == "codex"
    assert materials[1]["version_id"] == reference["version_id"]
    assert client.get(materials[1]["content_url"]).content == image
    assert brief["target_seconds"] == 4 and brief["aspect_ratio"] == "9:16"
    assert brief["plan"] == {"exists": True, "item_count": 2, "shot_count": 1, "planned_seconds": 4}
    nodes = {node["item_key"]: node for node in brief["nodes"]}
    assert nodes["note"]["executor"] == "codex"
    assert nodes["note"]["has_result"] and nodes["note"]["version_id"]
    assert nodes["note"]["excerpt"] == "Warm light"
    assert nodes["frame"]["input_node_ids"] == [ids["note"]]
    assert nodes["frame"]["input_asset_ids"] == [asset["asset_id"]]
    assert nodes["frame"]["executor"] == "provider"
    assert not nodes["frame"]["has_result"]
    assert nodes["frame"]["shot_number"] == 1 and nodes["frame"]["shot_seconds"] == 4
    assert nodes["frame"]["excerpt"] == "Steam" * 240
