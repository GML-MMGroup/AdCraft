"""Canonical fixed-duration, single-track timeline normalization."""

from __future__ import annotations

from collections.abc import Collection, Mapping

from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas import CanvasBindingV2, CanvasNodeV2
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingManifestV2,
    EditingNodeContentV2,
    EditingPreviewV2,
    EditingVideoEntryV2,
)


TIMELINE_EPSILON = 1e-6
SourceKey = tuple[str, str]


def reconcile_editing_sources(
    editor: CanvasNodeV2,
    bindings: Collection[CanvasBindingV2],
    *,
    added: CanvasBindingV2 | None = None,
    removed_assets: Collection[str] = (),
    restored_asset: str | None = None,
) -> CanvasNodeV2:
    """Detach missing sources and retain their precise cuts for canvas undo."""
    live = {b.binding_id for b in bindings if b.target_node_id == editor.node_id}
    metadata = dict(editor.metadata)
    detached = metadata.pop("_detached_editing_inputs", {})
    content = EditingNodeContentV2.model_validate(editor.structured_content)
    manifest = content.manifest

    # Reinsert the hidden slots before counting positions. A group can be
    # restored in the same order it was deleted, including nonadjacent shots.
    videos = list(manifest.video_entries)
    selected = {entry.source_key for entry in videos}
    for index, raw in detached.get("videos", ()):
        hidden = EditingVideoEntryV2.model_validate(raw)
        if hidden.source_key not in selected:
            videos.insert(index, hidden)
    sounds = [EditingBgmEntryV2.model_validate(raw) for raw in detached.get("sounds", ())]
    if manifest.bgm:
        sounds.insert(0, manifest.bgm)
        selected.add(manifest.bgm.source_key)
    if (
        added
        and added.input_role == "video_reference"
        and not any(entry.binding_id == added.binding_id for entry in videos)
    ):
        videos.append(EditingVideoEntryV2(binding_id=added.binding_id))
    if (
        added
        and added.input_role == "audio_reference"
        and not any(entry.binding_id == added.binding_id for entry in sounds)
    ):
        sounds.append(EditingBgmEntryV2(binding_id=added.binding_id))

    def available(entry: EditingVideoEntryV2 | EditingBgmEntryV2) -> bool:
        if entry.binding_id:
            return entry.binding_id in live
        return entry.asset_id not in removed_assets and (
            entry.asset_id == restored_asset or entry.source_key in selected
        )

    kept = tuple(entry for entry in videos if available(entry))
    bgm = next((entry for entry in sounds if available(entry)), None)
    if kept == manifest.video_entries and bgm == manifest.bgm:
        return editor
    missing = [
        [i, entry.model_dump(mode="json")] for i, entry in enumerate(videos) if not available(entry)
    ]
    missing_sounds = [entry.model_dump(mode="json") for entry in sounds if not available(entry)]
    if missing or missing_sounds:
        metadata["_detached_editing_inputs"] = {"videos": missing, "sounds": missing_sounds}
    content.manifest.video_entries = kept
    content.manifest.bgm = bgm
    content.manifest.manifest_revision += 1
    content.dirty = True
    content.active_export = None
    content.preview = EditingPreviewV2()
    return editor.model_copy(
        update={
            "metadata": metadata,
            "structured_content": content.model_dump(mode="json"),
            "revision": editor.revision + 1,
        }
    )


def normalize_manifest(
    manifest: EditingManifestV2,
    *,
    current_manifest: EditingManifestV2 | None = None,
    source_durations: Mapping[SourceKey, float] | None = None,
) -> EditingManifestV2:
    """Return a complete manifest without mutating the caller or persistence."""

    durations = source_durations or {}
    current_entries = (
        {entry.source_key: entry for entry in current_manifest.video_entries}
        if current_manifest is not None
        else {}
    )
    current_is_canonical = bool(
        current_manifest is not None
        and current_manifest.timeline_duration_seconds is not None
        and all(
            entry.timeline_start_seconds is not None for entry in current_manifest.video_entries
        )
    )
    timeline_duration = manifest.timeline_duration_seconds
    if timeline_duration is None and current_is_canonical:
        timeline_duration = current_manifest.timeline_duration_seconds
    if timeline_duration is None and manifest.video_entries:
        known_durations = [
            _require_source_duration(entry, durations)
            for entry in manifest.video_entries
            if entry.source_key in durations
        ]
        if len(known_durations) != len(manifest.video_entries):
            raise _timeline_error(
                "editing_timeline_duration_invalid",
                "A fixed Editing timeline duration requires original source durations.",
            )
        timeline_duration = sum(known_durations)
    if timeline_duration is None:
        return manifest
    if timeline_duration <= TIMELINE_EPSILON:
        raise _timeline_error(
            "editing_timeline_duration_invalid",
            "Editing timeline duration must be positive.",
        )

    current_end = _current_end(current_manifest, durations)
    legacy_cursor = 0.0
    normalized_entries: list[EditingVideoEntryV2] = []
    for entry in manifest.video_entries:
        previous = current_entries.get(entry.source_key)
        start = entry.timeline_start_seconds
        if start is None and previous is not None and previous.timeline_start_seconds is not None:
            start = previous.timeline_start_seconds
        elif start is None:
            start = current_end if current_is_canonical else legacy_cursor
        normalized_entries.append(entry.model_copy(update={"timeline_start_seconds": start}))
        duration = durations.get(entry.source_key)
        if duration is not None and duration > TIMELINE_EPSILON:
            if not current_is_canonical:
                legacy_cursor = start + duration
            elif previous is None:
                current_end = max(current_end, start + duration)

    normalized = manifest.model_copy(
        update={
            "timeline_duration_seconds": timeline_duration,
            "video_entries": tuple(normalized_entries),
        }
    )
    _validate_intervals(normalized, durations)
    return normalized


def _validate_intervals(
    manifest: EditingManifestV2,
    source_durations: Mapping[SourceKey, float],
) -> None:
    intervals: list[tuple[float, float, SourceKey]] = []
    timeline_duration = manifest.timeline_duration_seconds
    if timeline_duration is None:
        return
    for entry in manifest.video_entries:
        duration = source_durations.get(entry.source_key)
        if not entry.enabled or duration is None:
            continue
        _require_source_duration(entry, source_durations)
        start = entry.timeline_start_seconds
        if start is None:
            raise _timeline_error(
                "editing_timeline_duration_invalid",
                "Every canonical Editing video entry requires a timeline position.",
            )
        effective_duration = _effective_duration(entry, duration)
        if effective_duration <= TIMELINE_EPSILON:
            raise _timeline_error(
                "editing_timeline_duration_invalid",
                "Every enabled Editing video entry must have positive effective duration.",
            )
        end = start + effective_duration
        if start < -TIMELINE_EPSILON or end > timeline_duration + TIMELINE_EPSILON:
            raise _timeline_error(
                "editing_timeline_out_of_bounds",
                "An enabled Editing video entry falls outside the fixed timeline.",
            )
        intervals.append((start, end, entry.source_key))

    intervals.sort(key=lambda interval: (interval[0], interval[2]))
    for previous, current in zip(intervals, intervals[1:], strict=False):
        if current[0] < previous[1] - TIMELINE_EPSILON:
            raise _timeline_error(
                "editing_timeline_overlap",
                "Enabled Editing video entries cannot overlap.",
            )


def _current_end(
    manifest: EditingManifestV2 | None,
    source_durations: Mapping[SourceKey, float],
) -> float:
    if manifest is None:
        return 0.0
    ends = []
    for entry in manifest.video_entries:
        if entry.timeline_start_seconds is None:
            continue
        duration = source_durations.get(entry.source_key)
        if duration is not None and duration > TIMELINE_EPSILON:
            ends.append(entry.timeline_start_seconds + duration)
    return max(ends, default=0.0)


def _require_source_duration(
    entry: EditingVideoEntryV2,
    source_durations: Mapping[SourceKey, float],
) -> float:
    duration = source_durations.get(entry.source_key)
    if duration is None or duration <= TIMELINE_EPSILON:
        raise _timeline_error(
            "editing_timeline_duration_invalid",
            "Original source media duration is required for Editing timeline validation.",
        )
    return duration


def _effective_duration(entry: EditingVideoEntryV2, source_duration: float) -> float:
    end = entry.trim_end_seconds if entry.trim_end_seconds is not None else source_duration
    if entry.trim_start_seconds >= source_duration or end > source_duration + TIMELINE_EPSILON:
        raise _timeline_error(
            "editing_timeline_duration_invalid",
            "Editing trim range exceeds the original source duration.",
        )
    return end - entry.trim_start_seconds


def _timeline_error(code: str, message: str) -> V2PersistenceError:
    return V2PersistenceError(code, message, stage="agent_canvas_editing_timeline")
