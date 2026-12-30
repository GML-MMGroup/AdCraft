"""Name who made a stored result."""

from __future__ import annotations

from collections.abc import Mapping

from app.schemas.agent_canvas_codex import ResultOriginV1


def is_own_file(execution: object) -> bool:
    """Whoever hands in a file of the user did not make it."""
    return isinstance(execution, Mapping) and execution.get("method") == "user_file"


def media_origin(
    provider: str | None, metadata: Mapping[str, object], source_type: str | None = None
) -> ResultOriginV1:
    source = metadata.get("source_type") or source_type
    if source in ("upload", "user_upload") and not provider:
        return "user_upload"
    provenance = metadata.get("generated_asset_provenance") or {}
    maker = (
        provider
        or metadata.get("provider")
        or (provenance.get("provider") if isinstance(provenance, Mapping) else None)
    )
    if maker == "codex" or source == "codex" or metadata.get("codex_task_id"):
        return "codex"
    if source == "editing_export":
        return "editing_export"
    if source == "derived":
        return "derived"
    if source in ("recommended", "library"):
        return "library"
    if maker and maker != "unknown":
        return "provider"
    return "provider" if source == "generated" else "unknown"


def text_origin(origin: str, detail: Mapping[str, object]) -> ResultOriginV1:
    if is_own_file(detail.get("execution")):
        return "user_upload"
    # AdCraft cannot tell whether the user or the director wrote an edited text.
    return origin if origin in ("codex", "provider") else "unknown"
