"""Read a project handoff without advancing the director or initializing settings."""

from __future__ import annotations

import json
from collections import defaultdict
from typing import TYPE_CHECKING
from urllib.parse import quote

from sqlalchemy import func, or_, select, tuple_
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError

from app.persistence.agent_canvas_codex_plan import active_plan_items, plan_settings, plan_summary
from app.persistence.agent_canvas_codex_text import latest_text_versions
from app.persistence.agent_canvas_node_media import editing_imports
from app.persistence.agent_canvas_conversation_repository import guidance_session_from_row
from app.persistence.agent_canvas_requirement_repository import AgentCanvasRequirementRepository
from app.persistence.agent_canvas_result_origin import media_origin
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasExecutionSettingsRow as Settings,
    AgentCanvasGuidanceSessionRow as Guidance,
    AgentCanvasNodeExecutorRow as Choice,
    AssetRow,
    AssetVersionRow as Version,
    ProjectRow,
)
from app.schemas.agent_canvas import AgentCanvasWorkflowV2, node_text
from app.schemas.agent_canvas_codex import (
    BriefFactV1,
    BriefMaterialV1,
    BriefNodeV1,
    BriefQuestionV1,
    CodexProjectBriefV1,
)
from app.schemas.agent_canvas_execution_settings import GenerationExecutorV1
from app.schemas.agent_canvas_guided_interactions import GuidedInteractionV1
from app.schemas.agent_canvas_requirements import RequirementLedgerV1
from app.services.agent_canvas_node_versions import current_text

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


_LABELS_ZH = {
    "goal": "目标",
    "description": "项目描述",
    "duration_seconds": "时长",
    "aspect_ratio": "画幅",
    "output_resolution": "分辨率",
    "frame_rate": "帧率",
    "spoken_language": "口播语言",
    "audio_mode": "音频模式",
    "product_count": "产品数量",
    "prop_count": "道具数量",
    "character_count": "角色数量",
    "scene_count": "场景数量",
    "storyboard_sequence_count": "分镜组数量",
    "video_segment_count": "视频片段数量",
    "video_representation_mode": "视频表现形式",
    "world_setting": "创意方向",
    "product": "产品",
    "prop": "道具",
    "character": "角色",
    "scene": "场景",
    "script": "脚本",
    "storyboard": "分镜",
    "video": "视频",
    "audio": "音频",
    "requirement": "要求",
}


def _facts(
    ledger: RequirementLedgerV1,
    workflow: AgentCanvasWorkflowV2,
    goal: str | None,
    description: str,
    zh: bool,
) -> tuple[BriefFactV1, ...]:
    facts: list[BriefFactV1] = []
    roles = {node.node_id: node.creative_role for node in workflow.nodes}

    def add(key: str, value: str, source: str, *, label: str | None = None) -> None:
        label = label or key
        facts.append(
            BriefFactV1(
                key=key,
                label=_LABELS_ZH.get(label, "要求") if zh else label.replace("_", " ").capitalize(),
                value=value[:8000],
                decided_by=source if source in ("project", "accepted_proposal") else "user",
            )
        )

    if goal:
        add("goal", goal, "user")
    if description.strip() and description != goal:
        add("description", description, "project")
    for control in ledger.hard_controls:
        value = str(control.value)
        if control.control == "duration_seconds":
            value = f"{control.value:g} " + ("秒" if zh else "s")
        add(control.control, value, control.source_kind)
    for directive in sorted(ledger.active_directives, key=lambda item: item.created_revision_no):
        label = "requirement"
        if directive.source_kind == "accepted_proposal":
            target = directive.source_node_id or next(iter(directive.target_node_ids), "")
            capability = next(iter(directive.capability_ids), "")
            label = roles.get(target) or capability.removesuffix("_design") or label
        elif directive.scope_kind == "global" and directive.source_kind == "user_message":
            if directive.normalized_meaning == goal:
                continue
            if goal is None:
                label = "goal"
                goal = directive.normalized_meaning
        key = label if label != "requirement" else directive.directive_id
        if any(fact.key == key for fact in facts):
            key = directive.directive_id
        add(key, directive.normalized_meaning, directive.source_kind, label=label)
    for element in ledger.element_presence:
        if element.presence != "unspecified":
            add(
                f"{element.element_kind}_presence",
                element.presence,
                element.source_kind,
                label=element.element_kind,
            )
    for character in ledger.character_occurrences:
        if character.specification_state == "specified":
            add(
                character.occurrence_id,
                f"{character.presence} · {character.role} — {character.identity_summary}",
                "project",
                label="character",
            )
    return tuple(facts)


def _question(interaction: GuidedInteractionV1 | None) -> BriefQuestionV1 | None:
    if interaction is None or interaction.status != "open":
        return None
    content = interaction.content
    question = interaction.title
    options: tuple[str, ...] = ()
    if content.content_kind == "questionnaire":
        question = "\n".join(item.prompt for item in content.questions)
        options = tuple(
            option.title if len(content.questions) == 1 else f"{item.prompt} — {option.title}"
            for item in content.questions
            for option in item.options
        )
    elif content.content_kind == "concept_choice":
        options = tuple(option.title for option in content.options)
    elif content.content_kind == "product_source":
        question = content.prompt
    elif content.content_kind == "reference_source":
        question = content.question
        options = (content.use_reference_label, content.skip_reference_label)
    elif content.content_kind == "media_review":
        question = content.summary
    elif content.content_kind == "brand_form":
        question = "\n".join(item.prompt for item in content.rows)[:4000]
        options = tuple(
            option.label if len(content.rows) == 1 else f"{item.prompt} — {option.label}"
            for item in content.rows
            for option in item.options
        )
    return BriefQuestionV1(
        interaction_id=interaction.interaction_id, question=question, options=options
    )


def _materials(
    connection: Connection, workflow: AgentCanvasWorkflowV2
) -> tuple[tuple[BriefMaterialV1, ...], dict[str, BriefMaterialV1]]:
    # A frozen image reference can point to an earlier version of a node's current asset.
    outputs = set()
    imports = editing_imports(connection, workflow.workflow_id)
    pinned_nodes = defaultdict(list)
    linked: set[str] = set()
    pins: set[tuple[str, str]] = set()
    for node in workflow.nodes:
        if not node.output_asset_id:
            continue
        outputs.add(node.output_asset_id)
        if node.output_asset_version_id:
            pins.add((node.output_asset_id, node.output_asset_version_id))
            pinned_nodes[node.output_asset_version_id].append(node)
    for binding in workflow.bindings:
        source = binding.source
        if binding.enabled and source.kind == "image_asset":
            if source.source_asset_version_id:
                pins.add((source.source_asset_id, source.source_asset_version_id))
            else:
                linked.add(source.source_asset_id)
    latest_ready = (
        select(Version.asset_id, func.max(Version.version_no))
        .where(
            Version.status == "ready",
            or_(
                (Version.source_workflow_id == workflow.workflow_id)
                & Version.asset_id.not_in(outputs),
                Version.asset_id.in_(linked),
            ),
        )
        .group_by(Version.asset_id)
    )
    rows = connection.execute(
        select(
            Version,
            AssetRow.media_type,
            AssetRow.source_type,
            AssetRow.display_name,
        )
        .join(AssetRow, Version.asset_id == AssetRow.asset_id)
        .where(
            Version.status == "ready",
            AssetRow.status == "active",
            AssetRow.media_type != "text",
            or_(
                tuple_(Version.asset_id, Version.version_no).in_(latest_ready),
                tuple_(Version.asset_id, Version.version_id).in_(pins),
            ),
        )
        .order_by(Version.asset_id, Version.version_no.desc())
    ).mappings()
    current = {}
    materials = []
    for row in rows:
        asset_id, version_id = row["asset_id"], row["version_id"]
        metadata = json.loads(row["metadata_json"])
        foreign = row["source_workflow_id"] not in (None, workflow.workflow_id)
        facts = metadata.get("published_media_facts") or metadata.get("measured_media_facts") or {}
        material = BriefMaterialV1(
            asset_id=asset_id,
            version_id=version_id,
            version_no=row["version_no"],
            title=row["display_name"][:400],
            media_type=row["media_type"],
            origin="library"
            if foreign
            else media_origin(row["provider"], metadata, row["source_type"]),
            creative_role=metadata.get("source_semantic_role") if not foreign else None,
            width=row["width"] or facts.get("width"),
            height=row["height"] or facts.get("height"),
            duration_seconds=row["duration_seconds"] or facts.get("duration_seconds"),
            content_url=f"/api/v2/assets/{quote(asset_id, safe='')}/content?v={quote(version_id, safe='')}",
        )
        owners = pinned_nodes.get(version_id, ())
        if not owners:
            materials.append(material)
        for node in owners:
            linked_material = material.model_copy(
                update={
                    "title": node.title[:400],
                    "node_id": node.node_id,
                    "creative_role": node.creative_role,
                    "origin": "editing_export"
                    if (node.node_id, version_id) in imports
                    else material.origin,
                }
            )
            materials.append(linked_material)
            current[node.node_id] = linked_material
    return tuple(materials), current


def _nodes(
    connection: Connection,
    workflow: AgentCanvasWorkflowV2,
    executor: GenerationExecutorV1,
    outputs: dict[str, BriefMaterialV1],
) -> tuple[BriefNodeV1, ...]:
    items = {row.node_id: row for row in active_plan_items(connection, workflow.workflow_id)}
    choices = dict(
        connection.execute(
            select(Choice.node_id, Choice.executor).where(
                Choice.workflow_id == workflow.workflow_id
            )
        ).all()
    )
    history = latest_text_versions(
        connection,
        [node.node_id for node in workflow.nodes if node.node_type in ("script", "text")],
    )
    inputs: dict[str, list[str]] = defaultdict(list)
    assets: dict[str, list[str]] = defaultdict(list)
    for binding in workflow.bindings:
        if binding.enabled and binding.source.kind == "node_output":
            inputs[binding.target_node_id].append(binding.source.source_node_id)
        elif binding.enabled:
            assets[binding.target_node_id].append(binding.source.source_asset_id)
    nodes = []
    for node in workflow.nodes:
        plan = items.get(node.node_id)
        material = outputs.get(node.node_id)
        version_id = material.version_id if material else None
        origin = material.origin if material else None
        excerpt = node.summary_prompt or node.generation_prompt
        if node.node_type in ("script", "text"):
            result = current_text(node.node_id, node.structured_content, history.get(node.node_id))
            if result:
                version_id, origin = result
                excerpt = node_text(node.structured_content) or excerpt or ""
        nodes.append(
            BriefNodeV1(
                node_id=node.node_id,
                item_key=plan.item_key if plan else None,
                node_type=node.node_type,
                creative_role=node.creative_role,
                title=node.title[:400],
                status=node.status,
                executor=choices.get(node.node_id, executor),
                shot_number=plan.shot_number if plan else None,
                shot_seconds=plan.shot_seconds if plan else None,
                has_result=version_id is not None,
                asset_id=node.output_asset_id,
                version_id=version_id,
                origin=origin,
                input_node_ids=tuple(inputs[node.node_id]),
                input_asset_ids=tuple(assets[node.node_id]),
                excerpt=excerpt[:1200] if excerpt else None,
            )
        )
    return tuple(nodes)


def project_brief(runtime: AgentCanvasRuntime, workflow_id: str) -> CodexProjectBriefV1:
    try:
        with runtime.database.engine.connect() as connection:
            # Keep the graph, requirements, current versions and plan on one SQLite snapshot.
            connection.exec_driver_sql("BEGIN")
            workflow = runtime.workflows.get_workflow(workflow_id, connection=connection)
            project = connection.execute(
                select(ProjectRow.name, ProjectRow.description).where(
                    ProjectRow.project_id == workflow.project_id
                )
            ).one()
            settings = connection.execute(
                select(Settings).where(Settings.workflow_id == workflow_id)
            ).one_or_none()
            executor = settings.generation_executor if settings else "provider"
            ledger = (
                AgentCanvasRequirementRepository(runtime.database)
                .get_current_in_transaction(connection, workflow_id)
                .ledger
            )
            row = (
                connection.execute(select(Guidance).where(Guidance.workflow_id == workflow_id))
                .mappings()
                .one_or_none()
            )
            session = guidance_session_from_row(connection, row) if row else None
            interaction = session.interaction if session else None
            locale = session.response_locale if session else "und"
            if interaction and interaction.response_locale != "und":
                locale = interaction.response_locale
            language = "en" if locale.startswith("en") else "zh"
            target, ratio = plan_settings(connection, workflow_id)
            for control in ledger.hard_controls:
                if control.control == "duration_seconds" and target is None:
                    target = control.value
                if control.control == "aspect_ratio" and ratio is None:
                    ratio = control.value[:20]
            materials, outputs = _materials(connection, workflow)
            return CodexProjectBriefV1(
                project_id=workflow.project_id,
                workflow_id=workflow_id,
                project_name=project.name[:400],
                workflow_revision=workflow.revision,
                language=language,
                generation_executor=executor,
                media_execution_mode=settings.media_execution_mode if settings else "manual",
                target_seconds=target,
                aspect_ratio=ratio,
                facts=_facts(
                    ledger,
                    workflow,
                    session.goal.summary if session else None,
                    project.description,
                    language == "zh",
                ),
                open_question=_question(interaction),
                materials=materials,
                nodes=_nodes(connection, workflow, executor, outputs),
                plan=plan_summary(connection, workflow_id),
            )
    except SQLAlchemyError as error:
        raise V2PersistenceError(
            "agent_canvas_persistence_unavailable",
            "Project brief storage is unavailable.",
            stage="agent_canvas_codex_brief",
        ) from error
