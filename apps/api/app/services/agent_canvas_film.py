"""Verify and assemble a film without starting an export or running any node."""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Protocol

from app.core.config import Settings
from app.persistence.errors import V2PersistenceError
from app.schemas.agent_canvas_codex import (
    CodexPlanInputV1,
    CodexPlanItemV1,
    CodexPlanRequestV1,
    FilmAssembleRequestV1,
    FilmAssembleResultV1,
    FilmCheckV1,
    FilmProblemCodeV1,
    FilmProblemV1,
    FilmShotV1,
    FilmSoundV1,
)
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingManifestV2,
    EditingVideoEntryV2,
)
from app.schemas.v2_asset_library import AssetVersionMetadataV2
from app.services.agent_canvas_codex_plan import apply_plan
from app.services.agent_canvas_editing import CODEX_CLIP_TOLERANCE
from app.services.agent_canvas_editing_timeline import TIMELINE_EPSILON
from app.services.agent_canvas_film_sources import FilmSources

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


class _Report(Protocol):
    def __call__(
        self,
        code: FilmProblemCodeV1,
        message: str,
        number: int | None = None,
        *,
        severity: str = "blocking",
    ) -> None: ...


class AgentCanvasFilmService:
    def __init__(self, runtime: AgentCanvasRuntime, settings: Settings) -> None:
        self.runtime = runtime
        self.settings = settings

    def check(self, workflow_id: str, editing_node_id: str | None = None) -> FilmCheckV1:
        return _check(FilmSources(self.runtime, self.settings, workflow_id, editing_node_id))

    def assemble(self, workflow_id: str, request: FilmAssembleRequestV1) -> FilmAssembleResultV1:
        sources = FilmSources(self.runtime, self.settings, workflow_id, request.editing_node_id)
        film = _check(sources)
        if not film.shots or (film.missing_shot_numbers and not request.allow_incomplete):
            raise V2PersistenceError(
                "film_shots_missing",
                "The film still has unfinished shots.",
                stage="film",
                details={"missing_shot_numbers": list(film.missing_shot_numbers)},
            )
        if not sources.editor:
            # A clips-only plan needs somewhere to put the cut. Author a normal
            # manual Editing node using the same transactional plan writer.
            # Voice is intentionally kept off the Editing bindings. The one audio
            # track can reference the finished voice asset directly when no music exists.
            ids = [s.clip_node_id for s in film.shots] + [sources.track_id]
            inputs = tuple(CodexPlanInputV1(node_id=k) for k in ids if k in sources.nodes)
            key = "film"
            suffix = 1
            while key in sources.plan_keys:
                suffix += 1
                key = f"film-{suffix}"
            # The wire contract caps one plan item's inputs at twenty.
            # Additional shots use their stable asset IDs in the manifest.
            item = CodexPlanItemV1(item_key=key, purpose="film", title="Film", inputs=inputs[:20])
            result = apply_plan(
                self.runtime,
                workflow_id,
                CodexPlanRequestV1(
                    request_key=f"assemble-{sources.workflow.revision}",
                    target_seconds=sources.target,
                    aspect_ratio=sources.aspect_ratio,
                    items=(item,),
                ),
            )
            sources = FilmSources(self.runtime, self.settings, workflow_id, result.items[0].node_id)
        manifest = _assemble(sources, film)
        if manifest == sources.content.manifest:
            return FilmAssembleResultV1(changed=False, film=film)
        self.runtime.editing_nodes.update_manifest(
            workflow_id,
            sources.editor.node_id,
            manifest,
            expected_revision=sources.workflow.revision,
        )
        return FilmAssembleResultV1(
            changed=True, film=self.check(workflow_id, sources.editor.node_id)
        )


def _place_clip(
    sources: FilmSources, shot: FilmShotV1, start: float, tolerance: float
) -> EditingVideoEntryV2:
    """Keep what was set on the timeline by hand and change only what the plan decides."""
    entry = next(
        (
            e
            for e in sources.content.manifest.video_entries
            if sources.matches(shot.clip_node_id, e)
        ),
        None,
    ) or EditingVideoEntryV2(**sources.reference(shot.clip_node_id))
    first, last = entry.trim_start_seconds, entry.trim_end_seconds
    if (
        last is None
        or abs(last - first - shot.planned_seconds) > TIMELINE_EPSILON
        or last > shot.clip_seconds + tolerance
    ):
        first, last = 0.0, shot.planned_seconds
    return entry.model_copy(
        update={
            "enabled": True,
            "timeline_start_seconds": start,
            "trim_start_seconds": first,
            "trim_end_seconds": last,
        }
    )


def _place_sound(sources: FilmSources, sound: FilmSoundV1) -> EditingBgmEntryV2 | None:
    entry = sources.content.manifest.bgm
    if entry and not sources.resolves(entry):
        entry = None
    if not sound.music_node_id or not sound.music_ready:
        return entry
    if not entry or not sources.matches(sound.music_node_id, entry):
        return EditingBgmEntryV2(**sources.reference(sound.music_node_id))
    seconds = sources.version(sound.music_node_id).duration_seconds
    changes = {"enabled": True}
    if seconds and (
        entry.trim_start_seconds >= seconds or (entry.trim_end_seconds or 0.0) > seconds
    ):
        changes.update(trim_start_seconds=0.0, trim_end_seconds=None)
    return entry.model_copy(update=changes)


def _assemble(sources: FilmSources, film: FilmCheckV1) -> EditingManifestV2:
    current = sources.content.manifest
    entries = []
    cursor = 0.0
    for shot in film.shots:
        if shot.number not in film.missing_shot_numbers:
            entries.append(_place_clip(sources, shot, cursor, _tolerance(sources)))
        # Preserve a missing shot's slot in an incomplete cut.
        cursor += shot.planned_seconds or 0.0
    # Other clips leave the cut, but the editor still offers to put them back.
    placed = {entry.source_key for entry in entries}
    entries.extend(
        entry.model_copy(update={"enabled": False})
        for entry in current.video_entries
        if entry.source_key not in placed and sources.resolves(entry)
    )
    output = current.output
    if sources.editor.metadata.get("codex_plan_purpose") == "film" and not output.fps:
        # Never derive the planned cut's cadence from one arbitrary input.
        output = output.model_copy(update={"fps": min(sources.frame_rate or 30.0, 120)})
    return EditingManifestV2(
        video_entries=tuple(entries),
        bgm=_place_sound(sources, film.sound),
        output=output,
        timeline_duration_seconds=cursor or None,
        manifest_revision=current.manifest_revision,
    )


def _tolerance(sources: FilmSources) -> float:
    """A planned cut holds the last frame of a clip that ends a moment early."""
    planned = sources.planned and (
        not sources.editor or sources.editor.metadata.get("codex_plan_purpose") == "film"
    )
    return CODEX_CLIP_TOLERANCE if planned else TIMELINE_EPSILON


def _music(sources: FilmSources, shots_with_sound: list[int]) -> FilmSoundV1:
    entry = sources.content.manifest.bgm
    version = sources.version(sources.track_id)
    if not sources.track_id and entry and entry.asset_id:
        version = sources.versions.get(entry.asset_id)
    ready = False
    if version and version.mime_type.startswith("audio/"):
        try:
            path = sources.path(version)
            ready = bool(version.duration_seconds) or sources.probe(path, "audio").has_audio
        except (V2PersistenceError, OSError):
            pass
    on_timeline = bool(
        ready
        and entry
        and entry.enabled
        and entry.volume > 0
        and (not sources.track_id or sources.matches(sources.track_id, entry))
        and sources.audible(version, entry)
        and (
            version.duration_seconds is None
            or (
                entry.trim_start_seconds < version.duration_seconds
                and (entry.trim_end_seconds or 0) <= version.duration_seconds
            )
        )
    )
    return FilmSoundV1(
        music_node_id=sources.track_id,
        music_ready=ready,
        music_on_timeline=on_timeline,
        shots_with_sound=tuple(shots_with_sound),
        silent=not shots_with_sound and not on_timeline,
    )


def _made_at(version: AssetVersionMetadataV2) -> datetime:
    return datetime.fromisoformat(version.created_at.replace("Z", "+00:00"))


def _check_sound(sources: FilmSources, sound: FilmSoundV1, problem: _Report) -> None:
    where = "unfinished, muted, silent or absent from the timeline."
    if sources.track_is_voice:
        if not sound.music_on_timeline:
            problem("voice_missing", f"The planned voice is {where}")
    elif (sources.track_id or sources.audio_mode == "bgm_only") and not sound.music_on_timeline:
        problem("music_missing", f"The planned music is {where}")

    # A file made before another planned sound was finished cannot contain it.
    track = sources.version(sources.track_id)
    for purpose, code in (("voice", "voice_missing"), ("music", "music_missing")):
        others = [sources.version(k) for k, v in sources.mixed_sounds.items() if v == purpose]
        if not others:
            continue
        if None in others:
            problem(code, f"A planned {purpose} is unfinished.")
        elif not track or any(_made_at(other) >= _made_at(track) for other in others):
            problem(
                code,
                "The timeline has one sound track, and its file is older than the planned "
                f"{purpose}. Mix them into one file and submit it to node {sources.track_id}.",
            )
        else:
            problem(
                code,
                f"The timeline has one sound track. Make sure that it contains the {purpose}.",
                severity="notice",
            )


def _check(sources: FilmSources) -> FilmCheckV1:
    problems = []
    shots = []
    missing = []
    audible = []
    cuts = []
    manifest = sources.content.manifest
    entries = [e for e in manifest.video_entries if e.enabled]
    tolerance = _tolerance(sources)

    def problem(
        code: FilmProblemCodeV1,
        message: str,
        number: int | None = None,
        *,
        severity: str = "blocking",
    ) -> None:
        problems.append(
            FilmProblemV1(code=code, severity=severity, shot_number=number, message=message)
        )

    if not sources.sources:
        problem("no_shots", "No storyboard shots or connected video clips were found.")
    for source in sources.sources:
        number = source.number
        entry = next((e for e in entries if sources.matches(source.clip_id, e)), None)
        shot = sources.describe(source, entry)
        shots.append(shot)
        if shot.clip_state != "ready" or not shot.clip_seconds:
            missing.append(number)
            if shot.clip_state in {"working", "waiting"}:
                problem("clip_not_ready", f"Shot {number} has no usable clip yet.", number)
            else:
                problem("clip_missing", f"Shot {number} has no finished clip.", number)
            continue
        if shot.clip_method == "local_composition":
            problem("clip_is_local_composition", f"Shot {number} was composed locally.", number)
        task = sources.submissions.get(shot.clip_version_id)
        if task and task.outdated(source.keyframe_id, sources.version(source.keyframe_id)):
            problem(
                "clip_outdated",
                f"Shot {number} is outdated. Redo the clip with its current keyframe.",
                number,
            )
        if shot.clip_seconds + tolerance < shot.planned_seconds:
            missing.append(number)
            problem("clip_too_short", f"Shot {number} is shorter than planned.", number)
        if not entry or shot.timeline_start_seconds is None or not shot.timeline_seconds:
            problem("clip_not_on_timeline", f"Shot {number} is absent from the cut.", number)
            continue
        if (
            abs(shot.timeline_seconds - shot.planned_seconds) > TIMELINE_EPSILON
            or (entry.trim_end_seconds or 0) > shot.clip_seconds + tolerance
        ):
            problem("clip_length_wrong", f"Shot {number} does not use its planned length.", number)
        cuts.append((shot.timeline_start_seconds, number, shot.timeline_seconds))
        if (
            shot.clip_has_audio
            and entry.preserve_native_audio
            and entry.volume > 0
            and sources.audible(sources.version(shot.clip_node_id), entry)
        ):
            audible.append(number)
        elif number in sources.required_audio_shots:
            problem("sound_missing", f"Shot {number} requires its own sound.", number)

    planned_seconds = sum(s.planned_seconds or 0.0 for s in shots)
    timeline_seconds = sum(seconds for _, _, seconds in cuts)
    extent = manifest.timeline_duration_seconds or 0.0
    if cuts:
        if cuts != sorted(cuts):
            problem("clip_order_wrong", "The timeline does not follow the planned shot order.")
        cursor, gap = 0.0, False
        for start, _, seconds in sorted(cuts):
            gap |= abs(start - cursor) > TIMELINE_EPSILON
            cursor = start + seconds
        if gap or abs(cursor - extent) > TIMELINE_EPSILON:
            problem("timeline_gap", "The timeline has a gap between or around shots.")
    expected = sources.target or planned_seconds
    if shots and (
        abs(timeline_seconds - expected) > TIMELINE_EPSILON
        or abs(extent - expected) > TIMELINE_EPSILON
        or len(entries) != len(cuts)
    ):
        problem("timeline_length_wrong", "The cut does not cover the required film length.")
    sound = _music(sources, audible)
    _check_sound(sources, sound, problem)
    if sound.silent and not any(p.code == "sound_missing" for p in problems):
        problem(
            "sound_missing",
            "No enabled timeline source supplies sound.",
            severity="blocking" if sources.sound_requested else "notice",
        )

    export = sources.export()
    if export:
        if not export.is_current:
            problem(
                "export_outdated", "The export does not match the current cut and input versions."
            )
        if (
            not export.seconds
            or abs(export.seconds - expected) > 1 / (export.frame_rate or 30) + TIMELINE_EPSILON
        ):
            problem(
                "export_length_wrong",
                "The export differs from the required length by more than one frame.",
            )
        state = "preview" if any(p.severity == "blocking" for p in problems) else "final"
    else:
        state = (
            "incomplete" if any(p.severity == "blocking" for p in problems) else "ready_to_export"
        )
        problem("export_missing", "No finished export is available.")
    return FilmCheckV1(
        workflow_id=sources.workflow_id,
        editing_node_id=sources.editor.node_id if sources.editor else None,
        state=state,
        target_seconds=sources.target,
        planned_seconds=planned_seconds,
        timeline_seconds=timeline_seconds,
        shots=tuple(shots),
        missing_shot_numbers=tuple(missing),
        sound=sound,
        problems=tuple(problems),
        export=export,
    )
