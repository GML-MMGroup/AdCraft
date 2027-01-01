import type { TProject } from "../../../../../vendor/cutia/src/types/project";
import type { TimelineElement, TimelineTrack, VideoElement, UploadAudioElement } from "../../../../../vendor/cutia/src/types/timeline";
import type { AgentCanvasWorkflowV2, CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../../types-v2.ts";
import { mediaAssetContentPath, mediaAssetPosterPath } from "../../../../workflow/mediaPreview.ts";
import { canvasNodeDisplayName } from "../../canvas/canvasNodeDisplayName.ts";
import { normalizeEditingNodeContentV2 } from "../../model/normalizers.ts";
import { buildEditingInputs } from "../editingModel.ts";
import { buildPlayableEditingSequence } from "../editingPlayableSequence.ts";
import { mediaFor, mergeTimeline } from "./mergeTimeline.ts";

export type CutiaProject = TProject;
export interface CutiaMedia {
  id: string;
  assetId: string;
  versionId?: string;
  name: string;
  type: "video" | "audio" | "image";
  url: string;
  mimeType: string;
  duration?: number;
  width?: number;
  height?: number;
  thumbnailUrl?: string;
}

export type AssemblyTiming = Pick<TimelineElement, "id" | "startTime" | "duration" | "trimStart" | "trimEnd"> & {
  scale?: number;
  muted?: boolean;
};

export interface CutiaManifest {
  revision: number;
  clips: { referenceId: string; sourceNodeId?: string; assetId: string; versionId?: string; waiting?: true }[];
  timing?: AssemblyTiming[];
  // The length that assembly gave the cut, or zero once somebody made the empty end longer.
  length?: number;
}

export interface CutiaSnapshot {
  schemaVersion: 1;
  project: CutiaProject;
  media: CutiaMedia[];
  // References placed by assembly, including clips later removed by hand.
  manifest?: CutiaManifest;
}

export interface CutiaSavedState {
  automatic?: boolean;
  snapshot: CutiaSnapshot;
  export?: { assetId: string; filename: string; snapshotKey: string };
}

export const CUTIA_PROJECT_KEY = "cutia_editor_v1";

interface CutiaMediaOptions {
  id?: string;
  nodes?: readonly CanvasNodeV2[];
  nodeName?: (node: CanvasNodeV2) => string;
}

export function cutiaMediaFromAsset(asset: ProjectAssetSummaryV2, options: CutiaMediaOptions = {}): CutiaMedia {
  const node = options.nodes?.find(candidate => candidate.output_asset_id === asset.asset_id
    && asset.version_id && candidate.output_asset_version_id === asset.version_id)
    ?? options.nodes?.find(candidate => candidate.node_id === asset.source_node_id)
    ?? options.nodes?.find(candidate => candidate.output_asset_id === asset.asset_id);
  return {
    id: options.id ?? asset.asset_id, assetId: asset.asset_id, versionId: asset.version_id ?? undefined,
    name: node ? options.nodeName?.(node) ?? canvasNodeDisplayName(node) : asset.display_name, type: asset.media_type,
    url: asset.version_id ? mediaAssetContentPath(asset) : `/api/v2/assets/${encodeURIComponent(asset.asset_id)}/content`, mimeType: asset.mime_type,
    duration: asset.duration_seconds ?? undefined,
    width: asset.width ?? undefined, height: asset.height ?? undefined,
    thumbnailUrl: asset.media_type === "video" || asset.media_type === "image"
      ? mediaAssetPosterPath(asset) || undefined : undefined,
  };
}

export function availableCutiaMedia(workflow: AgentCanvasWorkflowV2, current: CutiaMedia[], nodeName: CutiaMediaOptions["nodeName"]) {
  const media = [...current];
  for (const asset of workflow.assets) {
    if (asset.status === "ready") mediaFor(media, cutiaMediaFromAsset(asset, { nodes: workflow.nodes, nodeName }));
  }
  return media.slice(current.length);
}

// The server returns a saved project with sorted fields, so their order must not count as a change.
function sortFields(_name: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1));
}

export function savedCutKey(node: CanvasNodeV2) {
  return JSON.stringify(node.parameters[CUTIA_PROJECT_KEY], sortFields);
}

export function snapshotKey(snapshot: CutiaSnapshot): string {
  // Metadata timestamps and viewport movements do not invalidate a rendered film.
  return JSON.stringify({
    scenes: snapshot.project.scenes.map(({ id, tracks }) => ({ id, tracks })),
    currentSceneId: snapshot.project.currentSceneId,
    settings: snapshot.project.settings,
    media: snapshot.media.map(({ id, assetId, versionId }) => ({ id, assetId, versionId })),
  }, sortFields);
}

/** Exports saved by earlier versions have the fields in the order in which the editor made them. */
export function savedSnapshotKey(key: string): string {
  try { return JSON.stringify(JSON.parse(key), sortFields); }
  catch { return key; }
}

export function isCutiaSnapshot(value: unknown): value is CutiaSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as CutiaSnapshot;
  return snapshot.schemaVersion === 1 && Array.isArray(snapshot.media)
    && snapshot.media.every((item) => item && typeof item.id === "string"
      && typeof item.assetId === "string" && typeof item.url === "string"
      && ["video", "audio", "image"].includes(item.type))
    && Boolean(snapshot.project?.metadata?.id)
    && Number.isFinite(snapshot.project?.settings?.fps)
    && Number.isFinite(snapshot.project?.settings?.canvasSize?.width)
    && Number.isFinite(snapshot.project?.settings?.canvasSize?.height)
    && Array.isArray(snapshot.project.scenes)
    && snapshot.project.scenes.some((scene) => scene.id === snapshot.project.currentSceneId)
    && snapshot.project.scenes.every((scene) => Array.isArray(scene.tracks)
      && scene.tracks.every((track) => Array.isArray(track.elements)
        && track.elements.every((element) => typeof element.id === "string"
          && Number.isFinite(element.startTime) && element.startTime >= 0
          && Number.isFinite(element.duration) && element.duration >= 0)));
}

export function savedCutiaState(node: CanvasNodeV2): CutiaSavedState | null {
  const value = node.parameters?.[CUTIA_PROJECT_KEY];
  if (value == null) return null;
  const state = value as CutiaSavedState;
  const manifest = state.snapshot?.manifest;
  if (!isCutiaSnapshot(state.snapshot) || (manifest !== undefined && (
    !Number.isSafeInteger(manifest?.revision) || !Array.isArray(manifest.clips)
    || !manifest.clips.every(clip => typeof clip?.referenceId === "string" && typeof clip.assetId === "string"
      && (clip.sourceNodeId === undefined || typeof clip.sourceNodeId === "string"))
    || (manifest.timing !== undefined && (!Array.isArray(manifest.timing)
      || !manifest.timing.every(item => typeof item?.id === "string"
        && [item.startTime, item.duration, item.trimStart, item.trimEnd].every(n => Number.isFinite(n) && n >= 0))))
    || !(manifest.length === undefined || manifest.length >= 0)
  ))) throw new Error("The saved editing project could not be read.");
  return state;
}

export function initialCutiaSnapshot(
  workflow: AgentCanvasWorkflowV2, node: CanvasNodeV2,
  nodeName?: CutiaMediaOptions["nodeName"],
): CutiaSnapshot {
  const mediaOptions = { nodes: workflow.nodes, nodeName };
  const state = savedCutiaState(node);
  const saved = state?.snapshot;
  if (!saved || (state.automatic === true && node.structured_content?.manifest)) {
    return automaticCutiaSnapshot(workflow, node, nodeName);
  }
  // A file can also have been placed by hand, independently of its connected shot.
  const personal = new Set<string>();
  for (const scene of saved.project.scenes) for (const track of scene.tracks) for (const item of track.elements) {
    if ("mediaId" in item && !item.referenceId && !item.id.startsWith("bgm:")) personal.add(item.mediaId);
  }
  const restored = {
    ...saved,
    media: saved.media.map(media => {
      const connected = !personal.has(media.id) && saved.manifest?.clips.some(clip =>
        clip.assetId === media.assetId && (!clip.versionId || clip.versionId === media.versionId));
      const asset = workflow.assets.find(candidate => candidate.asset_id === media.assetId && candidate.version_id === media.versionId)
        ?? ((!media.versionId || connected) && workflow.assets.find(candidate => candidate.asset_id === media.assetId));
      return asset ? cutiaMediaFromAsset(asset, { ...mediaOptions, id: media.id }) : media;
    }),
  };
  if (!node.structured_content?.manifest) return restored;
  return buildSnapshot(workflow, node, nodeName, restored);
}

export function automaticCutiaSnapshot(
  workflow: AgentCanvasWorkflowV2, node: CanvasNodeV2, nodeName?: CutiaMediaOptions["nodeName"],
) {
  return buildSnapshot(workflow, node, nodeName);
}

function buildSnapshot(
  workflow: AgentCanvasWorkflowV2, node: CanvasNodeV2, nodeName?: CutiaMediaOptions["nodeName"],
  restored?: CutiaSnapshot,
): CutiaSnapshot {
  const mediaOptions = { nodes: workflow.nodes, nodeName };
  if (node.structured_content?.manifest === undefined) throw new Error("This Editing node does not yet contain a composition manifest.");
  const content = normalizeEditingNodeContentV2(node.structured_content);
  const inputs = buildEditingInputs(workflow, node.node_id, content);
  const sequence = buildPlayableEditingSequence(inputs.videos, content.manifest.timeline_duration_seconds);
  const bgm = inputs.bgm?.entry.enabled && inputs.bgm.asset?.status === "ready" && inputs.bgm.asset.media_url
    ? inputs.bgm : null;
  const sources = new Set([...inputs.videos.map(input => input.asset), inputs.bgm?.asset]);
  const media: CutiaMedia[] = [];
  const mediaIds = new Map<ProjectAssetSummaryV2, string>();
  for (const asset of workflow.assets) {
    if (sources.has(asset) && asset.status === "ready" && asset.media_url) {
      mediaIds.set(asset, mediaFor(media, cutiaMediaFromAsset(asset, mediaOptions)).id);
    }
  }
  const first = sequence.videos[0]?.asset;
  const resolution = content.manifest.output.resolution?.match(/^(\d+)x(\d+)$/);
  const ratio = content.manifest.output.aspect_ratio?.split(":").map(Number);
  const height = resolution ? Number(resolution[2]) : first?.height || 1080;
  const width = resolution ? Number(resolution[1]) : ratio?.length === 2 && ratio.every(n => n > 0)
    ? Math.round(height * ratio[0] / ratio[1] / 2) * 2 : first?.width || 1920;
  const tracks: TimelineTrack[] = [{ id: "main-video", name: "Video", type: "video", isMain: true, muted: false, hidden: false, elements: [] }];
  const videoTrack = tracks[0];
  if (videoTrack.type !== "video") throw new Error("Missing video track.");
  const nativeAudio: UploadAudioElement[] = [];
  sequence.segments.forEach((segment) => {
    const input = sequence.videos.find((candidate) => candidate.referenceId === segment.referenceId);
    if (!input?.asset) return;
    const asset = input.asset;
    // A redrawn connection gets a new ID. The shot and its split pieces keep theirs.
    const referenceId = input.node?.node_id ?? input.referenceId;
    const duration = segment.sourceEnd - segment.sourceStart;
    const separateAudio = input.entry.preserve_native_audio && input.entry.volume !== 1;
    const scale = input.entry.fit_mode === "fill" && asset.width && asset.height
      ? Math.max(width / asset.width, height / asset.height) / Math.min(width / asset.width, height / asset.height) : 1;
    const element: VideoElement = {
      id: `video:${referenceId}`, referenceId, type: "video", name: input.node?.title || asset.display_name,
      mediaId: mediaIds.get(asset)!, startTime: segment.timelineStart, duration,
      trimStart: segment.sourceStart, trimEnd: Math.max(0, (asset.duration_seconds || segment.sourceEnd) - segment.sourceEnd),
      muted: !input.entry.preserve_native_audio || separateAudio,
      transform: { scale, position: { x: 0, y: 0 }, rotate: 0 }, opacity: 1,
    };
    videoTrack.elements.push(element);
    if (separateAudio) nativeAudio.push({
      id: `audio:${referenceId}`, referenceId, type: "audio", sourceType: "upload", name: element.name,
      mediaId: element.mediaId, startTime: element.startTime, duration, trimStart: element.trimStart,
      trimEnd: element.trimEnd, volume: input.entry.volume,
    });
  });
  if (nativeAudio.length) tracks.push({ id: "native-audio", name: "Original audio", type: "audio", muted: false, elements: nativeAudio });
  if (bgm?.asset) {
    const sourceDuration = bgm.asset.duration_seconds || sequence.duration;
    const elements: UploadAudioElement[] = [];
    let time = 0;
    let sourceStart = bgm.entry.trim_start_seconds;
    const sourceEnd = bgm.entry.trim_end_seconds ?? sourceDuration;
    while (time < sequence.duration && sourceEnd > sourceStart && elements.length < 1000) {
      const duration = Math.min(sourceEnd - sourceStart, sequence.duration - time);
      elements.push({ id: `bgm:${elements.length}`, name: bgm.asset.display_name, type: "audio", sourceType: "upload",
        referenceId: bgm.node?.node_id ?? bgm.referenceId, mediaId: mediaIds.get(bgm.asset)!,
        startTime: time, duration, trimStart: sourceStart,
        trimEnd: Math.max(0, sourceDuration - sourceStart - duration), volume: bgm.entry.volume });
      time += duration;
      if (bgm.entry.trim_end_seconds !== null) break;
      sourceStart = 0;
    }
    tracks.push({ id: "bgm", name: "BGM", type: "audio", muted: false, elements });
  }
  // Cutia derives duration from its elements. Preserve an existing empty tail as
  // an editable, transparent spacer instead of silently shortening the film.
  const lastEnd = Math.max(0, ...tracks.flatMap(track => track.elements.map(element => element.startTime + element.duration)));
  if (sequence.duration > lastEnd + 0.001) tracks.push({ id: "timeline-duration", type: "text", name: "Timeline duration", hidden: true,
    elements: [{ type: "text", fontSize: 15, fontFamily: "Arial", color: "#ffffff", backgroundColor: "transparent", textAlign: "center", fontWeight: "normal", fontStyle: "normal", textDecoration: "none", trimStart: 0, trimEnd: 0, transform: { scale: 1, position: { x: 0, y: 0 }, rotate: 0 }, id: "timeline-tail", name: "Empty tail", content: "", startTime: lastEnd, duration: sequence.duration - lastEnd, opacity: 0 }] });
  const manifest: Required<CutiaManifest> = {
    revision: content.manifest.manifest_revision,
    clips: [...sequence.videos, bgm]
      .flatMap(input => input?.asset ? [{ referenceId: input.referenceId, sourceNodeId: input.node?.node_id,
        assetId: input.asset.asset_id, versionId: input.asset.version_id ?? undefined }] : []),
    timing: tracks.flatMap(track => track.elements.map(item => ({
      id: item.id, startTime: item.startTime, duration: item.duration, trimStart: item.trimStart, trimEnd: item.trimEnd,
      ...(item.type === "video" && { scale: item.transform.scale, muted: item.muted }),
    }))),
    length: sequence.duration,
  };
  if (restored) {
    // An enabled source can be temporarily unavailable while being replaced.
    // Keep its last placement until we can compare it with the new source.
    const waiting = sequence.inactiveVideos.filter(input => input.entry.enabled).map(input => input.referenceId);
    if (!bgm && inputs.bgm?.entry.enabled) waiting.push(inputs.bgm.referenceId);
    for (const referenceId of waiting) {
      const prior = restored.manifest?.clips.find(clip => clip.referenceId === referenceId);
      if (!prior) continue;
      manifest.clips.push({ ...prior, waiting: true });
      const id = prior.sourceNodeId ?? referenceId;
      manifest.timing.push(...(restored.manifest?.timing ?? []).filter(item =>
        referenceId === inputs.bgm?.referenceId ? item.id.startsWith("bgm:")
          : item.id === `video:${id}` || item.id === `audio:${id}`).map(item => ({ ...item })));
    }
    return mergeTimeline(restored, manifest, tracks, media);
  }
  const now = new Date(node.created_at);
  const scene = { id: "main-scene", name: "Main scene", isMain: true, tracks, bookmarks: [], createdAt: now, updatedAt: now };
  return { schemaVersion: 1, media, manifest, project: {
    metadata: { id: `${workflow.workflow_id}:${node.node_id}`, name: node.title || "Composition", duration: sequence.duration, createdAt: now, updatedAt: now },
    scenes: [scene], currentSceneId: scene.id, version: 3,
    settings: { fps: content.manifest.output.fps || 30, canvasSize: { width, height }, originalCanvasSize: { width, height }, background: { type: "color", color: "#000000" } },
  } };
}

/** Report unavailable source videos when importing a legacy edit. */
export function legacyMigrationNotes(workflow: AgentCanvasWorkflowV2, node: CanvasNodeV2): string[] {
  if (savedCutiaState(node)) return [];
  const content = normalizeEditingNodeContentV2(node.structured_content);
  const inputs = buildEditingInputs(workflow, node.node_id, content);
  const notes: string[] = [];
  if (inputs.videos.some(input => input.entry.enabled && (input.asset?.status !== "ready" || !input.asset?.media_url))) {
    notes.push("Some source videos are not ready and have not been added to this timeline.");
  }
  return notes;
}
