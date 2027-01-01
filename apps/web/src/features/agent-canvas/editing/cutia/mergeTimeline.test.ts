import { describe, expect, it } from "vitest";
import { editingFixture } from "./fixtures.test-support.ts";
import { CUTIA_PROJECT_KEY, initialCutiaSnapshot, snapshotKey, type CutiaSnapshot } from "./project.ts";

function assemble(sourceLength = 4) {
  const { workflow, node } = editingFixture();
  const manifest = node.structured_content.manifest as {
    video_entries: Record<string, unknown>[];
    timeline_duration_seconds: number;
    manifest_revision: number;
    bgm: Record<string, unknown> | null;
  };
  workflow.assets[1].duration_seconds = 10;
  for (const asset_id of ["a", "b", "c", "d"]) workflow.assets.push({
    ...workflow.assets[0], asset_id, duration_seconds: sourceLength,
  });
  function cut(...shots: [string, number][]) {
    let start = 0;
    manifest.video_entries = shots.map(([asset_id, duration]) => {
      const entry = { asset_id, timeline_start_seconds: start, trim_end_seconds: duration, volume: 0.6 };
      start += duration;
      return entry;
    });
    manifest.timeline_duration_seconds = start;
    manifest.manifest_revision++;
  }
  cut(["a", 3], ["b", 2]);
  function save() {
    const snapshot = initialCutiaSnapshot(workflow, node);
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    return snapshot;
  }
  return { cut, save, manifest, workflow, node };
}

function timing(snapshot: CutiaSnapshot, trackId = "main-video") {
  const track = snapshot.project.scenes[0].tracks.find(track => track.id === trackId);
  return track?.elements.map(({ id, startTime, duration, trimStart, trimEnd }) =>
    [id, startTime, duration, trimStart, trimEnd]) ?? [];
}

describe("reconciles the saved browser edit with assembly", () => {
  it.each(["old save", "new take", "edit while disconnected"])("keeps a split on its shot after a redraw with a shared file (%s)", mode => {
    const { workflow, node, manifest, save } = assemble();
    const bind = (shot: string, binding_id: string) => {
      workflow.bindings.push({ binding_id, target_node_id: node.node_id,
        source: { kind: "node_output", source_node_id: shot } } as typeof workflow.bindings[number]);
      return { binding_id, trim_end_seconds: 2, volume: 0.5 };
    };
    for (const id of ["source", "copy"]) workflow.nodes.push({ ...node, node_id: id, node_type: "video", output_asset_id: "a" });
    const copy = bind("copy", "second");
    manifest.video_entries = [bind("source", "old"), copy];
    manifest.timeline_duration_seconds = 4;
    const saved = save();
    const main = saved.project.scenes[0].tracks[0];
    if (main.type !== "video") throw new Error("Missing video");
    const left = main.elements[0];
    main.elements.splice(1, 0, { ...left, id: "right", startTime: 1, trimStart: 1, duration: 1, opacity: 0.47 });
    Object.assign(left, { duration: 1, trimEnd: 3 });
    if (mode === "old save") {
      workflow.assets.find(asset => asset.asset_id === "a")!.version_id = "now-pinned";
      saved.manifest!.clips = saved.manifest!.clips.map(({ referenceId, assetId }) => ({ referenceId, assetId }));
      for (const item of [...saved.manifest!.timing!, ...saved.project.scenes[0].tracks.flatMap(track => track.elements)]) {
        item.id = item.id.replace(":source", ":old").replace(":copy", ":second");
        if ("referenceId" in item) item.referenceId = item.referenceId === "source" ? "old" : "second";
      }
    }
    workflow.bindings.pop();
    if (mode === "edit while disconnected") {
      manifest.video_entries = [copy];
      manifest.manifest_revision++;
      save().project.settings.fps = 25;
    }
    if (mode === "new take") workflow.nodes[1].output_asset_id = "b";
    manifest.video_entries = [bind("source", "new"), copy];
    manifest.manifest_revision++;
    const next = save();
    const source = mode === "new take" ? "b" : "a";
    expect(next.project.scenes[0].tracks[0].elements).toMatchObject([
      { mediaId: source, startTime: 0, duration: 1 },
      { mediaId: source, startTime: 1, duration: 1, opacity: 0.47 },
      { mediaId: "a", startTime: 2, duration: 2 },
    ]);
    expect(next.manifest!.clips[0].referenceId).toBe("new");
    expect(timing(next, "native-audio")?.map(row => row[1])).toEqual([0, 2]);
    expect(save()).toEqual(next);
  });

  it("keeps C next to A after deleting B, inserting C and redoing A or C repeatedly", () => {
    const { cut, save, workflow } = assemble();
    const original = save();
    original.project.scenes[0].tracks[0].elements.pop();
    cut(["a", 3], ["b", 2], ["c", 2]);
    const inserted = save();
    for (const [i, id] of ["a", "c", "c"].entries()) {
      workflow.assets.find(asset => asset.asset_id === id)!.version_id = id + i;
      const next = save();
      expect(timing(next)).toEqual(timing(inserted));
      expect(next.project.metadata.duration).toBe(5);
      expect(next.manifest?.timing?.find(item => item.id === "video:c")?.startTime).toBe(5);
      expect(next.project.scenes[0].tracks.every(track =>
        track.elements.every(item => item.startTime + item.duration <= 5))).toBe(true);
      expect(save()).toEqual(next);
    }
  });

  it("never expands the left piece after a split, 2 to 1 to 2 seconds", () => {
    const { cut, save } = assemble();
    cut(["a", 2], ["b", 2]);
    const main = save().project.scenes[0].tracks[0];
    if (main.type !== "video") throw new Error("Missing main track");
    const left = main.elements[0];
    main.elements.splice(1, 0, { ...left, id: "right", startTime: 1, trimStart: 1, duration: 1 });
    Object.assign(left, { duration: 1, trimEnd: 3 });
    cut(["a", 1], ["b", 2]);
    save();
    cut(["a", 2], ["b", 2]);
    const result = save();
    expect(timing(result)).toEqual([["video:a", 0, 1, 0, 3], ["right", 1, 1, 1, 2], ["video:b", 2, 2, 0, 2]]);
    expect(result.project.metadata.duration).toBe(4);
  });

  it("does not re-extend a hand trim after the plan happens to match it", () => {
    const { cut, save } = assemble();
    const [a, b] = save().project.scenes[0].tracks[0].elements;
    Object.assign(a, { duration: 2, trimEnd: 2 });
    b.startTime = 2;
    cut(["a", 2], ["b", 2]);
    save();
    cut(["a", 4], ["b", 1]);
    expect(timing(save())).toEqual([["video:a", 0, 2, 0, 2], ["video:b", 2, 1, 0, 3]]);
  });

  it("rebuilds an explicitly automatic save without merging obsolete pieces", () => {
    const { cut, save, node, workflow } = assemble();
    const snapshot = save();
    snapshot.project.scenes[0].tracks[0].elements.pop();
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot, automatic: true };
    cut(["b", 2], ["a", 1]);
    expect(timing(initialCutiaSnapshot(workflow, node))).toEqual([["video:b", 0, 2, 0, 2], ["video:a", 2, 1, 0, 3]]);
  });

  it.each([true, false])("follows the shot of both halves sharing a file with another shot (legacy %s)", legacy => {
    const { save, node, manifest, workflow } = assemble();
    manifest.video_entries = ["first", "second"].map(binding_id => ({ binding_id, trim_end_seconds: 2, volume: 0.5 }));
    manifest.timeline_duration_seconds = 4;
    for (const id of ["first", "second"]) {
      workflow.nodes.push({ ...node, node_id: id, node_type: "video", output_asset_id: "a" });
      workflow.bindings.push({ binding_id: id, target_node_id: node.node_id,
        source: { kind: "node_output", source_node_id: id } } as typeof workflow.bindings[number]);
    }
    const main = save().project.scenes[0].tracks[0];
    if (main.type !== "video") throw new Error("Missing main track");
    const left = main.elements[0];
    if (legacy) for (const piece of main.elements) delete piece.referenceId;
    else expect(left).toMatchObject({ referenceId: "first" });
    main.elements.splice(1, 0, { ...left, id: "right", startTime: 1, trimStart: 1, duration: 1 });
    Object.assign(left, { duration: 1, trimEnd: 3 });
    workflow.nodes[1].output_asset_id = "b";
    const next = save();
    expect(next.project.scenes[0].tracks[0].elements).toMatchObject([
      { referenceId: "first", mediaId: "b" }, { referenceId: "first", mediaId: "b" },
      { referenceId: "second", mediaId: "a" },
    ]);
    workflow.nodes[2].output_asset_id = "c";
    const moved = save();
    expect(moved.project.scenes[0].tracks[0].elements).toMatchObject([{ mediaId: "b" }, { mediaId: "b" }, { mediaId: "c" }]);
    expect(moved.project.scenes[0].tracks[1].elements).toMatchObject([{ mediaId: "b" }, { mediaId: "c" }]);
  });

  it("does not adopt a personal clip just because it continues a tagged shot's source range", () => {
    const { save, node, workflow, manifest } = assemble();
    workflow.nodes.push({ ...node, node_id: "first", node_type: "video", output_asset_id: "a" });
    workflow.bindings.push({ binding_id: "first", target_node_id: node.node_id,
      source: { kind: "node_output", source_node_id: "first" } } as typeof workflow.bindings[number]);
    manifest.video_entries = [{ binding_id: "first", trim_end_seconds: 2 }];
    manifest.timeline_duration_seconds = 2;
    const main = save().project.scenes[0].tracks[0];
    if (main.type !== "video") throw new Error("Missing main track");
    main.elements.push({ ...main.elements[0], id: "mine", referenceId: undefined, startTime: 2, trimStart: 2, trimEnd: 0 });
    for (const id of ["b", "c"]) {
      workflow.nodes[1].output_asset_id = id;
      expect(save().project.scenes[0].tracks[0].elements).toMatchObject([
        { referenceId: "first", mediaId: id }, { id: "mine", mediaId: "a" },
      ]);
    }
  });

  it("cuts off only unavailable footage and moves stickers on the remaining piece", () => {
    const { save, workflow } = assemble();
    const scene = save().project.scenes[0];
    const [a, b] = scene.tracks[0].elements;
    Object.assign(a, { trimStart: 1, duration: 2, trimEnd: 1 });
    b.startTime = 2;
    scene.tracks.push({ type: "sticker", id: "stickers", hidden: false, name: "stickers", elements: [{
      type: "sticker", id: "star", name: "star", iconName: "star", opacity: 1,
      transform: { position: { x: 0, y: 0 }, scale: 1, rotate: 0 },
      startTime: 2.25, duration: 1, trimStart: 0, trimEnd: 0,
    }] });
    Object.assign(workflow.assets.find(asset => asset.asset_id === "a")!, { duration_seconds: 2.5, version_id: "short" });
    const next = save();
    expect(timing(next)).toEqual([["video:a", 0, 1.5, 1, 0], ["video:b", 1.5, 2, 0, 2]]);
    expect(timing(next, "stickers")[0][1]).toBe(1.75);
  });
  it("reopens a 3+2 cut as 2+3 on unchanged assets, including the original audio", () => {
    const { save, cut } = assemble();
    const first = save();
    const [video, original] = first.project.scenes[0].tracks;
    if (video.type !== "video" || original.type !== "audio") throw new Error("Expected clips with separate audio");
    video.transitions = [{ id: "d", type: "dissolve", duration: 0.4, fromElementId: "video:a", toElementId: "video:b" }];
    video.elements[0].opacity = 0.65;
    original.elements[1].volume = 0.23;
    const rendered = snapshotKey(first);
    cut(["a", 2], ["b", 3]);
    const next = save();
    expect(timing(next)).toEqual([["video:a", 0, 2, 0, 2], ["video:b", 2, 3, 0, 1]]);
    expect(timing(next, "native-audio")).toEqual([["audio:a", 0, 2, 0, 2], ["audio:b", 2, 3, 0, 1]]);
    expect(next.project.scenes[0].tracks[0]).toMatchObject({ transitions: video.transitions });
    expect(next.project.scenes[0].tracks[0].elements[0]).toMatchObject({ opacity: 0.65 });
    expect(next.project.scenes[0].tracks[1].elements[1]).toMatchObject({ volume: 0.23 });
    expect(snapshotKey(next)).not.toBe(rendered);
    expect(snapshotKey(first)).toBe(rendered);
    expect(save()).toEqual(next);
  });

  it("retimes existing shots before inserting, moving and removing shots and follows the music length", () => {
    const { save, cut, manifest } = assemble();
    const first = save();
    const music = first.project.scenes[0].tracks.find(track => track.id === "bgm");
    if (music?.type !== "audio") throw new Error("Expected music");
    music.elements[0].volume = 0.12;
    cut(["a", 2], ["c", 1], ["b", 3]);
    const extended = save();
    expect(timing(extended)).toEqual([["video:a", 0, 2, 0, 2], ["video:c", 2, 1, 0, 3], ["video:b", 3, 3, 0, 1]]);
    expect(timing(extended, "bgm")).toEqual([["bgm:0", 0, 6, 0, 4]]);
    expect(extended.project.scenes[0].tracks.find(track => track.id === "bgm")?.elements[0]).toMatchObject({ volume: 0.12 });
    cut(["b", 1], ["a", 2]);
    manifest.video_entries.push({ asset_id: "c", enabled: false });
    const shorter = save();
    expect(timing(shorter)).toEqual([["video:b", 0, 1, 0, 3], ["video:a", 1, 2, 0, 2]]);
    expect(timing(shorter, "native-audio")).toEqual([["audio:b", 0, 1, 0, 3], ["audio:a", 1, 2, 0, 2]]);
    expect(timing(shorter, "bgm")).toEqual([["bgm:0", 0, 3, 0, 7]]);
    expect(shorter.project.metadata.duration).toBe(3);
    expect(save()).toEqual(shorter);
  });

  it("grows and shortens repeated music without bringing back hand-deleted clips", () => {
    const { save, cut, workflow } = assemble();
    workflow.assets[1].duration_seconds = 2;
    const first = save();
    first.project.scenes[0].tracks[0].elements.pop();
    cut(["a", 4], ["b", 3]);
    const extended = save();
    expect(timing(extended, "bgm")).toEqual([
      ["bgm:0", 0, 2, 0, 0], ["bgm:1", 2, 2, 0, 0],
    ]);
    expect(timing(extended)).toEqual([["video:a", 0, 4, 0, 0]]);
    cut(["a", 1]);
    expect(timing(save(), "bgm")).toEqual([["bgm:0", 0, 1, 0, 1]]);
  });

  it("uses the new music source when its loops change with the cut", () => {
    const { save, cut, workflow, manifest } = assemble();
    save();
    workflow.assets.push({ ...workflow.assets[1], asset_id: "song", duration_seconds: 4 });
    manifest.bgm = { asset_id: "song" };
    cut(["a", 3], ["b", 3]);
    const music = save().project.scenes[0].tracks.find(track => track.id === "bgm");
    expect(music?.elements).toMatchObject([
      { mediaId: "song", startTime: 0, duration: 4 },
      { mediaId: "song", startTime: 4, duration: 2 },
    ]);
  });

  it("leaves hand-shortened music alone when the new plan would add a loop", () => {
    const { save, cut, workflow } = assemble();
    workflow.assets[1].duration_seconds = 5;
    const first = save();
    const music = first.project.scenes[0].tracks.find(track => track.id === "bgm")!;
    Object.assign(music.elements[0], { duration: 3, trimEnd: 2 });
    cut(["a", 3], ["b", 3]);
    expect(timing(save(), "bgm")).toEqual([["bgm:0", 0, 3, 0, 2]]);
  });

  it("keeps a temporarily unavailable clip and retimes it once available", () => {
    const { save, cut, workflow } = assemble();
    const first = save();
    const a = workflow.assets.find(asset => asset.asset_id === "a")!;
    const url = a.media_url;
    a.media_url = null;
    cut(["a", 2], ["b", 3]);
    expect(timing(save())[0]).toEqual(timing(first)[0]);
    a.media_url = url;
    expect(timing(save())).toEqual([["video:a", 0, 2, 0, 2], ["video:b", 2, 3, 0, 1]]);
  });

  it("keeps local video and music trims over successive assemblies", () => {
    const { save, cut } = assemble();
    const first = save();
    const [video, , music] = first.project.scenes[0].tracks;
    Object.assign(video.elements[0], { trimStart: 0.5, duration: 1.5, trimEnd: 2 });
    Object.assign(music.elements[0], { trimStart: 1, duration: 3, trimEnd: 6 });
    cut(["a", 2], ["b", 4]);
    const next = save();
    expect(timing(next)).toEqual([["video:a", 0, 1.5, 0.5, 2], ["video:b", 3, 4, 0, 0]]);
    cut(["a", 3], ["b", 1]);
    const last = save();
    expect(timing(last)).toEqual([["video:a", 0, 1.5, 0.5, 2], ["video:b", 3, 1, 0, 3]]);
    expect(timing(last, "bgm")).toEqual([["bgm:0", 0, 3, 1, 6]]);
  });

  it("keeps the user's cut order when automatic lengths change", () => {
    const { save, cut } = assemble();
    const first = save();
    const track = first.project.scenes[0].tracks[0];
    track.elements.reverse();
    track.elements[0].startTime = 0;
    track.elements[1].startTime = 2;
    cut(["a", 2], ["b", 3]);
    const next = save();
    expect(timing(next)).toEqual([["video:b", 0, 3, 0, 1], ["video:a", 3, 2, 0, 2]]);
    expect(timing(next, "native-audio")).toEqual([["audio:b", 0, 3, 0, 1], ["audio:a", 3, 2, 0, 2]]);
    expect(save()).toEqual(next);
    cut(["a", 3], ["b", 1]);
    const shorter = save();
    expect(timing(shorter)).toEqual([["video:b", 0, 1, 0, 3], ["video:a", 1, 3, 0, 1]]);
    expect(timing(shorter, "native-audio")).toEqual([["audio:b", 0, 1, 0, 3], ["audio:a", 1, 3, 0, 1]]);
  });

  it("keeps the gap after a manual trim without losing separate audio edits", () => {
    const { save, cut } = assemble();
    const [video, original] = save().project.scenes[0].tracks;
    Object.assign(video.elements[0], { trimStart: 0.5, duration: 2.5 });
    Object.assign(original.elements[1], { trimStart: 1, duration: 0.8, trimEnd: 2.2, volume: 0.22 });
    cut(["a", 2], ["b", 3]);
    const next = save();
    expect(timing(next)).toEqual([["video:a", 0, 2.5, 0.5, 1], ["video:b", 3, 3, 0, 1]]);
    expect(timing(next, "native-audio")).toEqual([["audio:a", 0, 2.5, 0.5, 1], ["audio:b", 3, 0.8, 1, 2.2]]);
    expect(save()).toEqual(next);
    cut(["a", 3], ["b", 2]);
    const last = save();
    expect(timing(last)).toEqual([["video:a", 0, 2.5, 0.5, 1], ["video:b", 3, 2, 0, 2]]);
    expect(timing(last, "native-audio")).toEqual([["audio:a", 0, 2.5, 0.5, 1], ["audio:b", 3, 0.8, 1, 2.2]]);
    expect(last.project.scenes[0].tracks[1].elements[1]).toMatchObject({ volume: 0.22 });
    expect(save()).toEqual(last);
  });

  it("does not reapply a displaced assembly over later edits on an unchanged plan", () => {
    const { save, cut } = assemble();
    const video = save().project.scenes[0].tracks[0];
    Object.assign(video.elements[0], { trimStart: 0.5, duration: 2.5 });
    cut(["a", 2], ["b", 3]);
    const next = save();
    Object.assign(next.project.scenes[0].tracks[0].elements[0], { duration: 1.5, trimEnd: 2 });
    expect(save()).toEqual(next);
  });

  it("adopts a baseline without changing a saved cut that has references but no timing", () => {
    const { save, cut } = assemble();
    const first = save();
    delete first.manifest!.timing;
    cut(["a", 2], ["b", 3]);
    const adopted = save();
    expect(adopted.project).toEqual(first.project);
    expect(adopted.manifest?.timing?.[0]).toMatchObject({ id: "video:a", duration: 2 });
    expect(save()).toEqual(adopted);
  });

  it("removes and recreates the generated empty tail as the plan changes", () => {
    const { save, cut, manifest } = assemble();
    manifest.bgm = null;
    manifest.timeline_duration_seconds = 8;
    save();
    cut(["a", 2], ["b", 2]);
    const next = save();
    expect(timing(next, "timeline-duration")).toEqual([]);
    expect(next.project.metadata.duration).toBe(4);
    manifest.timeline_duration_seconds = 7;
    manifest.manifest_revision++;
    expect(timing(save(), "timeline-duration")).toEqual([["timeline-tail", 4, 3, 0, 0]]);
  });

  it.each([false, true])("closes the holes that shorter takes leave in the planned slots of a hand-made cut (music=%s)", music => {
    const { save, cut, manifest } = assemble();
    if (!music) manifest.bgm = null;
    Object.assign(save().project.scenes[0].tracks[0].elements[1], { opacity: 0.62 });
    // The server keeps the start times and the length of a laid out timeline.
    for (const entry of manifest.video_entries) entry.trim_end_seconds = 1;
    manifest.manifest_revision++;
    const next = save();
    expect(timing(next)).toEqual([["video:a", 0, 1, 0, 3], ["video:b", 1, 1, 0, 3]]);
    expect(timing(next, "native-audio")).toEqual([["audio:a", 0, 1, 0, 3], ["audio:b", 1, 1, 0, 3]]);
    expect(timing(next, "timeline-duration")).toEqual([]);
    expect(next.project.metadata.duration).toBe(2);
    if (music) expect(timing(next, "bgm")[0].slice(1, 3)).toEqual([0, 2]);
    // An export stays current when the server closes the same holes later.
    const exported = snapshotKey(next);
    cut(["a", 1], ["b", 1]);
    expect(snapshotKey(save())).toBe(exported);
  });

  it("still follows the plan after a hole was closed", () => {
    const { save, manifest } = assemble();
    Object.assign(save().project.scenes[0].tracks[0].elements[1], { opacity: 0.62 });
    const [first, second] = manifest.video_entries;
    const starts = () => {
      manifest.manifest_revision++;
      return timing(save()).map(([, start]) => start);
    };
    first.trim_end_seconds = 2;
    expect(starts()).toEqual([0, 2]);
    // Another shorter take does not open it again. A new place in the plan does.
    first.trim_end_seconds = 1;
    expect(starts()).toEqual([0, 1]);
    second.timeline_start_seconds = 2;
    expect(starts()).toEqual([0, 2]);
    first.trim_end_seconds = 0.5;
    expect(starts()).toEqual([0, 1.5]);
  });

  it("removes an untouched shot with the plan although the hole before it was closed", () => {
    const { save, cut, manifest } = assemble();
    save();
    manifest.video_entries[0].trim_end_seconds = 1;
    manifest.manifest_revision++;
    expect(timing(save()).map(([, start]) => start)).toEqual([0, 1]);
    cut(["a", 1]);
    expect(timing(save()).map(([id]) => id)).toEqual(["video:a"]);
  });

  it("keeps a shot that was moved into the hole before it when it leaves the plan", () => {
    const { save, cut, manifest } = assemble();
    manifest.video_entries[0].trim_end_seconds = 2;
    save().project.scenes[0].tracks[0].elements[1].startTime = 2.5;
    cut(["a", 2]);
    expect(timing(save()).map(([id, start]) => [id, start])).toEqual([["video:a", 0], ["video:b", 2.5]]);
  });

  it("adds no empty end to a split cut when its shorter take is accepted", () => {
    const { save, cut, manifest, workflow } = assemble();
    manifest.bgm = null;
    cut(["a", 4]);
    const { elements } = save().project.scenes[0].tracks[0];
    elements.push({ ...elements[0], id: "right", startTime: 1.5, trimStart: 1.5, duration: 2.5, opacity: 0.62 } as never);
    Object.assign(elements[0], { duration: 1.5, trimEnd: 2.5 });
    Object.assign(workflow.assets.find(asset => asset.asset_id === "a")!, { duration_seconds: 1, version_id: "short" });
    manifest.video_entries[0].trim_end_seconds = 1;
    manifest.manifest_revision++;
    const next = save();
    expect(timing(next)).toEqual([["video:a", 0, 1, 0, 0]]);
    expect(timing(next, "timeline-duration")).toEqual([]);
    const exported = snapshotKey(next);
    cut(["a", 1]);
    expect(snapshotKey(save())).toBe(exported);
  });

  it.each([false, true])("keeps the length of an empty end when a take gets shorter (music=%s)", music => {
    const { save, manifest } = assemble();
    if (!music) manifest.bgm = null;
    manifest.timeline_duration_seconds = 6;
    Object.assign(save().project.scenes[0].tracks[0].elements[1], { opacity: 0.7 });
    const [first, second] = manifest.video_entries;
    const film = () => {
      manifest.manifest_revision++;
      const next = save();
      const { duration } = next.project.metadata;
      if (music) expect(timing(next, "bgm").map(([, start, length]) => [start, length])).toEqual([[0, duration]]);
      return [...timing(next).map(([, start]) => start), duration];
    };
    second.trim_end_seconds = 1;
    expect(film()).toEqual([0, 3, 5]);
    first.trim_end_seconds = 1;
    expect(film()).toEqual([0, 1, 3]);
    // The plan closes its holes and keeps the same empty end.
    const exported = snapshotKey(save());
    second.timeline_start_seconds = 1;
    manifest.timeline_duration_seconds = 3;
    expect(film()).toEqual([0, 1, 3]);
    expect(snapshotKey(save())).toBe(exported);
    manifest.timeline_duration_seconds = 5;
    expect(film()).toEqual([0, 1, 5]);
    manifest.timeline_duration_seconds = 2.5;
    expect(film()).toEqual([0, 1, 2.5]);
    manifest.timeline_duration_seconds = 2;
    expect(film()).toEqual([0, 1, 2]);
  });

  it("follows a plan that was closed up and then made longer before the cut was opened again", () => {
    const { save, cut, manifest } = assemble();
    manifest.bgm = null;
    manifest.timeline_duration_seconds = 6;
    Object.assign(save().project.scenes[0].tracks[0].elements[1], { opacity: 0.7 });
    cut(["a", 1], ["b", 2]);
    manifest.timeline_duration_seconds = 5;
    expect(timing(save(), "timeline-duration")).toEqual([["timeline-tail", 3, 2, 0, 0]]);
  });

  it("moves an empty end that was made longer by hand with the last picture", () => {
    const { save, cut, manifest } = assemble();
    manifest.bgm = null;
    manifest.timeline_duration_seconds = 6;
    const tail = save().project.scenes[0].tracks.find(track => track.id === "timeline-duration")!;
    tail.elements[0].duration = 2.5;
    manifest.video_entries[1].trim_end_seconds = 1;
    manifest.manifest_revision++;
    expect(timing(save(), "timeline-duration")).toEqual([["timeline-tail", 4, 2.5, 0, 0]]);
    cut(["a", 4], ["b", 3]);
    expect(timing(save(), "timeline-duration")).toEqual([["timeline-tail", 7, 2.5, 0, 0]]);
  });

  it.each(["longer before", "longer after", "shorter before", "shorter after"])(
    "keeps an end that was made %s a shorter take, also when the longer take returns", change => {
      const { save, manifest } = assemble();
      manifest.bgm = null;
      manifest.timeline_duration_seconds = 6;
      const length = change.startsWith("longer") ? 1.9 : 0.4;
      save();
      const edit = () => {
        const tail = save().project.scenes[0].tracks.find(track => track.id === "timeline-duration")!;
        tail.elements[0].duration = length;
      };
      const end = (seconds: number) => {
        manifest.video_entries[1].trim_end_seconds = seconds;
        manifest.manifest_revision++;
        return timing(save(), "timeline-duration").map(([, start, duration]) => [start, duration]);
      };
      if (change.endsWith("after")) expect(end(1)).toEqual([[4, 1]]);
      edit();
      for (const seconds of [0.5, 2, 1, 2]) expect(end(seconds)).toEqual([[3 + seconds, length]]);
      // Once it is removed, the cut follows the plan again.
      save().project.scenes[0].tracks.splice(2, 1);
      expect(end(1)).toEqual([]);
      manifest.timeline_duration_seconds = 7;
      for (const seconds of [1, 0.5]) expect(end(seconds)).toEqual([[3 + seconds, 1]]);
    });

  describe("with an end that was made longer by hand", () => {
    function film() {
      const { save, manifest } = assemble();
      const { bgm } = manifest;
      manifest.bgm = null;
      manifest.timeline_duration_seconds = 6;
      const tail = () => save().project.scenes[0].tracks.find(track => track.id === "timeline-duration")!.elements[0];
      tail().duration = 1.9;
      // The length of the last shot and of the whole plan gives the end of the music and of the cut.
      const plan = (seconds: number, length = 6) => {
        manifest.video_entries[1].trim_end_seconds = seconds;
        manifest.timeline_duration_seconds = length;
        manifest.manifest_revision++;
        const next = save();
        const sound = next.project.scenes[0].tracks.find(track => track.id === "bgm")?.elements.at(-1);
        return [sound ? sound.startTime + sound.duration : 0, next.project.metadata.duration].map(time => Number(time.toFixed(6)));
      };
      return { save, plan, tail, play: () => { manifest.bgm = bgm; }, stop: () => { manifest.bgm = null; } };
    }

    it("keeps it while music covers it after a shorter take", () => {
      const { plan, play, stop } = film();
      play();
      for (const [seconds, music, end] of [[2, 6, 6.9], [1, 5.9, 5.9], [0.5, 5.4, 5.4], [2, 6, 6.9], [1, 5.9, 5.9]]) {
        expect(plan(seconds)).toEqual([music, end]);
      }
      stop();
      for (const seconds of [1, 2]) expect(plan(seconds)).toEqual([0, 4.9 + seconds]);
    });

    it("keeps it through a plan with a longer end", () => {
      const { plan } = film();
      for (const length of [6, 8, 6]) expect(plan(2, length)).toEqual([0, 6.9]);
    });

    it.each([[1.4, 1.4], [0.4, 1.4]])("takes over what is left after it was made %s seconds long", (length, later) => {
      const { plan, tail } = film();
      plan(1);
      tail().duration = length;
      expect(plan(2)).toEqual([0, 5 + length]);
      expect(plan(2, 7)).toEqual([0, 5 + later]);
    });

    it("follows the plan again once it was removed under music", () => {
      const { save, plan, play } = film();
      play();
      expect(plan(2)).toEqual([6, 6.9]);
      save().project.scenes[0].tracks.splice(2, 1);
      expect(plan(1)).toEqual([5, 5]);
      expect(plan(1, 7)).toEqual([6, 6]);
    });
  });

  it("adds to an end that was made shorter by hand when the plan gets longer", () => {
    const { save, manifest } = assemble();
    manifest.bgm = null;
    manifest.timeline_duration_seconds = 6;
    const tail = save().project.scenes[0].tracks.find(track => track.id === "timeline-duration")!;
    tail.elements[0].duration = 0.5;
    manifest.timeline_duration_seconds = 7;
    manifest.manifest_revision++;
    expect(timing(save(), "timeline-duration").map(([, start, duration]) => [start, duration])).toEqual([[5, 1.5]]);
  });

  it("leaves an empty end that was removed by hand out until the plan gets longer", () => {
    const { save, cut, manifest } = assemble();
    manifest.bgm = null;
    manifest.timeline_duration_seconds = 6;
    save().project.scenes[0].tracks.splice(2, 1);
    cut(["a", 3], ["b", 1]);
    manifest.timeline_duration_seconds = 6;
    expect(save().project.metadata.duration).toBe(4);
    manifest.timeline_duration_seconds = 7;
    manifest.manifest_revision++;
    expect(save().project.metadata.duration).toBe(5);
  });

  it("keeps a pre-manifest edit intact when adopting the new baseline", () => {
    const { save, cut } = assemble();
    const first = save();
    delete first.manifest;
    first.project.scenes[0].tracks[0].elements.pop();
    cut(["a", 1], ["b", 3]);
    const next = save();
    expect(next.project).toEqual(first.project);
    expect(save()).toEqual(next);
  });

  it("rejects a malformed baseline instead of overwriting a saved project", () => {
    const { save } = assemble();
    const first = save();
    first.manifest!.timing![0].duration = -1;
    expect(save).toThrow("saved editing project");
  });
});

function editSequence(withC = true) {
  const { cut, save } = assemble(8);
  if (withC) cut(["a", 3], ["b", 2], ["c", 2]);
  const scene = save().project.scenes[0];
  const [main, original] = scene.tracks;
  if (main.type !== "video" || original.type !== "audio") throw new Error("Expected separate audio");
  const [a, b, c] = main.elements;
  function closeTrim() {
    Object.assign(a, { duration: 2, trimEnd: 6 });
    b.startTime = 2;
    c.startTime = 4;
  }
  function splitB() {
    main.elements.push({ ...b, id: "right", startTime: 4, trimStart: 1, duration: 1 });
    Object.assign(b, { duration: 1, trimEnd: 7 });
  }
  function check(...clips: [string, number, number][]) {
    const next = save();
    expect(timing(next).map(([id, start, duration]) => [String(id).replace("video:", ""), start, duration])).toEqual(clips);
    expect(save()).toEqual(next);
    return next;
  }
  return { a, b, c, scene, main, original, closeTrim, splitB, cut, check };
}

describe("placing the saved sequence after a plan change", () => {
  it("keeps both halves of a hand split together after a longer opening shot", () => {
    const { splitB, cut, check } = editSequence();
    splitB();
    cut(["a", 5], ["b", 2], ["c", 2]);
    const next = check(["a", 0, 5], ["b", 5, 1], ["right", 6, 1], ["c", 7, 2]);
    expect(timing(next, "native-audio")[1]).toEqual(["audio:b", 5, 2, 0, 6]);
  });

  it("keeps the one-second gap made by hand after a growing shot", () => {
    const { b, cut, check } = editSequence(false);
    b.startTime = 4;
    cut(["a", 5], ["b", 2]);
    check(["a", 0, 5], ["b", 6, 2]);
  });

  it("carries both parts of a recording when split pieces have a gap", () => {
    const { main, splitB, cut, check } = editSequence(false);
    splitB();
    main.elements[2].startTime = 5;
    for (const length of [4, 2]) {
      cut(["a", length], ["b", 2]);
      const result = check(["a", 0, length], ["b", length, 1], ["right", length + 2, 1]);
      expect(timing(result, "native-audio").map(row => row.slice(1))).toEqual([
        [0, length, 0, 8 - length], [length, 1, 0, 7], [length + 2, 1, 1, 6],
      ]);
    }
  });

  it("keeps a manually reordered shot when it leaves the plan", () => {
    const { a, b, cut, check } = editSequence();
    b.startTime = 0;
    a.startTime = 2;
    cut(["a", 4], ["c", 1]);
    check(["b", 0, 2], ["a", 2, 4], ["c", 6, 1]);
  });

  it("keeps a closed trim closed and moves the following shots without overlap", () => {
    const { closeTrim, cut, check } = editSequence();
    closeTrim();
    cut(["a", 4], ["b", 5], ["c", 1]);
    check(["a", 0, 2], ["b", 2, 5], ["c", 7, 1]);
  });

  it("inserts the new shot at the closed trim instead of at the end", () => {
    const { closeTrim, cut, check } = editSequence();
    closeTrim();
    cut(["a", 3], ["d", 2], ["b", 2], ["c", 2]);
    check(["a", 0, 2], ["d", 2, 2], ["b", 4, 2], ["c", 6, 2]);
  });

  it("keeps the user's clip after the growing sequence", () => {
    const { main, b, cut, check } = editSequence(false);
    main.elements[2] = { ...b, referenceId: undefined, id: "mine", mediaId: "own", startTime: 5 };
    cut(["a", 5], ["b", 2]);
    check(["a", 0, 5], ["b", 5, 2], ["mine", 7, 2]);
  });

  it("keeps a split together on a plan reorder and drops transitions between former neighbours", () => {
    const { main, splitB, cut, check } = editSequence();
    splitB();
    main.transitions = [
      { id: "gone", type: "fade", duration: 0.3, fromElementId: "video:a", toElementId: "video:b" },
      { id: "keep", type: "fade", duration: 0.2, fromElementId: "video:b", toElementId: "right" },
    ];
    cut(["b", 2], ["d", 1], ["a", 3], ["c", 1]);
    const next = check(["b", 0, 1], ["right", 1, 1], ["d", 2, 1], ["a", 3, 3], ["c", 6, 1]);
    expect(next.project.scenes[0].tracks[0]).toMatchObject({ transitions: [main.transitions[1]] });
  });

  it("drops a manual gap after its neighbours are separated and keeps edited shots removed from the plan", () => {
    const { b, c, cut, check } = editSequence();
    b.startTime = 4;
    Object.assign(c, { startTime: 6, duration: 1, trimEnd: 7 });
    cut(["a", 2], ["d", 2], ["b", 2]);
    check(["a", 0, 2], ["d", 2, 2], ["b", 4, 2], ["c", 6, 1]);
  });

  it("moves captions, overlays and individually edited audio by their host picture's offset", () => {
    const { main, original, scene, cut, check } = editSequence();
    Object.assign(original.elements[1], { startTime: 3.25, duration: 0.75, trimStart: 0.5, trimEnd: 6.75, volume: 0.4 });
    scene.tracks.push({ ...main, isMain: false, id: "overlay",
      elements: [{ ...main.elements[0], id: "cutaway", startTime: 5.5, duration: 1 }] });
    scene.tracks.push({ id: "titles", name: "Titles", type: "text", hidden: false, elements: [{
      id: "caption", name: "caption", type: "text", content: "Caption", startTime: 3.5, duration: 1,
      trimStart: 0, trimEnd: 0, fontSize: 12, fontFamily: "Arial", color: "white", backgroundColor: "black",
      textAlign: "center", fontWeight: "normal", fontStyle: "normal", textDecoration: "none",
      transform: main.elements[0].transform, opacity: 1,
    }] });
    cut(["c", 2], ["a", 4], ["b", 1]);
    const next = check(["c", 0, 2], ["a", 2, 4], ["b", 6, 1]);
    expect(timing(next, "titles")[0]).toEqual(["caption", 6.5, 1, 0, 0]);
    expect(timing(next, "overlay")[0][1]).toBe(0.5);
    expect(timing(next, "native-audio")).toEqual([
      ["audio:c", 0, 2, 0, 6], ["audio:a", 2, 4, 0, 4], ["audio:b", 6.25, 0.75, 0.5, 6.75],
    ]);
  });

  it("keeps a shot with hand-edited opacity when it leaves the plan", () => {
    const { b, cut, check } = editSequence();
    b.opacity = 0.42;
    cut(["a", 2], ["c", 2]);
    const next = check(["a", 0, 2], ["b", 2, 2], ["c", 4, 2]);
    expect(next.project.scenes[0].tracks[0].elements[1]).toMatchObject({ opacity: 0.42 });
  });

  it("only keeps transitions on adjacent pictures in the resulting order", () => {
    const { main, cut, check } = editSequence();
    main.transitions = [
      { id: "lost", type: "fade", duration: 0.2, fromElementId: "video:a", toElementId: "video:b" },
      { id: "flip", type: "dissolve", duration: 0.3, fromElementId: "video:b", toElementId: "video:c" },
    ];
    cut(["a", 2], ["c", 3], ["b", 1]);
    const next = check(["a", 0, 2], ["c", 2, 3], ["b", 5, 1]);
    expect(next.project.scenes[0].tracks[0]).toMatchObject({ transitions: [
      { id: "flip", type: "dissolve", duration: 0.3, fromElementId: "video:c", toElementId: "video:b" },
    ] });
  });

  it("keeps a hand trim when the removed shot returns to a subsequent plan", () => {
    const { b, cut, check } = editSequence();
    Object.assign(b, { duration: 1, trimEnd: 7 });
    cut(["a", 2], ["c", 2]);
    check(["a", 0, 2], ["b", 2, 1], ["c", 4, 2]);
    cut(["a", 2], ["b", 4], ["c", 1]);
    const next = check(["a", 0, 2], ["b", 2, 1], ["c", 4, 1]);
    expect(timing(next, "native-audio").filter(([id]) => id === "audio:b")).toEqual([["audio:b", 2, 1, 0, 7]]);
  });

  it("inserts after the last split piece before an unrelated clip", () => {
    const { main, a, splitB, cut, check } = editSequence(false);
    splitB();
    main.elements.push({ ...a, referenceId: undefined, id: "mine", mediaId: "own", startTime: 5, duration: 1 });
    cut(["a", 4], ["b", 2], ["d", 1]);
    check(["a", 0, 4], ["b", 4, 1], ["right", 5, 1], ["d", 6, 1], ["mine", 7, 1]);
  });

  it("leaves no generated sound from a picture deleted by hand and removes empty generated tracks", () => {
    const { main, cut, check } = editSequence(false);
    main.elements.pop();
    cut(["b", 2]);
    const next = check();
    expect(next.project.scenes[0].tracks.some(track => track.id === "native-audio")).toBe(false);
  });

  it("matches fresh assembly for an untouched timeline with explicit empty space", () => {
    const { save, cut, manifest } = assemble();
    save();
    cut(["a", 2], ["d", 1], ["b", 3]);
    manifest.video_entries[1].timeline_start_seconds = 4;
    manifest.video_entries[2].timeline_start_seconds = 5;
    manifest.timeline_duration_seconds = 8;
    expect(timing(save())).toEqual([["video:a", 0, 2, 0, 2], ["video:d", 4, 1, 0, 3], ["video:b", 5, 3, 0, 1]]);
  });

  it("does not mute the picture or double its sound when the plan changes how original sound is carried", () => {
    const { save, cut, manifest } = assemble();
    save();
    cut(["a", 2], ["b", 3]);
    for (const entry of manifest.video_entries) entry.volume = 1;
    const combined = save();
    expect(combined.project.scenes[0].tracks[0].elements).toMatchObject([{ muted: false }, { muted: false }]);
    expect(combined.project.scenes[0].tracks.some(track => track.id === "native-audio")).toBe(false);
    cut(["b", 3], ["a", 2]);
    const separate = save();
    expect(separate.project.scenes[0].tracks[0].elements).toMatchObject([{ muted: true }, { muted: true }]);
    expect(timing(separate, "native-audio")).toEqual([["audio:b", 0, 3, 0, 1], ["audio:a", 3, 2, 0, 2]]);
  });
});
