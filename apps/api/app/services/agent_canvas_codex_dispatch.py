"""Readiness of all enabled inputs to a pull-only assignment."""

from __future__ import annotations

from collections import defaultdict

from app.schemas.agent_canvas import AgentCanvasWorkflowV2, CanvasNodeV2
from app.schemas.agent_canvas_runtime import CanvasExecutionMembershipV2


_UNFINISHED = {"queued", "waiting", "running"}
_FAILED = {"blocked", "skipped_dependency", "failed", "cancelled"}


def codex_prompt(node: CanvasNodeV2) -> str:
    """A draft can have a direction before the provider has authored its prompt."""
    for text in (node.generation_prompt, node.summary_prompt):
        if text and text.strip():
            return text
    return ""


def codex_dependencies(
    workflow: AgentCanvasWorkflowV2,
    members: dict[str, CanvasExecutionMembershipV2],
    targets: set[str],
) -> tuple[dict[str, tuple[str, ...]], set[str]]:
    """Keep references mandatory and propagate failed inputs in any admission order."""

    if not targets:
        return {}, set()
    nodes = {node.node_id: node for node in workflow.nodes}
    sources: dict[str, list[str]] = defaultdict(list)
    unavailable: set[str] = set()
    waiting: dict[str, tuple[str, ...]] = {}
    for binding in sorted(workflow.bindings, key=lambda item: (item.order, item.binding_id)):
        if (
            binding.target_node_id in targets
            and binding.enabled
            and binding.source.kind == "node_output"
        ):
            sources[binding.target_node_id].append(binding.source.source_node_id)
    for target, inputs in sources.items():
        pending: list[str] = []
        for source_id in dict.fromkeys(inputs):
            source = nodes.get(source_id)
            attempt = members.get(source_id)
            if attempt and attempt.state in _UNFINISHED:
                pending.append(source_id)
                continue
            if source and _has_output(source):
                continue
            pending.append(source_id)
            if (
                source is None
                or source.status == "failed"
                or source.prompt_preparation.status == "failed"
                or (attempt and attempt.state in _FAILED)
                or (source.latest_attempt and source.latest_attempt.status in _FAILED)
            ):
                unavailable.add(source_id)
        if pending:
            waiting[target] = tuple(pending)
    while True:
        skipped = {
            target
            for target, inputs in waiting.items()
            if unavailable.intersection(inputs) and not _has_output(nodes[target])
        }
        if skipped <= unavailable:
            return waiting, unavailable
        unavailable.update(skipped)


def _has_output(node: CanvasNodeV2) -> bool:
    if node.node_type in {"text", "script"}:
        content = node.structured_content
        if "content" in content:
            return bool(str(content.get("content") or "").strip())
        return bool(content.get("scenes") or (node.status == "ready" and content))
    return bool(node.output_asset_id and node.output_asset_version_id)
