import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { answer, chat, readDirector } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { testContext, pythonExecutable } from "../fixtures/director/test-context.mjs";

async function start(ctx, name) {
  const api = await ctx.getApi();
  const { data } = await api.post("/api/v2/projects", {
    json: { mode: "brand", name }, idempotencyKey: `brand-test-${name}`,
  });
  const common = { project_id: data.project_id, wait_seconds: 5 };
  const { data: view } = await chat(ctx, { ...common, message: "Make a 15 second coffee ad.", open: false });
  const decisions = async () => (await api.get("/api/v2/brand/decisions", { query: { workflow_id: data.workflow_id } })).data;
  const respond = async (pending, action, choices) => (await answer(ctx, {
    ...common, pending_id: pending.id, action, choices,
  })).data;
  const choose = pending => pending.kind === "brand_form"
    ? respond(pending, "answer", pending.questions.map((q, n) => `${q.key}=${n === 0 ? "text:Iced coffee" : "A"}`))
    : respond(pending, "select", ["A"]);
  return { api, view, project: view.project, decisions, respond, choose };
}

async function reviewTreatment(ctx) {
  const { api, view, project, decisions, respond, choose } = await start(ctx, "treatment");
  assert.equal((await decisions()).continuation.status, "failed");
  assert.equal(view.pending?.kind, "brand_retry");
  assert.equal((await readDirector(ctx, project)).pending.id, view.pending.id);
  let { pending } = await respond(view.pending, "retry");
  assert.equal(pending?.kind, "brand_form");
  for (let i = 0; i < 18 && pending?.kind !== "brand_treatment"; i++) {
    assert.ok(pending, `Brand flow ended at step ${i} without a card`);
    assert.notEqual(pending.kind, "milestone_idle", "No intake advance while Brand decisions are pending");
    ({ pending } = await choose(pending));
  }
  assert.equal(pending?.kind, "brand_treatment");
  const before = await decisions();
  assert.equal(before.treatment_document.treatment_steps.length, 8);
  for (const step of before.treatment_document.treatment_steps) assert.ok(pending.prompt.includes(step.selected_label));
  assert.match(pending.prompt, /Iced coffee without music/);
  assert.ok(pending.actions.some(a => a.name === "open_canvas"));
  const fresh = await readDirector(ctx, project);
  assert.equal(fresh.pending.id, pending.id, "The same treatment version keeps the same pending id");

  // Simulate a browser edit after the user saw the treatment but before the host submitted its approval.
  const step = before.treatment_document.treatment_steps.find(s => s.step_key === "hook");
  const { data: edit } = await api.request("PUT", `/api/v2/brand/decisions/${project.workflow_id}/treatment-steps/hook`, {
    json: { expected_stage_revision: before.journey.stage_revision, selected_label: "New opening",
      detail: step.structured_detail },
  });
  assert.notEqual(edit.treatment_document.content_digest, before.treatment_document.content_digest);
  const changed = await respond(pending, "lock_treatment");
  assert.equal(changed.pending?.kind, "brand_treatment");
  assert.notEqual(changed.pending.id, pending.id);
  assert.match(changed.pending.prompt, /New opening/);
  assert.equal((await decisions()).treatment_locked, false);
  const locked = await respond(changed.pending, "lock_treatment");
  assert.equal(locked.pending?.kind, "product_source");
  const { data: workflow } = await api.get(`/api/v2/workflows/${project.workflow_id}`);
  assert.equal(workflow.nodes.length, 0, "The handoff still needs a product source before creating media");
  const panel = await decisions();
  assert.equal(panel.treatment_document.complete, true);
  assert.match(panel.treatment_document.content_digest, /^[a-f0-9]{64}$/);
  assert.equal(panel.treatment_locked, true);
  assert.equal(panel.journey.stage, "production");
}

async function fullScreenplay(ctx) {
  const { view, project, decisions, respond, choose } = await start(ctx, "screenplay");
  let { pending } = view;
  for (let i = 0; i < 8 && (await decisions()).journey.stage !== "creative-route"; i++) {
    ({ pending } = await choose(pending));
  }
  assert.equal((await decisions()).journey.stage, "creative-route");
  const original = await respond(pending, "select", ["B"]);
  assert.equal(original.pending?.kind, "product_source");
  assert.equal(original.reply, "# Coffee day\n\n15 seconds. Iced coffee in closeup. No actors or locations, no music.");
  const fresh = { ...ctx, session: { project: null, lastNodeIds: [] } };
  const cold = await readDirector(fresh, project);
  assert.equal(cold.pending.id, original.pending.id);
  assert.equal(cold.reply, original.reply);
  const { data } = await wait(fresh, { project_id: project.id, wait_seconds: 0 });
  assert.equal(data.reply, original.reply);
  assert.equal(data.pending.id, original.pending.id);
}

test("Brand director with in-process FastAPI and SQLite", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async t => {
  const ctx = await testContext(t, fileURLToPath(new URL("../fixtures/director/brand_gateway.py", import.meta.url)));
  await t.test("retry a failed step, review eight choices and lock only the exact reviewed version", () => reviewTreatment(ctx));
  await t.test("the full screenplay and product question survive a new session", () => fullScreenplay(ctx));
});
