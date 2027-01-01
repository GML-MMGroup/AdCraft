import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";
import { wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { answer, chat, readDirector } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { run } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";

test("a plan tracks its target revisions even if the visible prompt stays the same", async () => {
  const models = JSON.parse(readFileSync(new URL("../fixtures/director/models.json", import.meta.url)));
  const { timeline, workflow, turn } = models.command_plan;
  const project = { id: workflow.project_id, workflow_id: workflow.workflow_id };
  const api = {
    async get(path) {
      if (path.endsWith("/timeline")) return { data: timeline };
      if (path.endsWith("/turns/" + turn.turn_id)) return { data: turn };
      if (path.includes("/projects/")) return { data: { mode: "creation" } };
      assert.ok(path.endsWith("/" + workflow.workflow_id));
      return { data: workflow };
    },
  };
  const read = () => readDirector({ getApi: async () => api }, project);
  const shown = await read();
  workflow.revision++;
  assert.equal((await read()).pending.id, shown.pending.id);
  workflow.nodes[0].revision++;
  assert.notEqual((await read()).pending.id, shown.pending.id);
});

test("Command plans through FastAPI and SQLite", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async t => {
  const ctx = await testContext(t, fileURLToPath(new URL("../fixtures/director/plans.py", import.meta.url)));
  const api = await ctx.getApi();
  const start = async (message, project_id) => (await chat({ ...ctx, session: { project: null } }, {
    project_id, message, open: false, wait_seconds: 3,
  })).data;
  const confirm = async ({ project, pending }) => (await answer(ctx, {
    project_id: project.id, pending_id: pending.id, action: "confirm", wait_seconds: 3,
  })).data;

  await t.test("an expired plan offers a new request only until the next message", async () => {
    const old = await start("Expired plan");
    assert.equal(old.pending, null);
    assert.match(old.reply, /expir/i);
    assert.equal(old.next[0].tool, "adcraft_chat");
    assert.equal(old.next[0].arguments.project_id, old.project.id);
    assert.equal(old.next[0].arguments.message, "Expired plan");
    const fresh = await start("New question", old.project.id);
    assert.doesNotMatch(fresh.reply, /expir/i);
    assert.equal(fresh.next, undefined);
  });

  await t.test("an editor changing just the prompt invalidates the shown approval", async () => {
    const { data: { project } } = await newProject(ctx, { name: "Edited plan", open: false });
    const path = `/api/v2/workflows/${project.workflow_id}`;
    await api.post(path + "/nodes", { ifMatch: (await api.get(path)).etag, json: {
      node_type: "image", creative_role: "general_image", title: "Poster",
      generation_prompt: "A teacup", position: { x: 0, y: 0 },
    } });
    const old = await start("Run my poster", project.id);
    const { data: { nodes: [target] }, etag } = await api.get(path);
    await api.patch(path + "/nodes/" + target.node_id, { ifMatch: etag, json: { generation_prompt: "A truck" } });
    const current = await confirm(old);
    assert.notEqual(current.pending?.id, old.pending.id);
    assert.equal((await api.get(path)).data.nodes[0].status, "draft");
    assert.equal(current.pending.id, (await readDirector(ctx, project)).pending.id);
    assert.match(current.pending.prompt, /A truck/);
  });

  await t.test("plan operation identifiers stay out of the message and card", async () => {
    const plan = await start("Make a poster");
    assert.equal(plan.pending.kind, "command_plan");
    assert.doesNotMatch(plan.reply + plan.pending.prompt, /create_draft_node:|request_node_run:/);
    assert.match(plan.pending.prompt, /Teacup/);
  });

  for (const late of [false, true]) {
    await t.test(`a reference connected ${late ? "after" : "before"} review must be ready before confirmation`, async () => {
      const { data: { project } } = await newProject(ctx, { name: "Reference", open: false });
      const path = "/api/v2/workflows/" + project.workflow_id;
      const add = async (route, json) => (await api.post(path + route, { ifMatch: (await api.get(path)).etag, json })).data;
      const node = async (node_type, title) => (await add("/nodes", {
        node_type, creative_role: "general_" + node_type, title, generation_prompt: title,
        position: { x: 50, y: 50 }, parameters: node_type === "video" ? { duration_seconds: 1 } : {},
      })).node;
      const target = await node(late ? "image" : "video", "Target");
      const source = await node("image", "Coffee cup");
      const connect = () => add("/bindings", { input_role: "image_reference", target_node_id: target.node_id,
        source: { kind: "node_output", source_node_id: source.node_id } });
      if (!late) await connect();
      const shown = await start("Run Target", project.id);
      if (late) await connect();
      const direct = await run(ctx, { project_id: project.id, node_ids: [target.node_id], wait_seconds: 0 });
      assert.equal(direct.data.state, "needs_input");
      const blocked = await confirm(shown);
      assert.equal(blocked.state, "needs_input");
      assert.equal(blocked.next[0].tool, "adcraft_run");
      assert.deepEqual(blocked.next[0].arguments.node_ids, [source.node_id]);
      assert.match(blocked.reply, /confirm.*ready/i);
      assert.equal((await readDirector(ctx, project)).pending?.kind, "command_plan");
      assert.ok((await api.get(path)).data.nodes.every(n => !n.latest_attempt));
      const generated = await run(ctx, { ...blocked.next[0].arguments, wait_seconds: 3 });
      assert.equal(generated.data.state, "ready");
      const resumed = await confirm({ project, ...await readDirector(ctx, project) });
      assert.equal(resumed.state, late ? "working" : "needs_confirmation");
    });
  }

  await t.test("a failed generated draft is tracked by its actual node ID", async () => {
    const plan = await start("Generate a poster without a prompt");
    const outcome = await confirm(plan);
    const { data: { nodes: [node] } } = await api.get(`/api/v2/workflows/${plan.project.workflow_id}`);
    assert.equal(node.status, "failed");
    assert.equal(outcome.state, "working");
    assert.equal(outcome.next[0].tool, "adcraft_wait");
    assert.deepEqual(outcome.next[0].arguments, { project_id: plan.project.id, node_ids: [node.node_id] });
    const result = await wait(ctx, { ...outcome.next[0].arguments, wait_seconds: 0 });
    assert.equal(result.data.state, "failed");
    assert.equal(result.data.nodes[0].id, node.node_id);
    // The original call may have returned only a turn ID before the command finished.
    const { data: timeline } = await api.get(`/api/v2/workflows/${plan.project.workflow_id}/chat/timeline`);
    const turn_id = timeline.items.findLast(i => i.speaker === "adcraft_video_agent" && i.metadata.turn_id).metadata.turn_id;
    const delayed = await wait(ctx, { project_id: plan.project.id, turn_id, wait_seconds: 0 });
    assert.equal(delayed.data.state, "failed");
    assert.deepEqual(delayed.data.next[0].arguments.node_ids, [node.node_id]);
  });
});
