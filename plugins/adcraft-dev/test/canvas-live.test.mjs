import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";

import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { canvas, wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { draw } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";
import { cli, integration, sandbox, success } from "../harness.mjs";

const origin = process.env.ADCRAFT_TEST_URL;

test("a separate CLI wait offers the finished video and saves the actual file", integration, async (t) => {
  const call = cli(await sandbox(t));
  const quote = success("draw", await call("draw", {
    prompt: "A blue sail in the wind", media: "video", duration_seconds: 2, wait_seconds: 0, open: false,
  }));
  assert.equal(quote.state, "needs_confirmation");
  assert.equal(quote.next[0].arguments.confirm_cost, undefined);
  const clip = success("draw", await call("draw", { ...quote.next[0].arguments, confirm_cost: true }));
  const project_id = clip.project.id;
  const node_ids = [clip.nodes[0].id];
  const done = success("wait", await call("wait", { project_id, node_ids }));
  const save = done.next.find((step) => step.tool === "adcraft_save");
  assert.deepEqual(save.arguments, { project_id, node_ids });
  const { files } = success("save", await call("save", save.arguments));
  assert.match(files[0].path, /\.mp4$/i);
  assert.ok((await stat(files[0].path)).size > 0);
  assert.equal((await call("redraw", { instruction: "Green", mode: "replace" })).error.code, "no_project");
  t.diagnostic(`${project_id}, saved ${files[0].bytes} bytes of video.`);
});

test("live wait and canvas agree on the exact image version, prompt and browser URL", {
  skip: !origin, timeout: 180_000,
}, async (t) => {
  const api = new ApiClient({ origin });
  const ctx = {
    signal: t.signal, getApi: async () => api, getEndpoints: async () => ({ web: api.origin, api: api.origin }),
    session: { project: null, lastNodeIds: [] }, state: { async remember() {} },
    progress: (text) => t.diagnostic(text), log() {}, openBrowser: async () => assert.fail("Unexpected browser launch"),
  };
  const { data: { items } } = await api.get("/api/v2/provider-models/capabilities");
  const model = items.find((item) => item.provider === "fake" && item.available && item.output_type === "image");
  assert.ok(model, "This test requires the fake image provider.");
  const { data: { project } } = await newProject(ctx, { name: "Canvas wait test", open: false });
  const prompt = "A blue ceramic mug on an oak table";
  const start = await draw(ctx, {
    prompt, media: "image", title: "Mug", count: 1, model: model.model_id, save: false, open: false, wait_seconds: 0,
  });
  const id = start.data.nodes[0].id;
  const one = await wait(ctx, { node_ids: [id], wait_seconds: 12 });
  assert.equal(one.data.state, "ready", JSON.stringify(one.data.nodes));
  assert.equal(one.summary, "The image is ready.");
  assert.equal(one.images.length, 1);
  assert.match(one.data.warnings[0], /built-in test model.*placeholder/i);
  assert.deepEqual(one.data.next[0].arguments, { page: "models" });
  const [node] = one.data.nodes;
  assert.equal(new URL(node.media_url).searchParams.get("v"), node.asset_version_id);
  assert.equal(new URL(node.media_url).origin, api.origin);
  const response = await fetch(node.media_url, { redirect: "error", signal: t.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^image\//);
  const bytes = (await response.arrayBuffer()).byteLength;
  assert.ok(bytes > 0);
  t.diagnostic(`${project.id} ${id} ${start.data.state} to ${one.data.state}, HTTP ${response.status}, ${bytes} bytes`);

  const compact = await canvas(ctx, {});
  assert.equal(compact.data.project.canvas_url, project.canvas_url);
  assert.deepEqual(compact.data.nodes, [node]);
  assert.deepEqual(compact.data.warnings, one.data.warnings);
  assert.ok(!JSON.stringify(compact.data).includes(prompt));
  assert.equal(compact.images, undefined);
  const detailed = await canvas(ctx, { node_ids: [id], include_prompts: true, previews: true });
  assert.equal(detailed.data.nodes[0].prompt, prompt);
  assert.equal(detailed.images.length, 1);
  const idle = await wait(ctx, { wait_seconds: 5 });
  assert.deepEqual(idle.data.nodes, [node]);
  assert.equal(idle.data.state, "ready");
  assert.equal(idle.summary, "The image is ready.");
});
