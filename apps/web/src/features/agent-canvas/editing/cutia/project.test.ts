import { describe, expect, it } from "vitest";
import { editingFixture } from "./fixtures.test-support.ts";
import { CUTIA_PROJECT_KEY, initialCutiaSnapshot, isCutiaSnapshot, legacyMigrationNotes, snapshotKey } from "./project.ts";

describe("Cutia project migration", () => {
  it("keeps a pinned copy separate from a later take of the same file on both tracks", () => {
    const { workflow, node } = editingFixture();
    const manifest = node.structured_content.manifest as { video_entries: unknown[]; bgm: unknown };
    const owner = { ...node, node_type: "video" as const, node_id: "owner", output_asset_id: "video-1", output_asset_version_id: "red" };
    workflow.nodes.push(owner, { ...owner, node_id: "copy" });
    manifest.bgm = null;
    manifest.video_entries = ["owner", "copy"].map(id => {
      workflow.bindings.push({ binding_id: id, target_node_id: node.node_id,
        source: { kind: "node_output", source_node_id: id } } as typeof workflow.bindings[number]);
      return { binding_id: id, volume: 0.4 };
    });
    workflow.assets[0].version_id = "red";
    const saved = initialCutiaSnapshot(workflow, node);
    owner.output_asset_version_id = "green";
    workflow.assets.unshift({ ...workflow.assets[0], version_id: "green", duration_seconds: 4 });
    for (const automatic of [true, false]) {
      node.parameters[CUTIA_PROJECT_KEY] = { snapshot: saved, automatic };
      const cut = initialCutiaSnapshot(workflow, node);
      expect(cut.manifest?.clips.map(c => c.versionId)).toEqual(["green", "red"]);
      for (const track of cut.project.scenes[0].tracks) {
        expect(track.elements.map(el => "mediaId" in el && cut.media.find(m => m.id === el.mediaId)?.url))
          .toEqual(["/api/v2/assets/video-1/content?v=green", "/api/v2/assets/video-1/content?v=red"]);
        expect(track.elements.map(el => el.duration)).toEqual([4, 6]);
      }
      node.parameters[CUTIA_PROJECT_KEY] = { snapshot: cut };
      expect(snapshotKey(initialCutiaSnapshot(workflow, node))).toBe(snapshotKey(cut));
    }
  });

  it("keeps a personal use of a pinned file when the connected shot is redone", () => {
    const { workflow, node } = editingFixture();
    workflow.assets[0].version_id = "old";
    const saved = initialCutiaSnapshot(workflow, node);
    const main = saved.project.scenes[0].tracks[0];
    if (main.type !== "video") throw new Error("Expected video");
    main.elements.push({ ...main.elements[0], id: "personal", referenceId: undefined, startTime: 3 });
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: saved };
    workflow.assets[0].version_id = "new";
    const cut = initialCutiaSnapshot(workflow, node);
    expect(cut.project.scenes[0].tracks[0].elements.map(piece =>
      "mediaId" in piece && cut.media.find(m => m.id === piece.mediaId)?.versionId)).toEqual(["new", "old"]);
  });

  it.each(["bgm-1", "new-file"])("uses the selected music take after trimming a loop by hand (%s)", assetId => {
    const { workflow, node } = editingFixture();
    const music = { ...node, node_id: "song", node_type: "audio" as const,
      output_asset_id: "bgm-1", output_asset_version_id: "original" };
    workflow.nodes.push(music);
    workflow.bindings.push({ binding_id: "link", target_node_id: node.node_id,
      source: { kind: "node_output", source_node_id: "song" } } as typeof workflow.bindings[number]);
    (node.structured_content.manifest as { bgm: unknown }).bgm = { binding_id: "link" };
    workflow.assets[1].version_id = "original";
    const saved = initialCutiaSnapshot(workflow, node);
    Object.assign(saved.project.scenes[0].tracks[1].elements[0], { duration: 1, trimEnd: 1, volume: 0.2 });
    if (assetId === "bgm-1") {
      // Earlier saves identified the soundtrack only in the manifest.
      for (const loop of saved.project.scenes[0].tracks[1].elements) delete loop.referenceId;
      for (const clip of saved.manifest!.clips) delete clip.sourceNodeId;
    }
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: saved };
    workflow.assets.push({ ...workflow.assets[1], asset_id: assetId, version_id: "copy" });
    music.output_asset_id = assetId;
    music.output_asset_version_id = "copy";
    const cut = initialCutiaSnapshot(workflow, node);
    const loops = cut.project.scenes[0].tracks[1].elements;
    expect(loops[0]).toMatchObject({ duration: 1, trimEnd: 1, volume: 0.2 });
    expect(loops.map(loop => "mediaId" in loop && cut.media.find(m => m.id === loop.mediaId)?.versionId))
      .toEqual(["copy", "copy", "copy"]);
  });

  it("preserves source trims and BGM volume while translating to native Cutia durations", () => {
    const { snapshot } = editingFixture();
    expect(snapshot.project.scenes[0].tracks[0].elements[0]).toMatchObject({ mediaId: "video-1", startTime: 0, duration: 3, trimStart: 2, trimEnd: 1 });
    const bgm = snapshot.project.scenes[0].tracks.find((track) => track.id === "bgm")!;
    expect(bgm.elements[0]).toMatchObject({ startTime: 0, duration: 2, volume: 0.35 });
    expect(bgm.elements[1]).toMatchObject({ startTime: 2, duration: 2, volume: 0.35 });
    expect(snapshot.project.settings).toMatchObject({ fps: 10, canvasSize: { width: 320, height: 180 } });
    expect(isCutiaSnapshot(snapshot)).toBe(true);
  });

  it("preserves fill, source audio volume and an explicit empty tail", () => {
    const { workflow, node } = editingFixture();
    const manifest = node.structured_content.manifest as Record<string, unknown>;
    manifest.bgm = null;
    manifest.timeline_duration_seconds = 8;
    manifest.output = { resolution: "180x320", fps: 24 };
    manifest.video_entries = [{ asset_id: "video-1", trim_start_seconds: 2, trim_end_seconds: 5, volume: 0.4, fit_mode: "fill" }];
    const migrated = initialCutiaSnapshot(workflow, node);
    const tracks = migrated.project.scenes[0].tracks;
    expect(tracks[0].elements[0]).toMatchObject({ muted: true, transform: { scale: 256 / 81 } });
    expect(tracks.find(track => track.id === "native-audio")?.elements[0]).toMatchObject({ duration: 3, trimStart: 2, volume: 0.4 });
    expect(tracks.find(track => track.id === "timeline-duration")?.elements[0]).toMatchObject({ startTime: 3, duration: 5 });
  });

  it("ignores retired legacy fades without migration warnings", () => {
    const { workflow, node, snapshot } = editingFixture();
    const manifest = node.structured_content.manifest as { bgm: Record<string, unknown>; video_entries: Record<string, unknown>[] };
    manifest.bgm.fade_in_seconds = 1;
    manifest.bgm.fade_out_seconds = 1;
    manifest.video_entries[0].transition = "fade";
    manifest.video_entries[0].transition_duration_seconds = 0.5;
    expect(initialCutiaSnapshot(workflow, node)).toEqual(snapshot);
    expect(legacyMigrationNotes(workflow, node)).toEqual([]);
  });

  it("restores native multi-track edits instead of regenerating the legacy timeline", () => {
    const { node, workflow, snapshot } = editingFixture();
    snapshot.project.scenes[0].tracks.push({ id: "titles", type: "text", name: "Titles", hidden: false, elements: [] });
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    const restored = initialCutiaSnapshot(workflow, node);
    expect(restored.project.scenes[0].tracks.at(-1)?.id).toBe("titles");
    expect(restored.media.map((asset) => asset.assetId)).toEqual(["video-1", "bgm-1"]);
  });

  it("records manifest inputs and invalidates a render when a used clip changes version", () => {
    const { workflow, node } = editingFixture();
    workflow.assets[0].version_id = "v1";
    const original = initialCutiaSnapshot(workflow, node);
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: original };
    workflow.assets[0].version_id = "v2";
    const next = initialCutiaSnapshot(workflow, node);
    expect(next.media[0].url).toBe("/api/v2/assets/video-1/content?v=v2");
    expect(snapshotKey(next)).not.toBe(snapshotKey(original));
    expect(next.manifest).toMatchObject({ revision: 2, clips: [
      { referenceId: "video-1", assetId: "video-1", versionId: "v2" },
      { referenceId: "bgm-1", assetId: "bgm-1" },
    ] });
    expect(JSON.parse(snapshotKey(next)).media[0].versionId).toBe("v2");
    // The film check compares these numbers with the saved cut.
    const clip = next.project.scenes[0].tracks[0].elements[0];
    clip.duration = 73 / 30;
    expect(JSON.parse(snapshotKey(next)).scenes[0].tracks[0].elements[0].duration).toBe(clip.duration);
  });

  it.each([5, 2])("places a new shot planned at %i directly after a manual cut", planned => {
    const start = 4;
    const { workflow, node, snapshot } = editingFixture();
    const scene = snapshot.project.scenes[0];
    const main = scene.tracks[0];
    Object.assign(main.elements[0], { startTime: 2, trimStart: 3, duration: 2, opacity: 0.6 });
    scene.tracks.push({ id: "titles", type: "text", name: "Titles", hidden: false, elements: [] });
    snapshot.project.settings.fps = 25;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    workflow.assets.push({ ...workflow.assets[0], asset_id: "second", version_id: "s1" });
    const manifest = node.structured_content.manifest as {
      video_entries: unknown[]; manifest_revision: number; timeline_duration_seconds: number;
    };
    manifest.manifest_revision++;
    manifest.timeline_duration_seconds = planned + 2;
    manifest.video_entries.push({ asset_id: "second", timeline_start_seconds: planned, trim_end_seconds: 2, volume: 0.3 });
    const next = initialCutiaSnapshot(workflow, node);
    const tracks = next.project.scenes[0].tracks;
    expect(tracks[0].elements).toHaveLength(2);
    expect(tracks[0].elements[0]).toEqual(main.elements[0]);
    expect(tracks[0].elements[1]).toMatchObject({ mediaId: "second", startTime: start, duration: 2, muted: true });
    expect(tracks.find(track => track.id === "native-audio")?.elements[0]).toMatchObject({ mediaId: "second", startTime: start, volume: 0.3 });
    expect(next.media.at(-1)).toMatchObject({ assetId: "second", versionId: "s1" });
    expect(tracks.find(track => track.id === "titles")).toEqual(scene.tracks.at(-1));
    expect(next.project.settings.fps).toBe(25);
    expect(next.project.metadata.duration).toBe(start + 2);
    expect(main.elements).toHaveLength(1);
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: next };
    expect(initialCutiaSnapshot(workflow, node)).toEqual(next);
  });

  it("does not put a hand-deleted shot back even when another shot arrives", () => {
    const { workflow, node, snapshot } = editingFixture();
    snapshot.project.scenes[0].tracks[0].elements.length = 0;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    workflow.assets.push({ ...workflow.assets[0], asset_id: "second" });
    const manifest = node.structured_content.manifest as { video_entries: unknown[]; manifest_revision: number };
    manifest.manifest_revision++;
    manifest.video_entries.push({ asset_id: "second", timeline_start_seconds: 3, trim_end_seconds: 2 });
    const next = initialCutiaSnapshot(workflow, node);
    expect(next.project.scenes[0].tracks[0].elements).toMatchObject([{ mediaId: "second", startTime: 0 }]);
    next.project.scenes[0].tracks[0].elements.length = 0;
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: next };
    manifest.manifest_revision++;
    expect(initialCutiaSnapshot(workflow, node).project.scenes[0].tracks[0].elements).toHaveLength(0);
  });

  it("follows a binding to a new asset without replacing a trimmed or split edit", () => {
    const { workflow, node } = editingFixture();
    const manifest = node.structured_content.manifest as { video_entries: unknown[] };
    manifest.video_entries = [{ binding_id: "link", trim_start_seconds: 1, trim_end_seconds: 5 }];
    workflow.bindings.push({ binding_id: "link", target_node_id: node.node_id,
      source: { kind: "node_output", source_node_id: "shot" } } as typeof workflow.bindings[number]);
    const shot = { ...node, node_id: "shot", node_type: "video" as const, output_asset_id: "video-1" };
    workflow.nodes.push(shot);
    const snapshot = initialCutiaSnapshot(workflow, node);
    const track = snapshot.project.scenes[0].tracks[0];
    if (track.type !== "video") throw new Error("Expected a video track");
    track.elements[0].duration = 2;
    track.elements.push({ ...track.elements[0], id: "split", trimStart: 3, startTime: 2 });
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot };
    shot.output_asset_id = "new-asset";
    workflow.assets.push({ ...workflow.assets[0], asset_id: "new-asset", version_id: "replacement" });
    const next = initialCutiaSnapshot(workflow, node);
    const [first, second] = next.project.scenes[0].tracks[0].elements;
    for (const clip of [first, second]) {
      expect("mediaId" in clip && next.media.find(media => media.id === clip.mediaId)).toMatchObject({ assetId: "new-asset", versionId: "replacement" });
    }
    expect(second).toMatchObject({ id: "split", trimStart: 3, startTime: 2 });
  });

  it("does not overwrite an unreadable saved project with an automatic migration", () => {
    const { node, workflow } = editingFixture();
    node.parameters[CUTIA_PROJECT_KEY] = { snapshot: { schemaVersion: 99 } };
    expect(() => initialCutiaSnapshot(workflow, node)).toThrow("saved editing project");
  });

  it("invalidates exports for content changes, but not timestamps or viewport changes", () => {
    const { snapshot } = editingFixture();
    const original = snapshotKey(snapshot);
    snapshot.project.metadata.updatedAt = new Date();
    snapshot.project.timelineViewState = { zoomLevel: 3, scrollLeft: 50, playheadTime: 1 };
    expect(snapshotKey(snapshot)).toBe(original);
    snapshot.project.scenes[0].tracks[0].elements[0].trimStart += 1;
    expect(snapshotKey(snapshot)).not.toBe(original);
  });
});
