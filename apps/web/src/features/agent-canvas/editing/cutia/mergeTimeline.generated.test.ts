import { expect, it } from "vitest";
import { editingFixture } from "./fixtures.test-support.ts";
import { CUTIA_PROJECT_KEY, initialCutiaSnapshot, snapshotKey, type CutiaSnapshot } from "./project.ts";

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
    groups.get(ownId)!.push({ ...clips[0], referenceId: undefined, id: "extra", mediaId: "own", duration: 2, trimEnd: 4 });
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
    const planned = main(fresh).find(item => item.id === clip.id);
    const savedAt = clips.findIndex(item => item.id === clip.id);
    const saved = clips[savedAt];
    const source = planned && !shortened.has(clip.mediaId) ? planned : saved;
    expect([clip.duration, clip.trimStart, clip.trimEnd]).toEqual([source.duration, source.trimStart, source.trimEnd]);
    const former = clips[savedAt - 1];
    const gap = former && former.id === previous?.id ? saved.startTime - former.startTime - former.duration : 0;
    expect(clip.startTime).toBe(earliest + gap);
  }

  function verify(cut: CutiaSnapshot, prior = edit) {
    let elapsed = 0;
    const ends = new Map<string, number>();
    for (const [i, piece] of main(cut).entries()) {
      const priorPieces = main(prior);
      const savedAt = priorPieces.findIndex(c => c.id === piece.id);
      const preceding = priorPieces[savedAt - 1];
      const gap = preceding && preceding.id === main(cut)[i - 1]?.id
        ? priorPieces[savedAt].startTime - preceding.startTime - preceding.duration : 0;
      elapsed += gap;
      expect(piece.startTime).toBe(elapsed);
      elapsed += piece.duration;
      if (piece.id === "extra") continue;
      const ref = piece.id === "right" ? splitId : piece.id.slice("video:".length);
      expect(piece.trimStart).toBeGreaterThanOrEqual(ends.get(ref) ?? 0);
      ends.set(ref, piece.trimStart + piece.duration);
      const binding = workflow.nodes.find(n => n.node_id === ref);
      expect(cut.media.find(media => media.id === piece.mediaId)?.assetId).toBe(binding?.output_asset_id ?? ref);
    }
    expect(cut.project.metadata.duration).toBe(elapsed);
    expect(reopen(structuredClone(cut))).toEqual(cut);
  }
  function times(cut: CutiaSnapshot) {
    return main(cut).map(c => [c.id, c.startTime, c.duration, c.trimStart, c.trimEnd]);
  }
  verify(next);
  workflow.assets.find(asset => asset.asset_id === splitId)!.version_id = "redo";
  const redone = reopen(next);
  expect(times(redone)).toEqual(times(next));
  verify(redone);

  // Replace one source by a copy of another, then redo only one of the two shots.
  const shot = { ...node, node_id: splitId, node_type: "video" as const, output_asset_id: "new" };
  workflow.nodes.push(shot);
  workflow.bindings.push({ binding_id: splitId, target_node_id: node.node_id,
    source: { kind: "node_output", source_node_id: splitId } } as typeof workflow.bindings[number]);
  const entry = manifest.video_entries.find(e => e.asset_id === splitId)!;
  delete entry.asset_id;
  entry.binding_id = splitId;
  const shared = reopen(redone);
  expect(times(shared)).toEqual(times(redone));
  verify(shared);
  shot.output_asset_id = splitId;
  const replaced = reopen(shared);
  expect(times(replaced)).toEqual(times(shared));
  verify(replaced);

  delete node.parameters[CUTIA_PROJECT_KEY];
  const third = plan(order.filter(id => id !== "new").reverse());
  const resized = reopen(replaced);
  expect(main(resized).some(c => c.id === "video:new")).toBe(false);
  for (const item of main(resized)) {
    const expected = shortened.has(item.id.slice("video:".length)) || item.id === "extra" || item.id === "right"
      ? result.find(c => c.id === item.id) : main(third).find(c => c.id === item.id);
    expect(item.duration).toBe(expected?.duration);
  }
  verify(resized, replaced);
});

// A plan keeps its slots and its length when a take changes. The cut shows nothing of what that leaves empty.
it.each(Array.from({ length: 240 }, (_, i) => i))("follows takes and the planned length for generated cut %i", index => {
  const pick = randomIndex(7321 + index * 977);
  const lengths = [5.041667, 3.3, 1.1, 2.2, 0.7, 4.6];
  const { workflow, node } = editingFixture();
  const manifest = node.structured_content.manifest as {
    video_entries: unknown[]; bgm: unknown; timeline_duration_seconds: number; manifest_revision: number;
  };
  workflow.assets[1].duration_seconds = 100;
  const music = pick(2);
  if (!music) manifest.bgm = null;
  const shots = Array.from({ length: 1 + pick(4) }, (_, i) => ({ id: String(i), start: 0, length: lengths[pick(6)] }));
  workflow.assets.push(...shots.map(({ id }) => ({ ...workflow.assets[0], asset_id: id, display_name: id })));
  const last = shots.at(-1)!;
  const closeUp = () => shots.reduce((start, shot) => (shot.start = start) + shot.length, 0);
  let empty = [0, 0.4, 1.3][pick(3)];
  let extent = closeUp() + empty;
  function open() {
    manifest.video_entries = shots.map(({ id, start, length }) =>
      ({ asset_id: id, timeline_start_seconds: start, trim_end_seconds: length, volume: 0.6 }));
    manifest.timeline_duration_seconds = extent;
    manifest.manifest_revision++;
    const snapshot = initialCutiaSnapshot(workflow, node);
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: JSON.parse(JSON.stringify(snapshot)) };
    return snapshot;
  }
  main(open());
  const saved = node.parameters[CUTIA_PROJECT_KEY] as { snapshot: CutiaSnapshot };
  Object.assign(main(saved.snapshot)[pick(shots.length)], { opacity: 0.6 });
  let exported = "";
  for (let step = 0; step < 7; step++) {
    const change = pick(4);
    if (change === 0) {
      const at = pick(shots.length);
      shots[at].length = Math.min(lengths[pick(6)], (shots[at + 1]?.start ?? extent) - shots[at].start);
      empty = Math.min(empty, extent - last.start - last.length);
    } else if (change === 1) {
      extent += 0.9;
      empty += 0.9;
    } else if (change === 2) {
      const room = Math.min([0, 0.3][pick(2)], extent - last.start - last.length);
      extent = last.start + last.length + room;
      empty = Math.min(empty, room);
    } else extent = closeUp() + empty;
    const cut = open();
    let end = 0;
    for (const [i, clip] of main(cut).entries()) {
      expect(clip.id).toBe("video:" + shots[i].id);
      expect(clip.startTime).toBeCloseTo(end, 6);
      expect(clip.duration).toBeCloseTo(shots[i].length, 6);
      end += clip.duration;
    }
    expect(main(cut).length).toBe(shots.length);
    expect(cut.project.metadata.duration).toBeCloseTo(end + empty, 6);
    const sound = cut.project.scenes[0].tracks.find(track => track.id === "bgm");
    if (music) expect(sound!.elements.at(-1)!.duration).toBeCloseTo(end + empty, 6);
    // The film on the page stays the exported one when the plan only closes its holes.
    if (change === 3 && exported) expect(snapshotKey(cut)).toBe(exported);
    exported = snapshotKey(cut);
  }
});
