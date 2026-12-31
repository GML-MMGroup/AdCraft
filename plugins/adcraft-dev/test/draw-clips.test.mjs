import assert from "node:assert/strict";
import { basename } from "node:path";
import { describe, test } from "node:test";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { validate } from "../../adcraft/skills/adcraft/scripts/lib/validate.mjs";
import { integration, read, sandbox, testUrl, workflow } from "../harness.mjs";
import { checkSaved, fixture } from "../media-check.mjs";

async function setup(t) {
  // sandbox checks the disposable origin and all three fake media defaults.
  const { env, cwd } = await sandbox(t);
  const session = await createSession({ env, cwd, findEndpoints: async () => ({ web: testUrl, api: testUrl }) });
  const ctx = session.context({ signal: t.signal });
  const call = (name, args) => {
    const tool = findTool("adcraft_" + name);
    return tool.run(ctx, validate(tool.inputSchema, args));
  };
  const { data: { project } } = await call("new_project", { name: t.name, open: false });
  const wid = project.workflow_id;
  const stamp = async () => {
    const [w, { assets }] = await Promise.all([workflow(wid), read("/workflows/" + wid + "/assets")]);
    return [w.revision, w.nodes.length, w.bindings.length, assets.length];
  };
  t.diagnostic(project.id);
  return { call, cwd, stamp, current: () => workflow(wid), outputs: env.ADCRAFT_OUTPUT_DIR };
}

function ready({ data }, type) {
  assert.equal(data.state, "ready", JSON.stringify(data.nodes));
  assert.equal(data.nodes.length, 1);
  const [node] = data.nodes;
  assert.equal(node.type, type);
  assert.equal(node.status, "ready");
  return node;
}

function explainsTake({ summary }) {
  assert.match(summary, /new take/i);
  assert.match(summary, /prompt/i);
  assert.match(summary, /details.*(?:differ|vary|change)/i);
}

const quiet = { open: false, save: false };

describe("clip variants and references", { ...integration, concurrency: 2 }, () => {
  test("video consent and result explain a new take using both original and new image references", async (t) => {
    const { call, cwd, current, stamp } = await setup(t);
    const image = ready(await call("draw", { ...quiet, prompt: "Red lantern" }), "image");
    const prompt = "A red lantern flickers beside a stream";
    const video = ready(await call("draw", {
      ...quiet, prompt, media: "video", duration_seconds: 2, resolution: "480p", aspect_ratio: "9:16",
      with_sound: true, references: [image.id], confirm_cost: true,
    }), "video");

    const before = await stamp();
    const instruction = "Make it night";
    const ask = await call("redraw", {
      ...quiet, node_id: video.id, instruction, duration_seconds: 3, references: [fixture(cwd, "cyan")],
    });
    assert.equal(ask.data.state, "needs_confirmation");
    assert.deepEqual(await stamp(), before);
    const follow = ask.data.next.find((entry) => entry.tool === "adcraft_redraw");
    assert.notEqual(follow.arguments.confirm_cost, true);
    const result = await call("redraw", { ...follow.arguments, confirm_cost: true });
    const variant = ready(result, "video");
    explainsTake(ask);
    explainsTake(result);
    assert.notEqual(variant.id, video.id);
    const w = await current();
    const original = w.nodes.find((n) => n.node_id === video.id);
    const take = w.nodes.find((n) => n.node_id === variant.id);
    assert.equal(original.output_asset_version_id, video.asset_version_id);
    assert.equal(original.generation_prompt, prompt);
    assert.equal(take.generation_prompt, prompt + "\n\n" + instruction);
    assert.equal(take.model_ref, original.model_ref);
    assert.deepEqual(take.parameters, { ...original.parameters, duration_seconds: 3 });
    const edges = w.bindings.filter((b) => b.target_node_id === variant.id);
    assert.equal(edges.length, 2);
    assert.ok(edges.every((b) => b.enabled && b.input_role === "image_reference"));
    assert.ok(edges.some((b) => b.source.source_node_id === image.id));
    assert.ok(edges.some((b) => b.source.kind === "image_asset" && b.source.source_asset_version_id));
  });

  test("an audio variant keeps the original prompt, model and duration without a clip binding", async (t) => {
    const { call, current } = await setup(t);
    const prompt = "Rain on a quiet river";
    const audio = ready(await call("draw", { ...quiet, prompt, media: "audio", duration_seconds: 2 }), "audio");
    const result = await call("redraw", {
      ...quiet, node_id: audio.id, title: "Spring rain", instruction: "Add thunder",
    });
    const variant = ready(result, "audio");
    explainsTake(result);
    assert.equal(variant.title, "Spring rain");
    assert.notEqual(variant.id, audio.id);
    const w = await current();
    const original = w.nodes.find((n) => n.node_id === audio.id);
    const take = w.nodes.find((n) => n.node_id === variant.id);
    assert.equal(original.output_asset_version_id, audio.asset_version_id);
    assert.equal(take.generation_prompt, prompt + "\n\nAdd thunder");
    assert.equal(take.model_ref, original.model_ref);
    assert.deepEqual(take.parameters, original.parameters);
    assert.ok(!w.bindings.some((b) => b.target_node_id === variant.id));
  });

  test("variants number the original title and replace keeps it unless renamed", async (t) => {
    const { call, current, outputs } = await setup(t);
    const poster = ready(await call("draw", { ...quiet, prompt: "A simple poster", title: "海报" }), "image");
    const second = ready(await call("redraw", {
      ...quiet, node_id: poster.id, instruction: "Add a border", save: true,
    }), "image");
    assert.equal(second.title, "海报 2");
    assert.equal(basename(second.saved_to), "海报 2.png");
    await checkSaved(outputs, second.saved_to, (await current()).nodes.find((n) => n.node_id === second.id));
    const third = ready(await call("redraw", {
      ...quiet, node_id: second.id, instruction: "Use blue ink",
    }), "image");
    assert.equal(third.title, "海报 3");
    const change = { ...quiet, node_id: third.id, mode: "replace" };
    const kept = ready(await call("redraw", { ...change, instruction: "Use black ink" }), "image");
    assert.equal(kept.id, third.id);
    assert.equal(kept.title, "海报 3");
    const renamed = ready(await call("redraw", { ...change, title: "最终海报", instruction: "Use gold ink" }), "image");
    assert.equal(renamed.id, third.id);
    assert.equal(renamed.title, "最终海报");
    assert.equal((await current()).nodes.find((n) => n.node_id === third.id).title, "最终海报");
  });

  test("video and audio files, assets and nodes fail before consent, uploads or edits", async (t) => {
    const { call, cwd, stamp } = await setup(t);
    const video = ready(await call("draw", {
      ...quiet, media: "video", prompt: "A blue cup rotates", duration_seconds: 2, save: true, confirm_cost: true,
    }), "video");
    const audio = ready(await call("draw", {
      ...quiet, media: "audio", prompt: "Distant thunder", duration_seconds: 2, save: true,
    }), "audio");
    const image = fixture(cwd, "yellow");
    const before = await stamp();
    for (const clip of [video, audio]) {
      for (const reference of [clip.id, clip.asset_id, clip.saved_to]) {
        const references = [image, reference];
        await assert.rejects(call("draw", { ...quiet, media: "video", prompt: "Use this clip", references }), /image/i);
        await assert.rejects(call("redraw", { ...quiet, node_id: video.id, instruction: "At dusk", references }), /image/i);
      }
    }
    assert.deepEqual(await stamp(), before);

    const { data: { project } } = await call("new_project", { name: "Uploaded clips", open: false });
    const upload = await call("upload", { paths: [video.saved_to, audio.saved_to], place_on_canvas: true });
    assert.equal(upload.data.nodes.length, 2);
    const w = await workflow(project.workflow_id);
    for (const source of upload.data.nodes) {
      assert.ok(!w.nodes.find((n) => n.node_id === source.id).generation_prompt);
      await assert.rejects(call("redraw", { ...quiet, node_id: source.id, instruction: "A storm" }), /prompt/i);
    }
    assert.equal((await workflow(project.workflow_id)).revision, w.revision);
  });
});
