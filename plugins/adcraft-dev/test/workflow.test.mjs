import assert from "node:assert/strict";
import { test } from "node:test";

import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { mutateWorkflow } from "../../adcraft/skills/adcraft/scripts/lib/workflow.mjs";

// Someone else edits the canvas between every two reads.
function movingCanvas() {
  let revision = 0;
  return { get: async () => ({ data: { revision: ++revision }, etag: `"r${revision}"` }) };
}

for (const code of ["workflow_revision_conflict", "workflow_state_conflict", "run_intent_stale", "node_already_ran_in_execution"]) {
  test(`${code}: read the canvas again and repeat the change`, async () => {
    const seen = [];
    const result = await mutateWorkflow(movingCanvas(), "adwf_1", async ({ workflow, etag }) => {
      seen.push([workflow.revision, etag]);
      if (seen.length < 3) throw new AdcraftError(code, "The canvas changed.");
      return "done";
    });
    assert.equal(result, "done");
    assert.deepEqual(seen, [[1, '"r1"'], [2, '"r2"'], [3, '"r3"']]);
  });
}

test("give up when the canvas never settles", async () => {
  let tries = 0;
  await assert.rejects(mutateWorkflow(movingCanvas(), "adwf_1", async () => {
    tries += 1;
    throw new AdcraftError("run_intent_stale", "The canvas changed.");
  }, { attempts: 3 }), { code: "run_intent_stale" });
  assert.equal(tries, 3);
});

test("do not repeat a change that may have been applied or was refused for another reason", async () => {
  for (const code of ["adcraft_unreachable", "timeout", "node_revision_conflict", "node_not_found"]) {
    let tries = 0;
    await assert.rejects(mutateWorkflow(movingCanvas(), "adwf_1", async () => {
      tries += 1;
      throw new AdcraftError(code, "No.");
    }), { code });
    assert.equal(tries, 1, code);
  }
});
