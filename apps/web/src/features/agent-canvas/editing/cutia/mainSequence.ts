import type { TimelineElement, VideoTrack } from "../../../../../vendor/cutia/src/types/timeline";
import type { AssemblyTiming } from "./project.ts";

type Clip = VideoTrack["elements"][number];
type Plan = Map<string, AssemblyTiming>;

// Sums of fractions of a second differ in their last digits.
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

export type Times = Record<"startTime" | "duration" | "trimStart" | "trimEnd", number>;

/** Keep the digits of the saved cut. Otherwise a current export would look outdated. */
export function keepDigits(item: Times, saved?: Times) {
  if (!saved) return;
  for (const key of ["startTime", "duration", "trimStart", "trimEnd"] as const) {
    if (near(item[key], saved[key])) item[key] = saved[key];
  }
}

export function sameTrim(a: AssemblyTiming, b?: AssemblyTiming) {
  return !!b && near(a.trimStart, b.trimStart) && near(a.trimEnd, b.trimEnd) && near(a.duration, b.duration);
}

export function gaps(items: AssemblyTiming[]) {
  let end = 0;
  return new Map(items.map((item, i) => {
    const gap = Math.max(0, Math.round((item.startTime - end) * 1e9) / 1e9);
    end = item.startTime + item.duration;
    return [item.id, { gap, previous: items[i - 1]?.id, index: i }];
  }));
}

// Older Cutia splits have a fresh ID on the right. Recover only contiguous
// source ranges, before changing any media IDs, and keep that identity thereafter.
export function identifyPieces(items: TimelineElement[]) {
  const legacy = !items.some(item => item.referenceId);
  let last: TimelineElement | undefined;
  for (const item of items) {
    if (!("mediaId" in item)) continue;
    if (!item.referenceId) {
      if (item.id.startsWith("video:") || item.id.startsWith("audio:")) item.referenceId = item.id.slice(6);
      else if (legacy && last?.referenceId && "mediaId" in last && last.mediaId === item.mediaId
        && Math.abs(last.trimStart + last.duration - item.trimStart) < 1e-6) item.referenceId = last.referenceId;
    }
    last = item;
  }
}

function unmodified(clip: Clip, original: AssemblyTiming) {
  const { scale, position, rotate, flipX, flipY } = clip.transform;
  return sameTrim(clip, original) && clip.opacity === 1 && !clip.hidden && !clip.manualTrim
    && !position.x && !position.y && !rotate && !flipX && !flipY && scale === (original.scale ?? 1)
    && clip.type === "video" && !clip.reversed && (clip.playbackRate ?? 1) === 1
    && (original.muted === undefined || clip.muted === original.muted);
}

const shot = (item: Clip) => item.referenceId ? "video:" + item.referenceId : "";

export function placeSequence(main: VideoTrack, planned: Clip[], before: Plan, after: Plan, lengths: Map<string, number | undefined>) {
  const saved = [...main.elements].sort((a, b) => a.startTime - b.startTime);
  const previous = gaps(saved);
  const baseline = gaps([...before.values()].filter(item => item.id.startsWith("video:")));
  const plan = gaps(planned);
  // A hole that closed by itself is no change by hand. Any other distance is.
  const moved = (id: string) => {
    const { gap } = previous.get(id)!;
    return gap !== 0 && gap !== baseline.get(id)?.gap;
  };
  const edited = saved.length !== baseline.size || saved.some((clip, i) =>
    baseline.get(clip.id)?.index !== i || moved(clip.id) || !sameTrim(clip, before.get(clip.id)));
  const counts = new Map<string, number>();
  for (const item of saved) counts.set(shot(item), (counts.get(shot(item)) ?? 0) + 1);
  const pieces = saved.filter((item, i) => {
    const id = shot(item);
    const prior = before.get(id);
    if (!prior || after.has(id) || counts.get(id)! > 1 || item.id !== id || moved(id) || !unmodified(item, prior)) return true;
    const rank = baseline.get(id)!;
    if (rank.previous === (i ? shot(saved[i - 1]) : undefined)) return false;
    return saved.some((other, j) => {
      const peer = baseline.get(shot(other));
      return peer && (rank.index - peer.index) * (i - j) < 0;
    });
  });

  // A personal clip travels with its predecessor. A split spread over
  // different shots is a manual reorder too.
  const groups: { id: string; items: Clip[] }[] = [{ id: "", items: [] }];
  let reordered = false;
  let rank = -1;
  for (const item of pieces) {
    const id = shot(item);
    if (plan.has(id)) {
      const position = baseline.get(id)?.index;
      if (position !== undefined) {
        if (position < rank) reordered = true;
        rank = position;
      }
      groups.push({ id, items: [] });
    }
    groups.at(-1)!.items.push(item);
  }
  if (!reordered) groups.sort((a, b) => (plan.get(a.id)?.index ?? -1) - (plan.get(b.id)?.index ?? -1));
  const ordered = groups.flatMap(group => group.items);
  let insert = groups[0].items.length;
  for (const clip of planned) {
    const i = ordered.findLastIndex(item => shot(item) === clip.id);
    if (i >= 0) insert = i + 1;
    else if (!before.has(clip.id)) ordered.splice(insert++, 0, clip);
  }

  let end = 0;
  const result: Clip[] = [];
  for (const item of ordered) {
    const id = shot(item);
    const prior = before.get(id);
    const next = after.get(id);
    const old = previous.get(item.id);
    const placed = { ...item };
    if (next && old) {
      if (placed.type === "video" && prior && placed.muted === prior.muted) placed.muted = next.muted;
      if (item.id === id && counts.get(id) === 1 && !item.manualTrim && sameTrim(item, prior)) {
        placed.duration = next.duration;
        placed.trimStart = next.trimStart;
        placed.trimEnd = next.trimEnd;
      } else {
        const length = lengths.get(item.mediaId);
        if (length !== undefined) {
          placed.duration = Math.min(item.duration, length - item.trimStart);
          if (placed.duration <= 0) continue;
          placed.trimEnd = length - placed.trimStart - placed.duration;
        }
        // A later assembly can coincide with a hand trim without undoing it.
        if (sameTrim(placed, next)) placed.manualTrim = true;
      }
    }
    const left = result.at(-1);
    const automatic = !edited && item.id === id;
    const target = plan.get(id);
    let gap = old && old.previous === left?.id ? old.gap : 0;
    if (automatic && target && target.previous === (left && shot(left))) {
      // The plan leaves a shot in its slot when the one before it gets shorter or goes away.
      // Only a gap that the plan moved the shot for belongs to the cut.
      gap = prior?.startTime === next?.startTime ? Math.min(target.gap, baseline.get(id)!.gap, old!.gap) : target.gap;
    }
    placed.startTime = end + gap;
    end = placed.startTime + placed.duration;
    result.push(placed);
  }
  main.elements = result;
  if (main.transitions) {
    const position = new Map(result.map((clip, i) => [clip.id, i]));
    main.transitions = main.transitions.flatMap(transition => {
      const { fromElementId, toElementId } = transition;
      const from = position.get(fromElementId);
      const to = position.get(toElementId);
      if (from === undefined || to === undefined || Math.abs(to - from) !== 1) return [];
      return from < to ? [transition] : [{ ...transition, fromElementId: toElementId, toElementId: fromElementId }];
    });
  }
  return { saved, end };
}
