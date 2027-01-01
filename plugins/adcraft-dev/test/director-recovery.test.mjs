import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { answer, chat, readDirector } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";
import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";

test("recovering server-side failures with the real command and retry repositories", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async t => {
  const ctx = await testContext(t, fileURLToPath(new URL("../fixtures/director/recovery.py", import.meta.url)));
  const api = await ctx.getApi();
  await t.test("a side request keeps the open question and a changed requirement replaces it", async () => {
    const send = message => chat(ctx, { message, open: false, wait_seconds: 3 }).then(r => r.data);
    const choose = pending_id => answer(ctx, { pending_id, choices: ["A"], wait_seconds: 3 });
    const intake = await send("Make a coffee ad.");
    const { data: original } = await choose(intake.pending.id);
    const side = await send("Separate task: write a cup design draft");
    const base = "/api/v2/workflows/" + side.project.workflow_id;
    const { data: timeline } = await api.get(base + "/chat/timeline");
    const receipt = timeline.items.findLast(i => i.action_receipt?.status === "applied");
    assert.equal(receipt.action_receipt.created_node_ids.length, 1);
    assert.match(side.reply, /created|saved/i);
    for (const view of [side, await readDirector(ctx, side.project)]) {
      assert.equal(view.state, "needs_input");
      assert.equal(view.pending.kind, "concept_choice");
      assert.doesNotMatch(view.reply, /create_draft_node|create_targeted_draft|stuck/i);
    }

    const path = base + "/requirements";
    await api.patch(path, { ifMatch: (await api.get(path)).etag, idempotencyKey: "change-format",
      json: { controls_to_set: [{ control: "aspect_ratio", value: "16:9", source_text: "Use 16:9" }] } });
    // The fixture drains background work only after a POST. Let it replace the question without touching this project.
    await api.post("/api/v2/projects", { idempotencyKey: "other", json: { name: "Other" } });
    // An answer to the old options must not count for the new ones.
    const { summary, data: changed } = await choose(side.pending.id);
    assert.match(summary, /question changed/i);
    assert.equal(changed.pending.kind, "concept_choice");
    assert.notEqual(changed.pending.id, original.pending.id);
    assert.equal((await api.get(base + "/creative-session")).data.journey.stage, "world_view");
    const { data: next } = await choose(changed.pending.id);
    assert.equal(next.state, "needs_input");
    assert.equal(next.pending.kind, "product_source");
    assert.equal((await api.get(base)).data.nodes.length, 2);
  });
  await t.test("the same revision request replaces the options after a provider timeout", async () => {
    await newProject(ctx, { name: "Revise", open: false });
    const { data: start } = await chat(ctx, { message: "Make a coffee commercial.", open: false, wait_seconds: 4 });
    const { data: { pending } } = await answer(ctx, { pending_id: start.pending.id, choices: ["A"], wait_seconds: 4 });
    const request = { pending_id: pending.id, action: "revise", text: "A green glass bottle.", wait_seconds: 4 };
    const { data: failed } = await answer(ctx, request);
    const fresh = await readDirector(ctx, start.project);
    const { data: revised } = await answer(ctx, request);
    assert.equal(revised.error_code, undefined);
    assert.equal(revised.pending?.kind, "concept_choice");
    assert.notEqual(revised.pending.id, pending.id);
    assert.equal(failed.error_code, "agent_provider_timeout");
    assert.match(failed.reply, /timed out/i);
    assert.equal(failed.pending?.id, pending.id);
    assert.ok(failed.pending.actions.some(a => a.name === "revise"));
    assert.doesNotMatch(fresh.reply, /choose the total advertisement duration/i);
  });

  await t.test("editing a mentioned node makes a provider retry stale and offers the original message", async () => {
    const { data: { project } } = await newProject(ctx, { name: "Retry", open: false });
    const base = "/api/v2/workflows/" + project.workflow_id;
    const { data: { node } } = await api.post(base + "/nodes", {
      ifMatch: (await api.get(base)).etag,
      json: { node_type: "image", creative_role: "general_image", title: "Original",
        summary_prompt: "Café", generation_prompt: "Café", position: { x: 0, y: 0 } },
    });
    const message = "Timeout while changing coffee to tea.";
    const { data: failed } = await chat(ctx, {
      project_id: project.id, message, mention_node_ids: [node.node_id], open: false, wait_seconds: 3,
    });
    assert.equal(failed.pending.actions[0].name, "retry");
    await api.patch(base + "/nodes/" + node.node_id, {
      ifMatch: (await api.get(base)).etag, json: { generation_prompt: "Tea instead" },
    });
    const { data } = await answer(ctx, { pending_id: failed.pending.id, action: "retry", wait_seconds: 3 });
    assert.equal(data.state, "failed");
    assert.ok(!data.pending?.actions.some(a => a.name === "retry"));
    assert.equal(data.next[0].tool, "adcraft_chat");
    assert.deepEqual(data.next[0].arguments, { project_id: project.id, message, mention_node_ids: [node.node_id] });
  });
});
