import { expect, it } from "vitest";
import { editingFixture } from "./fixtures.test-support.ts";
import { CUTIA_PROJECT_KEY, initialCutiaSnapshot, type CutiaSnapshot } from "./project.ts";

function main(snapshot: CutiaSnapshot) {
  const track = snapshot.project.scenes[0].tracks.find(track => track.type === "video" && track.isMain);
  if (track?.type !== "video") throw new Error("Missing main video track");
  return track.elements;
}

function randomIndex(seed: number) {
  return (count: number) => {
    seed = (seed * 48271) % 2147483647;
    return Math.floor(seed / 2147483647 * count);
  };
}

// One independent seed per case makes it possible to rerun a single failing cut.
it.each(Array.from({ length: 384 }, (_, i) => i))("preserves sequence and timing for generated cut %i", index => {
  const pick = randomIndex(92041 + index * 1031);
  const [trim, move, split, own, swap, remove] = [1, 2, 4, 8, 16, 32].map(bit => Boolean(index & bit));
  const { workflow, node } = editingFixture();
  const ids = Array.from({ length: 5 + pick(4) }, (_, i) => String(i));
  workflow.assets.push(...["retired", ...ids, "new", "own"].map(asset_id => ({
    ...workflow.assets[0], asset_id, display_name: asset_id,
  })));
  const manifest = node.structured_content.manifest as {
    video_entries: Record<string, unknown>[]; timeline_duration_seconds: number; manifest_revision: number;
  };
  function plan(order: string[]) {
    let start = 0;
    manifest.video_entries = order.map(asset_id => {
      const duration = 2 + pick(5);
      const entry = { asset_id, timeline_start_seconds: start, trim_end_seconds: duration, volume: 0.6 };
      start += duration;
      return entry;
    });
    manifest.timeline_duration_seconds = start;
    manifest.manifest_revision++;
    return initialCutiaSnapshot(workflow, node);
  }
  function reopen(snapshot: CutiaSnapshot) {
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    return initialCutiaSnapshot(workflow, node);
  }

  const original = plan(["retired", ...ids]);
  const roles = [...ids];
  const choose = () => roles.splice(pick(roles.length), 1)[0];
  const [trimId, moveId, splitId, ownId, deleteId] = Array.from({ length: 5 }, choose);
  const order = [...ids];
  if (pick(2)) order.reverse();
  const predecessor = split ? splitId : trimId;
  order.splice(order.indexOf(predecessor) + 1, 0, "new");
  const fresh = plan(order);
  const clean = reopen(structuredClone(original));
  expect(clean.project.scenes[0].tracks).toEqual(fresh.project.scenes[0].tracks);
  expect(clean.project.metadata.duration).toBe(fresh.project.metadata.duration);

  const edit = structuredClone(original);
  const clips = main(edit);
  const groups = new Map(clips.map(clip => [clip.mediaId, [clip]]));
  const shortened = new Set<string>();
  function shorten(id: string) {
    const clip = groups.get(id)![0];
    clip.duration -= 0.5;
    clip.trimEnd += 0.5;
    shortened.add(id);
  }
  const keepRetired = Boolean(pick(2));
  if (keepRetired) shorten("retired");
  if (trim) shorten(trimId);
  if (split) {
    const pieces = groups.get(splitId)!;
    const left = pieces[0];
    pieces.push({ ...left, id: "right", duration: 0.5, trimStart: left.duration - 0.5 });
    shorten(splitId);
  }
  if (own) {
    edit.media.push({ ...edit.media[0], id: "own", assetId: "own", name: "own" });
    groups.get(ownId)!.push({ ...clips[0], id: "extra", mediaId: "own", duration: 2, trimEnd: 4 });
  }
  const savedOrder = ids.filter(id => !remove || id !== deleteId);
  if (swap) {
    const i = pick(savedOrder.length - 1);
    [savedOrder[i], savedOrder[i + 1]] = [savedOrder[i + 1], savedOrder[i]];
  }
  clips.splice(0, clips.length, ...["retired", ...savedOrder].flatMap(id => groups.get(id)!));
  let end = 0;
  for (const clip of clips) {
    clip.startTime = end + (move && clip.mediaId === moveId ? 0.5 + pick(3) : 0);
    end = clip.startTime + clip.duration;
  }

  const next = reopen(structuredClone(edit));
  const result = main(next);
  const expected = swap ? [...savedOrder] : order.filter(id => savedOrder.includes(id));
  expected.splice(expected.indexOf(predecessor) + 1, 0, "new");
  if (keepRetired) expected.unshift("retired");
  expect(result.map(clip => clip.id)).toEqual(expected.flatMap(id =>
    id === "new" ? ["video:new"] : groups.get(id)!.map(clip => clip.id)));
  for (const [i, clip] of result.entries()) {
    const previous = result[i - 1];
    const earliest = previous ? previous.startTime + previous.duration : 0;
    expect(clip.startTime).toBeGreaterThanOrEqual(earliest);
    const base = main(original).find(item => item.id === clip.id);
    const planned = main(fresh).find(item => item.id === clip.id);
    const savedAt = clips.findIndex(item => item.id === clip.id);
    const saved = clips[savedAt];
    const source = planned && !shortened.has(clip.mediaId) ? planned : saved;
    expect([clip.duration, clip.trimStart, clip.trimEnd]).toEqual([source.duration, source.trimStart, source.trimEnd]);
    if (base && planned && saved.startTime === base.startTime) {
      expect(clip.startTime).toBe(Math.max(earliest, planned.startTime));
    } else {
      const former = clips[savedAt - 1];
      const gap = former && former.id === previous?.id ? saved.startTime - former.startTime - former.duration : 0;
      expect(clip.startTime).toBe(earliest + gap);
    }
  }
  expect(reopen(structuredClone(next))).toEqual(next);
});
