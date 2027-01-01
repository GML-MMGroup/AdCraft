import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { validate } from "../../adcraft/skills/adcraft/scripts/lib/validate.mjs";
import { loadWorkflow, mutateWorkflow } from "../../adcraft/skills/adcraft/scripts/lib/workflow.mjs";

const origin = process.env.ADCRAFT_TEST_URL;
const live = { skip: !origin, timeout: 180_000 };

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-generation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ADCRAFT_CONFIG_DIR: dir, ADCRAFT_URL: origin, ADCRAFT_NO_BROWSER: "1" };
  const session = await createSession({ env, cwd: dir, findEndpoints: async () => ({ web: origin, api: origin }) });
  const ctx = session.context();
  const api = await ctx.getApi();
  const { data: { defaults } } = await api.get("/api/v1/model-defaults");
  for (const media of ["image", "video", "audio"]) assert.match(defaults[media], /^fake:/);
  async function call(name, args = {}) {
    const tool = findTool(`adcraft_${name}`);
    return tool.run(ctx, validate(tool.inputSchema, args));
  }
  const { data: { project } } = await call("new_project", { name: `Generation test ${t.name}`, open: false });
  const wid = project.workflow_id;
  const workflow = async () => (await loadWorkflow(api, wid)).workflow;
  const readStamp = async () => {
    const w = await workflow();
    return [w.revision, w.nodes.length, w.bindings.length, w.assets.length];
  };
  const editor = new ApiClient({ origin });
  const insert = (media, position) => mutateWorkflow(editor, wid, async ({ etag }) => {
    const { data } = await editor.post(`/api/v2/workflows/${wid}/nodes`, {
      ifMatch: etag,
      json: {
        title: "Browser edit", node_type: media, creative_role: `general_${media}`,
        generation_prompt: "A red sail", position,
      },
    });
    return data.node;
  });
  t.diagnostic(project.id);
  return { ctx, api, call, workflow, readStamp, insert, project };
}

function ready(result, count = 1) {
  assert.equal(result.data.state, "ready", JSON.stringify(result.data.nodes));
  assert.equal(result.data.nodes.length, count);
  for (const node of result.data.nodes) {
    assert.equal(node.status, "ready");
    assert.ok(node.asset_id && node.asset_version_id);
    assert.equal(new URL(node.media_url).origin, new URL(origin).origin);
  }
  return result.data.nodes[0];
}

async function content(node) {
  const response = await fetch(node.media_url, { redirect: "error" });
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}

describe("canvas generation", { concurrency: 2 }, () => {
  test("one image, saved reference, variant and a new version of the same asset", live, imageVersions);
  test("four images share a run and a row even after a real competing edit", live, concurrentBatch);
  test("video consent, validation, image-to-video, audio and all drafts", live, mediaConsent);
  test("cancel an active batch and repeat the cancellation while idle", live, cancelBatch);
  test("partial creation lists the drafts, then a competing video blocks all_drafts", live, partialBatch);
  test("video references, edited costs and repeated runs follow the browser's latest canvas", live, referenceRun);
});

test("the server replays an identical admission after completion and rejects a different body", live, async t => {
  const { api, call, insert, workflow } = await setup(t);
  const node = await insert("image", { x: 100, y: 0 });
  const post = api.post.bind(api);
  let admission;
  api.post = async (path, options) => {
    const result = await post(path, options);
    if (path.endsWith("/runs")) admission = { path, options, execution: result.data.execution_id };
    return result;
  };
  const args = { node_ids: [node.node_id] };
  const result = ready(await call("run", args));
  const { path, options, execution } = admission;
  await insert("image", { x: 500, y: 0 });
  const replay = await post(path, options);
  assert.equal(replay.data.execution_id, execution);
  await assert.rejects(post(path, { ...options, json: { ...options.json, retry_failed: true } }),
    { code: "idempotency_conflict", status: 409 });
  const current = (await workflow()).nodes.find(n => n.node_id === node.node_id);
  assert.equal(current.latest_attempt.execution_id, execution);
  assert.equal(current.output_asset_version_id, result.asset_version_id);
});

async function imageVersions(t) {
  const { ctx, call, workflow, project } = await setup(t);
  const one = await call("draw", { prompt: "Red maple leaf", title: "秋 雨 #1", open: false });
  const first = ready(one);
  assert.equal(one.summary, "The image is ready.");
  assert.match(one.data.warnings[0], /built-in test model.*only.*placeholder/i);
  assert.deepEqual(one.data.next[0].arguments, { page: "models" });
  assert.equal(one.data.project.canvas_url, project.canvas_url);
  assert.equal(one.images?.length, 1);
  const bytes = await content(first);
  assert.ok(bytes.length > 0);
  assert.deepEqual(await readFile(first.saved_to), bytes);

  const ref = ready(await call("draw", {
    prompt: "Add a raindrop", references: [first.saved_to], open: false, save: false,
  }));
  const source = (await workflow()).bindings.find((b) => b.target_node_id === ref.id).source;
  assert.equal(source.kind, "image_asset");
  assert.ok(source.source_asset_id && source.source_asset_version_id);
  ctx.session.lastNodeIds = []; // Simulate a new host process with only persisted history.
  const instruction = "Turn the leaf gold";
  const noChoice = await call("redraw", { instruction, save: false });
  assert.equal(noChoice.data.state, "needs_input");
  const variant = ready(await call("redraw", { instruction, save: false, project_id: "last" }));
  assert.notEqual(variant.id, ref.id);
  const w = await workflow();
  assert.equal(w.nodes.find((n) => n.node_id === variant.id).generation_prompt, instruction);
  assert.equal(w.nodes.find((n) => n.node_id === ref.id).output_asset_version_id, ref.asset_version_id);
  const binding = w.bindings.find((b) => b.target_node_id === variant.id);
  assert.deepEqual(binding.source, { kind: "node_output", source_node_id: ref.id });
  assert.equal(binding.input_role, "image_reference");

  const change = await call("redraw", { mode: "replace", instruction: "A golden leaf on snow", save: false });
  const replaced = ready(change);
  assert.equal(replaced.id, variant.id);
  assert.equal(replaced.asset_id, variant.asset_id);
  assert.notEqual(replaced.asset_version_id, variant.asset_version_id);
  assert.equal((await workflow()).nodes.length, 3);
  assert.ok((await content(variant)).length > 0);
  t.diagnostic(`Old version ${variant.asset_version_id}, new version ${replaced.asset_version_id}`);
}

async function referenceRun(t) {
  const { call, api, insert, project, workflow, readStamp } = await setup(t);
  const image = await insert("image", { x: 0, y: 0 });
  const clip = await insert("video", { x: 500, y: 0 });
  const path = "/api/v2/workflows/" + project.workflow_id;
  const edit = (json) => mutateWorkflow(api, project.workflow_id, ({ etag }) =>
    api.patch(path + "/nodes/" + clip.node_id, { ifMatch: etag, json }));
  const connect = (source_node_id) => mutateWorkflow(api, project.workflow_id, ({ etag }) =>
    api.post(path + "/bindings", { ifMatch: etag, json: {
      source: { kind: "node_output", source_node_id }, target_node_id: clip.node_id, input_role: "image_reference",
    } }));
  const current = async () => (await workflow()).nodes.find((n) => n.node_id === clip.node_id);
  await edit({ title: "A sailing boat", parameters: { duration_seconds: 1 } });
  await connect(image.node_id);
  const before = await readStamp();
  const selection = { node_ids: [clip.node_id] };
  const missing = await call("run", { ...selection, confirm_cost: true });
  assert.equal(missing.data.state, "needs_input");
  assert.ok(missing.summary.includes(image.title));
  const recovery = missing.data.next.find((step) => step.tool === "adcraft_run").arguments;
  assert.deepEqual(recovery, { project_id: project.id, node_ids: [image.node_id] });
  const first = await call("run", { node_ids: [image.node_id, clip.node_id] });
  assert.equal(first.data.state, "needs_confirmation");
  assert.deepEqual(await readStamp(), before);
  await edit({ parameters: { duration_seconds: 5 } });
  const changed = await readStamp();
  const updated = await call("run", { ...first.data.next[0].arguments, confirm_cost: true });
  assert.equal(updated.data.state, "needs_confirmation");
  assert.match(updated.summary, /changed/i);
  assert.equal(updated.data.cost.items.find((item) => item.media === "video").duration_seconds, 5);
  assert.deepEqual(await readStamp(), changed);
  assert.equal((await current()).latest_attempt, null);
  const done = await call("run", { ...updated.data.next[0].arguments, confirm_cost: true });
  ready(done, 2);
  const runtime = (await api.get(path + "/runtime")).data.node_runtime[clip.node_id];
  assert.deepEqual(runtime.omitted_optional_inputs, []);
  const result = await current();
  const repeated = await call("run", { ...selection, confirm_cost: true });
  assert.equal(ready(repeated).asset_version_id, result.output_asset_version_id);
  assert.match(repeated.summary, /nothing.*generat|no.*generat/i);
  assert.match(repeated.summary, /adcraft_redraw.*replace/i);
  assert.equal((await current()).latest_attempt.execution_id, result.latest_attempt.execution_id);

  await edit({ generation_prompt: "A sailboat in the fog" });
  assert.equal((await current()).status, "ready");
  const rerun = await call("run", selection);
  assert.equal(rerun.data.state, "needs_confirmation");
  assert.notEqual(ready(await call("run", { ...rerun.data.next[0].arguments, confirm_cost: true })).asset_version_id, result.output_asset_version_id);
  const second = ready(await call("draw", { prompt: "Sea", open: false, save: false }));
  await connect(second.id);
  assert.equal((await call("run", selection)).data.state, "needs_confirmation");
  t.diagnostic("Both inputs ran without omissions. Repeating preserved the version. Prompt and binding edits each required approval.");
}

async function concurrentBatch(t) {
  const { api, call, workflow, readStamp, insert } = await setup(t);
  const post = api.post.bind(api);
  let other;
  const runs = [];
  const statuses = [];
  api.post = async (path, options) => {
    if (path.endsWith("/nodes") && !other) other = await insert("image", options.json.position);
    if (path.endsWith("/runs")) runs.push(options.json.node_ids);
    try {
      return await post(path, options);
    } catch (error) {
      statuses.push(error.status);
      throw error;
    }
  };
  const four = await call("draw", { prompt: "A sailboat", count: 4, open: false, save: false });
  ready(four, 4);
  assert.equal(four.summary, "4 images are ready.");
  const ids = four.data.nodes.map((n) => n.id);
  assert.deepEqual(statuses, [412]);
  assert.deepEqual(runs, [ids]);
  const w = await workflow();
  assert.equal(w.nodes.length, 5);
  assert.equal(w.nodes.find((n) => n.node_id === other.node_id).title, "Browser edit");
  const row = w.nodes.filter((n) => ids.includes(n.node_id)).map((n) => n.position);
  assert.equal(new Set(row.map((p) => p.y)).size, 1);
  assert.equal(new Set(row.map((p) => p.x)).size, 4);
  for (const position of row) assert.notDeepEqual(position, other.position);
  const before = await readStamp();
  const choice = await call("redraw", { instruction: "At night" });
  assert.equal(choice.data.state, "needs_input");
  assert.deepEqual(choice.data.nodes.map((n) => n.id), ids);
  assert.deepEqual(await readStamp(), before);
  t.diagnostic(`HTTP 412 retried, row ${JSON.stringify(row)}, one run for ${ids.length} nodes`);
}

async function mediaConsent(t) {
  const { call, readStamp, insert, workflow } = await setup(t);
  const seed = ready(await call("draw", { prompt: "A blue ripple", open: false, save: false }));
  const args = {
    media: "video", prompt: "A ripple spreads", references: [seed.id], duration_seconds: 3,
    resolution: "720p", with_sound: true, open: false, save: false,
  };
  const before = await readStamp();
  await assert.rejects(call("draw", { ...args, aspect_ratio: "4:3", confirm_cost: true }), /16:9/);
  assert.deepEqual(await readStamp(), before);
  const refusal = await call("draw", args);
  assert.equal(refusal.data.state, "needs_confirmation");
  assert.equal(refusal.data.cost.items[0].model, "fake:deterministic-video");
  assert.deepEqual(await readStamp(), before);
  t.diagnostic(`Unconfirmed video and invalid ratio left [revision,nodes,bindings,assets] at ${before}`);
  const confirmed = refusal.data.next.find((entry) => entry.tool === "adcraft_draw");
  assert.notEqual(confirmed.arguments.confirm_cost, true);
  const video = ready(await call("draw", { ...confirmed.arguments, confirm_cost: true }));
  assert.equal(video.type, "video");
  assert.ok((await content(video)).length > 0);
  const after = await readStamp();
  for (const mode of ["replace", "variant"]) {
    const refusal = await call("redraw", { node_id: video.id, mode, instruction: "Add sunlight" });
    assert.equal(refusal.data.state, "needs_confirmation");
    assert.deepEqual(await readStamp(), after);
  }
  const audio = ready(await call("draw", {
    prompt: "Gentle rain on canvas", media: "audio", duration_seconds: 4, open: false, save: false,
  }));
  assert.equal(audio.type, "audio");
  assert.ok((await content(audio)).length > 0);
  const draft = await insert("video", { x: 5000, y: 5000 });
  const stamp = await readStamp();
  const plan = await call("run", { all_drafts: true });
  assert.equal(plan.data.state, "needs_confirmation");
  assert.deepEqual(await readStamp(), stamp);
  const result = await call("run", { all_drafts: true, confirm_cost: true });
  assert.equal(ready(result).id, draft.node_id);
  assert.equal(result.summary, "The video is ready.");
  assert.match(result.data.warnings[0], /built-in test model.*placeholder/i);
  const w = await workflow();
  assert.equal(w.nodes.find((n) => n.node_id === video.id).parameters.generate_audio, true);
  t.diagnostic(`Confirmed video ${video.id}, audio ${audio.id}, ran draft ${draft.node_id}`);
}

async function cancelBatch(t) {
  const { call, insert } = await setup(t);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await insert("image", { x: 600 * i, y: 0 })).node_id);
  const run = await call("run", { node_ids: ids, wait_seconds: 0 });
  assert.equal(run.data.state, "working");
  const stop = await call("cancel");
  assert.ok(stop.data.cancelled_node_ids.length > 0);
  assert.ok(stop.data.cancelled_node_ids.every((id) => ids.includes(id)));
  assert.deepEqual((await call("cancel")).data.cancelled_node_ids, []);
  t.diagnostic(stop.summary);
}

async function partialBatch(t) {
  const { api, call, workflow, insert, project } = await setup(t);
  const post = api.post.bind(api);
  let attempts = 0;
  let video;
  api.post = async (path, options) => {
    if (path.endsWith("/nodes") && ++attempts === 3) {
      throw new AdcraftError("http_500", "Simulated rejection of the third node.", { status: 500 });
    }
    if (path.endsWith("/runs") && !video) video = await insert("video", { x: 4000, y: 120 });
    return post(path, options);
  };
  const batch = await call("draw", { count: 4, prompt: "A white sail", open: false, save: false });
  assert.equal(batch.data.state, "partial");
  const drafts = (await workflow()).nodes;
  assert.equal(drafts.length, 2);
  assert.deepEqual(new Set(batch.data.nodes.map((n) => n.id)), new Set(drafts.map((n) => n.node_id)));
  assert.ok(batch.data.nodes.every((n) => n.status === "draft"));
  assert.ok(!video);
  const plan = await call("run", { all_drafts: true });
  assert.equal(plan.data.state, "needs_confirmation");
  assert.equal(plan.data.cost.items.find((item) => item.media === "video").count, 1);
  const current = await workflow();
  assert.equal(current.nodes.length, 3);
  assert.ok(current.nodes.every((node) => node.status === "draft" && !node.latest_attempt));
  const runtime = (await api.get(`/api/v2/workflows/${project.workflow_id}/runtime`)).data;
  assert.equal(runtime.active_execution_id, null);
  t.diagnostic("Two drafts survived the injected rejection. A concurrent video forced confirmation before any run.");
}
