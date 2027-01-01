import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { answer, chat } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { run } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";
import { createStateStore } from "../../adcraft/skills/adcraft/scripts/lib/state.mjs";
import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";

async function pair(ctx, first, message) {
  const api = await ctx.getApi();
  const { data: { project } } = await newProject(ctx, { name: message, open: false });
  const base = "/api/v2/workflows/" + project.workflow_id;
  const add = async json => (await api.post(base + "/nodes", { ifMatch: (await api.get(base)).etag, json })).data.node;
  const source = await add({ ...first, position: { x: 0, y: 0 } });
  const clip = await add({ node_type: "video", creative_role: "general_video", title: "Clip",
    generation_prompt: "A glass of water", position: { x: 500, y: 0 }, parameters: { duration_seconds: 1 } });
  const { data: { pending } } = await chat(ctx, { project_id: project.id, message, open: false, wait_seconds: 3 });
  const respond = async input => (await answer(ctx, {
    project_id: project.id, pending_id: pending.id, wait_seconds: 0, ...input,
  })).data;
  return { api, base, add, source, clip, pending, respond };
}

test("Director pricing with in-process FastAPI", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async t => {
  const ctx = await testContext(t, fileURLToPath(new URL("../fixtures/director/plans.py", import.meta.url)));
  ctx.state = createStateStore({ dir: dirname(ctx.files[0]) });
  await t.test("a browser edit cannot add a reference or turn one approved second into five", async t => {
    const { api, base, add, source, clip, pending, respond } = await pair(ctx, {
      node_type: "image", creative_role: "storyboard_sequence", title: "Grid", generation_prompt: "A glass of water",
      structured_content: {
        sequence_summary: "Water", narrative_goal: "Pour a glass", style: { style_prompt: "Still life", source: "user" },
        panels: ["wide", "overhead", "detail", "side"].map((camera, i) => ({
          panel_index: i + 1, beat: camera, composition: "Center", camera,
          subject_action: "Glass", continuity_from_previous: "Same glass",
        })),
      },
    }, "Run these drafts");
    const ids = [source.node_id, clip.node_id];
    assert.equal(pending.kind, "manual_node_run");
    assert.deepEqual(new Set(pending.node_ids), new Set(ids));
    const first = await respond({ action: "run" });
    assert.equal(first.state, "needs_confirmation");
    assert.equal(first.cost.items.find(n => n.media === "video").duration_seconds, 1);

    await api.post(base + "/bindings", { ifMatch: (await api.get(base)).etag, json: {
      source: { kind: "node_output", source_node_id: source.node_id },
      target_node_id: clip.node_id, input_role: "image_reference",
    } });
    const connected = await respond({ ...first.next[0].arguments, confirm_cost: true });
    assert.equal(connected.state, "needs_confirmation");
    assert.deepEqual(connected.cost, first.cost);
    assert.notEqual(connected.next[0].arguments.cost_id, first.next[0].arguments.cost_id);
    assert.ok((await api.get(base)).data.nodes.every(n => !n.latest_attempt));

    const get = api.get.bind(api);
    const post = api.post.bind(api);
    let edited = false;
    t.mock.method(api, "get", async (path, options) => {
      const result = await get(path, options);
      if (!edited && path === base + "/chat/timeline") {
        // A browser edit after the director read the workflow, before admission.
        await api.patch(base + "/nodes/" + clip.node_id, {
          ifMatch: (await get(base)).etag, json: { parameters: { duration_seconds: 5 } },
        });
        edited = true;
      }
      return result;
    });
    const runs = [];
    t.mock.method(api, "post", async (path, options) => {
      if (path === base + "/runs") {
        runs.push(options);
        if (runs.length === 2) await add({ node_type: "image", creative_role: "general_image",
          title: "Unrelated", generation_prompt: "Sunset", position: { x: 1000, y: 0 } });
      }
      return post(path, options);
    });
    const second = await respond({ ...connected.next[0].arguments, confirm_cost: true });
    const { data: { nodes } } = await api.get(base);
    assert.equal(nodes.find(n => n.node_id === clip.node_id).parameters.duration_seconds, 5);
    assert.ok(nodes.every(n => !n.latest_attempt), "No draft may start on the old approval");
    assert.equal(second.state, "needs_confirmation");
    assert.equal(second.cost.items.find(n => n.media === "video").duration_seconds, 5);
    assert.equal(second.next[0].tool, "adcraft_answer");
    const updated = second.next[0].arguments;
    assert.notEqual(updated.cost_id, connected.next[0].arguments.cost_id);
    assert.notEqual(updated.pending_id, pending.id);
    assert.equal(updated.pending_id, second.pending.id);

    await respond({ ...updated, confirm_cost: true });
    assert.equal(runs.length, 3);
    assert.notEqual(runs[1].ifMatch, runs[2].ifMatch);
    assert.ok(runs[1].idempotencyKey);
    assert.equal(runs[1].idempotencyKey, runs[2].idempotencyKey);
    assert.deepEqual(new Set(ctx.session.lastNodeIds), new Set(ids));
    assert.deepEqual(new Set(await ctx.state.lastNodeIds(api.origin)), new Set(ids));
    const { data: { assets } } = await api.get(base);
    assert.equal(assets.find(a => a.media_type === "video").generation_provenance.effective_parameters.duration_seconds, 5);
  });

  await t.test("a plan and a direct run quote the same 150-second soundtrack", async () => {
    const { source, clip, pending, respond } = await pair(ctx, {
      node_type: "audio", creative_role: "bgm", title: "Soundtrack", generation_prompt: "Quiet",
      structured_content: { music_summary: "Quiet", pace: "Slow", mood: "Gentle", instrumentation: "Strings",
        energy_curve: "Steady", duration_seconds: 150 },
    }, "Run both");
    assert.equal(pending.kind, "command_plan");
    const { data: direct } = await run(ctx, { node_ids: [source.node_id, clip.node_id], wait_seconds: 0 });
    const plan = await respond({ action: "confirm" });
    assert.equal(plan.state, "needs_confirmation");
    assert.equal(plan.cost.items.find(n => n.media === "audio").duration_seconds, 150);
    assert.deepEqual(plan.cost, direct.cost);
  });
});
