import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";
import { createStateStore } from "../../adcraft/skills/adcraft/scripts/lib/state.mjs";
import { wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { answer, chat } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { draw, redraw, run } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";

test("command plan results through FastAPI and SQLite", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async t => {
  const ctx = await testContext(t, fileURLToPath(new URL("../fixtures/director/plans.py", import.meta.url)));
  ctx.state = createStateStore({ dir: dirname(ctx.files[0]) });
  const api = await ctx.getApi();
  const ask = async message => (await chat(ctx, { message, open: false, wait_seconds: 4 })).data;
  const confirm = async ({ pending }) => {
    assert.ok(pending.actions.some(a => a.name === "confirm"));
    return (await answer(ctx, { pending_id: pending.id, action: "confirm", wait_seconds: 4 })).data;
  };
  const remembered = () => ctx.state.lastNodeIds(api.origin);
  const first = await ask("Make a teacup picture");
  const path = "/api/v2/workflows/" + first.project.workflow_id;
  const target = async () => (await api.get(path)).data.nodes[0];
  await confirm(first);
  const picture = await target();
  assert.equal(picture.status, "ready");
  const initial = (await api.get(path + "/chat/timeline")).data.items;
  const firstTurn = initial.findLast(i => i.speaker === "adcraft_video_agent" && i.metadata.turn_id).metadata.turn_id;

  await t.test("the approval includes the final prompt after edits to a new draft", () => {
    assert.equal(picture.generation_prompt, "A red pickup truck in a parking lot");
    assert.ok(first.pending.prompt.includes(picture.generation_prompt), first.pending.prompt);
  });

  for (const existing of [true, false]) {
    const tool = existing ? "adcraft_redraw" : "adcraft_run";
    await t.test(`an unqueued plan offers ${tool} immediately and on a later turn wait`, async () => {
      if (!existing) await newProject(ctx, { name: "Draft only", open: false });
      const plan = await ask("Make two more variants of this picture");
      const base = "/api/v2/workflows/" + plan.project.workflow_id;
      const outcome = await confirm(plan);
      const { data: { nodes: [node] } } = await api.get(base);
      const { data: { items } } = await api.get(base + "/chat/timeline");
      const receipt = items.findLast(i => i.action_receipt?.plan_id).action_receipt;
      assert.equal(receipt.operation_results.filter(op => op.status === "failed").length, 2);
      assert.equal(receipt.run_queue_errors.length, 1);
      if (existing) {
        assert.equal(node.output_asset_version_id, picture.output_asset_version_id);
        assert.equal(node.latest_attempt.execution_id, picture.latest_attempt.execution_id);
        assert.ok(Date.parse(node.latest_attempt.created_at) < Date.parse(receipt.created_at));
      } else {
        assert.equal(node.status, "draft");
        assert.equal(node.latest_attempt, null);
      }
      const turn_id = items.findLast(i => i.speaker === "adcraft_video_agent" && i.metadata.turn_id).metadata.turn_id;
      const later = await wait(ctx, { project_id: plan.project.id, turn_id, wait_seconds: 0 });
      for (const result of [outcome, later.data]) {
        assert.ok(["failed", "needs_input"].includes(result.state), result.state);
        assert.match(result.reply, /no generation started/i);
        assert.ok(result.reply.endsWith(receipt.error_message), result.reply);
        assert.ok(!result.next.some(n => ["adcraft_wait", "adcraft_save"].includes(n.tool)));
        const step = result.next.find(n => n.tool === tool);
        assert.equal(step?.arguments.project_id, plan.project.id);
        assert.deepEqual(existing ? step.arguments.node_id : step.arguments.node_ids, existing ? node.node_id : [node.node_id]);
      }
      assert.deepEqual(ctx.session.lastNodeIds, []);
      assert.deepEqual(await remembered(), []);
      const args = { ...outcome.next[0].arguments, wait_seconds: 4 };
      const resumed = existing ? await redraw(ctx, { ...args, open: false, save: false }) : await run(ctx, args);
      assert.equal(resumed.data.state, "ready");
      const { data: { nodes } } = await api.get(base);
      assert.equal(nodes.length, existing ? 2 : 1);
      if (existing) {
        assert.equal(nodes.find(n => n.node_id === node.node_id).output_asset_version_id, picture.output_asset_version_id);
        const latest = nodes.find(n => n.node_id !== node.node_id);
        await wait(ctx, { project_id: plan.project.id, turn_id: firstTurn, wait_seconds: 0 });
        assert.deepEqual(ctx.session.lastNodeIds, [latest.node_id]);
        assert.deepEqual(await remembered(), [latest.node_id]);
      }
    });
  }

  await t.test("an implicit redraw replaces the director's result and keeps the earlier drawing", async () => {
    const { data: { project } } = await newProject(ctx, { name: "Coat", open: false });
    const base = "/api/v2/workflows/" + project.workflow_id;
    const { data: { node: coat } } = await api.post(base + "/nodes", {
      ifMatch: (await api.get(base)).etag,
      json: { title: "Blue coat", generation_prompt: "A blue coat", node_type: "image",
        creative_role: "general_image", position: { x: 1, y: 1 } },
    });
    const opts = { save: false, open: false, wait_seconds: 4 };
    const { data: umbrella } = await draw(ctx, { ...opts, prompt: "Red umbrella" });
    assert.equal(umbrella.state, "ready");
    const plan = await ask("Now make the blue coat");
    const afterMessage = await remembered();
    const ambiguous = await redraw(ctx, { ...opts, project_id: "last", mode: "replace", instruction: "A white coat" });
    assert.equal(ambiguous.data.state, "needs_input");
    const accepted = await confirm(plan);
    const afterAnswer = await remembered();
    const { data: result } = await wait(ctx, { ...accepted.next[0].arguments, wait_seconds: 4 });
    assert.equal(result.state, "ready");
    assert.equal(result.nodes[0].id, coat.node_id);
    const afterWait = ctx.session.lastNodeIds;
    await redraw(ctx, { ...opts, mode: "replace", project_id: project.id, instruction: "A white coat" });
    const { data: { nodes } } = await api.get(base);
    assert.equal(nodes.find(n => n.node_id === umbrella.nodes[0].id).generation_prompt, "Red umbrella");
    assert.equal(nodes.find(n => n.node_id === coat.node_id).generation_prompt, "A white coat");
    assert.deepEqual(afterMessage, []);
    assert.deepEqual(afterAnswer, [coat.node_id]);
    assert.deepEqual(afterWait, [coat.node_id]);
  });
});
