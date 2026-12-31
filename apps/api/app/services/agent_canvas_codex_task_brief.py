"""Deterministic Codex assignments built from the same inputs as a run member."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from pydantic import JsonValue
from sqlalchemy import Connection

from app.persistence.agent_canvas_codex_inputs import (
    AssignmentProject,
    assignment_project,
    media_input,
    text_input,
)
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasNodeV2, ResolvedMediaBindingInputV2
from app.schemas.agent_canvas_codex import (
    CODEX_MAX_FILE_BYTES,
    CodexOutputSpecV1,
    CodexShotV1,
    CodexTaskBriefV1,
    CodexTaskInputV1,
    CodexTaskScopeV1,
)
from app.schemas.agent_canvas_runtime import (
    CanvasProviderModelCapabilityV2,
    NodeRunBindingSnapshotV2,
    ResolvedModelExecutionV1,
)

if TYPE_CHECKING:
    from app.services.agent_canvas_node_execution import NodeExecutionContext


def codex_resolution(node: CanvasNodeV2) -> ResolvedModelExecutionV1:
    """A local execution identity, independent of configured models or credentials."""
    kind = "text" if node.node_type == "script" else node.node_type
    return ResolvedModelExecutionV1(
        model_ref=f"codex:{kind}",
        provider_id="codex",
        provider_model_id=kind,
        capability=kind,
        provider_protocol="codex",
        credential_revision=1,
        catalog_revision=1,
    )


def codex_capability(
    node: CanvasNodeV2, *, bindings: tuple[NodeRunBindingSnapshotV2, ...] = ()
) -> CanvasProviderModelCapabilityV2:
    """Permit the requested format in the direct, deterministic parameter resolver."""
    defaults = {
        "duration_seconds": 5,
        "aspect_ratio": "16:9",
        "resolution": "1080p",
        "generate_audio": False,
    }
    controls = [defaults, node.parameters]
    for binding in bindings:
        typed = binding.binding_metadata.get("typed_parameters")
        if isinstance(typed, dict):
            controls.append(typed)

    def values(field: str) -> tuple[str, ...]:
        return tuple(dict.fromkeys(str(item[field]) for item in controls if field in item))

    return CanvasProviderModelCapabilityV2(
        provider="codex",
        model_id=f"codex:{node.node_type}",
        output_type=node.node_type,
        accepted_input_types=frozenset({"text", "image", "video", "audio"}),
        max_references=len(bindings),
        supported_parameters=frozenset(defaults),
        default_parameters=defaults if node.node_type == "video" else {},
        supported_aspect_ratios=values("aspect_ratio"),
        supported_resolutions=values("resolution"),
        duration_range_seconds=(0, 600),
        supports_native_audio=True,
        available=True,
    )


_MIMES = {
    "image": ("image/png", "image/jpeg"),
    "video": ("video/mp4",),
    "audio": ("audio/wav", "audio/mpeg"),
}
_LABELS = {"text": "参考文本", "image": "参考图", "video": "参考视频", "audio": "参考音频"}


def _pixels(parameters: dict[str, JsonValue], ratio: str | None) -> tuple[int | None, int | None]:
    width, height = parameters.get("width"), parameters.get("height")
    if isinstance(width, int) and width > 0 and isinstance(height, int) and height > 0:
        return width, height
    # Without a size on the node every size is fine: Codex's own tool chooses it.
    resolution = str(parameters.get("resolution") or parameters.get("size") or "").lower()
    dimensions = re.fullmatch(r"([1-9]\d{0,4})[x×]([1-9]\d{0,4})", resolution)
    if dimensions:
        return int(dimensions[1]), int(dimensions[2])
    if not ratio:
        return None, None
    pixels = re.fullmatch(r"([1-9]\d{0,4})p", resolution)
    short_edge = int(pixels[1]) if pixels else {"1k": 720, "2k": 1440, "4k": 2160}.get(resolution)
    if not short_edge:
        return None, None
    x, y = map(int, ratio.split(":"))
    return round(short_edge * x / min(x, y)), round(short_edge * y / min(x, y))


def _positive(value: object) -> float | None:
    return value if isinstance(value, (float, int)) and value > 0 else None


def _output(
    node: CanvasNodeV2, parameters: dict[str, JsonValue], shot: CodexShotV1 | None
) -> CodexOutputSpecV1:
    kind = node.node_type
    if kind in {"text", "script"}:
        return CodexOutputSpecV1(media_type="text")
    duration = minimum = maximum = None
    ratio = width = height = None
    if kind in {"video", "audio"}:
        duration = _positive(parameters.get("duration_seconds"))
        minimum = _positive(parameters.get("minimum_duration_seconds"))
        maximum = _positive(parameters.get("maximum_duration_seconds"))
        if shot and kind == "video":
            duration = shot.seconds
            minimum = maximum = None
        if minimum is None and duration and duration > 0.05:
            minimum = duration - 0.05
    if kind in {"video", "image"}:
        value = str(parameters.get("aspect_ratio") or "")
        ratio = value if re.fullmatch(r"[1-9]\d{0,3}:[1-9]\d{0,3}", value) else None
        width, height = _pixels(parameters, ratio)
    return CodexOutputSpecV1(
        media_type=kind,
        aspect_ratio=ratio,
        preferred_width=width,
        preferred_height=height,
        duration_seconds=duration,
        minimum_duration_seconds=minimum,
        maximum_duration_seconds=maximum,
        needs_audio=kind == "video" and parameters.get("generate_audio") is True,
        mime_types=_MIMES[kind],
        maximum_bytes=CODEX_MAX_FILE_BYTES[kind],
    )


def _inputs(
    connection: Connection, context: NodeExecutionContext, project: AssignmentProject
) -> tuple[CodexTaskInputV1, ...]:
    manifest = context.input_manifest
    if manifest is None:
        return ()
    if manifest.omitted_optional_inputs:
        raise V2PersistenceError(
            "binding_source_not_ready",
            "All enabled inputs must have a usable result before Codex can claim this task.",
            stage="codex_task_brief",
        )
    instructions = dict(project.instructions)
    if context.reference_bundle:
        for reference in context.reference_bundle.references:
            if reference.reference_instruction:
                instructions.setdefault(
                    reference.binding_id, reference.reference_instruction.instruction
                )
    ordered = sorted(
        (*manifest.text_inputs, *manifest.media_inputs),
        key=lambda item: (item.display_order, item.binding_id),
    )
    result = []
    for order, item in enumerate(ordered, 1):
        media = isinstance(item, ResolvedMediaBindingInputV2)
        kind = item.media_type if media else "text"
        label = _LABELS[kind] if project.language == "zh" else "Reference"
        instruction = (
            item.binding_metadata.get("codex_instruction")
            or item.binding_metadata.get("instruction")
            or instructions.get(item.binding_id)
        )
        title = project.titles.get(item.source_node_id)
        common = dict(
            input_id=item.binding_id,
            order=order,
            label=f"{label} {order}",
            source_node_id=item.source_node_id,
            creative_role=item.source_semantic_role,
            instruction=instruction if isinstance(instruction, str) else None,
        )
        if media:
            result.append(
                media_input(
                    connection,
                    asset_id=item.asset_id,
                    version_id=item.asset_version_id,
                    title=title,
                    **common,
                )
            )
        else:
            # Provider prompt context may be capped at 16k. Keep the complete authored text.
            content = item.source_structured_content.get("content")
            if not isinstance(content, str) or not content.strip():
                content = item.content
            result.append(
                text_input(
                    connection,
                    content=content,
                    document=item.source_structured_content,
                    title=title or item.source_node_id,
                    **common,
                )
            )
    return tuple(result)


def _previous_result(
    connection: Connection, node: CanvasNodeV2, project: AssignmentProject, order: int
) -> CodexTaskInputV1 | None:
    common = dict(
        input_id="previous_result",
        order=order,
        label="上次结果" if project.language == "zh" else "Previous result",
        source_node_id=node.node_id,
        creative_role=node.creative_role,
        title=node.title,
    )
    if node.output_asset_id and node.output_asset_version_id:
        return media_input(
            connection,
            asset_id=node.output_asset_id,
            version_id=node.output_asset_version_id,
            **common,
        )
    if node.node_type in {"text", "script"}:
        content = node.structured_content.get("content")
        previous = text_input(
            connection,
            content=content if isinstance(content, str) else "",
            document=node.structured_content,
            **common,
        )
        return previous if previous.version_id else None
    return None


def build_brief(connection: Connection, context: NodeExecutionContext) -> CodexTaskBriefV1:
    node = context.node
    project = assignment_project(connection, node.workflow_id, node.node_id)
    inputs = _inputs(connection, context, project)
    previous = _previous_result(connection, node, project, len(inputs) + 1)
    authorized = (*inputs, previous) if previous else inputs
    parameters = dict(
        context.effective_parameters.effective if context.effective_parameters else node.parameters
    )
    if node.node_type == "video" and project.shot:
        parameters["duration_seconds"] = project.shot.seconds
    request = node.generation_prompt or ""
    compiled = context.compiled_prompt
    world = context.world_setting
    return CodexTaskBriefV1(
        language=project.language,
        project_name=project.name,
        request=request,
        full_prompt=compiled.prompt if compiled else request,
        negative_prompt=(compiled.negative_prompt or None) if compiled else None,
        world_setting="\n".join(
            (world.shared_summary, *world.relevant_world_rules, *world.relevant_visual_continuity)
        )
        if world
        else None,
        shot=project.shot,
        parameters=parameters,
        inputs=inputs,
        output=_output(node, parameters, project.shot),
        scope=CodexTaskScopeV1(
            allowed_version_ids=tuple(
                dict.fromkeys(item.version_id for item in authorized if item.version_id)
            ),
            replaces_current_result=previous is not None
            and (previous.media_type != "text" or bool((previous.text or "").strip())),
        ),
        previous_result=previous,
    )
