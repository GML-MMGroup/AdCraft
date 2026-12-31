"""Refresh an unclaimed task using the current node and all of its enabled bindings."""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import Connection

from app.persistence.agent_canvas_codex_inputs import assignment_project
from app.persistence.agent_canvas_codex_text import assignment_text_versions, current_text_version
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import AgentCanvasWorkflowV2, CanvasNodeV2
from app.schemas.agent_canvas_codex import CodexTaskBriefV1, CodexTaskV1
from app.schemas.agent_canvas_runtime import (
    EffectiveMediaParameterSnapshotV2,
    NodeRunIntentSnapshotV2,
)
from app.schemas.agent_canvas_video_parameters import VideoParameterCompilationSnapshotV2
from app.services.agent_canvas_codex_task_brief import codex_capability
from app.services.agent_canvas_codex_dispatch import codex_dependencies, codex_prompt
from app.services.agent_canvas_execution_parameters import AgentCanvasExecutionParameterResolver
from app.services.agent_canvas_parameter_policy import provider_node_parameters
from app.services.agent_canvas_run_snapshots import AgentCanvasRunIntentSnapshotService
from app.services.agent_canvas_video_parameter_compiler import build_direct_video_parameter_snapshot

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


def codex_parameters(
    node: CanvasNodeV2,
    snapshot: NodeRunIntentSnapshotV2,
    normalizations: tuple[str, ...],
) -> tuple[EffectiveMediaParameterSnapshotV2 | None, VideoParameterCompilationSnapshotV2 | None]:
    if node.node_type in {"text", "script"}:
        return None, None
    capability = codex_capability(node, bindings=snapshot.binding_snapshots)
    video = None
    if node.node_type == "video":
        compiled = AgentCanvasExecutionParameterResolver().resolve_direct_video(
            node,
            binding_snapshots=snapshot.binding_snapshots,
            capability=capability,
            model_defaults=capability.default_parameters,
        )
        video = build_direct_video_parameter_snapshot(
            node=node,
            selected_model_ref=capability.model_id,
            capability=capability,
            execution_id=snapshot.execution_id,
            member_id=snapshot.member_id,
            model_defaults=capability.default_parameters,
            compiled=compiled,
            now=snapshot.created_at,
            run_intent_snapshot_id=snapshot.snapshot_id,
        )
    saved = provider_node_parameters(node.parameters)
    return EffectiveMediaParameterSnapshotV2(
        requested=video.requested_parameters if video else saved,
        effective=video.effective_parameters if video else saved,
        normalizations=video.normalizations if video else normalizations,
        parameter_compilation_snapshot_id=video.snapshot_id if video else None,
        parameter_source=video.parameter_source if video else "mixed",
        provider=capability.provider,
        model_id=capability.model_id,
        capability_revision=capability.capability_revision,
        execution_mode="manual_prompt_direct",
        semantic_extraction="not_required",
    ), video


def _current_versions(
    connection: Connection, task: CodexTaskV1, workflow: AgentCanvasWorkflowV2
) -> bool:
    assert task.brief is not None
    project = assignment_project(connection, task.workflow_id, task.node_id)
    if project.shot != task.brief.shot or project.language != task.brief.language:
        return False
    # Republishing the same text advances its version without changing the node revision.
    expected = assignment_text_versions(task.brief)
    if task.kind == "text":
        expected.setdefault(task.node_id, None)
    for node in workflow.nodes:
        if node.node_id in expected:
            version = current_text_version(connection, node.node_id, node.structured_content)
            if expected[node.node_id] != (version["text_version_id"] if version else None):
                return False
    return True


def refresh_brief(
    connection: Connection, task: CodexTaskV1, runtime: AgentCanvasRuntime, now: datetime
) -> CodexTaskBriefV1:
    """The claim writer serializes this read and the replacement of all stale snapshots."""

    workflow = runtime.workflows.get_workflow(task.workflow_id, connection=connection)
    node = next((item for item in workflow.nodes if item.node_id == task.node_id), None)
    member = next(
        (
            item
            for item in runtime.runtime_repository.list_members(task.execution_id)
            if item.node_id == task.node_id
        ),
        None,
    )
    if (
        node is None
        or member is None
        or member.state != "running"
        or member.provider_task_id != task.task_id
    ):
        raise V2PersistenceError(
            "codex_task_closed", "This task is no longer active.", details={"status": task.status}
        )
    if not codex_prompt(node):
        raise V2PersistenceError("node_prompt_empty", "A generation prompt is required.")
    waiting, _ = codex_dependencies(workflow, {}, {node.node_id})
    if waiting:
        raise V2PersistenceError(
            "binding_source_not_ready",
            "An enabled input has no result.",
            details={"source_node_ids": list(waiting[node.node_id])},
        )

    (intent,) = AgentCanvasRunIntentSnapshotService(
        runtime.workflows, runtime.runtime_repository, bindings=runtime.bindings
    ).prepare_member_intents(workflow, (node,))
    prior = member.run_intent_snapshot
    if (
        prior is not None
        and task.brief is not None
        and prior.node_revision == node.revision
        and prior.generation_prompt == node.generation_prompt
        and prior.binding_snapshots == intent.binding_snapshots
        and prior.requested_parameters == intent.frozen_node["parameters"]
        and _current_versions(connection, task, workflow)
    ):
        return task.brief

    return runtime.scheduler.prepare_codex_brief(connection, workflow, member, intent, now)
