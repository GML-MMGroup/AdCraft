"""Verify and assemble a film without starting an export or running any node."""

from __future__ import annotations

from typing import TYPE_CHECKING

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
    FilmSoundV1,
)
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingManifestV2,
    EditingVideoEntryV2,
)
from app.services.agent_canvas_codex_plan import apply_plan
from app.services.agent_canvas_editing import CODEX_CLIP_TOLERANCE
from app.services.agent_canvas_editing_timeline import TIMELINE_EPSILON
from app.services.agent_canvas_film_sources import FilmSources

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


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
            ids = [s.clip_node_id for s in film.shots] + [sources.music_id]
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


def _assemble(sources: FilmSources, film: FilmCheckV1) -> EditingManifestV2:
    entries = []
    cursor = 0.0
    for shot in film.shots:
        if shot.number not in film.missing_shot_numbers:
            entries.append(
                EditingVideoEntryV2(
                    **sources.reference(shot.clip_node_id),
                    timeline_start_seconds=cursor,
                    trim_end_seconds=shot.planned_seconds,
                )
            )
        # Preserve a missing shot's slot in an incomplete cut.
        cursor += shot.planned_seconds or 0.0
    music = None
    if film.sound.music_ready and film.sound.music_node_id:
        music = EditingBgmEntryV2(**sources.reference(film.sound.music_node_id))
    elif not film.sound.music_node_id:
        music = sources.content.manifest.bgm
    current = sources.content.manifest
    output = current.output
    if sources.editor.metadata.get("codex_plan_purpose") == "film" and not output.fps:
        # Never derive the planned cut's cadence from one arbitrary input.
        output = output.model_copy(update={"fps": min(sources.frame_rate or 30.0, 120)})
    return EditingManifestV2(
        video_entries=tuple(entries),
        bgm=music,
        output=output,
        timeline_duration_seconds=cursor or None,
        manifest_revision=current.manifest_revision,
    )


def _music(sources: FilmSources, shots_with_sound: list[int]) -> FilmSoundV1:
    entry = sources.content.manifest.bgm
    effective_id = sources.music_id or sources.voice_id
    version = sources.version(effective_id)
    if not effective_id and entry and entry.asset_id:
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
        and (not effective_id or sources.matches(effective_id, entry))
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
        music_node_id=effective_id,
        music_ready=ready,
        music_on_timeline=on_timeline,
        shots_with_sound=tuple(shots_with_sound),
        silent=not shots_with_sound and not on_timeline,
    )


def _check(sources: FilmSources) -> FilmCheckV1:
    problems = []
    shots = []
    missing = []
    audible = []
    cuts = []
    manifest = sources.content.manifest
    entries = [e for e in manifest.video_entries if e.enabled]
    planned = sources.planned and (
        not sources.editor or sources.editor.metadata.get("codex_plan_purpose") == "film"
    )
    tolerance = CODEX_CLIP_TOLERANCE if planned else TIMELINE_EPSILON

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
        if task and task.outdated(shot):
            missing.append(number)
            problem(
                "clip_not_ready",
                f"Shot {number} is outdated. Redo the clip with its current keyframe.",
                number,
            )
        if shot.clip_seconds + tolerance < shot.planned_seconds:
            if number not in missing:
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
    if sources.music_id and sources.voice_id:
        problem(
            "music_missing",
            "Voice and music must be mixed into one file, submitted to the music node, and the voice node removed from the canvas.",
        )
    elif sources.multiple_tracks:
        problem(
            "sound_missing",
            "The timeline has one sound track. Mix the planned tracks into one file, submit it to one audio node and remove the others.",
        )
    elif sources.voice_id and not sound.music_on_timeline:
        problem(
            "sound_missing",
            "The planned voice is unfinished, muted, silent or absent from the timeline.",
        )
    elif (sources.music_id or sources.audio_mode == "bgm_only") and not sound.music_on_timeline:
        problem(
            "music_missing", "The planned music is unfinished, muted or absent from the timeline."
        )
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
