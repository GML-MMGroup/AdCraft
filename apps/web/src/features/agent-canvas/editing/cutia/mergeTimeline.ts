import type { AudioTrack, TimelineTrack, VideoTrack } from "../../../../../vendor/cutia/src/types/timeline";
import type { CutiaMedia, CutiaSnapshot } from "./project.ts";

type Manifest = NonNullable<CutiaSnapshot["manifest"]>;

function mediaFor(media: CutiaMedia[], source: CutiaMedia) {
  const item = media.find(entry => entry.assetId === source.assetId);
  if (item) return item;
  const added = { ...source };
  while (media.some(entry => entry.id === added.id)) added.id += "-new";
  media.push(added);
  return added;
}

function audioTrack(tracks: TimelineTrack[], source: AudioTrack): AudioTrack {
  const found = tracks.find((track): track is AudioTrack => track.type === "audio" && track.id === source.id);
  if (found) return found;
  const track = { ...source, elements: [] };
  tracks.push(track);
  return track;
}

export function mergeTimeline(
  saved: CutiaSnapshot, manifest: Manifest, planned: TimelineTrack[], sources: CutiaMedia[],
  onAdd?: (name: string) => void,
): CutiaSnapshot {
  const previous = new Map(saved.manifest?.clips.map(clip => [clip.referenceId, clip]));
  const project = structuredClone(saved.project);
  const scene = project.scenes.find(item => item.isMain) ?? project.scenes[0];
  const media = saved.media;
  const video = planned.find((track): track is VideoTrack => track.type === "video" && track.isMain)!;
  const original = planned.find((track): track is AudioTrack => track.type === "audio" && track.id === "native-audio");
  const music = planned.find((track): track is AudioTrack => track.type === "audio" && track.id === "bgm");

  for (const clip of manifest.clips) {
    const prior = previous.get(clip.referenceId);
    if (prior?.assetId === clip.assetId) continue;
    const source = sources.find(item => item.assetId === clip.assetId);
    if (!source) continue;
    const elementId = `video:${clip.referenceId}`;
    const audioId = `audio:${clip.referenceId}`;
    if (prior) {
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
      continue;
    }
    if (source.type === "audio" && music) {
      const track = audioTrack(scene.tracks, music);
      if (!track.elements.length) {
        const mediaId = mediaFor(media, source).id;
        track.elements.push(...music.elements.map(element => ({ ...element, mediaId })));
        onAdd?.(source.name);
      }
      continue;
    }
    const element = video.elements.find(entry => entry.id === elementId);
    if (!element || scene.tracks.some(track => track.elements.some(entry => entry.id === elementId))) continue;
    let main = scene.tracks.find((track): track is VideoTrack => track.type === "video" && track.isMain);
    if (!main) {
      main = { ...video, elements: [] };
      scene.tracks.push(main);
    }
    // An occupied slot belongs to the manual edit. Do not ripple later cuts.
    const occupied = main.elements.some(entry => entry.startTime < element.startTime + element.duration
      && entry.startTime + entry.duration > element.startTime);
    const startTime = occupied ? Math.max(...main.elements.map(entry => entry.startTime + entry.duration)) : element.startTime;
    const mediaId = mediaFor(media, source).id;
    main.elements.push({ ...element, startTime, mediaId });
    const audio = original?.elements.find(entry => entry.id === audioId);
    if (original && audio?.sourceType === "upload") {
      audioTrack(scene.tracks, original).elements.push({ ...audio, startTime, mediaId });
    }
    project.metadata.duration = Math.max(project.metadata.duration, startTime + element.duration);
    onAdd?.(element.name);
  }
  return { ...saved, project, media, manifest };
}
