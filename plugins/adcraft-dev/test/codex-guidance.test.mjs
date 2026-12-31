import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { sha } from "../codex-canvas.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";
import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const plan = example("plan.request");
const shot = { ...plan.items[2], inputs: [], shot: { number: 3, seconds: 5 } };
const agent = example("claim.request").agent;

async function setup(t, { language = "en", report = {}, items = [shot] } = {}) {
  const mock = await codexMock(t);
  mock.brief.language = language;
  const call = await mock.connect();
  const connected = success("takeover", await call("takeover", { project_id, abilities, agent_model, ...report }));
  const planned = success("plan", await call("plan", { items }));
  const run = success("run", await call("run", { all_drafts: true }));
  const task_id = mock.tasks[0].task_id;
  return { mock, call, connected, planned, run, task_id };
}

test("a requested worker model is required even when its replacement is still undecided", async t => {
  const missing = { requested: "missing", reason: "Unavailable", available: [agent.model] };
  const { call, mock, task_id, run } = await setup(t, { report: { agent_model: missing } });
  const attempt = await call("claim", { task_ids: [task_id], role: "image", label: "Worker" });
  assert.equal(attempt.error?.code, "codex_model_changed");
  assert.equal(mock.tasks[0].status, "waiting");
  assert.ok(!run.next.some(step => step.tool === "adcraft_claim"));
  assert.equal(run.state, "needs_input");
  assert.ok(run.pending.question);
});

test("claims use the agreed model and main-only tools stay with the main agent", async t => {
  const { call, mock, run, task_id } = await setup(t);
  const list = success("tasks", await call("tasks"));
  const wait = success("wait", await call("wait"));
  for (const result of [run, wait, list]) {
    assert.equal(result.next[0].arguments.model, agent.model);
    assert.equal(result.state, "ready");
  }
  const missing = await call("claim", { task_ids: [task_id], role: "image", label: "Worker" });
  assert.equal(missing.error?.code, "codex_model_changed");
  const mainOnly = { ...abilities, image: { ...abilities.image, runs_in: "main" } };
  const resumed = success("takeover", await call("takeover", { project_id, abilities: mainOnly, agent_model }));
  for (const result of [resumed, await call("tasks"), await call("canvas")]) {
    assert.equal(result.next[0].arguments.role, "main");
    assert.match(result.next[0].why, /main agent.*tool/i);
  }
  assert.equal(mock.tasks[0].status, "waiting");
});

test("newly queued nodes without missing inputs are refreshed until a task appears", async t => {
  const { call, mock } = await setup(t);
  const [task] = mock.tasks;
  const { node_id, title, kind, shot_number } = task;
  let reads = 0;
  Object.defineProperty(mock, "tasks", { get() { return ++reads === 1 ? [] : [task]; } });
  Object.defineProperty(mock, "queued", { get() { return reads === 1 ? [
    { node_id, title, kind, shot_number, waiting_for_node_ids: [] },
  ] : []; } });
  const result = success("tasks", await call("tasks"));
  assert.equal(reads, 2);
  assert.equal(result.next[0].tool, "adcraft_claim");
});

test("a worker submission cannot quietly change the model selected for its claim", async t => {
  const { call, mock, task_id } = await setup(t);
  const { claims } = success("claim", await call("claim", { task_ids: [task_id], ...agent }));
  const file = join(claims[0].out, "test.png");
  await writeFile(file, media.image);
  const attempt = await call("submit", { task_id, file, file_sha256: sha(media.image), agent: { ...agent, model: "other" },
    method: "native_tool", tool: "test", review_note: "Checked." });
  assert.equal(attempt.error?.code, "codex_model_changed");
  assert.equal(mock.submissions.length, 0);
});

test("claimable tasks, busy workers and recoverable files have distinct next steps", async t => {
  const { call, mock, run, task_id } = await setup(t, { items: plan.items.slice(1, -2) });
  const count = "One task is ready to claim. Twelve are waiting for inputs.";
  assert.equal(run.state, "ready");
  assert.equal(run.summary, count);
  assert.equal(success("tasks", await call("tasks")).summary, count);
  const { claims } = success("claim", await call("claim", { task_ids: [task_id], ...agent }));
  const peer = await mock.connect();
  const other = success("takeover", await peer("takeover", { project_id, abilities, agent_model }));
  assert.equal(other.state, "working");
  for (const action of ["tasks", "wait", "canvas"]) {
    const result = success(action, await peer(action));
    assert.equal(result.state, "working");
    assert.equal(result.next[0].tool, "adcraft_tasks");
  }
  await writeFile(join(claims[0].out, "image.png"), media.image);
  for (const action of ["tasks", "wait", "canvas"]) {
    const recovered = success(action, await call(action));
    assert.equal(recovered.state, "ready");
    assert.equal(recovered.next[0].tool, "adcraft_submit");
  }
});

test("separate CLI calls remember the language and worker model of this project", async t => {
  const mock = await codexMock(t);
  mock.brief.language = "zh";
  const call = mock.cli;
  success("takeover", await call("takeover", { project_id, abilities, agent_model }));
  const planned = success("plan", await call("plan", { project_id, items: [shot] }));
  const run = success("run", await call("run", { project_id, all_drafts: true }));
  const list = success("tasks", await call("tasks", { project_id }));
  for (const result of [run, list]) assert.equal(result.next[0].arguments.model, agent.model);
  for (const { summary } of [planned, run, list]) assert.match(summary, /\p{Script=Han}/u);
});

for (const language of ["zh", "en"]) {
  test("a running export says to wait in " + language, async t => {
    const { mock, call } = await setup(t, { language });
    const film = { ...example("film.final"), exporting: true, state: "ready_to_export", export: null };
    Object.defineProperty(mock, "film", { value: film });
    const result = success("film", await call("film"));
    assert.equal(result.state, "working");
    assert.match(result.summary, language === "zh" ? /正在导出/ : /Exporting/);
    assert.equal(result.next[0].tool, "adcraft_export");
    assert.match(result.next[0].why, /wait|等待/i);
  });

  test("a reviewed shot has a human version number and summaries in " + language, async t => {
    const { call, task_id, run, planned } = await setup(t, { language });
    const claimed = success("claim", await call("claim", { task_ids: [task_id], ...agent }));
    const progress = success("report", await call("report", { task_id, stage: "checking" }));
    const file = join(claimed.claims[0].out, "shot.png");
    await writeFile(file, media.image);
    const saved = success("submit", await call("submit", {
      task_id, file, file_sha256: sha(media.image), agent, method: "native_tool", tool: "test", review_note: "Checked.",
    }));
    assert.equal(saved.summary, language === "zh" ? "第 3 镜已保存为第 1 版。" : "Shot 3 was saved as version 1.");
    const versions = success("versions", await call("versions", { node_id: claimed.claims[0].node_id }));
    for (const { summary } of [planned, run, claimed, progress, versions, saved]) {
      assert.doesNotMatch(summary, /version_|node_|cxt_/);
      if (language === "zh") assert.doesNotMatch(summary, /[a-z]{2,}/i);
      else assert.doesNotMatch(summary, /\p{Script=Han}/u);
    }
  });
}

test("status and start explain keyless work before and after choosing a Codex project", async t => {
  const mock = await codexMock(t);
  mock.brief.language = "zh";
  const call = await mock.connect();
  for (const connected of [false, true]) {
    if (connected) success("takeover", await call("takeover", { project_id, abilities, agent_model }));
    for (const name of ["status", "start"]) {
      const result = success(name, await call(name));
      assert.match(result.summary, /Codex/);
      if (connected) assert.match(result.summary, /已连接/);
      assert.match(result.summary, /without.*key|no provider key|无需.*密钥/i);
      assert.ok(!result.next.some(step => step.arguments.page === "models"));
      assert.doesNotMatch(JSON.stringify(result), /enter a provider key/i);
    }
  }
});

test("a connected project does not assign another conversation's abilities to this one", async t => {
  const { mock } = await setup(t);
  const other = await mock.connect();
  const state = success("status", await other("status", { project_id }));
  assert.equal(state.connection.connected, true);
  assert.equal(state.abilities, null);
  assert.equal(state.next[0].tool, "adcraft_takeover");
});

test("provider-only projects on a current API keep the original export response", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan(plan);
  Object.defineProperty(mock, "film", { value: example("film.final") });
  mock.assemble();
  const call = await mock.connect();
  const result = success("export", await call("export", { project_id, wait_seconds: 1 }));
  assert.ok(mock.requests.some(r => r.path === "/codex"));
  assert.ok(!mock.requests.some(r => r.path === "/film"));
  assert.equal(result.film_state, undefined);
  assert.equal(result.summary, "Saved the film “" + mock.node("node_film").title + "”.");
});

test("finished plan text credits the main agent's reported model independently of the worker", async t => {
  const main = { ...abilities, text: { ...abilities.text, model: "main-model" } };
  const { mock } = await setup(t, { report: { abilities: main }, items: [plan.items[0], shot] });
  const { body } = mock.requests.find(r => r.path === "/codex/plan");
  assert.equal(body.agent?.role, "main");
  assert.equal(body.agent.model, "main-model");
});

test("the short workflow and both guides cover explicit overrides, supplied files and sound provenance", async () => {
  for (const path of ["../../adcraft/skills/adcraft/references/codex.md",
    "../../../docs/adcraft-skill.md", "../../../docs/adcraft-skill_zh.md"]) {
    const text = await readFile(new URL(path, import.meta.url), "utf8");
    for (const field of ["adcraft_executor", "use_codex", "own_file", "file_sha256", "contains_version_ids"]) {
      assert.ok(text.includes(field), path + " lacks " + field);
    }
  }
});

test("tool discovery explains worker choice, user files and the distinction between mixes and previews", () => {
  const claim = findTool("adcraft_claim").description;
  for (const term of ["model", "own_file", "main"]) assert.ok(claim.toLowerCase().includes(term), term);
  const submit = findTool("adcraft_submit").description;
  for (const term of ["file_sha256", "contains_version_ids", "mix", "preview"]) assert.ok(submit.includes(term), term);
});
