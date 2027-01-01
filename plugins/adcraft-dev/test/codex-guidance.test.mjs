import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { sha } from "../codex-canvas.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";
import { findTool, TOOLS } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";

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
  const planned = success("plan", await call("plan", { items, writer: plan.agent }));
  const run = success("run", await call("run", { all_drafts: true }));
  assert.ok(mock.tasks.length, "A prompted draft should open an assignment");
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

for (const selected of [false, true]) {
  test(`refreshing capabilities keeps the ${selected ? "selected" : "unavailable requested"} worker before the first claim`, async t => {
    const [astra, sol] = agent_model.available;
    const choice = selected ? agent_model : { requested: astra, available: [sol], reason: "Astra is unavailable." };
    const items = [{ item_key: "script", purpose: "script", title: "Storyboard", prompt: "Write a short script." }];
    const { call, mock, task_id } = await setup(t, { report: { agent_model: choice }, items });
    const claim = { task_ids: [task_id], role: "planning", label: "Worker", model: sol };
    assert.equal((await call("claim", claim)).error?.code, "codex_model_changed");
    for (const inventory of [{ available: choice.available }, {}]) {
      const result = success("takeover", await call("takeover", { project_id, abilities, agent_model: inventory }));
      assert.equal((await call("claim", claim)).error?.code, "codex_model_changed");
      assert.equal(result.agent_model.requested, astra);
      if (selected) assert.equal(result.next[0].arguments.model, astra);
      else assert.equal(result.state, "needs_input");
    }
    assert.equal(mock.tasks[0].status, "waiting");
    assert.ok(!mock.requests.some(r => r.path.endsWith("/claim")));
    const change = { project_id, abilities, agent_model: { used: sol } };
    assert.equal((await call("takeover", change)).state, "needs_confirmation");
    success("takeover", await call("takeover", { ...change, confirm_model_change: true }));
    assert.equal(success("claim", await call("claim", claim)).claims[0].agent.model, sol);
  });
}

test("a Chinese confirmation explains when the worker model can change", async t => {
  const { call } = await setup(t, { language: "zh" });
  const question = await call("takeover", { project_id, abilities, agent_model: { used: agent_model.available[1] } });
  assert.match(question.next[0].why, /同意.*confirm_model_change/u);
});

test("CLI refreshes keep an approved replacement through release and cannot reset it with a new request", async t => {
  const mock = await codexMock(t);
  const call = mock.cli;
  const [astra, sol] = agent_model.available;
  const report = { project_id, abilities, agent_model };
  success("takeover", await call("takeover", report));
  mock.plan({ items: [shot] });
  mock.run({ node_ids: [mock.brief.nodes.at(-1).node_id] });
  const { task_id } = mock.tasks[0];
  success("claim", await call("claim", { project_id, task_ids: [task_id], ...agent }));
  const replacement = { ...agent_model, used: sol, reason: "Astra is busy." };
  success("takeover", await call("takeover", { ...report, agent_model: replacement, confirm_model_change: true }));
  const updated = success("takeover", await call("takeover", { ...report, agent_model: { available: [sol] } }));
  assert.deepEqual(updated.agent_model, { ...replacement, available: [sol] });
  const reset = await call("takeover", { ...report, agent_model: { requested: astra, reason: "Astra is busy." } });
  assert.equal(reset.state, "needs_confirmation");
  assert.ok(reset.summary.includes(sol) && reset.summary.includes(astra));
  success("report", await call("report", { project_id, task_id, stage: "release" }));
  const claim = { project_id, task_ids: [task_id], ...agent, model: sol };
  assert.equal(success("claim", await call("claim", claim)).claims[0].agent.model, sol);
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

test("a reason does not authorize a substitute model and approval stays local to the plugin", async t => {
  const mock = await codexMock(t);
  mock.brief.language = "en";
  const call = await mock.connect();
  const replacement = { ...agent_model, used: agent_model.available[1], reason: "Requested model unavailable." };
  const request = { project_id, abilities, agent_model: replacement };
  const question = await call("takeover", request);
  assert.equal(question.state, "needs_confirmation");
  assert.ok(question.summary.includes(replacement.used));
  assert.equal(mock.sessions.size, 0);
  assert.ok(question.next.every(step => !step.arguments.confirm_model_change));
  const approved = success("takeover", await call("takeover", { ...request, confirm_model_change: true }));
  assert.equal(approved.agent_model.used, replacement.used);
  assert.equal(mock.sessions.size, 1);
  const refresh = success("takeover", await call("takeover", request));
  assert.equal(refresh.agent_model.used, replacement.used);
  const change = await call("takeover", { ...request, agent_model: { used: "someone-else" } });
  assert.equal(change.state, "needs_confirmation");
  assert.equal(mock.sessions.get(approved.session_id).agent_model.used, replacement.used);
});

test("newly queued nodes without missing inputs are refreshed until a task appears", async t => {
  const { call, mock } = await setup(t);
  const [task] = mock.tasks;
  const { node_id, title, kind, shot_number } = task;
  const ready = mock.state;
  const queued = { node_id, title, kind, shot_number, waiting_for_node_ids: [] };
  let reads = 0;
  Object.defineProperty(mock, "state", { get() {
    return ++reads === 1 ? { ...ready, queued_count: 1, counts: {}, nodes: ready.nodes.map(node =>
      node.node_id === node_id ? { ...node, task: null, queued } : node) } : ready;
  } });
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

test("a main-only ability cannot be claimed or credited to a subagent", async t => {
  const mainOnly = { ...abilities, image: { ...abilities.image, runs_in: "main" } };
  const { call, mock, task_id } = await setup(t, { report: { abilities: mainOnly } });
  const attempt = await call("claim", { task_ids: [task_id], role: "image", label: "Worker", model: agent.model });
  assert.equal(attempt.error?.code, "codex_role_not_allowed");
  assert.match(attempt.error?.message ?? "", /main/i);
  assert.equal(mock.tasks[0].status, "waiting");
  const maker = { role: "main", label: "Director" };
  const [work] = success("claim", await call("claim", { task_ids: [task_id], ...maker })).claims;
  const file = join(work.out, "main.png");
  await writeFile(file, media.image);
  success("takeover", await call("takeover", { project_id, abilities, agent_model }));
  const refused = await call("submit", { task_id, file, file_sha256: sha(media.image), agent,
    method: "native_tool", tool: "test", review_note: "Checked." });
  assert.equal(refused.error?.code, "codex_role_not_allowed");
  assert.match(refused.error.message, /main/i);
  assert.equal(mock.submissions.length, 0);
  const replay = await call("claim", { task_ids: [task_id], ...agent });
  assert.equal(replay.error?.code, "codex_role_not_allowed");
  assert.match(work.subagent_prompt, /main agent/i);
});

test("a subagent-only tool rejects a main claim, even when no worker was requested", async t => {
  const only = { ...abilities, image: { ...abilities.image, runs_in: "subagent" } };
  const { call, task_id } = await setup(t, { report: { abilities: only, agent_model: { used: agent.model } } });
  const main = await call("claim", { task_ids: [task_id], role: "main", label: "Director" });
  assert.equal(main.error?.code, "codex_role_not_allowed");
  assert.match(main.error.message, /subagent/);
  const wrong = await call("claim", { task_ids: [task_id], ...agent, model: "unreported" });
  assert.equal(wrong.error?.code, "codex_model_changed");
});

test("a main claim credits the main model separately from the generator and worker", async t => {
  const report = { abilities: { ...abilities, text: { ...abilities.text, model: "supervisor" },
    image: { ...abilities.image, runs_in: "main", model: "image-generator" } } };
  const { call, run } = await setup(t, { report });
  const [work] = success("claim", await call("claim", run.next[0].arguments)).claims;
  assert.equal(work.agent.model, "supervisor");
});

test("a claim keeps its approved worker model and place after a later report and restart", async t => {
  const { call, mock, task_id } = await setup(t);
  const approved = agent;
  const claimed = success("claim", await call("claim", { task_ids: [task_id], ...approved }));
  const file = join(claimed.claims[0].out, "stable.png");
  await writeFile(file, media.image);
  const changed = { ...abilities, image: { ...abilities.image, runs_in: "main", tool: "other-image-tool" } };
  const refreshedModel = { used: agent.model, available: agent_model.available };
  success("takeover", await call("takeover", { project_id, abilities: changed, agent_model: refreshedModel }));
  const wrong = await call("submit", { task_id, file, file_sha256: sha(media.image), agent: { ...approved, model: "replacement" },
    method: "native_tool", tool: "other-image-tool", review_note: "Checked." });
  assert.equal(wrong.error?.code, "codex_model_changed");
  await call.close();
  const restart = await mock.connect();
  const resumed = success("takeover", await restart("takeover", {
    project_id, abilities: changed, agent_model: { used: "replacement" },
  }));
  assert.equal(resumed.next[0].arguments.model, approved.model);
  assert.equal(resumed.next[0].arguments.role, approved.role);
  const replay = success("claim", await restart("claim", resumed.next[0].arguments));
  assert.match(replay.claims[0].subagent_prompt, /image_gen\.imagegen/);
  const refused = await restart("claim", { task_ids: [task_id], ...agent, model: "replacement", take_over: true });
  assert.equal(refused.error?.code, "codex_model_changed");
  const saved = success("submit", await restart("submit", { task_id, file, file_sha256: sha(media.image), agent: approved,
    method: "native_tool", tool: "image_gen.imagegen", review_note: "Checked after restart." }));
  assert.equal(saved.receipt.task.result.execution.agent.model, approved.model);
  assert.equal(mock.submissions.at(-1).execution.agent.model, approved.model);
});

test("a new model can take over unfinished work only after approval and deliberate release", async t => {
  const { call, task_id, mock } = await setup(t);
  success("claim", await call("claim", { task_ids: [task_id], ...agent }));
  const replacement = { ...agent_model, used: "gpt-6.2-sol", reason: "Astra is busy" };
  success("takeover", await call("takeover", { project_id, abilities, agent_model: replacement, confirm_model_change: true }));
  const request = { task_ids: [task_id], ...agent, model: replacement.used };
  assert.equal((await call("claim", request)).error?.code, "codex_model_changed");
  success("report", await call("report", { task_id, stage: "release" }));
  const [work] = success("claim", await call("claim", request)).claims;
  assert.equal(work.agent.model, replacement.used);
  assert.equal(mock.tasks[0].claim.agent.model, replacement.used);
});

test("restarting after release does not authorize reassignment to another model", async t => {
  const { call, mock, task_id } = await setup(t);
  success("claim", await call("claim", { task_ids: [task_id], ...agent }));
  success("report", await call("report", { task_id, stage: "release" }));
  await call.close();
  const restart = await mock.connect();
  const model = agent_model.available[1];
  const report = { project_id, abilities, agent_model: { used: model } };
  success("takeover", await restart("takeover", report));
  const request = { task_ids: [task_id], ...agent, model };
  assert.equal((await restart("claim", request)).error?.code, "codex_model_changed");
  assert.equal(mock.tasks[0].status, "waiting");
  success("takeover", await restart("takeover", { ...report, confirm_model_change: true }));
  assert.equal(success("claim", await restart("claim", request)).claims[0].agent.model, model);
});

test("a worker with no preselected model can name the actual model at submission", async t => {
  const { call, mock, task_id } = await setup(t, { report: { agent_model: {} } });
  const { role, label } = agent;
  const [work] = success("claim", await call("claim", { task_ids: [task_id], role, label })).claims;
  const file = join(work.out, "default.png");
  await writeFile(file, media.image);
  success("submit", await call("submit", { task_id, file, file_sha256: sha(media.image), agent,
    method: "native_tool", tool: "test", review_note: "Checked." }));
  assert.equal(mock.submissions[0].execution.agent.model, agent.model);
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

for (const code of ["export_outdated", "export_missing"]) {
  test(code + " offers export after check and assembly only when the cut is ready", async t => {
    const { call, mock } = await setup(t, { items: plan.items });
    const film = example("film.final");
    film.state = code === "export_outdated" ? "preview" : "ready_to_export";
    if (film.state === "preview") film.export.is_current = false;
    else film.export = null;
    film.problems.push({ code, severity: "blocking", message: "Export needed." },
      { code: "sound_missing", severity: "notice", message: "No sound requested." });
    Object.defineProperty(mock, "film", { value: film });
    for (const action of ["check", "assemble"]) {
      const result = success("film", await call("film", { action }));
      assert.equal(result.next[0]?.tool, "adcraft_export");
      assert.equal(result.next[0].arguments.node_id, film.editing_node_id);
    }
    if (film.export) {
      film.export.seconds = 15;
      film.problems.push({ code: "export_length_wrong", severity: "blocking", message: "Old export is too short." });
      assert.equal(success("film", await call("film")).next[0]?.tool, "adcraft_export");
    } else film.state = "incomplete";
    film.problems.push({ code: "voice_missing", severity: "blocking", message: "Voice required." });
    const blocked = success("film", await call("film"));
    assert.ok(!blocked.next.some(step => step.tool === "adcraft_export"));
    film.missing_shot_numbers = [3];
    assert.equal(success("film", await call("film")).next[0].tool, "adcraft_tasks");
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

test("status and start promise Codex work only when this AdCraft can do it", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  const call = await mock.connect();
  for (const old of [true, false]) {
    mock.legacy = old;
    for (const name of ["status", "start"]) {
      const result = success(name, await call(name));
      assert.equal(result.state, "ready");
      assert.equal(result.codex_supported, !old);
      assert.equal(/Codex can create/.test(result.summary), !old);
      assert.equal(/Update AdCraft/.test(JSON.stringify(result.warnings ?? [])), old);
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

test("the sound guide reopens the completed music node before handing in a mix", async () => {
  const guide = await readFile(new URL("../../adcraft/skills/adcraft/references/codex.md", import.meta.url), "utf8");
  const sound = guide.split("**Sound.**")[1].split("**Clips.**")[0];
  for (const term of ["adcraft_redraw", "node_id", 'mode: "replace"', "adcraft_claim", "contains_version_ids"]) {
    assert.ok(sound.includes(term), "Missing mix step " + term);
  }
});

// After a cancelled redo, a real conversation drew five shots from the upload instead of the accepted picture.
test("the guide keeps the accepted product picture in every shot, also after a stopped redo", async () => {
  const guide = await readFile(new URL("../../adcraft/skills/adcraft/references/codex.md", import.meta.url), "utf8");
  assert.match(guide.split("## 3.")[0], /keyframes to the accepted product picture, not to the uploads/);
  assert.match(guide.split("## 5.")[1], /version before a stopped redo stays in use, also as an input/);
});

test("script submission explains the complete text and optional shot fields within the tool budget", async () => {
  const guide = await readFile(new URL("../../adcraft/skills/adcraft/references/codex.md", import.meta.url), "utf8");
  for (const description of [findTool("adcraft_submit").description, guide.split("## 4. Review and submit")[1]]) {
    assert.match(description, /text.{0,20}complete readable script/is);
    assert.match(description, /optional.{0,40}structured_content.{0,50}shots|structured_content.{0,40}optional.{0,50}shots/is);
  }
  assert.ok(TOOLS.reduce((sum, tool) => sum + tool.description.length, 0) <= 4572);
});

test("the reviewed script and shot fields reach the server without a duplicate content field", async t => {
  const items = [{ item_key: "script", purpose: "script", title: "Storyboard", prompt: "Write a short script." }];
  const { call, mock, task_id } = await setup(t, { items });
  const maker = { role: "main", label: "Director" };
  success("claim", await call("claim", { task_ids: [task_id], ...maker }));
  const text = "Shot 1. Steam rises from the bowl.";
  const structured_content = { shots: [{ number: 1, seconds: 4 }] };
  success("submit", await call("submit", { task_id, agent: maker, text, structured_content,
    method: "model_text", review_note: "Checked the wording and shot length." }));
  assert.equal(mock.submissions[0].text, text);
  assert.deepEqual(mock.submissions[0].structured_content, structured_content);
});
