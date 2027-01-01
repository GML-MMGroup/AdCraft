"""Canonical fixed-duration, single-track timeline normalization."""

from __future__ import annotations

from collections.abc import Collection, Mapping
import math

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
CODEX_CLIP_TOLERANCE = 0.05
SourceKey = tuple[str, str]


def playable_duration(entry: EditingVideoEntryV2, duration: float) -> float:
    # Planned cuts can hold the final frame of a take up to 50 ms short.
    end = entry.trim_end_seconds
    if end and entry.trim_start_seconds < duration < end <= duration + CODEX_CLIP_TOLERANCE:
        return end
    return duration


def is_arranged(manifest: EditingManifestV2) -> bool:
    """An implicit sequence follows its connections and footage until an explicit edit."""
    return manifest.timeline_duration_seconds is not None or any(
        e.timeline_start_seconds is not None for e in manifest.video_entries
    )


def fit_manifest(
    manifest: EditingManifestV2,
    source_durations: Mapping[SourceKey, float],
    *,
    previous_durations: Mapping[SourceKey, float] | None = None,
    returning: Collection[SourceKey] = (),
    refitting: Collection[SourceKey] = (),
    reserved_starts: Collection[float] = (),
) -> EditingManifestV2:
    """Fit a cut after a media change. Missing durations belong to pending inputs."""
    previous = previous_durations or {}
    extent = manifest.timeline_duration_seconds
    placed = is_arranged(manifest)
    boundaries = set(reserved_starts)
    if extent is not None:
        boundaries.add(extent)
    boundaries.update(
        e.timeline_start_seconds
        for e in manifest.video_entries
        if e.enabled and e.timeline_start_seconds is not None
    )

    def slot_end(entry, start, end, duration):
        """Keep a replacement inside the space left by the other shots."""
        position = entry.timeline_start_seconds
        if position is None:
            return end
        limits = (t for t in boundaries if t > position + TIMELINE_EPSILON)
        room = min(limits, default=math.inf) - position
        if (end or duration) - start <= room + TIMELINE_EPSILON:
            return end
        return round(start + room, 12)

    def fit_trim(entry):
        duration = source_durations.get(entry.source_key)
        if not duration or duration <= TIMELINE_EPSILON:
            return entry
        start, end = entry.trim_start_seconds, entry.trim_end_seconds
        old = previous.get(entry.source_key)
        short = start >= duration or (end is not None and end > duration + TIMELINE_EPSILON)
        if short:
            if end is not None:
                end = min(duration, round(end - start, 12))
            start = 0.0
        # Undo restores the original trim even when the current take has not changed.
        needs_fit = short or entry.source_key in refitting or entry.source_key in returning
        if (
            placed
            and isinstance(entry, EditingVideoEntryV2)
            and (needs_fit or (old and old < duration))
        ):
            end = slot_end(entry, start, end, duration)
        if (start, end) == (entry.trim_start_seconds, entry.trim_end_seconds):
            return entry
        return entry.model_copy(update={"trim_start_seconds": start, "trim_end_seconds": end})

    videos = [fit_trim(e) for e in manifest.video_entries]
    bgm = fit_trim(manifest.bgm) if manifest.bgm else None
    if placed:
        order = sorted(
            range(len(videos)),
            key=lambda i: (
                videos[i].timeline_start_seconds is None,
                videos[i].timeline_start_seconds,
            ),
        )
        # Display order can differ from time order. Use a saved index only when
        # a later clip has moved into the returning clip's slot.
        for i, entry in enumerate(videos):
            if (
                entry.source_key not in returning
                or not entry.enabled
                or entry.timeline_start_seconds is None
            ):
                continue
            for j in order:
                if j == i:
                    break
                other = videos[j]
                if j < i or not other.enabled:
                    continue
                end = other.trim_end_seconds or source_durations.get(other.source_key)
                if (
                    end
                    and other.timeline_start_seconds + end - other.trim_start_seconds
                    > entry.timeline_start_seconds + TIMELINE_EPSILON
                ):
                    order.remove(i)
                    order.insert(order.index(j), i)
                    break
        cursor = 0.0
        for i in order:
            entry = videos[i]
            start = entry.timeline_start_seconds
            if start is None or (entry.enabled and start < cursor - TIMELINE_EPSILON):
                start = cursor
                videos[i] = entry.model_copy(update={"timeline_start_seconds": start})
            if not entry.enabled:
                continue
            end = entry.trim_end_seconds or source_durations.get(entry.source_key)
            if end is not None:
                cursor = start + (end - entry.trim_start_seconds)
        limit = (
            extent
            if extent is not None
            else sum(source_durations.get(e.source_key, 0) for e in videos)
        )
        if cursor > limit + TIMELINE_EPSILON:
            extent = cursor
    if (
        tuple(videos) == manifest.video_entries
        and bgm == manifest.bgm
        and extent == manifest.timeline_duration_seconds
    ):
        return manifest
    return manifest.model_copy(
        update={"video_entries": tuple(videos), "bgm": bgm, "timeline_duration_seconds": extent}
    )


def metadata_after_edit(
    node: CanvasNodeV2, current: EditingManifestV2, updated: EditingManifestV2
) -> dict:
    """A change to a fitted entry replaces its saved cut, even if only the gain changed."""
    detached = node.metadata.get("_detached_editing_inputs", {})
    if not (trims := detached.get("trims")):
        return node.metadata
    kept = {
        key: trims[key]
        for entry in updated.video_entries
        if (key := entry.binding_id or entry.asset_id) in trims and entry in current.video_entries
    }
    return {**node.metadata, "_detached_editing_inputs": {**detached, "trims": kept}}


def reconcile_editing_sources(
    editor: CanvasNodeV2,
    bindings: Collection[CanvasBindingV2],
    *,
    added: CanvasBindingV2 | None = None,
    removed: Collection[CanvasBindingV2] = (),
    removed_assets: Collection[str] = (),
    restored_asset: str | None = None,
    source_assets: Mapping[str, str | None],
    source_durations: Mapping[SourceKey, float],
    previous_durations: Mapping[SourceKey, float] | None = None,
) -> CanvasNodeV2:
    """Detach missing sources and retain their precise cuts for canvas undo."""
    live = {
        b.source.source_node_id: b.binding_id
        for b in bindings
        if b.target_node_id == editor.node_id and b.source.kind == "node_output"
    }
    lost = {
        b.binding_id: b.source.source_node_id
        for b in removed
        if b.target_node_id == editor.node_id and b.source.kind == "node_output"
    }
    metadata = dict(editor.metadata)
    detached = metadata.pop("_detached_editing_inputs", {})
    sources = {**detached.get("sources", {}), **lost}
    previous = dict(previous_durations or {})
    lengths = detached.get("durations", {})
    content = EditingNodeContentV2.model_validate(editor.structured_content)
    manifest = content.manifest

    # A redraw has a new binding ID. Match it to the saved edit by source node.
    by_asset = {source_assets[node]: key for key, node in lost.items() if source_assets.get(node)}
    # A manual cut can use both the binding and its asset as separate entries.
    # Keep both identities while hiding them together on disconnect.
    used = {e.binding_id for e in manifest.video_entries if e.binding_id}
    for entry in manifest.video_entries:
        if (binding := by_asset.get(entry.asset_id)) in used:
            sources[entry.asset_id] = lost[binding]
    reconnected = {key: live[node] for key, node in sources.items() if node in live}
    saved_ids = {raw.get("binding_id") for _, raw in detached.get("videos", ())}
    saved_ids.update(raw.get("binding_id") for raw in detached.get("sounds", ()))
    aliases = {
        source_assets.get(node)
        for node, key in live.items()
        if key in saved_ids or key in reconnected.values()
    }
    aliases.discard(None)
    returning = set()
    refitting = set()

    def current(entry):
        # Detach the author's cut, not the temporary trim of the current take.
        if trim := detached.get("trims", {}).get(entry.binding_id or entry.asset_id):
            entry = entry.model_copy(update=trim)
            refitting.add(entry.source_key)
        if entry.asset_id in by_asset and entry.asset_id not in sources:
            return entry.model_copy(
                update={"asset_id": None, "binding_id": by_asset[entry.asset_id]}
            )
        return entry

    def recover(entry):
        key = entry.binding_id
        if key in reconnected:
            entry = entry.model_copy(update={"binding_id": reconnected[key]})
        if (
            entry.binding_id in live.values()
            or entry.asset_id in reconnected
            or (entry.asset_id and entry.asset_id == restored_asset)
        ):
            returning.add(entry.source_key)
            if key in lengths:
                previous[entry.source_key] = lengths[key]
        return entry

    videos = [current(e) for e in manifest.video_entries if e.asset_id not in aliases]
    sounds = (
        [current(manifest.bgm)] if manifest.bgm and manifest.bgm.asset_id not in aliases else []
    )
    selected = {e.source_key for e in (*videos, *sounds)}
    # Restore hidden slots before counting positions, including nonadjacent group deletions.
    # In an implicit sequence a connection drawn again joins at the end, like every new one.
    implicit = not is_arranged(manifest)
    joining = []
    for index, raw in detached.get("videos", ()):
        saved = EditingVideoEntryV2.model_validate(raw)
        hidden = recover(saved)
        if hidden.source_key in selected:
            continue
        redrawn = hidden.binding_id != saved.binding_id
        if implicit and redrawn and saved.timeline_start_seconds is None:
            joining.append(hidden)
        else:
            videos.insert(index - len(joining), hidden)
    videos.extend(joining)
    for raw in detached.get("sounds", ()):
        hidden = recover(EditingBgmEntryV2.model_validate(raw))
        if hidden.source_key not in selected:
            sounds.append(hidden)
    if (
        added
        and added.input_role == "video_reference"
        and not any(e.binding_id == added.binding_id for e in videos)
    ):
        videos.append(EditingVideoEntryV2(binding_id=added.binding_id))
    if (
        added
        and added.input_role == "audio_reference"
        and not any(e.binding_id == added.binding_id for e in sounds)
    ):
        sounds.append(EditingBgmEntryV2(binding_id=added.binding_id))

    def available(entry):
        if entry.binding_id:
            return entry.binding_id in live.values()
        if entry.asset_id in sources:
            return entry.asset_id in reconnected
        return entry.asset_id not in removed_assets and (
            entry.asset_id == restored_asset or entry.source_key in selected
        )

    kept = tuple(e for e in videos if available(e))
    bgm = next((e for e in sounds if available(e)), None)
    durations = dict(source_durations)
    if editor.metadata.get("codex_plan_purpose") == "film":
        for entry in kept:
            if entry.source_key in durations:
                durations[entry.source_key] = playable_duration(entry, durations[entry.source_key])
    fitted = fit_manifest(
        manifest.model_copy(update={"video_entries": kept, "bgm": bgm}),
        durations,
        previous_durations=previous,
        returning=returning,
        refitting=refitting,
        reserved_starts={
            e.timeline_start_seconds
            for e in videos
            if e.enabled and e.timeline_start_seconds is not None and not available(e)
        },
    )
    trims = {
        original.binding_id or original.asset_id: {
            "trim_start_seconds": original.trim_start_seconds,
            "trim_end_seconds": original.trim_end_seconds,
        }
        for original, shown in zip(kept, fitted.video_entries, strict=True)
        if original.timeline_start_seconds is not None
        and (original.trim_start_seconds, original.trim_end_seconds)
        != (shown.trim_start_seconds, shown.trim_end_seconds)
    }
    missing = [[i, e.model_dump(mode="json")] for i, e in enumerate(videos) if not available(e)]
    missing_sounds = [e.model_dump(mode="json") for e in sounds if not available(e)]
    disconnected = {k: node for k, node in sources.items() if node not in live}
    if missing or missing_sounds or disconnected or trims:
        hidden_ids = {e.binding_id for e in videos if e.binding_id and not available(e)}
        metadata["_detached_editing_inputs"] = {
            "trims": trims,
            "videos": missing,
            "sounds": missing_sounds,
            "sources": disconnected,
            "durations": {
                k: lengths.get(k) or source_durations.get(("binding", k)) for k in hidden_ids
            },
        }
    if fitted == manifest and metadata == editor.metadata:
        return editor
    if fitted != manifest:
        content.manifest = fitted.model_copy(
            update={"manifest_revision": manifest.manifest_revision + 1}
        )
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
