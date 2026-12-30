"""Refresh an unclaimed task using the current node and all of its enabled bindings."""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import Connection

from app.persistence.agent_canvas_codex_assignment import ClaimDocuments, freeze_assignment
from app.persistence.agent_canvas_codex_inputs import assignment_project, matching_text_version
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeV2
from app.schemas.agent_canvas_codex import CodexTaskBriefV1, CodexTaskV1
from app.schemas.agent_canvas_runtime import (
    EffectiveMediaParameterSnapshotV2,
    NodeRunBindingSnapshotV2,
    NodeRunIntentSnapshotV2,
)
from app.schemas.agent_canvas_video_parameters import VideoParameterCompilationSnapshotV2
from app.services.agent_canvas_bindings import AgentCanvasBindingService
from app.services.agent_canvas_codex_task_brief import (
    build_brief,
    codex_capability,
    codex_resolution,
)
from app.services.agent_canvas_codex_dispatch import codex_dependencies
from app.services.agent_canvas_execution_parameters import AgentCanvasExecutionParameterResolver
from app.services.agent_canvas_node_execution import NodeExecutionContext
from app.services.agent_canvas_parameter_policy import provider_node_parameters
from app.services.agent_canvas_resolved_inputs import AgentCanvasResolvedInputCompiler
from app.services.agent_canvas_run_snapshots import AgentCanvasRunIntentSnapshotService
from app.services.agent_canvas_video_parameter_compiler import build_direct_video_parameter_snapshot
from app.services.agent_canvas_world_setting_context import WorldSettingContextResolverV2

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


def _parameters(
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
    connection: Connection, task: CodexTaskV1, bindings: tuple[NodeRunBindingSnapshotV2, ...]
) -> bool:
    assert task.brief is not None
    project = assignment_project(connection, task.workflow_id, task.node_id)
    if project.shot != task.brief.shot or project.language != task.brief.language:
        return False
    # Republishing the same text advances its version without changing the node revision.
    documents = {b.source_id: b.source_structured_content for b in bindings}
    for item in task.brief.inputs:
        if item.media_type == "text" and item.source_node_id:
            version = matching_text_version(
                connection, item.source_node_id, documents[item.source_node_id]
            )
            if item.version_id != (version["text_version_id"] if version else None):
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
    if not (node.generation_prompt or "").strip():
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
        and _current_versions(connection, task, intent.binding_snapshots)
    ):
        return task.brief

    snapshot = runtime.runtime_repository.snapshot_for_intent(
        intent,
        workflow_id=task.workflow_id,
        execution_id=task.execution_id,
        member_id=member.member_id,
        created_at=now,
    )
    documents = ClaimDocuments(runtime.database, connection, now)
    bindings = AgentCanvasBindingService(
        runtime.workflows,
        documents,
        asset_resolver=runtime.assets.resolve_asset,
        asset_version_resolver=runtime.assets.resolve_asset_version,
    )
    compiler = AgentCanvasResolvedInputCompiler(
        bindings, world_settings=WorldSettingContextResolverV2(runtime.workflows)
    )
    manifest = compiler.compile(
        workflow_id=task.workflow_id,
        target_node_id=task.node_id,
        execution_id=task.execution_id,
        node_run_id=f"codex_{member.member_id}_{snapshot.snapshot_id}",
        run_intent_snapshot_id=snapshot.snapshot_id,
    )
    node = CanvasNodeV2.model_validate(intent.frozen_node)
    if documents.snapshot_id:
        node = node.model_copy(update={"prompt_context_snapshot_id": documents.snapshot_id})
    inputs = compiler.materialize_inputs(manifest)
    world = manifest.world_setting_inputs[0].context if manifest.world_setting_inputs else None
    parameters, video = _parameters(node, snapshot, intent.parameter_normalizations)
    compiled = bundle = None
    metadata = {
        **member.prompt_metadata,
        "frozen_node": node.model_dump(mode="json"),
        "resolved_input_manifest": manifest.model_dump(mode="json"),
        "model_resolution": codex_resolution(node).model_dump(mode="json"),
    }
    if parameters:
        metadata["effective_parameters"] = parameters.model_dump(mode="json")
        if video:
            metadata["parameter_compilation_snapshot_id"] = video.snapshot_id
        prepare = runtime.scheduler.media_context_preparer
        if prepare:
            compiled, bundle = prepare(
                node, world, inputs, manifest.omitted_optional_inputs, codex=True
            )
        if compiled:
            metadata["compiled_provider_prompt"] = compiled.model_dump(mode="json")
            metadata.update(
                compiled.model_dump(
                    include={
                        "prompt_registry_ref",
                        "prompt_registry_digest",
                        "render_context_digest",
                        "prompt_digest",
                        "reference_bundle_digest",
                    }
                )
            )
    brief = build_brief(
        connection,
        NodeExecutionContext(
            execution_id=task.execution_id,
            node=node,
            inputs=inputs,
            input_manifest=manifest,
            compiled_prompt=compiled,
            reference_bundle=bundle,
            world_setting=world,
            effective_parameters=parameters,
        ),
    )
    freeze_assignment(
        connection,
        snapshot=snapshot,
        manifest=manifest,
        parameters=parameters,
        video=video,
        metadata=metadata,
    )
    return brief
