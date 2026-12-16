"""Bounded local context assembly for Agent Canvas Director turns."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping

from app.persistence.agent_canvas_repository import AgentCanvasWorkflowRepository
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import AgentCanvasWorkflowV2, ProjectAssetSummaryV2
from app.schemas.agent_canvas_conversation import ChatMediaReferenceV2, ChatTimelineEntryV2
from app.schemas.v2_asset_library import AssetVersionMetadataV2
from app.schemas.agent_operation_contexts import (
    DirectorTurnContextV2,
    InteractionMessageSummary,
)
from app.schemas.agent_canvas_creative_session import (
    GuidedSessionStateV2,
    ProjectCreativeMemoryV2,
    ResolvedImageTargetV2,
)


AssetVersionResolver = Callable[[str, str], ProjectAssetSummaryV2]
HistoryVersionLookup = Callable[[tuple[str, ...]], dict[str, AssetVersionMetadataV2]]


def annotate_media_availability(
    items: tuple[ChatTimelineEntryV2, ...],
    lookup: HistoryVersionLookup | None,
) -> tuple[ChatTimelineEntryV2, ...]:
    """Keep deleted media out of cached previews without changing the accepted request."""
    if lookup is None:
        return items
    selections = {
        index: refs
        for index, item in enumerate(items)
        if item.speaker == "user"
        and isinstance(refs := item.metadata.get("media_references"), list)
    }
    if not selections:
        return items
    ids = tuple(
        dict.fromkeys(
            ref["version_id"]
            for refs in selections.values()
            for ref in refs
            if isinstance(ref, dict) and isinstance(ref.get("version_id"), str)
        )
    )
    versions = {}
    for start in range(0, len(ids), 500):
        versions.update(lookup(ids[start : start + 500]))
    result = list(items)
    for index, refs in selections.items():
        item = items[index]
        missing = []
        for ref in refs:
            if not isinstance(ref, dict) or not isinstance(ref.get("version_id"), str):
                continue
            version = versions.get(ref["version_id"])
            if (
                version is None
                or version.status != "ready"
                or version.asset_id != ref.get("asset_id")
                or version.source_workflow_id != item.workflow_id
            ):
                missing.append(ref["version_id"])
        if missing:
            result[index] = item.model_copy(
                update={"metadata": {**item.metadata, "unavailable_media_version_ids": missing}}
            )
    return tuple(result)


def validate_media_references(
    workflow: AgentCanvasWorkflowV2,
    request: Mapping[str, object],
    *,
    resolve_asset_version: AssetVersionResolver | None,
) -> tuple[ChatMediaReferenceV2, ...]:
    """Check ordered selections against the live canvas and immutable asset records."""
    if not request.get("media_references"):
        return ()
    invalid = _context_error(
        "media_reference_invalid", "Media selections must match the mentioned sources exactly once."
    )
    stale = _context_error(
        "media_reference_stale", "A selected media version is no longer available. Select it again."
    )
    raw = request["media_references"]
    if not isinstance(raw, (tuple, list)) or len(raw) > 32:
        raise invalid
    try:
        references = tuple(ChatMediaReferenceV2.model_validate(item) for item in raw)
    except ValueError as error:
        raise invalid from error

    nodes = {node.node_id: node for node in workflow.nodes}
    node_ids = tuple(request.get("mentioned_node_ids") or ())
    image_ids = tuple(request.get("mentioned_image_asset_ids") or ())
    if (
        len(set(node_ids)) != len(node_ids)
        or len(set(image_ids)) != len(image_ids)
        or len({(item.asset_id, item.version_id) for item in references}) != len(references)
    ):
        raise invalid
    if any(node_id not in nodes for node_id in node_ids):
        raise stale
    media_ids = {
        key
        for key in node_ids
        if nodes[key].node_type in {"image", "video", "audio", "editing"}
        and nodes[key].output_asset_id
    }
    selected_ids = [item.node_id for item in references if item.node_id is not None]
    direct_ids = [item.asset_id for item in references if item.node_id is None]
    if (
        len(selected_ids) != len(set(selected_ids))
        or len(direct_ids) != len(set(direct_ids))
        or not set(selected_ids).issubset(node_ids)
    ):
        raise invalid
    if not media_ids.issubset(selected_ids):
        raise invalid
    outputs = {node.output_asset_id for node in workflow.nodes}
    if outputs.intersection(image_ids):
        raise invalid

    for item in references:
        if item.node_id is None:
            if item.asset_id not in image_ids or item.media_type != "image":
                raise invalid
        else:
            node = nodes[item.node_id]
            if (
                node.workflow_id != workflow.workflow_id
                or node.status != "ready"
                or node.output_asset_id != item.asset_id
                or node.output_asset_version_id != item.version_id
                or ("video" if node.node_type == "editing" else node.node_type) != item.media_type
            ):
                raise stale
        if resolve_asset_version is None:
            raise stale
        try:
            asset = resolve_asset_version(item.asset_id, item.version_id)
        except (KeyError, OSError, V2PersistenceError) as error:
            raise stale from error
        if (
            asset.asset_id != item.asset_id
            or asset.version_id != item.version_id
            or asset.workflow_id != workflow.workflow_id
            or asset.status != "ready"
            or asset.media_type != item.media_type
            or (asset.source_node_id and asset.source_node_id != item.node_id)
        ):
            raise stale
    return references


def media_reference_summaries(
    workflow: AgentCanvasWorkflowV2, references: tuple[ChatMediaReferenceV2, ...]
) -> tuple[str, ...]:
    nodes = {node.node_id: node for node in workflow.nodes}
    summaries: list[str] = []
    for index, item in enumerate(references, 1):
        node = nodes.get(item.node_id)
        data = item.model_dump()
        data["order"] = index
        data["source"] = "node_output" if node else "project_image"
        if node:
            data["title"] = node.title[:160]
            data["description"] = (node.summary_prompt or node.generation_prompt or "")[:320]
        summaries.append(json.dumps(data, ensure_ascii=False))
    return tuple(summaries)


class AgentMentionResolver:
    """Resolve explicit image mentions against the current Workflow's assets."""

    def __init__(
        self,
        workflows: AgentCanvasWorkflowRepository,
        *,
        asset_resolver: Callable[[str], ProjectAssetSummaryV2],
        project_asset_lister: Callable[[str], tuple[ProjectAssetSummaryV2, ...]],
    ) -> None:
        self._workflows = workflows
        self._asset_resolver = asset_resolver
        self._project_asset_lister = project_asset_lister

    def resolve_images(
        self,
        workflow_id: str,
        asset_ids: tuple[str, ...],
    ) -> tuple[ResolvedImageTargetV2, ...]:
        workflow = self._workflows.get_workflow(workflow_id)
        project_assets = {
            asset.asset_id: asset for asset in self._project_asset_lister(workflow_id)
        }
        resolved: list[ResolvedImageTargetV2] = []
        for asset_id in asset_ids:
            asset = project_assets.get(asset_id)
            if asset is None:
                raise _context_error(
                    "mentioned_asset_not_found",
                    "Mentioned image asset was not found.",
                )
            try:
                resolved_asset = self._asset_resolver(asset_id)
            except (KeyError, V2PersistenceError) as error:
                raise _context_error(
                    "mentioned_asset_not_found",
                    "Mentioned image asset was not found.",
                ) from error
            if resolved_asset.media_type != "image":
                raise _context_error(
                    "mentioned_asset_media_type_unsupported",
                    "Only image assets can be mentioned directly.",
                )
            owners = [node for node in workflow.nodes if node.output_asset_id == asset_id]
            if len(owners) > 1:
                raise _context_error(
                    "mentioned_asset_owner_invalid",
                    "Mentioned image asset has an inconsistent owner.",
                )
            owner = owners[0] if owners else None
            if (
                owner is not None
                and resolved_asset.source_semantic_role is not None
                and resolved_asset.source_semantic_role != owner.semantic_role
            ):
                raise _context_error(
                    "mentioned_asset_owner_invalid",
                    "Mentioned image asset owner metadata is inconsistent.",
                )
            resolved.append(
                ResolvedImageTargetV2(
                    asset_id=resolved_asset.asset_id,
                    owner_node_id=owner.node_id if owner is not None else None,
                    owner_semantic_role=(owner.semantic_role if owner is not None else None),
                    capability_id=_capability_for_image_target(owner),
                    display_name=resolved_asset.display_name,
                    checksum=resolved_asset.checksum,
                )
            )
        return tuple(resolved)


class AgentLocalContextAssembler:
    """Build local mention context without exposing the complete canvas."""

    def __init__(
        self,
        workflows: AgentCanvasWorkflowRepository,
        *,
        asset_resolver: Callable[[str], ProjectAssetSummaryV2],
        project_asset_lister: Callable[[str], tuple[ProjectAssetSummaryV2, ...]],
        recent_message_limit: int = 16,
    ) -> None:
        self._workflows = workflows
        self._asset_resolver = asset_resolver
        self._mentions = AgentMentionResolver(
            workflows,
            asset_resolver=asset_resolver,
            project_asset_lister=project_asset_lister,
        )
        self._recent_message_limit = recent_message_limit

    def assemble_director_turn(
        self,
        workflow_id: str,
        *,
        conversation_id: str,
        user_input: str,
        mentioned_node_ids: tuple[str, ...] = (),
        mentioned_image_asset_ids: tuple[str, ...] = (),
        recent_messages: tuple[InteractionMessageSummary, ...] = (),
        video_skill_excerpt: str = "",
        guidance_session: GuidedSessionStateV2 | None = None,
        creative_memory: ProjectCreativeMemoryV2 | None = None,
    ) -> DirectorTurnContextV2:
        workflow = self._workflows.get_workflow(workflow_id)
        nodes = {node.node_id: node for node in workflow.nodes}
        summaries: list[str] = []
        script_summaries: list[str] = []
        candidate_summaries: list[str] = []
        resolved_image_targets = self._mentions.resolve_images(
            workflow_id,
            mentioned_image_asset_ids,
        )

        for node_id in mentioned_node_ids:
            node = nodes.get(node_id)
            if node is None:
                raise _context_error("mentioned_node_not_found", "Mentioned node was not found.")
            summaries.append(_node_summary(node))
            for binding in workflow.bindings:
                if binding.target_node_id != node_id or binding.source.kind != "node_output":
                    continue
                source = nodes.get(binding.source.node_id)
                if source is None:
                    continue
                summaries.append(
                    f"Input {binding.binding_kind}: {_node_summary(source, include_prompt=False)}"
                )
                if source.node_type == "script":
                    content = str(source.structured_content.get("content") or "")
                    if content:
                        script_summaries.append(content)

        for asset in resolved_image_targets:
            summaries.append(
                f"Image asset {asset.asset_id}: {asset.display_name}; checksum={asset.checksum}"
            )

        if not mentioned_node_ids:
            candidate_summaries.extend(
                _node_summary(node, include_prompt=False) for node in workflow.nodes[:32]
            )

        return DirectorTurnContextV2(
            context_kind="director_turn",
            workflow_id=workflow_id,
            workflow_revision=workflow.revision,
            conversation_id=conversation_id,
            user_input=user_input,
            mentioned_node_ids=mentioned_node_ids,
            mentioned_image_asset_ids=mentioned_image_asset_ids,
            recent_messages=recent_messages[-self._recent_message_limit :],
            script_summary="\n".join(script_summaries),
            video_skill_excerpt=video_skill_excerpt,
            explicit_input_summaries=tuple(summaries),
            candidate_summaries=tuple(candidate_summaries),
            guidance_session=guidance_session,
            creative_memory=creative_memory,
            resolved_image_targets=resolved_image_targets,
        )


def _node_summary(node, *, include_prompt: bool = True) -> str:
    summary = {
        "node_id": node.node_id,
        "node_type": node.node_type,
        "semantic_role": node.semantic_role,
        "title": node.title,
        "status": node.status,
    }
    if include_prompt:
        summary["generation_prompt"] = node.generation_prompt or ""
        summary["content"] = str(node.structured_content.get("content") or "")
    return json.dumps(summary, ensure_ascii=False, sort_keys=True)


def _context_error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_local_context_assembler")


def _capability_for_image_target(node) -> str:
    if node is None:
        return "quick_media"
    return {
        "character": "character_design",
        "scene": "scene_design",
        "storyboard_sequence": "storyboard_design",
        "prop": "prop_design",
        "product": "product_design",
    }.get(node.semantic_role, "quick_media")
