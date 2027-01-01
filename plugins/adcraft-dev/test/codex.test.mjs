import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";

import { checkedSession, createIdentity, endSessions, register } from "../../adcraft/skills/adcraft/scripts/lib/codex-session.mjs";
import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example, validateWire } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const takeover = { project_id, abilities, agent_model };
const agent = example("claim.request").agent;
const { agent: author, request_key, ...plan } = example("plan.request");
const product = plan.items[1];
const byShot = (n) => ({ shot_number: n });
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("the wire checker covers the published examples and rejects wrong request and response data", () => {
  for (const [name, type] of Object.entries({
    brief: "CodexProjectBrief", claim: "CodexTaskClaimResult", "claim.request": "CodexTaskClaimRequest",
    "fail.request": "CodexTaskFailRequest", "film.final": "FilmCheck", "film.incomplete": "FilmCheck",
    "node-executor": "NodeExecutor", "outside-calls": "OutsideCallList", plan: "CodexPlanResult",
    "plan.request": "CodexPlanRequest", "progress.request": "CodexTaskProgressRequest",
    "project-state": "CodexProjectState", "project-state.waiting": "CodexProjectState",
    receipt: "CodexSubmissionReceipt", "session-report.request": "CodexSessionReport", session: "CodexSession",
    "submission.request": "CodexTaskSubmission", tasks: "CodexTaskList", versions: "NodeVersionList",
  })) validateWire(type, example(name));
  assert.equal(author.role, "main");
  assert.deepEqual(example("project-state").provider_node_ids, []);
  assert.equal(example("film.final").exporting, false);
  assert.throws(() => validateWire("CodexTaskSubmission", { ...example("submission.request"), file_sha256: "bad" }));
  assert.throws(() => validateWire("CodexTaskList", { ...example("tasks"), tasks: [{ status: "done" }] }));
});

test("one unref'd 60-second timer sends heartbeats, ignores failures silently and stops at shutdown", async t => {
  const mock = await codexMock(t);
  const work = { api: new ApiClient({ origin: mock.origin }), mcp: true };
  const intervals = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  const logs = ["warn", "error", "log"].map(key => t.mock.method(console, key, () => {}));
  let timer;
  try {
    const first = await register(work, takeover);
    const second = await register(work, takeover);
    assert.equal(first.session_id, second.session_id);
    const timers = intervals.mock.calls.filter(call => call.arguments[1] === 60_000);
    assert.equal(timers.length, 1);
    timer = timers[0].result;
    assert.equal(timer.hasRef(), false);
    const tick = timers[0].arguments[0];
    await tick();
    const session = mock.sessions.get(first.session_id);
    session.connected = false;
    await tick();
    session.connected = true;
    assert.equal(mock.requests.filter(r => r.path.endsWith("/heartbeat")).length, 2);
    assert.ok(logs.every(log => log.mock.callCount() === 0));
  } finally {
    await endSessions();
  }
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === timer));
  assert.equal(mock.requests.at(-1).method, "DELETE");
});

test("MCP thread identities are separate and every takeover reports its workflow", async t => {
  const mock = await codexMock(t);
  const api = new ApiClient({ origin: mock.origin });
  const first = createIdentity();
  const second = createIdentity();
  const report = { ...takeover, workflow_id: example("brief").workflow_id };
  const work = identity => ({ api, mcp: true, codexIdentity: identity, workflow_id: report.workflow_id });
  const a = await register(work(first), report);
  assert.equal(a.session_id, first.sessionId);
  assert.equal(mock.requests.find(request => request.path === "/codex/sessions").body.workflow_id, report.workflow_id);
  await assert.rejects(() => checkedSession(work(second)), error => error.code === "codex_ability_unchecked");
  const b = await register(work(second), report);
  assert.notEqual(a.session_id, b.session_id);
  assert.equal((await checkedSession(work(first))).abilities.image.state, "available");
  assert.equal((await checkedSession(work(second))).abilities.image.state, "available");
  await endSessions();
});

async function begin(t, items = [product], report = takeover) {
  const mock = await codexMock(t);
  const call = await mock.connect();
  const started = success("takeover", await call("takeover", report));
  assert.match(JSON.stringify(started), /通感转译/);
  assert.match(JSON.stringify(started), /选择一个广告概念/);
  assert.match(JSON.stringify(started), /version_upload_1/);
  success("plan", await call("plan", { ...plan, items, writer: author }));
  const run = success("run", await call("run", { all_drafts: true, wait_seconds: 1 }));
  assert.equal(run.next[0].tool, "adcraft_claim");
  const { tasks, queued } = success("tasks", await call("tasks"));
  return { mock, call, tasks, queued };
}

async function claim(call, task) {
  const response = await call("claim", { task_ids: [task.task_id], ...agent, role: task.kind });
  const [work] = success("claim", response).claims;
  assert.equal(work.task_id, task.task_id);
  assert.match(response.summary, /^已准备 1 项任务。.*原样交给子代理。$/);
  assert.equal(work.output.media_type, task.kind);
  assert.match(work.subagent_prompt, /AdCraft/i);
  assert.match(work.subagent_prompt, /provider|服务商/i);
  assert.ok(work.subagent_prompt.includes(work.folder));
  assert.match(work.subagent_prompt, /missing, stop and report/);
  return work;
}

async function prepare(work, kind = "image") {
  const ext = { image: "png", audio: "wav", video: "mp4" }[kind];
  const file = join(work.out, "结果 文件." + ext);
  await writeFile(file, media[kind]);
  return {
    task_id: work.task_id, file, file_sha256: sha(media[kind]), method: "native_tool",
    tool: kind + "_fixture", agent: { ...agent, role: kind }, review_note: "已核对镜头、构图和时长。",
  };
}

test("provider stays untouched without permission, old AdCraft explains how to upgrade and still lists projects", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  const call = await mock.connect();
  const asked = await call("takeover", takeover);
  assert.match(JSON.stringify(asked), /use_codex|consent|confirm|同意|确认/i);
  assert.equal(mock.executor, "provider");
  assert.deepEqual(mock.requests.filter(r => r.method !== "GET"), []);
  await assert.rejects(readFile(join(mock.stateDir, "state.json")), { code: "ENOENT" });
  mock.legacy = true;
  const result = await call("takeover", { ...takeover, use_codex: true });
  assert.match(JSON.stringify(result), /update AdCraft|upgrade AdCraft|需要更新 AdCraft/i);
  assert.equal(mock.executor, "provider");
  assert.equal(success("projects", await call("projects")).projects[0].id, project_id);
});

test("an explicitly selected Codex node can resume in a provider project without switching the project", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan(plan);
  const call = await mock.connect();
  const node_id = "node_product_main";
  success("executor", await call("executor", { project_id, node_id, executor: "codex" }));
  const run = success("run", await call("run", { node_ids: [node_id] }));
  const session = success("takeover", await call("takeover", { ...takeover, node_id, use_codex: true }));
  assert.equal(session.executor, "provider");
  assert.equal(session.tasks[0].task_id, run.tasks[0].task_id);
  await claim(call, session.tasks[0]);
  assert.equal(mock.executor, "provider");
  assert.ok(!mock.requests.some(r => r.method === "PATCH"));
});

test("the suggested call takes over one node and leaves the provider project as it is", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan(plan);
  const call = await mock.connect();
  const node_id = "node_product_main";
  // Another project can be the last one when the user has answered.
  success("tasks", await call("tasks", { project_id }));
  const asked = success("takeover", await call("takeover", { ...takeover, project_id: "last", node_id }));
  assert.equal(asked.state, "needs_input");
  assert.equal(asked.nodes.length, 1);
  assert.equal(asked.next[0].arguments.project_id, project_id);
  assert.deepEqual(mock.requests.filter(r => r.method !== "GET"), []);
  const session = success("takeover", await call("takeover", asked.next[0].arguments));
  assert.deepEqual(session.next[0].arguments, { project_id, node_ids: [node_id] });
  const executors = mock.brief.nodes.filter(n => n.executor === "codex").map(n => n.node_id);
  assert.deepEqual([mock.executor, executors], ["provider", [node_id]]);
  // It belongs to Codex now, so nobody is asked again.
  assert.equal(success("takeover", await call("takeover", { ...takeover, node_id })).state, "ready");
  assert.equal((await call("takeover", { ...takeover, node_id: "node_gone" })).error.code, "node_not_found");
});

test("explicit takeover registers checked abilities and switching back requires cost consent", async t => {
  const mock = await codexMock(t, { executor: "provider", mode: "live" });
  const call = await mock.connect();
  success("takeover", await call("takeover", { ...takeover, use_codex: true }));
  assert.equal(mock.executor, "codex");
  const status = success("status", await call("status", { project_id }));
  assert.equal(status.executor, "codex");
  assert.equal(status.connection.connected, true);
  assert.equal(status.abilities.video.state, "unavailable");
  assert.doesNotMatch(JSON.stringify(status), /fake:/);
  for (const [verb, input] of [["chat", { message: "继续" }], ["answer", { pending_id: "interaction_1" }]]) {
    assert.match(JSON.stringify(await call(verb, input)), /Codex|主代理/);
  }
  assert.ok(!mock.requests.some(r => /chat|interaction/.test(r.path)));
  for (const input of [{ node_id: "node_upload" }, {}]) {
    const change = { ...input, executor: "provider" };
    const before = mock.requests.length;
    assert.equal((await call("executor", change)).state, "needs_confirmation");
    assert.ok(!mock.requests.slice(before).some(r => r.method !== "GET"));
    success("executor", await call("executor", { ...change, confirm_cost: true }));
    assert.equal(mock.requests.findLast(r => r.body?.executor === "provider" ||
      r.body?.generation_executor === "provider").body.confirm_provider_billing, true);
    if (input.node_id) success("executor", await call("executor", { ...input, executor: "inherit" }));
  }
  assert.equal(mock.executor, "provider");
});

test("wait immediately delegates work back to this session, including after claim", async t => {
  const { call, tasks, queued } = await begin(t, [product, plan.items[2]]);
  assert.equal(tasks.length, 1);
  assert.deepEqual(queued[0].waiting_for_node_ids, ["node_product_main"]);
  for (const claimed of [false, true]) {
    if (claimed) await claim(call, tasks[0]);
    const start = Date.now();
    const wait = success("wait", await call("wait", { wait_seconds: 5 }));
    assert.ok(Date.now() - start < 3000, "wait polled its own task");
    assert.ok(!wait.next?.some(n => n.tool === "adcraft_wait"));
    if (!claimed) assert.equal(wait.next[0].tool, "adcraft_claim");
  }
});

test("the folder contains the pinned input, brief and out; a changed input is never delegated", async t => {
  const { call, mock, tasks } = await begin(t, [product, { ...product, item_key: "extra" }]);
  const { folder, subagent_prompt } = await claim(call, tasks[0]);
  const names = await readdir(folder, { recursive: true });
  assert.ok(names.includes("brief.md") && names.includes("out"));
  const files = names.filter(name => name.endsWith(".png"));
  assert.equal(files.length, 1);
  assert.deepEqual(await readFile(join(folder, files[0])), media.image);
  const brief = await readFile(join(folder, "brief.md"), "utf8");
  assert.match(brief, /三联截图/);
  // Main agents often pass on a shorter prompt. Its rules must not get lost that way.
  assert.ok(brief.includes(subagent_prompt));
  mock.corruptInput = true;
  const invalid = await call("claim", { task_ids: [tasks[1].task_id], ...agent });
  assert.ok(!invalid.claims?.length);
  assert.match(JSON.stringify(invalid), /digest|sha256|hash|checksum|mismatch|校验/i);
  const bad = await prepare({ task_id: tasks[1].task_id, out: join(folder, "out") });
  assert.equal((await call("submit", bad)).ok, false);
  const repeated = await call("claim", { task_ids: [tasks[0].task_id], ...agent });
  assert.equal(repeated.ok, false);
  assert.equal((await call("submit", { ...bad, task_id: tasks[0].task_id })).ok, false);
  assert.equal(mock.submissions.length, 0);
});

test("a work folder has a short name that says which shot it is for", async t => {
  // Models copy these paths by hand and mixed up two long hashes.
  const { mock, call, tasks } = await begin(t, [product, { ...plan.items[2], inputs: [] }]);
  const shot = tasks.find(task => task.shot_number);
  const other = tasks.find(task => !task.shot_number);
  const { folder } = await claim(call, shot);
  const name = path => relative(join(mock.stateDir, "codex"), path).replaceAll("\\", "/");
  assert.match(name(folder), /^[0-9a-f]{8}\/shot-1-image-[0-9a-f]{8}$/);
  assert.match(name((await claim(call, other)).folder), /^[0-9a-f]{8}\/image-[0-9a-f]{8}$/);
  // Nobody passes on work that the main agent does itself, or that nobody got.
  const unknown = await call("claim", { task_ids: ["cxt_x", "cxt_y"], ...agent });
  assert.equal(unknown.summary, "没有领取到任务。");
  // A new number in the plan does not move work that has begun.
  mock.tasks.find(task => task.task_id === shot.task_id).shot_number = 2;
  assert.equal((await claim(call, shot)).folder, folder);
  success("report", await call("report", { task_id: shot.task_id, stage: "release" }));
  assert.equal((await claim(call, shot)).folder, folder);
});

test("a cancelled task with a refused file is never offered for resubmission", async t => {
  const { mock, call, tasks } = await begin(t);
  const input = await prepare(await claim(call, tasks[0]));
  mock.refuse = true;
  assert.equal((await call("submit", input)).ok, false);
  success("cancel", await call("cancel", { task_id: input.task_id }));
  const list = success("tasks", await call("tasks"));
  assert.equal(list.recovery.length, 0);
  assert.ok(!list.next.some(step => step.tool === "adcraft_submit"));
});

test("a refused result lists every problem, keeps the claim and allows an idempotent retry", async t => {
  const { mock, call, tasks } = await begin(t);
  const work = await claim(call, tasks[0]);
  const repeated = await claim(call, tasks[0]);
  assert.equal(repeated.folder, work.folder);
  assert.equal(repeated.replayed, true);
  const input = await prepare(work);
  await writeFile(input.file, Buffer.concat([media.image, Buffer.from("changed")]));
  const changed = await call("submit", input);
  assert.match(JSON.stringify(changed), /changed|sha256|hash|mismatch|校验|改变/i);
  assert.equal(mock.submissions.length, 0);
  await writeFile(input.file, media.image);
  mock.refuse = true;
  const refused = await call("submit", input);
  assert.match(JSON.stringify(refused), /1254x1254/);
  assert.match(JSON.stringify(refused), /16:9/);
  assert.match(JSON.stringify(refused), /image\/bmp/);
  assert.equal(mock.tasks[0].status, "claimed");
  mock.refuse = false;
  const receipt = success("submit", await call("submit", input));
  assert.equal(receipt.receipt.task.status, "succeeded");
  assert.equal(receipt.images.length, 1);
  const replay = success("submit", await call("submit", input));
  assert.equal(replay.receipt.replayed, true);
  assert.equal(mock.versions.get(tasks[0].node_id).length, 1);
});

test("a plan that returns to an earlier prompt changes the canvas again", async t => {
  const { mock, call } = await begin(t);
  const [picture] = plan.items.filter(item => item.purpose === "keyframe");
  const send = async prompt => success("plan", await call("plan", { items: [{ ...picture, item_key: "ocean", inputs: [], prompt }] }));
  const { node_id } = (await send("Beach at sunrise")).plan.items[0];
  for (const [prompt, action] of [["Beach at sunset", "updated"], ["Beach at sunrise", "updated"], ["Beach at sunrise", "unchanged"]]) {
    const result = await send(prompt);
    assert.equal(result.plan.items[0].action, action);
    assert.equal(mock.node(node_id).excerpt, prompt);
  }
});

test("resending a plan is idempotent and keeps accepted results unless replacement was authorized", async t => {
  const { mock, call, tasks } = await begin(t);
  const first = await claim(call, tasks[0]);
  success("submit", await call("submit", await prepare(first)));
  const version = mock.node(tasks[0].node_id).version_id;
  const repeated = success("plan", await call("plan", { ...plan, items: [product] }));
  assert.equal(repeated.plan.items[0].action, "unchanged");
  const items = [{ ...product, prompt: "Different request" }];
  const retained = success("plan", await call("plan", { items }));
  assert.equal(retained.plan.items[0].action, "kept_finished");
  assert.equal(mock.node(tasks[0].node_id).excerpt, product.prompt);
  const revised = success("plan", await call("plan", { items, replace_finished: true }));
  assert.equal(revised.plan.items[0].action, "updated");
  assert.equal(mock.node(tasks[0].node_id).version_id, version);
  assert.equal(mock.tasks.length, 1);
});

test("two MCP processes see the same checked output, and reconnect after a dead session reuses it", async t => {
  const { mock, call, tasks } = await begin(t);
  const work = await claim(call, tasks[0]);
  const input = await prepare(work);
  const another = await mock.connect();
  const recovery = success("takeover", await another("takeover", takeover)).recovery;
  assert.equal(mock.sessions.size, 2);
  assert.ok(recovery.find(item => item.task_id === input.task_id).files.includes(input.file));
  assert.equal(recovery[0].other_session, true);
  assert.equal(recovery[0].reclaim, false);
  await call.close();
  assert.equal(mock.tasks[0].status, "waiting");
  await another.close();
  const restart = await mock.connect();
  const resumed = success("takeover", await restart("takeover", takeover)).recovery;
  assert.ok(resumed.find(item => item.task_id === input.task_id).files.includes(input.file));
  const reclaimed = await claim(restart, tasks[0]);
  assert.equal(reclaimed.folder, work.folder);
  success("submit", await restart("submit", input));
  assert.equal(mock.submissions.length, 1);
  assert.equal(mock.submissions[0].file_sha256, input.file_sha256);
});

test("concurrent processes keep both claims and respect a live owner", async t => {
  const { mock, call, tasks } = await begin(t, [product, { ...product, item_key: "product-side" }]);
  const other = await mock.connect();
  success("takeover", await other("takeover", takeover));
  const work = await Promise.all([claim(call, tasks[0]), claim(other, tasks[1])]);
  const contested = await other("claim", { task_ids: [tasks[0].task_id], ...agent });
  assert.ok(!contested.claims?.length);
  assert.notEqual(mock.tasks[0].claim.session_id, mock.tasks[1].claim.session_id);
  const outputs = await Promise.all(work.map(folder => prepare(folder)));
  const observed = success("tasks", await call("tasks"));
  for (const { task_id, file } of outputs) {
    assert.ok(observed.recovery.find(rec => rec.task_id === task_id).files.includes(file));
  }
  const submitted = await Promise.all([call("submit", outputs[0]), other("submit", outputs[1])]);
  assert.ok(submitted.every(r => r.ok));
  assert.equal(mock.versions.size, 2);
});

test("a superseded process cannot submit with the new owner's claim from shared storage", async t => {
  const { mock, call, tasks } = await begin(t);
  const input = await prepare(await claim(call, tasks[0]));
  const other = await mock.connect();
  success("takeover", await other("takeover", takeover));
  success("claim", await other("claim", { task_ids: [input.task_id], ...agent, take_over: true }));
  const stage = await call("report", { task_id: input.task_id, stage: "checking" });
  assert.equal(stage.error?.code, "codex_claim_lost");
  const stale = await call("submit", input);
  assert.equal(stale.error?.code, "codex_claim_lost");
  assert.equal(mock.versions.size, 0);
  success("submit", await other("submit", input));
  assert.equal(mock.versions.size, 1);
});

test("a disconnected session's unexpired claim is recoverable without taking over a live conversation", async t => {
  const { mock, call, tasks } = await begin(t);
  const work = await claim(call, tasks[0]);
  const input = await prepare(work);
  const previous = mock.claims.get(input.task_id);
  const dead = mock.sessions.get(mock.tasks[0].claim.session_id);
  dead.connected = false;
  const other = await mock.connect();
  const { next, recovery } = success("takeover", await other("takeover", takeover));
  assert.equal(next[0].tool, "adcraft_claim");
  assert.deepEqual(next[0].arguments.task_ids, [input.task_id]);
  assert.ok(!next[0].arguments.take_over);
  assert.equal(recovery[0].reclaim, true);
  assert.equal(recovery[0].other_session, false);
  const resumed = await claim(other, tasks[0]);
  assert.notEqual(previous, mock.claims.get(input.task_id));
  assert.equal(resumed.folder, work.folder);
  assert.deepEqual(resumed.files, [input.file]);
  success("submit", await other("submit", input));
});

test("a batch reports a bad scope separately and leaves the other task usable", async t => {
  const { mock, call, tasks } = await begin(t, [product, { ...product, item_key: "product-side" }]);
  mock.latest(tasks[0].node_id).brief.scope.allowed_version_ids = [];
  const result = await call("claim", { task_ids: tasks.map(t => t.task_id), ...agent });
  assert.equal(result.state, "partial");
  assert.equal(result.problems[0].task_id, tasks[0].task_id);
  assert.deepEqual(result.claims.map(c => c.task_id), [tasks[1].task_id]);
  assert.equal(mock.requests.filter(r => r.path.endsWith("/content")).length, 1);
  success("report", await call("report", {
    task_id: tasks[1].task_id, stage: "failed", problem: "tool_error", retryable: true, message: "The tool timed out.",
  }));
  const failed = success("tasks", await call("tasks", { node_id: tasks[1].node_id })).tasks[0];
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.retryable, true);
  assert.equal(failed.error.code, "codex_tool_error");
});

test("standalone CLI calls share a checked report, task folder and submission", async t => {
  const mock = await codexMock(t);
  const call = mock.cli;
  success("takeover", await call("takeover", takeover));
  success("plan", await call("plan", { project_id, items: [product] }));
  success("run", await call("run", { project_id, all_drafts: true, wait_seconds: 1 }));
  const { tasks } = success("tasks", await call("tasks", { project_id }));
  const result = success("claim", await call("claim", { project_id, ...agent, task_ids: [tasks[0].task_id] }));
  const input = await prepare(result.claims[0]);
  const resumed = success("tasks", await call("tasks", { project_id }));
  assert.ok(resumed.recovery[0].files.includes(input.file));
  success("submit", await call("submit", { project_id, ...input }));
  assert.equal(mock.versions.get(tasks[0].node_id).length, 1);
});

async function savedRecords(mock) {
  const names = await readdir(mock.stateDir, { recursive: true });
  return (await Promise.all(names.filter(n => n.endsWith(".json"))
    .map(name => readFile(join(mock.stateDir, name), "utf8")))).join("\n");
}

test("accepted work is finished even if its receipt got lost, and nothing private stays behind", async t => {
  const { mock, call, tasks } = await begin(t);
  const input = await prepare(await claim(call, tasks[0]));
  mock.dropReceipt = true;
  assert.equal((await call("submit", input)).ok, false);
  assert.equal(mock.versions.get(tasks[0].node_id).length, 1);
  await call.close();
  mock.dropReceipt = false;
  const restart = await mock.connect();
  const { recovery, next } = success("takeover", await restart("takeover", takeover));
  assert.deepEqual(recovery, []);
  assert.ok(!next.some(step => step.tool === "adcraft_submit"));
  assert.ok(!(await savedRecords(mock)).includes(input.review_note));
  const replay = success("submit", await restart("submit", input));
  assert.equal(replay.receipt.replayed, true);
  assert.equal(mock.versions.get(tasks[0].node_id).length, 1);
});

test("an unknown ability stays waiting until an actual check, and model changes need a reason", async t => {
  const { mock, call, tasks } = await begin(t, [product], {
    ...takeover, abilities: { ...abilities, image: { state: "unknown" } },
  });
  const attempt = await call("claim", { task_ids: [tasks[0].task_id], ...agent });
  assert.ok(!attempt.claims?.length);
  assert.equal(mock.tasks[0].status, "waiting");
  const changed = await call("takeover", { ...takeover, agent_model: { ...agent_model, used: "different" } });
  assert.equal(changed.ok, false);
  const inspect = await call("takeover", {
    ...takeover, abilities: { ...abilities, video: { state: "available", tool: "video_understanding_inspect" } },
  });
  assert.equal(inspect.ok, false);
  success("takeover", await call("takeover", takeover));
  const mismatch = await call("claim", { task_ids: [tasks[0].task_id], ...agent, model: "another-model" });
  assert.equal(mismatch.error.code, "codex_model_changed");
  const spoken = { ...agent_model, requested: "GPT 6.3 Astra", used: "gpt-6.3-astra", reason: undefined };
  success("takeover", await call("takeover", { ...takeover, agent_model: spoken }));
  assert.equal(mock.tasks[0].status, "waiting");
  await claim(call, tasks[0]);
});

test("a text task records the real main agent without retaining the submitted conversation locally", async t => {
  const mock = await codexMock(t);
  const call = await mock.connect();
  const node_id = "node_existing_text";
  mock.brief.nodes.push({ node_id, node_type: "text", creative_role: "general_text", title: "Copy", executor: "codex",
    status: "draft", has_result: false, input_node_ids: [], excerpt: "Write a line" });
  success("takeover", await call("takeover", takeover));
  success("run", await call("run", { node_ids: [node_id], wait_seconds: 1 }));
  const maker = { role: "main", label: "Main agent" };
  const { task_id } = mock.tasks[0];
  success("claim", await call("claim", { task_ids: [task_id], ...maker }));
  const text = "山城清晨，先拌一碗宜宾燃面。";
  const saved = success("submit", await call("submit", {
    task_id, agent: maker, text, method: "model_text", review_note: "Reviewed the wording.",
  }));
  assert.ok(saved.receipt.task.result.text_version_id);
  assert.equal(mock.submissions[0].execution.agent.role, "main");
  assert.ok(!(await savedRecords(mock)).includes(text));
});

test("missing video generation blocks only its task and keeps the image and script", async t => {
  const { mock, call, tasks } = await begin(t, [plan.items[0], product, { ...plan.items[7], inputs: [] }]);
  const video = tasks.find(item => item.kind === "video");
  const blocked = await call("claim", { task_ids: [video.task_id], ...agent, role: "video" });
  assert.match(JSON.stringify(blocked), /当前会话没有视频生成工具/);
  const listed = success("tasks", await call("tasks", { ...byShot(3), status: "all" }));
  assert.deepEqual(listed.tasks.map(task => task.status), ["blocked"]);
  assert.equal(mock.tasks.find(item => item.kind === "image").status, "waiting");
  assert.ok(mock.brief.nodes.find(n => n.item_key === "script").has_result);
  assert.ok(!mock.requests.some(r => r.path.includes("provider-models")));
});

test("draw creates work with no payer, report updates it, cancel affects only the chosen task", async t => {
  const { call, mock, tasks } = await begin(t);
  const drawn = success("draw", await call("draw", { prompt: "一碗面", media: "video", wait_seconds: 1 }));
  assert.equal(drawn.next[0].tool, "adcraft_claim");
  const { task_id } = await claim(call, tasks[0]);
  success("report", await call("report", { task_id, stage: "generating", note: "正在绘制" }));
  assert.equal(mock.tasks[0].stage_note, "正在绘制");
  success("report", await call("report", { task_id, stage: "checking", message: "核对面条边缘" }));
  assert.equal(mock.tasks[0].stage_note, "核对面条边缘");
  success("report", await call("report", { task_id, stage: "release" }));
  assert.equal(mock.tasks[0].status, "waiting");
  success("cancel", await call("cancel", { task_id }));
  assert.deepEqual(mock.tasks.map(task => task.status), ["cancelled", "waiting"]);
  success("report", await call("report", {
    task_id: mock.tasks[1].task_id, stage: "blocked", problem: "ability_missing", message: "缺少视频工具",
  }));
  assert.equal(mock.tasks[1].status, "blocked");
});

test("local composition needs explicit permission and remains a preview through export", async t => {
  const checked = { ...abilities, video: { state: "available", tool: "local_composition" } };
  const clip = { ...plan.items[3], shot: { number: 1, seconds: 30 }, inputs: [] };
  const music = plan.items.at(-2);
  const film = { ...plan.items.at(-1), inputs: [{ item_key: clip.item_key }, { item_key: music.item_key }] };
  const { mock, call, tasks } = await begin(t, [clip, music, film], { ...takeover, abilities: checked });
  const video = tasks.find(task => task.kind === "video");
  const folder = await claim(call, video);
  assert.match(folder.subagent_prompt, /preview/);
  const input = { ...await prepare(folder, "video"), method: "local_composition" };
  assert.equal((await call("submit", input)).ok, false);
  assert.equal((await call("submit", { ...input, method: "native_tool" })).ok, false);
  assert.equal(mock.submissions.length, 0);
  const saved = success("submit", await call("submit", { ...input, allow_local_composition: true }));
  assert.match(saved.summary, /preview|预览/i);
  const sound = tasks.find(task => task.kind === "audio");
  success("submit", await call("submit", await prepare(await claim(call, sound), "audio")));
  success("film", await call("film", { action: "assemble" }));
  const exported = success("export", await call("export", { wait_seconds: 1 }));
  assert.equal(exported.film_state, "preview");
  assert.match(exported.summary, /preview|预览/i);
  assert.ok(exported.film.problems.some(p => p.code === "clip_is_local_composition"));
});

const ffmpeg = args => execFileSync("ffmpeg", ["-v", "error", "-xerror", "-y", ...args],
  { timeout: 10_000, windowsHide: true });

// These are moving test patterns and a test tone. The AdCraft API and its timeline remain simulated.
async function pattern(work, kind) {
  const input = await prepare(work, kind);
  const seconds = work.output.duration_seconds ?? 1;
  const source = kind === "audio" ? "sine=duration=" + seconds : "testsrc2=s=160x90:r=24:d=" + seconds;
  const flags = kind === "video" ? ["-c:v", "libx264", "-preset", "ultrafast"] : kind === "image" ? ["-frames:v", "1"] : [];
  ffmpeg(["-f", "lavfi", "-i", source, ...flags, "-threads", "1", input.file]);
  input.file_sha256 = sha(await readFile(input.file));
  return input;
}

async function renderFixture(mock, film) {
  const args = [];
  for (const [i, id] of [...film.shots.map(s => s.clip_node_id), film.sound.music_node_id].entries()) {
    const file = join(mock.stateDir, "track" + i + (id === film.sound.music_node_id ? ".wav" : ".mp4"));
    await writeFile(file, mock.bytes.get(mock.node(id).version_id));
    args.push("-i", file);
  }
  const output = join(mock.stateDir, "finished.mp4");
  const tracks = film.shots.map((_, i) => "[" + i + ":v]").join("");
  ffmpeg([...args, "-filter_complex", tracks + "concat=n=6:v=1:a=0[out]", "-map", "[out]", "-map", "6:a",
    "-threads", "1", "-preset", "ultrafast", "-c:v", "libx264", "-c:a", "aac", output]);
  return readFile(output);
}

test("six shots from the published storyboard through the mock film and export, then redo only shot 3", async t => {
  const checked = { ...abilities, video: { state: "available", tool: "video_fixture" } };
  const { mock, call } = await begin(t, plan.items, { ...takeover, abilities: checked });
  const first = success("film", await call("film")).film;
  assert.deepEqual(first.missing_shot_numbers, [1, 2, 3, 4, 5, 6]);
  assert.equal(first.sound.music_ready, false);
  for (let phase = 0; phase < 3; phase++) {
    const { tasks } = success("tasks", await call("tasks", { status: "open" }));
    assert.equal(tasks.length, phase ? 6 : 2);
    for (const task of tasks) {
      const work = await claim(call, task);
      const saved = success("submit", await call("submit", await pattern(work, task.kind)));
      assert.ok(saved.receipt.task.result.version_id);
      if (task.node_id === "node_product_main") assert.equal(saved.receipt.released_node_ids.length, 6);
    }
  }
  const check = success("film", await call("film", { action: "assemble" })).film;
  assert.equal(check.state, "ready_to_export");
  assert.deepEqual(check.shots.map(shot => shot.timeline_seconds), [4, 4, 5, 6, 6, 5]);
  assert.equal(check.timeline_seconds, 30);
  assert.equal(check.sound.music_on_timeline, true);
  mock.exportBytes = await renderFixture(mock, check);
  const exported = success("export", await call("export", { wait_seconds: 1 }));
  assert.equal(exported.film_state, "final");
  const file = exported.nodes[0].saved_to;
  assert.ok(mock.exportBytes.equals(await readFile(file)));
  const { streams } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file],
    { timeout: 10_000, windowsHide: true }));
  assert.deepEqual(streams.map(s => s.codec_type), ["video", "audio"]);
  assert.ok(Math.abs(Number(streams[0].duration) - 30) <= 1 / 24);
  ffmpeg(["-i", file, "-f", "null", "-"]);
  assert.equal(success("film", await call("film")).film.state, "final");
  const before = mock.tasks.length;
  const redraw = success("redraw", await call("redraw", { ...byShot(3), instruction: "面条再细一点" }));
  assert.equal(redraw.next[0].tool, "adcraft_claim");
  assert.deepEqual(mock.tasks.slice(before).map(task => task.node_id), ["node_keyframe_3"]);
  const node_id = "node_keyframe_3";
  const previous = success("versions", await call("versions", { node_id })).versions[0];
  assert.equal(previous.version_no, 1);
  const replacement = await claim(call, mock.tasks.at(-1));
  assert.match(await readFile(join(replacement.folder, "brief.md"), "utf8"), /面条再细一点/);
  success("submit", await call("submit", await prepare(replacement)));
  const history = success("versions", await call("versions", { node_id })).versions;
  assert.deepEqual(history.map(v => v.version_no), [2, 1]);
  const version_id = previous.version_id;
  const shown = success("versions", await call("versions", { node_id, action: "show", version_id }));
  assert.equal(shown.images.length, 1);
  success("versions", await call("versions", {
    node_id, action: "restore", version_id, expected_current_version_id: history[0].version_id,
  }));
  assert.equal(mock.versions.get(node_id)[0].restored_from_version_id, version_id);
});
