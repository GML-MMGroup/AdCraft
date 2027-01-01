import type { AudioElement, AudioTrack, TextTrack, TimelineElement, TimelineTrack, VideoTrack } from "../../../../../vendor/cutia/src/types/timeline";
import type { AssemblyTiming, CutiaManifest, CutiaMedia, CutiaSnapshot } from "./project.ts";
import { gaps, identifyPieces, keepDigits, placeSequence, sameTrim, type Times } from "./mainSequence.ts";

type Clip = VideoTrack["elements"][number];

function followPictures(
  tracks: TimelineTrack[], old: Clip[], main: VideoTrack, before: Map<string, AssemblyTiming>,
  after: Map<string, AssemblyTiming>, original: AudioTrack | undefined, automaticMusic: boolean,
) {
  const pictures = new Map(main.elements.map(clip => [clip.id, clip]));
  function moveWithHost(item: TimelineElement) {
    const host = old.find(clip => item.startTime >= clip.startTime && item.startTime < clip.startTime + clip.duration);
    const picture = host && pictures.get(host.id);
    if (picture) item.startTime = picture.startTime + (item.startTime - host.startTime);
  }
  for (const track of tracks) {
    if (track === main || track.id === "timeline-duration" || track.id === "native-audio"
      || (automaticMusic && track.id === "bgm")) continue;
    track.elements.forEach(moveWithHost);
  }

  const native = tracks.find((track): track is AudioTrack => track.id === "native-audio" && track.type === "audio");
  if (!native && !original) return;
  const audio = native ?? { ...original!, elements: [] };
  const added = original?.elements.filter(item => !before.has(item.id) && !audio.elements.some(sound => sound.id === item.id)) ?? [];
  const actual = gaps(audio.elements);
  const baseline = gaps([...before.values()].filter(item => item.id.startsWith("audio:")));
  const recordings = [...audio.elements, ...added];
  audio.elements = recordings.flatMap((item): AudioElement[] => {
    const ref = item.referenceId;
    const host = old.find(clip => clip.referenceId === ref && item.startTime === clip.startTime);
    const separate = recordings.some(other => other !== item && other.referenceId === ref);
    const linked = added.includes(item) || (sameTrim(item, before.get(item.id))
      && actual.get(item.id)?.gap === baseline.get(item.id)?.gap)
      || sameTrim(item, host);
    if (!ref || !linked) {
      moveWithHost(item);
      return [item];
    }
    if (after.has("video:" + ref) && !after.has("audio:" + ref)) return [];
    // A picture-only split can leave one continuous recording under both halves.
    const parts: AudioElement[] = [];
    for (const picture of main.elements) {
      if (picture.referenceId !== ref || (separate && picture.id !== host?.id)) continue;
      const { startTime, duration, trimStart, trimEnd } = picture;
      const last = parts.at(-1);
      if (last && startTime === last.startTime + last.duration && trimStart === last.trimStart + last.duration) {
        last.duration += duration;
        last.trimEnd = trimEnd;
      } else {
        parts.push({ ...item, id: last ? item.id + ":" + picture.id : item.id, startTime, duration, trimStart, trimEnd });
      }
    }
    return parts;
  }).sort((a, b) => a.startTime - b.startTime);
  if (!native && audio.elements.length) tracks.splice(tracks.indexOf(main) + 1, 0, audio);
  if (native && !audio.elements.length) tracks.splice(tracks.indexOf(native), 1);
}

export function mediaFor(media: CutiaMedia[], source: CutiaMedia) {
  const item = media.find(entry => entry.assetId === source.assetId && entry.versionId === source.versionId);
  if (item) return item;
  const added = { ...source };
  while (media.some(entry => entry.id === added.id)) added.id += "-new";
  media.push(added);
  return added;
}

function endOf(items: AssemblyTiming[]) {
  return Math.max(0, ...items.map(item => item.startTime + item.duration));
}

// Cutia derives duration from its elements. Preserve an existing empty tail as
// an editable, transparent spacer instead of silently shortening the film.
export function emptyTail(startTime: number, duration: number): TextTrack {
  return { id: "timeline-duration", type: "text", name: "Timeline duration", hidden: true,
    elements: [{ type: "text", fontSize: 15, fontFamily: "Arial", color: "#ffffff", backgroundColor: "transparent", textAlign: "center", fontWeight: "normal", fontStyle: "normal", textDecoration: "none", trimStart: 0, trimEnd: 0, transform: { scale: 1, position: { x: 0, y: 0 }, rotate: 0 }, id: "timeline-tail", name: "Empty tail", content: "", startTime, duration, opacity: 0 }] };
}

// What a plan leaves empty after its last picture.
function emptyEnd(timing: AssemblyTiming[]) {
  return endOf(timing) - endOf(timing.filter(item => item.id.startsWith("video:")));
}

function fitMusic<T extends AssemblyTiming>(items: T[], end: number) {
  return items.filter(item => item.startTime < end - 0.001).map(item => {
    const duration = Math.min(item.duration, end - item.startTime);
    return { ...item, duration, trimEnd: item.trimEnd + (item.duration - duration) };
  });
}

// Old saves used binding IDs. Infer a redraw only for a unique pair of unmatched clips.
export function oldReferences(before: CutiaManifest["clips"], after: CutiaManifest["clips"]) {
  const ids = new Map<string, string>();
  if (before === after || before.every(clip => clip.sourceNodeId || clip.referenceId === clip.assetId)) return ids;
  const added = after.filter(clip => !before.some(old => old.referenceId === clip.referenceId));
  const removed = before.filter(old => !after.some(clip => clip.referenceId === old.referenceId));
  const unique = (match: (clip: typeof before[number]) => boolean) => {
    const candidates = added.filter(match);
    return candidates.length === 1 && removed.filter(match).length === 1 ? candidates[0] : undefined;
  };
  for (const old of before) {
    if (old.sourceNodeId || old.referenceId === old.assetId) continue;
    const current = after.find(clip => clip.referenceId === old.referenceId)
      ?? unique(clip => old.assetId === clip.assetId && old.versionId === clip.versionId)
      ?? unique(clip => old.assetId === clip.assetId);
    if (current?.sourceNodeId) ids.set(old.referenceId, current.sourceNodeId);
  }
  return ids;
}

export function mergeTimeline(
  saved: CutiaSnapshot, manifest: Required<CutiaManifest>, planned: TimelineTrack[], sources: CutiaMedia[],
): CutiaSnapshot {
  const baseline = saved.manifest;
  if (!baseline?.timing) return { ...saved, manifest };
  const previous = new Map(baseline.clips.map(clip => [clip.referenceId, clip]));
  if (baseline.revision === manifest.revision && previous.size === manifest.clips.length
    && manifest.clips.every(clip => {
      const prior = previous.get(clip.referenceId);
      return prior?.assetId === clip.assetId && prior.versionId === clip.versionId && prior.waiting === clip.waiting;
    })) return saved;
  const project = structuredClone(saved.project);
  const scene = project.scenes.find(item => item.isMain) ?? project.scenes[0];
  const media = saved.media;
  const video = planned.find((track): track is VideoTrack => track.type === "video" && track.isMain)!;
  const original = planned.find((track): track is AudioTrack => track.type === "audio" && track.id === "native-audio");
  const music = planned.find((track): track is AudioTrack => track.type === "audio" && track.id === "bgm");
  const refs = oldReferences(baseline.clips, manifest.clips);
  const rename = (id: string) => id.replace(/^(video:|audio:)(.+)$/, (_, prefix, ref) => prefix + (refs.get(ref) ?? ref));
  const before = new Map(baseline.timing.map(item => {
    const id = rename(item.id);
    return [id, { ...item, id }];
  }));
  const after = new Map(manifest.timing.map(item => [item.id, item]));
  let main = scene.tracks.find((track): track is VideoTrack => track.type === "video" && track.isMain);
  if (!main) {
    main = { ...video, elements: [] };
    scene.tracks.unshift(main);
  }
  const selected = new Map<string, string>();
  for (const clip of manifest.clips) {
    const ref = clip.sourceNodeId ?? clip.referenceId;
    if (clip.waiting) {
      const held = main.elements.find(item => item.id === "video:" + ref);
      if (held) video.elements.push(held);
      continue;
    }
    const source = sources.find(item => item.assetId === clip.assetId && item.versionId === clip.versionId);
    if (source?.type === "audio") {
      selected.set(ref, mediaFor(media, source).id);
      continue;
    }
    if (source?.type !== "video") continue;
    const item = video.elements.find(element => element.referenceId === ref);
    if (!item) continue;
    const mediaId = mediaFor(media, source).id;
    selected.set(ref, mediaId);
    item.mediaId = mediaId;
    const audio = original?.elements.find(element => element.referenceId === ref);
    if (audio?.sourceType === "upload") audio.mediaId = mediaId;
  }
  for (const { tracks } of project.scenes) for (const track of tracks) {
    identifyPieces([...track.elements].sort((a, b) => a.startTime - b.startTime));
    if (track.type === "video" && refs.size) for (const transition of track.transitions ?? []) {
      transition.fromElementId = rename(transition.fromElementId);
      transition.toElementId = rename(transition.toElementId);
    }
    for (const element of track.elements) {
      if (!element.referenceId && element.id.startsWith("bgm:") && "mediaId" in element) {
        const song = media.find(item => item.id === element.mediaId);
        const prior = baseline.clips.find(clip => clip.assetId === song?.assetId);
        element.referenceId = prior?.sourceNodeId ?? prior?.referenceId;
      }
      if (element.referenceId && refs.has(element.referenceId)) {
        element.referenceId = refs.get(element.referenceId);
        element.id = rename(element.id);
      }
      const mediaId = element.referenceId && selected.get(element.referenceId);
      if (mediaId && "mediaId" in element) element.mediaId = mediaId;
    }
  }

  const times = new Map<string, Times>();
  for (const track of scene.tracks) for (const item of track.elements) times.set(item.id, { ...item });
  const { saved: old, end } = placeSequence(main, video.elements.sort((a, b) => a.startTime - b.startTime), before, after,
    new Map(media.map(item => [item.id, item.duration])));
  const bgm = scene.tracks.find((track): track is AudioTrack => track.id === "bgm" && track.type === "audio");
  const spacer = scene.tracks.find(track => track.id === "timeline-duration");
  const previousMusic = baseline.timing.filter(item => item.id.startsWith("bgm:"));
  const loops = bgm?.elements ?? [];
  const space = spacer?.elements ?? [];
  const previousEnd = endOf(old);
  const empty = Math.max(0, endOf([...loops, ...space]) - previousEnd);
  const loopGaps = gaps(loops);
  const automaticMusic = [previousMusic, fitMusic(previousMusic, previousEnd + empty)].some(sequence => {
    const plannedGaps = gaps(sequence);
    return loops.length === sequence.length && loops.every((item, i) => item.id === sequence[i].id && sameTrim(item, sequence[i])
      && loopGaps.get(item.id)?.gap === plannedGaps.get(item.id)?.gap);
  });
  followPictures(scene.tracks, old, main, before, after, original, automaticMusic);

  // A plan keeps its length when a take gets shorter. The cut keeps the length of its empty end
  // instead. Only a plan that moved its end adds to it. An end that somebody made longer stays.
  const given = baseline.length ?? endOf(baseline.timing);
  const [former, next] = [emptyEnd(baseline.timing), emptyEnd(manifest.timing)];
  const stretched = endOf(automaticMusic ? [...loops, ...space] : space) > given + 0.001;
  const moved = Math.abs(endOf(manifest.timing) - endOf(baseline.timing)) > 0.001;
  const added = moved && !stretched ? Math.max(0, next - former) : 0;
  manifest.length = end + Math.min(next, Math.min(empty, former, Math.max(0, given - previousEnd)) + added);
  const length = stretched ? end + empty : manifest.length;

  if (automaticMusic && music) {
    const source = sources.find(item => item.type === "audio");
    if (source) {
      const mediaId = mediaFor(media, source).id;
      const track = bgm ?? music;
      track.elements = fitMusic(music.elements, length).map((item, i) => ({
        ...loops[i], ...item, mediaId, volume: loops[i]?.volume ?? loops.at(-1)?.volume ?? item.volume,
      }));
      if (!bgm) scene.tracks.push(track);
    }
  } else if (automaticMusic && bgm && !manifest.timing.some(item => item.id.startsWith("bgm:"))) {
    scene.tracks = scene.tracks.filter(track => track !== bgm);
  }
  const startTime = Math.max(end, endOf(scene.tracks.find(track => track.id === "bgm")?.elements ?? []));
  const room = length - startTime;
  if (space[0] && room > 0.001) Object.assign(space[0], { startTime, duration: room });
  else {
    scene.tracks = scene.tracks.filter(track => track !== spacer);
    if (room > 0.001) scene.tracks.push(emptyTail(startTime, room));
  }
  for (const track of scene.tracks) for (const item of track.elements) keepDigits(item, times.get(item.id));
  project.metadata.duration = Math.max(0, ...scene.tracks.map(track => endOf(track.elements)));
  return { ...saved, project, media, manifest };
}
