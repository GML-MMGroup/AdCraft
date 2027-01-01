import assert from "node:assert/strict";
import { test } from "node:test";

import { brandRequest, readBrand } from "../../adcraft/skills/adcraft/scripts/lib/interactions/brand.mjs";

const project = { id: "proj_brand", workflow_id: "wf_brand", mode: "brand" };
const document = {
  complete: true,
  missing_sections: [],
  brand_profile: { values: [], inherited_values: [] },
  campaign_brief: { values: [], inherited_values: [] },
  product_presentation: [],
  authorized_asset_references: [],
  execution_limitations: [],
  content_digest: "a".repeat(64),
  full_script: { title: "Coffee day", screenplay: "EXT. CAFE - DAY\nThe cup glows." },
  treatment_steps: [{ step_key: "hook", selected_label: "Cold brew reveal", detail: "Open on the pour." }],
};
const panel = {
  project_id: project.id, workflow_id: project.workflow_id, mode: "brand",
  journey: { stage: "treatment", stage_revision: 8, treatment_substep: null, stage_status: "ready" },
  treatment_locked: false, treatment_document: document, continuation: null,
};

function apiFor(data, calls) {
  return { async get(path, options) { calls.push({ path, options }); return { data }; } };
}

test("Brand treatment is readable and locks the exact digest", async () => {
  const calls = [];
  const result = await readBrand(apiFor(panel, calls), project);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/v2/brand/decisions");
  assert.equal(result.pending.kind, "brand_treatment");
  assert.match(result.pending.prompt, /Coffee day/);
  assert.match(result.pending.prompt, /Cold brew reveal/);
  assert.match(result.pending.how_to_answer, /lock/i);
  assert.match(result.pending.how_to_answer, /open_canvas/);
  assert.deepEqual(brandRequest(result, project), {
    path: "/api/v2/brand/decisions/wf_brand/lock-treatment",
    json: { confirm: true, content_digest: document.content_digest },
  });
});

test("a treatment too long for one result stops at a line and sends the user to the canvas", async () => {
  const detail = "咖啡缓缓倒入杯中。".repeat(150);
  const treatment_steps = Array.from({ length: 8 }, (_, i) => ({ step_key: "hook", selected_label: `Step ${i}`, detail }));
  const { pending } = await readBrand(apiFor({ ...panel, treatment_document: { ...document, treatment_steps } }, []), project);
  assert.ok(pending.prompt.length < 8100, String(pending.prompt.length));
  assert.match(pending.prompt, /Step 4\n(?:咖啡缓缓倒入杯中。)+\n\n\[The treatment continues on the canvas\.\]$/);
  assert.deepEqual(pending.actions.map(a => a.name), ["open_canvas", "lock_treatment"]);
  assert.match(pending.how_to_answer, /read the rest/);
});

test("Brand failures offer the browser-equivalent retry route", async () => {
  const calls = [];
  const result = await readBrand(apiFor({ ...panel, treatment_document: null,
    continuation: { status: "failed", attempt_count: 1, error_code: "structured_generation_unavailable", retryable: true },
  }, calls), project);
  assert.equal(result.pending.kind, "brand_retry");
  assert.equal(result.pending.actions[0].name, "retry");
  assert.deepEqual(brandRequest(result, project), {
    path: "/api/v2/brand/decisions/wf_brand/next-question",
    json: { retry_failed: true },
  });
});

test("ordinary projects need no extra calls, including for project references without a mode", async () => {
  const calls = [];
  const api = apiFor(panel, calls);
  assert.equal(await readBrand(api, { id: "proj_creation", workflow_id: "wf_creation" }), null);
  assert.equal(calls.length, 0);
});

test("a locked, incomplete or unverified treatment is never offered for confirmation", async () => {
  for (const values of [
    { treatment_locked: true },
    { treatment_document: { ...document, complete: false } },
    { treatment_document: { ...document, missing_sections: ["hook"] } },
    { treatment_document: { ...document, content_digest: "invalid" } },
  ]) {
    const brand = await readBrand(apiFor({ ...panel, ...values }, []), project);
    assert.ok(!brand?.pending?.actions.some(a => a.name === "lock_treatment"));
  }
});
