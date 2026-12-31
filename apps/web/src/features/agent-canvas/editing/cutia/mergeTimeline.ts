import type { AudioTrack, TimelineElement, TimelineTrack, VideoTrack } from "../../../../../vendor/cutia/src/types/timeline";
import type { AssemblyTiming, CutiaManifest, CutiaMedia, CutiaSnapshot } from "./project.ts";
import { placeSequence, sameTiming } from "./mainSequence.ts";

type Clip = VideoTrack["elements"][number];

function followPictures(
  tracks: TimelineTrack[], old: Clip[], main: VideoTrack, before: Map<string, AssemblyTiming>,
  after: Map<string, AssemblyTiming>, original: AudioTrack | undefined, automaticMusic: boolean,
) {
  const pictures = new Map(main.elements.map((clip, i) => [clip.id, i]));
  function moveWithHost(item: TimelineElement) {
    const host = old.find(clip => item.startTime >= clip.startTime && item.startTime < clip.startTime + clip.duration);
    if (!host) return;
    const index = pictures.get(host.id);
    if (index !== undefined) item.startTime = main.elements[index].startTime + (item.startTime - host.startTime);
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
  audio.elements = [...audio.elements, ...added].filter(item => {
    if (!sameTiming(item, before.get(item.id)) && !added.includes(item)) {
      moveWithHost(item);
      return true;
    }
    const id = "video:" + item.id.slice("audio:".length);
    const index = pictures.get(id);
    if (index === undefined || (after.has(id) && !after.has(item.id))) return false;
    const picture = main.elements[index];
    const sound = { startTime: picture.startTime, duration: picture.duration, trimStart: picture.trimStart, trimEnd: picture.trimEnd };
    // Splitting just the picture leaves one continuous original recording under both halves.
    for (let i = index + 1; i < main.elements.length; i++) {
      const right = main.elements[i];
      if (right.mediaId !== picture.mediaId || after.has(right.id) || before.has(right.id)
        || right.startTime !== sound.startTime + sound.duration
        || right.trimStart !== sound.trimStart + sound.duration) break;
      sound.duration += right.duration;
      sound.trimEnd = right.trimEnd;
    }
    Object.assign(item, sound);
    const timing = after.get(item.id);
    if (timing) Object.assign(timing, sound);
    return true;
  }).sort((a, b) => a.startTime - b.startTime);
  if (!native && audio.elements.length) tracks.splice(tracks.indexOf(main) + 1, 0, audio);
  if (native && !audio.elements.length) tracks.splice(tracks.indexOf(native), 1);
}

function mediaFor(media: CutiaMedia[], source: CutiaMedia) {
  const item = media.find(entry => entry.assetId === source.assetId);
  if (item) return item;
  const added = { ...source };
  while (media.some(entry => entry.id === added.id)) added.id += "-new";
  media.push(added);
  return added;
}

export function mergeTimeline(
  saved: CutiaSnapshot, manifest: Required<CutiaManifest>, planned: TimelineTrack[], sources: CutiaMedia[],
  fixedDuration: boolean,
  onAdd?: (name: string) => void,
): CutiaSnapshot {
  const baseline = saved.manifest;
  // Without a baseline, guessing which cuts were automatic can destroy manual edits.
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
  const before = new Map(baseline.timing.map(item => [item.id, item]));
  const after = new Map(manifest.timing.map(item => [item.id, item]));
  let main = scene.tracks.find((track): track is VideoTrack => track.type === "video" && track.isMain);
  if (!main) {
    main = { ...video, elements: [] };
    scene.tracks.unshift(main);
  }
  for (const clip of manifest.clips) {
    const prior = previous.get(clip.referenceId);
    const source = sources.find(item => item.assetId === clip.assetId);
    const elementId = `video:${clip.referenceId}`;
    const audioId = `audio:${clip.referenceId}`;
    if (clip.waiting) {
      const held = main.elements.find(item => item.id === elementId);
      if (held) video.elements.push(held);
      continue;
    }
    if (!source) continue;
    if (prior && prior.assetId !== clip.assetId) {
      // Publishing a replacement of a shared asset can change its ID. Keep
      // the editor media ID for split clips where the source is unambiguous.
      const shared = [...previous.values()].some(item =>
        item.referenceId !== clip.referenceId && item.assetId === prior.assetId);
      if (!shared) {
        const index = media.findIndex(item => item.assetId === prior.assetId);
        if (index !== -1) media[index] = { ...source, id: media[index].id };
      } else {
        for (const { tracks } of project.scenes) for (const track of tracks) {
          for (const element of track.elements) {
            if ("mediaId" in element && (element.id === elementId || element.id === audioId)) {
              element.mediaId = mediaFor(media, source).id;
            }
          }
        }
      }
    }
    if (source.type !== "video" || prior || main.elements.some(item => item.id === elementId)) continue;
    const item = video.elements.find(element => element.id === elementId);
    if (!item) continue;
    item.mediaId = mediaFor(media, source).id;
    const audio = original?.elements.find(element => element.id === audioId);
    if (audio?.sourceType === "upload") audio.mediaId = item.mediaId;
    onAdd?.(item.name);
  }

  const { saved: old, edited } = placeSequence(main, video.elements.sort((a, b) => a.startTime - b.startTime), before, after);
  const bgm = scene.tracks.find((track): track is AudioTrack => track.id === "bgm" && track.type === "audio");
  const previousMusic = baseline.timing.filter(item => item.id.startsWith("bgm:"));
  const loops = bgm?.elements ?? [];
  // A hand trim or deletion ends the loop sequence even if the new plan calls for more music.
  const automaticMusic = loops.length === previousMusic.length && loops.every(item => sameTiming(item, before.get(item.id)));
  followPictures(scene.tracks, old, main, before, after, original, automaticMusic);

  if (automaticMusic && music) {
    const source = sources.find(item => item.type === "audio");
    if (source) {
      const mediaId = mediaFor(media, source).id;
      if (!baseline.clips.some(clip => clip.assetId === source.assetId)) onAdd?.(source.name);
      const track = bgm ?? music;
      track.elements = music.elements.map((item, i) => ({
        ...loops[i], ...item, mediaId, volume: loops[i]?.volume ?? loops.at(-1)?.volume ?? item.volume,
      }));
      if (!bgm) scene.tracks.push(track);
    }
  } else if (automaticMusic && bgm && !manifest.timing.some(item => item.id.startsWith("bgm:"))) {
    scene.tracks = scene.tracks.filter(track => track !== bgm);
  }

  const tail = planned.find(track => track.id === "timeline-duration");
  const spacer = scene.tracks.find(track => track.id === "timeline-duration");
  if (spacer?.elements[0] && sameTiming(spacer.elements[0], before.get("timeline-tail"))) {
    scene.tracks = scene.tracks.filter(track => track !== spacer);
    if (tail) scene.tracks.push(tail);
  } else if (tail && !spacer && !before.has("timeline-tail")) scene.tracks.push(tail);
  const tracks = fixedDuration || !edited ? scene.tracks : [main];
  project.metadata.duration = Math.max(0, ...tracks.flatMap(track => track.elements.map(item => item.startTime + item.duration)));
  return { ...saved, project, media, manifest };
}
