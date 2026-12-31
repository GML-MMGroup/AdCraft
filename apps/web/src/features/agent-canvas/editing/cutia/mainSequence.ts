import type { VideoTrack } from "../../../../../vendor/cutia/src/types/timeline";
import type { AssemblyTiming } from "./project.ts";

type Clip = VideoTrack["elements"][number];
type Times = Map<string, AssemblyTiming>;
type Group = { pieces: Clip[]; following: Clip[] };

function sameTrim(a: AssemblyTiming, b: AssemblyTiming) {
  return a.trimStart === b.trimStart && a.trimEnd === b.trimEnd && a.duration === b.duration;
}

export function sameTiming(a: AssemblyTiming, b?: AssemblyTiming) {
  return !!b && a.startTime === b.startTime && sameTrim(a, b);
}

function unchanged(clip: Clip, original: AssemblyTiming) {
  const { scale, position, rotate, flipX, flipY } = clip.transform;
  return sameTiming(clip, original) && clip.opacity === 1 && !clip.hidden
    && !position.x && !position.y && !rotate && !flipX && !flipY && scale === (original.scale ?? 1)
    && clip.type === "video" && !clip.reversed && (clip.playbackRate ?? 1) === 1
    && (original.muted === undefined || clip.muted === original.muted);
}

function sequence(saved: Clip[], planned: Clip[], before: Times, after: Times) {
  // Unplanned pieces travel with the preceding shot, including Cutia's new IDs after a split.
  const head: Clip[] = [];
  const groups = new Map<string, Group>();
  let last: Group | undefined;
  for (const clip of saved) {
    const original = before.get(clip.id);
    if (original && !after.has(clip.id) && unchanged(clip, original)) continue;
    if (after.has(clip.id)) {
      last = { pieces: [clip], following: [] };
      groups.set(clip.id, last);
    } else if (!last) head.push(clip);
    else if (!last.following.length && clip.mediaId === last.pieces[0].mediaId) last.pieces.push(clip);
    else last.following.push(clip);
  }
  const retained = [...groups.keys()].filter(id => before.has(id));
  const reordered = retained.some((id, i) => i > 0
    && before.get(id)!.startTime < before.get(retained[i - 1])!.startTime);
  const order: string[] = [];
  let insertions = head;
  for (const clip of planned) {
    const existing = groups.get(clip.id);
    if (existing) {
      order.push(clip.id);
      insertions = existing.pieces;
    } else if (!before.has(clip.id)) {
      insertions.push(clip);
    }
  }
  return head.concat((reordered ? [...groups.keys()] : order).flatMap(id => {
    const { pieces, following } = groups.get(id)!;
    return [...pieces, ...following];
  }));
}

export function placeSequence(main: VideoTrack, planned: Clip[], before: Times, after: Times) {
  const saved = [...main.elements].sort((a, b) => a.startTime - b.startTime);
  const previous = new Map(saved.map((clip, i) => [clip.id, saved[i - 1]]));
  const edited = saved.length !== [...before.keys()].filter(id => id.startsWith("video:")).length
    || saved.some(clip => !sameTiming(clip, before.get(clip.id)));
  const ordered = sequence(saved, planned, before, after);
  let end = 0;
  main.elements = ordered.map((clip, index) => {
    const prior = before.get(clip.id);
    const next = after.get(clip.id);
    const added = !previous.has(clip.id);
    const placed = { ...clip };
    if (next && (added || (prior && sameTrim(clip, prior)))) {
      placed.duration = next.duration;
      placed.trimStart = next.trimStart;
      placed.trimEnd = next.trimEnd;
    }
    if (prior && next && placed.type === "video" && placed.muted === prior.muted && next.muted !== undefined) {
      placed.muted = next.muted;
    }
    if (next && (added || clip.startTime === prior?.startTime)) {
      // Keep intentional blank space in a fresh assembly, but insert right against a hand cut.
      placed.startTime = added && edited && index > 0 ? end : Math.max(end, next.startTime);
      next.startTime = placed.startTime;
    } else {
      const left = previous.get(clip.id);
      const gap = left?.id === ordered[index - 1]?.id
        ? clip.startTime - (left ? left.startTime + left.duration : 0) : 0;
      placed.startTime = end + Math.max(0, gap);
    }
    end = placed.startTime + placed.duration;
    return placed;
  });
  if (main.transitions) {
    const position = new Map(main.elements.map((clip, i) => [clip.id, i]));
    main.transitions = main.transitions.flatMap(transition => {
      const { fromElementId, toElementId } = transition;
      const from = position.get(fromElementId);
      const to = position.get(toElementId);
      if (from === undefined || to === undefined || Math.abs(to - from) !== 1) return [];
      return from < to ? [transition] : [{ ...transition, fromElementId: toElementId, toElementId: fromElementId }];
    });
  }
  return { saved, edited };
}
