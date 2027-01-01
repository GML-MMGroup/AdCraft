import assert from "node:assert/strict";

function index(items, key) {
  const result = new Map();
  for (const item of items) {
    assert.ok(item[key] && !result.has(item[key]), "Missing or duplicate " + key);
    result.set(item[key], item);
  }
  return result;
}

export async function snapshot(client) {
  const [canvas, library] = await Promise.all([client.wf(), client.wf("/assets")]);
  assert.equal(library.workflow_id, canvas.workflow_id);
  const nodes = index(canvas.nodes, "node_id");
  const versions = new Map();
  for (const node of nodes.keys()) {
    const history = await client.wf("/nodes/" + encodeURIComponent(node) + "/versions");
    assert.equal(history.node_id, node);
    assert.equal(history.workflow_id, canvas.workflow_id);
    index(history.versions, "version_id");
    versions.set(node, history.versions);
  }
  return {
    nodes, versions, bindings: index(canvas.bindings, "binding_id"),
    assets: index(library.assets, "version_id"), current: index(canvas.assets, "asset_id"),
  };
}

// The library contains all versions. The canvas only projects the latest used assets.
export function current(state, nodeId) {
  const node = state.nodes.get(nodeId);
  assert.equal(node.status, "ready", "Node not ready " + nodeId);
  const asset = state.assets.get(node.output_asset_version_id);
  assert.equal(asset?.status, "ready", "Version absent from project assets " + nodeId);
  assert.equal(asset.asset_id, node.output_asset_id);
  const canvas = state.current.get(asset.asset_id);
  assert.equal(canvas?.version_id, asset.version_id, "Stale canvas version " + nodeId);
  assert.equal(canvas.checksum, asset.checksum);
  const [version] = state.versions.get(nodeId);
  assert.equal(version?.asset_id, asset.asset_id);
  assert.equal(version.version_id, asset.version_id, "Stale node version " + nodeId);
  assert.equal(version.is_current, true);
  return asset;
}

function sameEntries(before, after, except, label) {
  for (const [key, value] of before) {
    if (!except.has(key)) assert.deepEqual(after.get(key), value, label + " changed " + key);
  }
}

export function compare(before, after, {
  added = [], changed = [], uploads = [], published = [], exported = null,
} = {}) {
  const written = published.map(task => task.node_id);
  if (exported) written.push(exported);
  assert.deepEqual(new Set(after.nodes.keys()), new Set([...before.nodes.keys(), ...added]), "Unexpected nodes");
  sameEntries(before.nodes, after.nodes, new Set([...written, ...changed]), "Unrelated node");
  sameEntries(before.versions, after.versions, new Set(written), "Version history");
  sameEntries(before.bindings, after.bindings, new Set(), "Binding");
  for (const [key, binding] of after.bindings) {
    assert.ok(before.bindings.has(key) || added.includes(binding.target_node_id), "Unexpected binding");
  }
  for (const node of changed) {
    for (const key of ["output_asset_id", "output_asset_version_id"]) {
      assert.equal(after.nodes.get(node)[key], before.nodes.get(node)[key], "Unexpected output change");
    }
  }

  const expected = [...before.assets.keys(), ...uploads.map(asset => asset.version_id)];
  const touched = new Set();
  for (const node of written) {
    const asset = current(after, node);
    const [version, ...old] = after.versions.get(node);
    assert.deepEqual(old, before.versions.get(node).map(v => ({ ...v, is_current: false })), "Earlier versions changed");
    assert.ok(!expected.includes(version.version_id), "Reused a version ID");
    if (old.length) {
      assert.equal(asset.asset_id, old[0].asset_id, "Redo must reuse the asset");
      assert.equal(version.version_no, old[0].version_no + 1);
    }
    expected.push(asset.version_id);
    touched.add(asset.asset_id);
    if (node === exported) continue;
    const task = published.find(item => item.node_id === node);
    assert.equal(asset.version_id, task.result.version_id);
    assert.equal(asset.asset_id, task.result.asset_id);
    assert.equal(asset.checksum, task.result.media.sha256);
    assert.equal(asset.media_type, task.kind);
    assert.equal(asset.provider, "codex");
    assert.equal(asset.model_id, task.result.execution.tool);
    assert.equal(version.origin, "codex");
    assert.equal(version.provider, "codex");
    assert.equal(version.model_id, asset.model_id);
    assert.equal(version.version_no, task.result.version_no);
    assert.equal(version.task_id, task.task_id);
    assert.deepEqual(version.execution, task.result.execution);
    assert.equal(version.media.sha256, asset.checksum);
  }
  assert.deepEqual(new Set(after.assets.keys()), new Set(expected), "Unexpected asset versions");
  sameEntries(before.assets, after.assets, new Set(), "Stored asset");
  sameEntries(before.current, after.current, touched, "Canvas asset");
  for (const asset of after.current.keys()) {
    if (!added.length) assert.ok(before.current.has(asset) || touched.has(asset), "Unexpected canvas asset");
  }
}

function source(state, entry, node, editor) {
  assert.equal(entry.enabled, true);
  if (entry.binding_id) {
    const binding = state.bindings.get(entry.binding_id);
    assert.equal(binding?.enabled, true);
    assert.equal(binding.target_node_id, editor);
    assert.equal(binding.source.source_node_id, node);
  } else {
    assert.equal(entry.asset_id, state.nodes.get(node).output_asset_id);
  }
  return current(state, node);
}

export function timeline(state, film, { editor, clips, seconds, music }) {
  const { manifest, preview } = state.nodes.get(editor).structured_content;
  assert.equal(film.editing_node_id, editor);
  assert.deepEqual(film.missing_shot_numbers, []);
  assert.equal(film.shots.length, clips.length);
  const entries = manifest.video_entries.filter(e => e.enabled).sort((a, b) => a.timeline_start_seconds - b.timeline_start_seconds);
  assert.equal(entries.length, clips.length);
  let start = 0;
  for (const [i, node] of clips.entries()) {
    const shot = film.shots[i];
    const entry = entries[i];
    const asset = source(state, entry, node, editor);
    assert.equal(shot.number, i + 1);
    assert.equal(shot.clip_node_id, node);
    assert.equal(shot.clip_state, "ready");
    assert.equal(shot.clip_version_id, asset.version_id, "Wrong timeline version");
    assert.equal(shot.planned_seconds, seconds[i]);
    assert.equal(shot.timeline_seconds, seconds[i]);
    assert.equal(shot.timeline_start_seconds, start);
    assert.equal(entry.timeline_start_seconds, start);
    const end = entry.trim_end_seconds ?? asset.duration_seconds;
    assert.ok(Math.abs(end - entry.trim_start_seconds - seconds[i]) < 0.0001, "Wrong trim on shot " + shot.number);
    const view = preview.clips.find(clip => clip.reference_id === (entry.binding_id ?? entry.asset_id));
    assert.equal(view?.availability, "available");
    assert.equal(view.asset_id, asset.asset_id);
    const previewUrl = new URL(view.preview_url, "http://localhost");
    assert.equal(previewUrl.searchParams.get("v"), asset.version_id, "Stale editing preview");
    start += seconds[i];
  }
  for (const length of [film.target_seconds, film.planned_seconds, film.timeline_seconds, manifest.timeline_duration_seconds]) {
    assert.equal(length, start);
  }
  if (music) {
    const asset = source(state, manifest.bgm, music, editor);
    assert.equal(preview.bgm_asset_id, asset.asset_id);
    assert.equal(preview.bgm_availability, "available");
    assert.equal(film.sound.music_node_id, music);
    assert.ok(film.sound.music_ready && film.sound.music_on_timeline && !film.sound.silent);
    assert.ok(manifest.bgm.volume > 0);
  }
  return manifest;
}
