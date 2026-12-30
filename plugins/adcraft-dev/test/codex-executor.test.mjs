import assert from "node:assert/strict";
import test from "node:test";

import { answerCost } from "../../adcraft/skills/adcraft/scripts/lib/interactions/cost.mjs";
import { codexMock } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const plan = example("plan.request");

test("a director retry never quotes a Codex override in a provider project", async () => {
  const node_id = "node_product_main";
  const workflow = { nodes: [{ node_id, node_type: "image" }], bindings: [] };
  const state = { view: { pending: { kind: "media_review" } }, interaction: { kind: "media_review", content: { node_id } } };
  const api = {
    async get(path) {
      assert.equal(path, "/api/v2/workflows/wf_mixed/codex");
      return { data: { generation_executor: "provider", nodes: [{ node_id, executor: "codex" }] } };
    },
  };
  const ctx = { getApi: async () => api };
  assert.equal(await answerCost(ctx, { workflow_id: "wf_mixed" }, state, workflow, "retry"), null);
});

test("wait offers to reclaim an expired assignment without forcing a takeover", async t => {
  const mock = await codexMock(t);
  mock.plan(plan);
  mock.run({ scope: "selected_nodes", node_ids: ["node_product_main"] });
  const task = mock.tasks[0];
  task.status = "claimed";
  task.claim = { ...example("claim").task.claim, expired: true };
  const call = await mock.connect();
  const result = success("wait", await call("wait", { project_id, wait_seconds: 2 }));
  assert.equal(result.next[0].tool, "adcraft_claim");
  assert.deepEqual(result.next[0].arguments.task_ids, [task.task_id]);
  assert.ok(!result.next[0].arguments.take_over);
  assert.ok(!mock.requests.some(request => request.method !== "GET"));
});

test("a Codex override in a provider project can run alone without a catalog or a director", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan(plan);
  const call = await mock.connect();
  const node_id = "node_product_main";
  const selected = { project_id, node_ids: [node_id] };
  const choice = success("executor", await call("executor", { project_id, node_id, executor: "codex" }));
  assert.equal(choice.executor, "codex");
  assert.equal(mock.executor, "provider");
  for (const tool of ["run", "wait", "canvas"]) {
    const result = success(tool, await call(tool, selected));
    assert.equal(result.nodes[0].executor, "codex");
    assert.equal(result.next[0].tool, "adcraft_claim");
  }
  assert.ok(!mock.requests.some(r => /models|chat/.test(r.path)));
  const inherit = { project_id, node_id, executor: "inherit" };
  assert.equal((await call("executor", inherit)).state, "needs_confirmation");
  assert.equal(mock.choices.get(node_id), "codex");
  success("executor", await call("executor", { ...inherit, confirm_cost: true }));
  assert.equal(mock.node(node_id).executor, "provider");
  assert.equal(mock.tasks[0].status, "waiting");
});

test("a real installation ignores fake entries even if the server advertises them as runnable", async t => {
  const mock = await codexMock(t, { executor: "provider", mode: "real" });
  const call = await mock.connect();
  const status = success("status", await call("status", { project_id }));
  assert.deepEqual(status.models, []);
  const result = await call("draw", { project_id, prompt: "Noodles", wait_seconds: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "model_unavailable");
  assert.ok(!mock.requests.some(r => r.method !== "GET"));
});

test("declared mock mode still offers test models and permits a provider test", async t => {
  const mock = await codexMock(t, { executor: "provider", mode: "mock" });
  const call = await mock.connect();
  const status = success("status", await call("status", { project_id }));
  assert.ok(status.models.some(model => model.model_ref === "fake:image"));
  success("draw", await call("draw", { project_id, prompt: "Noodles", wait_seconds: 0, open: false }));
  assert.equal(mock.requests.find(r => r.path === "/nodes" && r.method === "POST").body.model_ref, "fake:image");
});

test("a former provider failure on a Codex node does not prompt for API keys or paid retries", async t => {
  const mock = await codexMock(t);
  mock.plan(plan);
  const call = await mock.connect();
  const workflow = mock.workflow;
  const node = workflow.nodes.find(n => n.node_id === "node_product_main");
  node.status = "failed";
  node.error = { code: "provider_credentials_missing", actionable_failure: { user_action: "retry" } };
  Object.defineProperty(mock, "workflow", { value: workflow });
  const canvas = success("canvas", await call("canvas", { project_id }));
  assert.doesNotMatch(JSON.stringify(canvas), /API Space|provider key|may charge|page":"models/i);
  assert.equal(canvas.nodes.find(n => n.id === node.node_id).executor, "codex");
});

for (const conflict of [{ is_current: false }, { version_id: "version_other" }]) {
  test("the file saved during a concurrent edit remains a preview when the export changed " +
    Object.keys(conflict)[0], async t => {
    const mock = await codexMock(t);
    mock.plan(plan);
    const film = example("film.final");
    Object.assign(film.export, conflict);
    Object.defineProperty(mock, "film", { value: film });
    mock.assemble();
    const call = await mock.connect();
    const result = success("export", await call("export", { project_id, wait_seconds: 1 }));
    assert.equal(result.film_state, "preview");
    assert.equal(result.state, "partial");
    assert.match(result.summary, /preview/i);
    assert.match(result.warnings.join(" "), /current|changed|newer|outdated/i);
  });
}
