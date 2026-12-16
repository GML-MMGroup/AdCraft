from __future__ import annotations

import json
from pathlib import Path

import pytest
from sqlalchemy import select

from app.persistence.agent_canvas_continuation_repository import (
    AgentCanvasContinuationOutboxRepository,
)
from app.persistence.agent_canvas_conversation_repository import (
    AgentCanvasConversationRepository,
)
from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.database import create_v2_database
from app.persistence.event_repository import EventRepository
from app.persistence.models import (
    AgentCanvasContinuationOutboxRow,
    AgentCanvasOperationEnvelopeRow,
)
from app.persistence.project_repository import ProjectRepository
from app.persistence.schema import upgrade_v2_schema
from app.schemas.agent_canvas import (
    CanvasNodeCreateRequestV2,
    CanvasPositionV2,
)
from app.schemas.agent_canvas_capabilities import (
    NextActionCommandV1,
)
from app.schemas.agent_canvas_creative_session import (
    CreativeElementDecisionV2,
    CreativeGoalV2,
    GuidanceTopicStateV2,
)
from app.schemas.agent_canvas_production_journey import (
    JourneyEvidenceV2,
)
from app.schemas.workflow_v2_projects import ProjectCreate
from app.services.agent_canvas_capability_dispatch import CapabilityDispatchService
from app.services.agent_canvas_continuation_worker import AgentCanvasContinuationWorker
from app.services.agent_canvas_next_action import (
    DurableNextActionExecutionService,
)
from app.services.agent_canvas_next_action_dispatch import NextActionDispatchService
from app.services.agent_canvas_nodes import AgentCanvasNodeService
from app.services.agent_canvas_production_journey_orchestration import (
    GuidedProductionJourneyService,
)


@pytest.fixture
def agent_canvas_repository(tmp_path: Path):
    data_dir = tmp_path / "agent-canvas-data"
    (data_dir / "v2").mkdir(parents=True)
    database = create_v2_database(data_dir)
    upgrade_v2_schema(database)
    repository = AgentCanvasWorkflowRepository(
        database,
        ProjectRepository(database),
        EventRepository(database),
    )
    repository.create_empty(
        project=ProjectCreate(
            project_id="project_context",
            name="Context project",
            created_at="2026-07-28T00:00:00+00:00",
            updated_at="2026-07-28T00:00:00+00:00",
        ),
        workflow_id="adwf_v2_context",
        idempotency_key="context-project",
        request_fingerprint="context-project",
    )
    try:
        yield repository
    finally:
        database.dispose()


class ProductNextActionGateway:
    def __init__(self) -> None:
        self.calls = 0

    def choose_next_action(self, context, *, turn_id):
        self.calls += 1
        assert "product_design" in context.policy.allowed_capabilities
        return NextActionCommandV1(
            action="invoke_capability",
            capability_id="product_design",
            objective=context.objective,
        )


@pytest.mark.integration
def test_durable_next_action_opens_product_source_before_product_designer(
    agent_canvas_repository: AgentCanvasWorkflowRepository,
) -> None:
    events = EventRepository(agent_canvas_repository.database)
    conversations = AgentCanvasConversationRepository(
        agent_canvas_repository.database,
        events,
    )
    session = conversations.create_guidance_session(
        "adwf_v2_context",
        goal=CreativeGoalV2(
            requested_output="video",
            delivery_scope="draft",
            summary="Create a premium product video.",
        ),
        element_decisions=(
            CreativeElementDecisionV2(
                element_kind="world_setting",
                presence="include",
                authority="user",
                source="explicit_user",
            ),
            CreativeElementDecisionV2(
                element_kind="product",
                presence="include",
                authority="user",
                source="explicit_user",
            ),
        ),
        active_style_skill_run_id=None,
    )
    journey = GuidedProductionJourneyService(conversations)
    session = journey.apply_evidence(
        "adwf_v2_context",
        evidence=JourneyEvidenceV2(
            evidence_id="goal-ready",
            evidence_kind="creative_goal_validated",
            source_id="turn-goal",
        ),
        expected_session_revision=session.revision,
        idempotency_key="goal-ready",
    )
    session = journey.apply_evidence(
        "adwf_v2_context",
        evidence=JourneyEvidenceV2(
            evidence_id="world-ready",
            evidence_kind="world_view_selected",
            source_id="materialization-world",
        ),
        expected_session_revision=session.revision,
        idempotency_key="world-ready",
    )
    world_setting = AgentCanvasNodeService(agent_canvas_repository).create(
        "adwf_v2_context",
        CanvasNodeCreateRequestV2(
            node_type="text",
            creative_role="world_setting",
            title="World Setting",
            summary_prompt="A premium studio world.",
            structured_content={"content": "A premium studio world."},
            position=CanvasPositionV2(x=0, y=0),
        ),
        expected_revision=1,
    )
    conversations.upsert_creative_memory(
        conversations.get_creative_memory("adwf_v2_context").model_copy(
            update={"approved_node_ids": {"world_setting": (world_setting.node_id,)}}
        )
    )
    session = conversations.create_guidance_topic(
        session.session_id,
        GuidanceTopicStateV2(
            topic_id="topic_world_setting",
            topic_kind="world_setting",
            title="World Setting",
            status="selected",
            capability_id="world_setting",
            related_node_ids=(),
            revision=1,
        ),
        expected_session_revision=session.revision,
    )
    accepted = conversations.create_user_turn(
        "adwf_v2_context",
        text="Continue after selection.",
        mentioned_node_ids=(),
        mentioned_image_asset_ids=(),
        video_skill_run_id=None,
        idempotency_key="next-action-source",
    )
    source = conversations.get_turn(accepted.turn_id)
    dispatch = NextActionDispatchService(
        agent_canvas_repository.database,
        events,
    )
    envelope = dispatch.dispatch(
        source,
        session_id=session.session_id,
        expected_session_revision=session.revision,
        objective=session.goal.summary,
    )
    replayed_envelope = dispatch.dispatch(
        source,
        session_id=session.session_id,
        expected_session_revision=session.revision,
        objective=session.goal.summary,
    )
    outbox = AgentCanvasContinuationOutboxRepository(
        agent_canvas_repository.database,
        events,
    )
    gateway = ProductNextActionGateway()
    durable = DurableNextActionExecutionService(
        workflows=agent_canvas_repository,
        conversations=conversations,
        outbox=outbox,
        capability_dispatch=CapabilityDispatchService(
            database=agent_canvas_repository.database,
            events=events,
        ),
        gateway=gateway,
    )
    worker = AgentCanvasContinuationWorker(
        outbox,
        next_action=durable.execute,
        capability_command=lambda _envelope_id, _guard: None,
        worker_id="next-action-test-worker",
    )

    cycle = worker.run_once()

    assert cycle.completed == 1
    assert replayed_envelope == envelope
    assert gateway.calls == 0
    assert conversations.get_turn(envelope.next_action_turn_id).status == "completed"
    with agent_canvas_repository.database.engine.connect() as connection:
        envelopes = tuple(
            json.loads(payload)
            for payload in connection.execute(
                select(AgentCanvasOperationEnvelopeRow.envelope_json).order_by(
                    AgentCanvasOperationEnvelopeRow.created_at.asc()
                )
            ).scalars()
        )
        deliveries = tuple(
            connection.execute(
                select(
                    AgentCanvasContinuationOutboxRow.operation,
                    AgentCanvasContinuationOutboxRow.status,
                ).order_by(AgentCanvasContinuationOutboxRow.created_at.asc())
            )
        )
    assert len(envelopes) == 1
    updated_session = conversations.get_guidance_session("adwf_v2_context")
    assert updated_session.journey.active_action is not None
    assert updated_session.journey.active_action.action_kind == "wait_for_user:product_source"
    assert updated_session.journey.active_action.stage == "product"
    assert updated_session.awaiting is not None
    assert updated_session.awaiting.kind == "product_source"
    assert any(
        entry.content
        == "Choose a main product image to continue: upload one or generate one with the Agent."
        for entry in conversations.list_timeline("adwf_v2_context", after_seq=0, limit=200).items
    )
    assert deliveries == (("next_action", "completed"),)
