"""Publish command plans or a manual run checkpoint after a real chat turn."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

import gateway
from app.persistence.agent_canvas_guided_interaction_repository import AgentCanvasGuidedInteractionRepository
from app.schemas.agent_canvas_creative_session import CreativeGoalV2
from app.schemas.agent_canvas_guided_interactions import GuidanceAwaitingV2
from app.schemas.agent_runtime import AgentCommandPlanCreateV2


def wait_for_drafts(runtime, workflow):
    conversation = runtime.conversation_repository
    session = conversation.create_guidance_session(
        workflow.workflow_id, goal=CreativeGoalV2(
            requested_output="video", delivery_scope="generated_media", summary="Storyboard and clip",
        ),
        element_decisions=(), active_style_skill_run_id=conversation.get_active_style_skill_run(workflow.workflow_id).skill_run_id,
    )
    AgentCanvasGuidedInteractionRepository(runtime.database, runtime.event_repository).enter_awaiting(
        GuidanceAwaitingV2(
            awaiting_id="wait_grid", workflow_id=workflow.workflow_id, session_id=session.session_id,
            kind="manual_node_run", node_ids=[n.node_id for n in workflow.nodes], requires_user_action=True,
            resume_policy="node_terminal", stage=session.journey.stage, stage_revision=session.journey.stage_revision,
            checkpoint_id="storyboard", created_at=datetime.now(timezone.utc),
        ),
        expected_session_revision=session.revision,
    )


def seed(runtime, request, response):
    if request["method"] != "POST" or not request["url"].endswith("/chat/messages"):
        return
    turn = runtime.conversation_repository.get_turn(response.json()["turn_id"])
    message = turn.request["text"]
    if message == "New question":
        return
    workflow = runtime.workflows.get_workflow(turn.workflow_id)
    if message == "Run these drafts":
        return wait_for_drafts(runtime, workflow)
    operations = []
    targets = [dict(kind="node_id", node_id=n.node_id) for n in workflow.nodes]
    if not targets:
        targets.append(dict(kind="operation_result", operation_id="draft_A"))
        edited = message in {"Make a teacup picture", "Make two more variants of this picture"}
        operations.append(dict(
            operation_type="create_draft_node", operation_id="draft_A",
            node_type="image", creative_role="general_image", title="Teacup",
            generation_prompt="A white cup" if edited else None,
            placement_hint={"intent": "append_flow"},
        ))
        if edited:
            operations.append(dict(operation_type="patch_editable_node", operation_id="edit", node=targets[0],
                                   generation_prompt="A red pickup truck in a parking lot"))
    if message == "Make two more variants of this picture":
        targets = [targets[0]] * 2
    elif message != "Run both":
        targets = targets[:1]
    for index, target in enumerate(targets):
        operations.append(dict(operation_type="request_node_run", operation_id=f"run_{index}", node=target))
    plan = AgentCommandPlanCreateV2(
        workflow_id=turn.workflow_id, conversation_id=turn.conversation_id,
        source_turn_id=turn.turn_id, context_snapshot_id="snapshot",
        base_workflow_revision=workflow.revision, operations=operations,
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=-1 if message == "Expired plan" else 15),
        risk="external_effect", confirmation_required=True,
        target_summary=", ".join(f"{op['operation_type']}:{op['operation_id']}" for op in operations),
    )
    runtime.commands.submit(plan=plan, idempotency_key=turn.turn_id)


if __name__ == "__main__":
    gateway.GuidedGateway = gateway.DeterministicVideoAgentGateway
    with gateway.TemporaryDirectory() as temp, gateway.redirect_stdout(sys.stderr):
        gateway.serve(Path(temp), sys.__stdout__, seed)
