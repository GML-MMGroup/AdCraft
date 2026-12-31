"""Read planned shots or director bindings and their current immutable media."""

from __future__ import annotations

from dataclasses import dataclass
from functools import cached_property, lru_cache
from pathlib import Path
import re
import subprocess
from typing import TYPE_CHECKING

from sqlalchemy import select

from app.core.config import Settings
from app.persistence.agent_canvas_codex_plan import active_plan_items, plan_settings
from app.persistence.agent_canvas_node_media import editing_imports
from app.persistence.agent_canvas_result_origin import media_origin
from app.persistence.asset_library_repository import V2AssetLibraryRepository
from app.persistence.errors import V2PersistenceError
from app.persistence.models import (
    AgentCanvasCodexTaskRow as Task,
    AgentCanvasEditingExportCommitRow as Commit,
)
from app.schemas.agent_canvas import CanvasNodeV2, ProjectAssetSummaryV2
from app.schemas.agent_canvas_codex import (
    CodexExecutionMethodV1,
    FilmClipStateV1,
    FilmExportV1,
    FilmHandCutV1,
    FilmShotV1,
)
from app.schemas.agent_canvas_editing import (
    EditingBgmEntryV2,
    EditingExportRuntimeV2,
    EditingNodeContentV2,
    EditingVideoEntryV2,
)
from app.schemas.v2_asset_library import AssetVersionMetadataV2
from app.services.agent_canvas_assets import _asset_summary
from app.services.agent_canvas_composition_renderer import (
    Soundtrack,
    _audio_trim,
    _frame_at,
    native_audio_filters,
    soundtrack_filters,
    soundtrack_input,
)
from app.services.agent_canvas_editing import (
    EditingInputResolver,
    EditingNodeService,
    validate_editing_asset,
)
from app.services.agent_canvas_editor_export_evidence import saved_editor_export, saved_timeline
from app.services.agent_canvas_film_freshness import clip_submissions
from app.services.v2_final_composition_renderer import (
    V2MediaProbe,
    V2MediaProbeResult,
    local_media_input,
)
from app.services.v2_storage_adapter import StorageAdapter

if TYPE_CHECKING:
    from app.api.v2.endpoints.agent_canvas import AgentCanvasRuntime


@dataclass(frozen=True)
class ShotSource:
    number: int
    clip_id: str | None
    keyframe_id: str | None
    seconds: float | None


@lru_cache(maxsize=1024)
def _verify_media(
    root: Path, key: str, sha256: str, file_identity: tuple[int, int, int, int]
) -> None:
    """Cache only successful checks for an unchanged file, only for film polling."""
    if not StorageAdapter(root).content_exists(key, sha256):
        raise OSError("Film source failed its integrity check.")


@lru_cache(maxsize=512)
def _probe_cached(ffprobe_path: str, path: Path, media_type: str) -> V2MediaProbeResult:
    return V2MediaProbe(ffprobe_path=ffprobe_path)(path, media_type)


# The floor for sounds that Codex submits.
AUDIBLE_DB = -70
SAMPLE_RATE = 48000
WITHOUT_SILENCE = (
    f"aresample={SAMPLE_RATE},silenceremove=detection=peak"
    f":start_periods=1:start_threshold={AUDIBLE_DB}dB"
    f":stop_periods=-1:stop_threshold={AUDIBLE_DB}dB:stop_duration=0.1"
)


@dataclass(frozen=True)
class AudioMeasurement:
    audible: bool = False
    # Sound that a mix loses to the cut, the fades or the volume.
    audible_cut_seconds: float = 0.0


@lru_cache(maxsize=256)
def _measure(
    ffmpeg: str, path: Path, chain: str | Soundtrack, mix_duration: float | None = None
) -> AudioMeasurement:
    """Check the rendered signal and any omitted parts of a mix with one FFmpeg call."""
    command = [ffmpeg, "-nostdin", "-hide_banner", "-nostats"]
    before = after = 0.0
    if isinstance(chain, Soundtrack):
        command.extend(soundtrack_input(path))
        chains = {"render": chain.filters}
        if mix_duration:
            # The same part of the mix as it was before the volume and the fades.
            chains["mix"] = _audio_trim(chain.start, chain.end)
            before = chain.start
            after = max(0, mix_duration - chain.end)
            if before:
                chains["head"] = _audio_trim(0, chain.start)
            if after:
                chains["tail"] = _audio_trim(chain.end, None)
            if before or after:
                # Measure cuts against the unlooped original.
                command.extend(local_media_input(path))
    else:
        command.extend(local_media_input(path))
        chains = {"render": chain}
    for label, filters in chains.items():
        source = "1:a:0" if label in ("head", "tail") else "0:a:0"
        stats = (
            f"astats@{label}=measure_perchannel=none:measure_overall=Peak_level+Number_of_samples"
        )
        if mix_duration:
            filters += "," + WITHOUT_SILENCE
        command.extend(["-map", source, "-af", f"{filters},{stats}", "-f", "null", "-"])
    try:
        result = subprocess.run(command, capture_output=True, check=False, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return AudioMeasurement()
    if result.returncode:
        return AudioMeasurement()
    # Named filters report asynchronously.
    peaks = re.findall(rb"astats@(\w+)[^\r\n]*Peak level dB: (-?\d+(?:\.\d+)?)", result.stderr)
    audible = {name for name, value in peaks if float(value) > AUDIBLE_DB}
    lost = (before if b"head" in audible else 0) + (after if b"tail" in audible else 0)
    samples = dict(re.findall(rb"astats@(\w+)[^\r\n]*Number of samples: (\d+)", result.stderr))
    quieter = (int(samples.get(b"mix", 0)) - int(samples.get(b"render", 0))) / SAMPLE_RATE
    # Every fade ends in silence. Only a longer one can take a whole phrase with it.
    lost += quieter if quieter > 0.5 else 0
    return AudioMeasurement(b"render" in audible, round(lost, 2))


def _audible(ffmpeg: str, path: Path, start: float, end: float | None) -> bool:
    return _measure(ffmpeg, path, _audio_trim(start, end)).audible


class FilmSources:
    """Read the visible node outputs and the media used in the cut."""

    def __init__(
        self,
        runtime: AgentCanvasRuntime,
        settings: Settings,
        workflow_id: str,
        editing_node_id: str | None,
    ) -> None:
        self.runtime = runtime
        self.workflow_id = workflow_id
        self.ffmpeg = settings.ffmpeg_path
        self._paths: dict[str, Path] = {}
        self._data_dir = settings.media_data_dir
        self._ffprobe = settings.ffprobe_path
        with runtime.database.engine.connect() as connection:
            self.workflow = runtime.workflows.get_workflow(workflow_id, connection=connection)
            plan = active_plan_items(connection, workflow_id)
            self._editing_imports = editing_imports(connection, workflow_id)
            self.target, self.aspect_ratio = plan_settings(connection, workflow_id)
            self.task_states = dict(
                connection.execute(
                    select(Task.node_id, Task.status)
                    .where(Task.workflow_id == workflow_id)
                    .order_by(Task.attempt_no)
                ).all()
            )
        self.nodes = {node.node_id: node for node in self.workflow.nodes}
        self.plan_keys = {p.item_key for p in plan}
        if editing_node_id is not None:
            if editing_node_id not in self.nodes:
                raise V2PersistenceError("node_not_found", "Node was not found.", stage="film")
            if self.nodes[editing_node_id].node_type != "editing":
                raise V2PersistenceError(
                    "node_type_mismatch", "The selected node is not an Editing node.", stage="film"
                )
        else:
            editing_node_id = next(
                (p.node_id for p in plan if p.purpose == "film" and p.node_id in self.nodes),
                next((n.node_id for n in self.workflow.nodes if n.node_type == "editing"), None),
            )
        self.editor = self.nodes.get(editing_node_id)
        self.content = (
            EditingNodeContentV2.model_validate(self.editor.structured_content)
            if self.editor
            else EditingNodeContentV2()
        )
        controls = {
            c.control: c.value for c in runtime.requirements.get_current(workflow_id).hard_controls
        }
        self.target = self.target or controls.get("duration_seconds")
        self.audio_mode = controls.get("audio_mode")
        self.frame_rate = controls.get("frame_rate")
        self.bindings = {
            b.source.source_node_id: b.binding_id
            for b in self.workflow.bindings
            if b.target_node_id == editing_node_id and b.enabled and b.source.kind == "node_output"
        }
        videos = [
            node_id
            for node_id in self.bindings
            if node_id in self.nodes and self.nodes[node_id].node_type == "video"
        ]
        # The timeline has one sound track. It plays the planned music, the director's
        # music or, without either, a planned voice. Other planned sounds are mixed into it.
        self.stored_manifest = self.content.manifest
        bgm = self.content.manifest.bgm
        sounds = {p.node_id: p.purpose for p in plan if p.purpose in ("music", "voice")}
        music = [key for key, purpose in sounds.items() if purpose == "music"] or [
            key
            for key in self.bindings
            if key in self.nodes and self.nodes[key].creative_role == "bgm"
        ]
        clips = {p.shot_number: p for p in plan if p.purpose == "clip"}
        frames = {p.shot_number: p for p in plan if p.purpose == "keyframe"}
        self.planned = bool(clips or frames)
        if clips or frames:
            self.sources = [
                ShotSource(
                    number,
                    clips[number].node_id if number in clips else None,
                    frames[number].node_id if number in frames else None,
                    (clips.get(number) or frames[number]).shot_seconds,
                )
                for number in sorted(clips.keys() | frames.keys())
            ]
        else:
            self.sources = [
                self._director_shot(number, node_id)
                for number, node_id in enumerate(videos, start=1)
            ]
        self.required_audio_shots = {
            shot.number
            for shot in self.sources
            if shot.clip_id in self.nodes
            and self.nodes[shot.clip_id].parameters.get("generate_audio") is True
        }
        selected = {editing_node_id, *self.bindings, *sounds}
        for shot in self.sources:
            selected.update((shot.clip_id, shot.keyframe_id))
        # Asset-only entries follow the latest ready file even if another node
        # has pinned an earlier take of that same asset.
        asset_ids = {
            self.nodes[key].output_asset_id
            for key in selected
            if key in self.nodes
            and self.nodes[key].output_asset_id
            and (not self.nodes[key].output_asset_version_id or key not in self.bindings)
        }
        asset_ids.update(e.asset_id for e in self.content.manifest.video_entries if e.asset_id)
        if bgm and bgm.asset_id:
            asset_ids.add(bgm.asset_id)
        export = self.content.last_successful_export
        if export and export.output_asset_id:
            asset_ids.add(export.output_asset_id)
        self._library = V2AssetLibraryRepository(runtime.database)
        pinned = [
            node
            for node in self.nodes.values()
            if node.node_id in selected and node.output_asset_id and node.output_asset_version_id
        ]
        self.versions = self._library.find_latest_ready_versions(tuple(asset_ids))
        self._pinned = self._library.find_versions_by_id(
            tuple(node.output_asset_version_id for node in pinned)
        )
        tracks = sorted(music or sounds, key=lambda key: key not in self.bindings)
        if bgm and not music:
            tracks.sort(key=lambda key: not self.matches(key, bgm))
        self.track_id = tracks[0] if tracks else None
        self.track_is_voice = sounds.get(self.track_id) == "voice"
        self.mixed_sounds = {k: v for k, v in sounds.items() if k != self.track_id}
        self.sound_requested = bool(
            self.track_id or self.audio_mode not in (None, "none") or self.required_audio_shots
        )
        self.editing = EditingNodeService(runtime.workflows, self._asset)
        if self.editor:
            self.content = self.editing.content_from_snapshot(self.workflow, self.editor.node_id)
        self.submissions = clip_submissions(runtime.database, workflow_id, self._pinned.values())

    def _director_shot(self, number: int, node_id: str) -> ShotSource:
        node = self.nodes[node_id]
        frames = [
            b.source.source_node_id
            for b in self.workflow.bindings
            if b.target_node_id == node_id
            and b.enabled
            and b.source.kind == "node_output"
            and b.input_role == "image_reference"
            and b.source.source_node_id in self.nodes
        ]
        frame = next(
            (key for key in frames if self.nodes[key].creative_role == "storyboard_sequence"),
            frames[0] if frames else None,
        )
        seconds = next(
            (
                float(value)
                for value in (
                    node.parameters.get("duration_seconds"),
                    node.parameters.get("duration"),
                    node.structured_content.get("duration_seconds"),
                )
                if isinstance(value, (float, int)) and value > 0
            ),
            None,
        )
        return ShotSource(number, node_id, frame, seconds)

    def version(self, node_id: str | None) -> AssetVersionMetadataV2 | None:
        node = self.nodes.get(node_id)
        if not node:
            return None
        version = (
            self._pinned.get(node.output_asset_version_id)
            if node.output_asset_version_id
            else self.versions.get(node.output_asset_id)
        )
        if not version or version.asset_id != node.output_asset_id or version.status != "ready":
            return None
        if node.node_type in ("video", "audio"):
            try:
                validate_editing_asset(
                    self.workflow,
                    self._asset(version.asset_id, node.output_asset_version_id),
                    node.node_type,
                    source=node if not self.editor or node_id in self.bindings else None,
                )
            except (ValueError, V2PersistenceError):
                return None
        return version

    def mixed_sound_hashes(self) -> set[str]:
        """A restore gives the same recording a new version ID."""
        track = self.version(self.track_id)
        ids = track.metadata.get("codex_contains_version_ids") if track else None
        if not isinstance(ids, list):
            return set()
        versions = self._library.find_versions_by_id(
            tuple(key for key in ids if isinstance(key, str))
        )
        return {
            version.sha256
            for version in versions.values()
            if version.source_workflow_id in (None, self.workflow_id)
            and version.status == "ready"
            and version.mime_type.startswith("audio/")
        }

    def path(self, version: AssetVersionMetadataV2) -> Path:
        if version.version_id not in self._paths:
            path = StorageAdapter(self._data_dir).resolve_local_path(version.storage_key)
            stat = path.stat()
            if path.is_symlink() or not path.is_file() or stat.st_size != version.size_bytes:
                raise OSError("Film source is unavailable.")
            identity = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            _verify_media(self._data_dir, version.storage_key, version.sha256, identity)
            self._paths[version.version_id] = path
        return self._paths[version.version_id]

    def probe(self, path: Path, media_type: str) -> V2MediaProbeResult:
        return _probe_cached(self._ffprobe, path, media_type)

    def disconnected(self, node_id: str | None) -> bool:
        if not self.editor or not node_id or node_id in self.bindings:
            return False
        detached = self.editor.metadata.get("_detached_editing_inputs", {})
        return node_id in detached.get("sources", {}).values()

    def reference(self, node_id: str) -> dict[str, str]:
        if node_id in self.bindings:
            return {"binding_id": self.bindings[node_id]}
        return {"asset_id": self.nodes[node_id].output_asset_id}

    def matches(self, node_id: str | None, entry: EditingVideoEntryV2 | EditingBgmEntryV2) -> bool:
        if entry.binding_id:
            return self.bindings.get(node_id) == entry.binding_id
        version = self.version(node_id)
        current = self.versions.get(entry.asset_id)
        return bool(version and current and version.version_id == current.version_id)

    def resolves(self, entry: EditingVideoEntryV2 | EditingBgmEntryV2) -> bool:
        """Say whether an entry of the timeline still has its source on the canvas."""
        if entry.binding_id:
            return entry.binding_id in self.bindings.values()
        return entry.asset_id in self.versions

    def _clip_state(self, node: CanvasNodeV2 | None) -> FilmClipStateV1:
        if not node:
            return "missing"
        if node.output_asset_id:
            return "ready" if self.version(node.node_id) else "waiting"
        status = self.task_states.get(node.node_id)
        if status is None:
            status = node.latest_attempt.status if node.latest_attempt else node.status
        if status in {"blocked", "failed", "cancelled"}:
            return status
        if status in {"claimed", "publishing", "working", "running"}:
            return "working"
        if status in {"waiting", "queued"}:
            return "waiting"
        return "missing"

    def _method(self, version: AssetVersionMetadataV2) -> CodexExecutionMethodV1 | None:
        if version.metadata.get("codex_preview_only") is True:
            return "local_composition"
        execution = version.metadata.get("codex_execution") or version.metadata.get("execution")
        method = execution.get("method") if isinstance(execution, dict) else None
        if task := self.submissions.get(version.version_id):
            method = task.method or method
        return (
            method
            if method in ("native_tool", "local_composition", "user_file", "model_text")
            else None
        )

    def describe(self, source: ShotSource, entry: EditingVideoEntryV2 | None) -> FilmShotV1:
        clip = self.nodes.get(source.clip_id)
        keyframe = self.nodes.get(source.keyframe_id)
        version = self.version(source.clip_id)
        image = self.version(source.keyframe_id)
        state = self._clip_state(clip)
        seconds, has_audio = None, None
        if version:
            seconds = version.duration_seconds
            facts = version.metadata.get("published_media_facts")
            if isinstance(facts, dict):
                has_audio = facts.get("has_audio")
            try:
                path = self.path(version)
                if not seconds or has_audio is None:
                    measured = self.probe(path, "video")
                    seconds, has_audio = measured.duration_seconds, measured.has_audio
                    if measured.error or not measured.width or not seconds:
                        state = "waiting"
            except (V2PersistenceError, OSError):
                state = "waiting"
        duration = None
        if entry and (entry.trim_end_seconds or seconds):
            duration = (entry.trim_end_seconds or seconds) - entry.trim_start_seconds
        return FilmShotV1(
            number=source.number,
            title=(clip.title if clip else keyframe.title if keyframe else f"Shot {source.number}")[
                :400
            ],
            planned_seconds=source.seconds or seconds,
            keyframe_node_id=source.keyframe_id,
            keyframe_version_id=image.version_id if image else None,
            clip_node_id=source.clip_id,
            clip_state=state,
            clip_version_id=version.version_id if version else None,
            clip_seconds=seconds if seconds and seconds > 0 else None,
            clip_has_audio=has_audio,
            clip_origin=(
                "editing_export"
                if (source.clip_id, version.version_id) in self._editing_imports
                else media_origin(version.provider, version.metadata)
            )
            if version
            else None,
            clip_method=self._method(version) if version else None,
            timeline_start_seconds=entry.timeline_start_seconds if entry else None,
            timeline_seconds=duration if duration and duration > 0 else None,
        )

    @cached_property
    def _timeline_fps(self) -> float:
        """The renderer inherits the first enabled clip's rate when no rate was set."""
        manifest = self.content.manifest
        if manifest.output.fps:
            return manifest.output.fps
        sources = {binding: node for node, binding in self.bindings.items()}
        for entry in manifest.video_entries:
            if not entry.enabled:
                continue
            version = (
                self.version(sources.get(entry.binding_id))
                if entry.binding_id
                else self.versions.get(entry.asset_id)
            )
            if version:
                try:
                    return self.probe(self.path(version), "video").fps or 30.0
                except (OSError, V2PersistenceError):
                    continue
        return 30.0

    def audible(self, version: AssetVersionMetadataV2) -> bool:
        return _audible(self.ffmpeg, self.path(version), 0.0, version.duration_seconds)

    def native_audible(
        self, version: AssetVersionMetadataV2, entry: EditingVideoEntryV2, seconds: float
    ) -> bool:
        fps = self._timeline_fps
        start = entry.timeline_start_seconds or 0.0
        end = start + seconds
        stop = min(end, self.content.manifest.timeline_duration_seconds or end)
        filters = native_audio_filters(entry, _frame_at(start, fps), _frame_at(stop, fps), fps)
        return bool(filters and _measure(self.ffmpeg, self.path(version), filters).audible)

    def soundtrack(
        self, version: AssetVersionMetadataV2, entry: EditingBgmEntryV2
    ) -> AudioMeasurement:
        length = self.content.manifest.timeline_duration_seconds
        if not length:
            return AudioMeasurement()
        track = soundtrack_filters(entry, length, self._timeline_fps)
        path = self.path(version)
        duration = None
        if self.mixed_sounds and version.metadata.get("codex_contains_version_ids"):
            duration = version.duration_seconds or self.probe(path, "audio").duration_seconds
            if not duration:
                return AudioMeasurement()
        return _measure(self.ffmpeg, path, track, duration)

    def _asset(self, asset_id: str, version_id: str | None = None) -> ProjectAssetSummaryV2:
        version = self._pinned[version_id] if version_id else self.versions[asset_id]
        return _asset_summary(
            version,
            project_id=self.workflow.project_id
            if version.source_workflow_id == self.workflow_id
            else None,
            workflow_id=version.source_workflow_id,
        )

    def hand_cut(self) -> FilmHandCutV1 | None:
        if not self.editor or "cutia_editor_v1" not in self.editor.parameters:
            return None
        state = self.editor.parameters["cutia_editor_v1"]
        baseline = saved_timeline(self.editor)
        if baseline is not None and state.get("automatic") is True:
            return None
        saved = saved_editor_export(self.editor, allow_copy=True)
        if not saved:
            return FilmHandCutV1()
        stale = FilmHandCutV1(export_asset_id=saved.asset_id)
        manifest = self.content.manifest
        if (
            not baseline
            or saved.has_unexported_changes
            or baseline["revision"] != manifest.manifest_revision
        ):
            return stale
        # A browser upload identifies the original file, never a subsequent take.
        version = self._library.find_latest_ready_versions((saved.asset_id,)).get(saved.asset_id)
        if (
            not version
            or version.source_workflow_id != self.workflow_id
            or version.version_no != 1
            or version.metadata.get("source_type") != "upload"
            or not version.mime_type.startswith("video/")
        ):
            return stale
        try:
            self.path(version)
        except (OSError, V2PersistenceError):
            return stale
        if not self._knows_inputs(baseline["clips"]):
            return stale
        return FilmHandCutV1(export_asset_id=saved.asset_id, export_is_current=True)

    def _knows_inputs(self, clips: list[dict]) -> bool:
        # The baseline includes assembly inputs even if a person removed them from the scene.
        manifest = self.content.manifest
        sources = {binding: node for node, binding in self.bindings.items()}
        expected = {}
        for entry in (*manifest.video_entries, manifest.bgm):
            if not entry or not entry.enabled:
                continue
            version = (
                self.version(sources.get(entry.binding_id))
                if entry.binding_id
                else self.versions.get(entry.asset_id)
            )
            if not version:
                return False
            expected[entry.binding_id or entry.asset_id] = (version.asset_id, version.version_id)
        return len(clips) == len(expected) and expected == {
            clip["referenceId"]: (clip["assetId"], clip.get("versionId"))
            for clip in clips
            if not clip.get("waiting")
        }

    def _is_current(self, export: EditingExportRuntimeV2) -> bool:
        # Resolve using this check's verified versions. The normal export path
        # independently verifies its inputs before rendering and publication.
        resolver = EditingInputResolver(
            self.runtime.workflows,
            self._asset,
            lambda key, version: self.path(
                self._pinned[version] if version in self._pinned else self.versions[key]
            ),
        )
        manifest = self.content.manifest
        try:
            inputs = resolver.resolve_snapshot(self.workflow, self.editor.node_id, manifest)
        except V2PersistenceError:
            return False
        return self.runtime.editing_exports.is_current(export, manifest, inputs)

    def exporting(self) -> bool:
        if not self.editor:
            return False
        active = self.runtime.editing_export_repository.find_active(
            self.workflow_id, self.editor.node_id
        )
        return active is not None and self._is_current(active)

    def export(self) -> FilmExportV1 | None:
        export = self.content.last_successful_export
        if not export or not self.editor or not export.output_asset_id:
            return None
        with self.runtime.database.engine.connect() as connection:
            published_id = connection.execute(
                select(Commit.version_id).where(
                    Commit.export_id == export.export_id,
                    Commit.asset_id == export.output_asset_id,
                )
            ).scalar_one_or_none()
        version = (
            self.version(self.editor.node_id)
            if self.editor.output_asset_id == export.output_asset_id
            else self.versions.get(export.output_asset_id)
        )
        if not version:
            return None
        try:
            self.path(version)
        except (V2PersistenceError, OSError):
            return None
        current = (
            version.version_id == published_id
            and self.editor.output_asset_id == export.output_asset_id
            and self._is_current(export)
        )
        facts = version.metadata.get("published_media_facts", {})
        return FilmExportV1(
            export_id=export.export_id,
            node_id=next(
                (
                    node.node_id
                    for node in self.nodes.values()
                    if node.node_type == "video"
                    and node.output_asset_id == version.asset_id
                    and node.output_asset_version_id == version.version_id
                ),
                self.editor.node_id,
            ),
            asset_id=version.asset_id,
            version_id=version.version_id,
            seconds=version.duration_seconds,
            frame_rate=facts.get("frame_rate") if isinstance(facts, dict) else None,
            is_current=current,
            created_at=export.finished_at,
        )
