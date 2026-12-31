import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { codexMock } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const takeover = { project_id, abilities, agent_model, use_codex: true, open: false };
const images = ["Blue", "Orange"].map(title => ({ title, purpose: "picture", prompt: title, item_key: title.toLowerCase() }));
const paid = "node_blue";
const local = "node_orange";
const runs = mock => mock.requests.filter(r => r.path === "/runs").map(r => r.body);
const title = "Title\n\u001b# New heading\u2028token=PRIVATE-MARKER " + "面".repeat(130) + "END";

test("before consent only the question and bounded node titles leave the brief", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan({ items: [{ ...images[0], title, prompt: "PRIVATE-STORYBOARD" }] });
  const call = await mock.connect();
  const result = await call("takeover", { ...takeover, use_codex: false });
  assert.ok(result.pending.question);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-STORYBOARD|excerpt|input_node_ids|END/);
  assert.ok(result.nodes.every(n => Object.keys(n).join() === "title"));
  assert.match(result.nodes.at(-1).title, /^Title # New heading/);
  assert.deepEqual(mock.requests.filter(r => r.method !== "GET"), []);
});

test("titles cannot inject a second heading, split a prompt or overflow a summary", async t => {
  const mock = await codexMock(t);
  mock.plan({ items: [{ ...images[0], title }] });
  const call = await mock.connect();
  await call("takeover", takeover);
  const run = success("run", await call("run", { all_drafts: true }));
  const [work] = success("claim", await call("claim", run.next[0].arguments)).claims;
  const brief = await readFile(join(work.folder, "brief.md"), "utf8");
  const [heading, gap] = brief.split("\n");
  assert.equal(gap, "");
  assert.ok([...heading].length <= 120);
  const report = success("report", await call("report", { task_id: work.task_id, stage: "preparing" }));
  for (const line of [heading, work.subagent_prompt, report.summary]) {
    assert.match(line, /Title # New heading/);
    assert.doesNotMatch(line, /[\p{Cc}\u2028\u2029]|PRIVATE-MARKER|END/u);
  }
});

test("one-node takeover shows the named node and its inputs without unrelated provider prompts", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan({ items: [images[0], { ...images[1], inputs: [{ node_id: "node_upload" }] }] });
  const call = await mock.connect();
  const request = { ...takeover, node_id: local };
  const question = await call("takeover", { ...request, use_codex: false });
  assert.deepEqual(question.nodes, [{ title: "Orange" }]);
  success("executor", await call("executor", { project_id, node_id: local, executor: "codex" }));
  const brief = success("takeover", await call("takeover", request));
  assert.deepEqual(brief.nodes.map(n => n.node_id), ["node_upload", local]);
  assert.equal(brief.materials[0].node_id, "node_upload");
  assert.doesNotMatch(JSON.stringify(brief), /Blue/);
  assert.equal(brief.next[0].tool, "adcraft_run");
  assert.deepEqual(brief.next[0].arguments.node_ids, [local]);
});

async function mixed(t) {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan({ items: images });
  mock.choices.set(paid, "provider");
  const call = await mock.connect();
  const brief = success("takeover", await call("takeover", takeover));
  return { mock, call, brief };
}

test("switching executors requests host approval and never prefills billing consent", async t => {
  const mock = await codexMock(t);
  const call = await mock.connect();
  const result = await call("executor", { project_id, executor: "provider" });
  assert.equal(result.state, "needs_confirmation");
  assert.ok(result.next.every(step => !step.arguments.confirm_cost));
  assert.match(result.next[0].why, /confirm_cost/);
  assert.equal(mock.executor, "codex");
  const { annotations } = findTool("adcraft_executor");
  assert.ok(annotations.destructiveHint && annotations.openWorldHint);
});

test("takeover names retained provider nodes and tells the supervisor how to move them", async t => {
  const { brief } = await mixed(t);
  assert.deepEqual(brief.provider_node_ids, [paid]);
  assert.match(brief.warnings.join(" "), /Blue/);
  assert.match(brief.warnings.join(" "), /adcraft_executor/);
  assert.match(brief.warnings.join(" "), /inherit/);
});

test("all_drafts excludes paid overrides before pricing, even with an unrelated approval", async t => {
  const { mock, call } = await mixed(t);
  const result = success("run", await call("run", { all_drafts: true, confirm_cost: true, wait_seconds: 0 }));
  assert.deepEqual(runs(mock).map(r => [r.scope, r.node_ids, r.require_executor]), [["selected_nodes", [local], "codex"]]);
  assert.deepEqual(mock.tasks.map(t => t.node_id), [local]);
  assert.ok(!mock.requests.some(r => /models|capabilities/.test(r.path)));
  assert.deepEqual(result.provider_node_ids, [paid]);
  assert.match(result.warnings.join(" "), /Blue/);
  const again = await call("run", { all_drafts: true, wait_seconds: 0 });
  assert.deepEqual(again.provider_node_ids, [paid]);
  assert.equal(runs(mock).length, 1);
});

test("an unavailable provider input does not stop independent Codex drafts", async t => {
  const { mock, call } = await mixed(t);
  mock.plan({ items: [{ item_key: "sky", purpose: "picture", title: "Sky", prompt: "Sky" }] });
  const canvas = mock.workflow;
  canvas.bindings.push({ target_node_id: local, input_role: "image_reference", source: { source_node_id: paid } });
  Object.defineProperty(mock, "workflow", { value: canvas });
  const result = await call("run", { all_drafts: true, wait_seconds: 0 });
  assert.deepEqual(runs(mock).map(r => r.node_ids), [["node_sky"]]);
  assert.equal(result.state, "ready");
  assert.equal(result.next[0].tool, "adcraft_claim");
  assert.ok(result.skipped.some(n => n.node_id === local && n.reason === "reference_unavailable"));
});

test("a provider image never restarts a picture that the user cancelled in Codex", async t => {
  const { mock, call } = await mixed(t);
  await call("run", { node_ids: [local], wait_seconds: 0 });
  await call("cancel", { task_id: mock.latest(local).task_id });
  const canvas = mock.workflow;
  // The mock's provider model takes text only. The rule covers every kind of input.
  canvas.bindings.push({ target_node_id: paid, input_role: "text_context", source: { source_node_id: local } });
  Object.defineProperty(mock, "workflow", { value: canvas });
  for (const [tool, args] of [["run", { node_ids: [paid], wait_seconds: 0 }],
    ["redraw", { node_id: paid, mode: "replace", instruction: "Brighter" }]]) {
    const asked = await call(tool, args);
    assert.equal(asked.state, "needs_input", tool);
    assert.match(asked.pending.question, /《Orange》已被取消/, tool);
    assert.match(asked.next[0].why, /用户同意后/, tool);
  }
  assert.equal(runs(mock).length, 1);
});

test("a cancelled input holds back what needs it, but nothing behind a finished result", async t => {
  const { mock, call } = await mixed(t);
  mock.plan({ items: ["Sky", "Sea"].map(title => ({ item_key: title.toLowerCase(), purpose: "picture", title, prompt: title })) });
  await call("run", { node_ids: [local], wait_seconds: 0 });
  await call("cancel", { task_id: mock.latest(local).task_id });
  const canvas = mock.workflow;
  const link = (from, to) => canvas.bindings.push({ target_node_id: to, input_role: "image_reference", source: { source_node_id: from } });
  Object.assign(canvas.nodes.find(node => node.node_id === "node_sky"), { status: "ready", output_asset_id: "asset_sky" });
  link(local, "node_sky");
  link("node_sky", "node_sea");
  Object.defineProperty(mock, "workflow", { value: canvas });
  const view = await call("canvas");
  assert.deepEqual(view.next.filter(step => step.tool === "adcraft_run").map(step => step.arguments.node_ids), [[paid, "node_sea"]]);
});

test("a provider image in a Codex project needs its own named and approved run", async t => {
  const { mock, call } = await mixed(t);
  const mixedRun = await call("run", { node_ids: [paid, local], confirm_cost: true, wait_seconds: 0 });
  assert.equal(runs(mock).length, 0);
  assert.deepEqual(mixedRun.provider_node_ids, [paid]);
  const quote = await call("run", { node_ids: [paid], wait_seconds: 0 });
  assert.equal(quote.state, "needs_confirmation");
  const again = await call("run", quote.next[0].arguments);
  assert.equal(again.state, "needs_confirmation");
  assert.equal(runs(mock).length, 0);
  await call("run", { ...again.next[0].arguments, confirm_cost: true });
  assert.deepEqual(runs(mock).map(r => [r.node_ids, r.require_executor]), [[[paid], "provider"]]);
});

test("Codex billing consent requires the matching quote even for a single provider image", async t => {
  const { mock, call } = await mixed(t);
  const args = { node_ids: [paid], wait_seconds: 0, confirm_cost: true };
  const quote = await call("run", args);
  assert.equal(quote.state, "needs_confirmation");
  assert.equal(quote.next[0].arguments.confirm_cost, undefined);
  const stale = await call("run", { ...args, cost_id: "000000000000" });
  assert.equal(stale.state, "needs_confirmation");
  assert.equal(runs(mock).length, 0);
  const started = await call("run", { ...quote.next[0].arguments, confirm_cost: true });
  assert.ok(["working", "ready"].includes(started.state));
  assert.equal(runs(mock).at(-1).confirm_provider_billing, true);
});

for (const [id, same] of [[paid, true], [paid, false], [local, false]]) {
  test((same ? "one MCP process uses" : "two MCP processes use") + " one admission for " + id + " after the first result", async t => {
    const { mock, call } = await mixed(t);
    const other = same ? call : await mock.connect();
    const args = { project_id, node_ids: [id], wait_seconds: 0 };
    if (id === paid) {
      const quote = await call("run", args);
      Object.assign(args, quote.next[0].arguments, { confirm_cost: true });
    }
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let count = 0;
    mock.beforeRun = () => {
      if (++count === 1) return pending;
      release();
    };
    const run = mock.run.bind(mock);
    mock.run = body => {
      const result = run(body);
      mock.node(id).status = "ready";
      return result;
    };
    const results = await Promise.all([call("run", args), other("run", args)]);
    assert.equal(runs(mock).length, 2);
    assert.equal(mock.execution, 1);
    for (const result of results) success("run", result);
  });
}

test("concurrent storyboard plans create the nodes once and return the same receipt", async t => {
  const mock = await codexMock(t);
  const call = await mock.connect();
  const args = { project_id, items: images };
  const [first, second] = await Promise.all([call("plan", args), call("plan", args)]);
  assert.equal(mock.requests.filter(r => r.path === "/codex/plan").length, 1);
  assert.deepEqual(success("plan", first).plan, success("plan", second).plan);
});

test("a failed provider run in Codex cannot spend the same approval on a retry", async t => {
  const { call, mock } = await mixed(t);
  const quote = await call("run", { node_ids: [paid], wait_seconds: 0 });
  const approved = { ...quote.next[0].arguments, confirm_cost: true };
  await call("run", approved);
  assert.equal(mock.execution, 1);
  mock.node(paid).status = "failed";
  mock.attempt = id => id === paid ? { execution_id: "exec_paid", status: "failed" } : null;
  const retry = await call("run", { ...approved, retry_failed: true });
  assert.equal(retry.state, "needs_confirmation");
  assert.notEqual(retry.next[0].arguments.cost_id, quote.next[0].arguments.cost_id);
  assert.equal(runs(mock).length, 1);
});

for (const tool of ["run", "redraw"]) {
  const args = { project_id, wait_seconds: 0, ...(tool === "run" ? { node_ids: [paid] }
    : { node_id: paid, mode: "replace", instruction: "Dusk", save: false, open: false }) };

  test(tool + " cannot reuse a provider quote after a switch to Codex", async t => {
    const mock = await codexMock(t, { executor: "provider" });
    mock.plan({ items: images });
    mock.choices.set(paid, "provider");
    const call = await mock.connect();
    const quote = await call(tool, { ...args, cost_id: "000000000000" });
    assert.equal(quote.state, "needs_confirmation");
    mock.executor = "codex";
    const changed = await call(tool, { ...quote.next[0].arguments, confirm_cost: true });
    assert.equal(changed.state, "needs_confirmation");
    assert.notEqual(changed.next[0].arguments.cost_id, quote.next[0].arguments.cost_id);
    assert.equal(mock.node(paid).excerpt, "Blue");
    assert.equal(runs(mock).length, 0);
  });

  test(tool + " asks for costs again after a billing race and never repeats the request", async t => {
    const mock = await codexMock(t, { executor: "provider" });
    mock.plan({ items: images });
    mock.choices.set(paid, "provider");
    const call = await mock.connect();
    mock.beforeRun = () => { mock.executor = "codex"; };
    const result = success(tool, await call(tool, args));
    assert.equal(result.code, "provider_billing_confirmation_required");
    assert.equal(result.state, "needs_confirmation");
    assert.equal(mock.execution, 0);
    assert.equal(runs(mock).length, 1);
    assert.equal(runs(mock)[0].confirm_provider_billing, undefined);
    assert.match(result.summary, /cost|费用/i);
    const [next] = result.next;
    assert.equal(next.tool, "adcraft_run");
    assert.deepEqual(next.arguments.node_ids, [paid]);
    assert.equal(next.arguments.confirm_cost, undefined);
    assert.ok(next.arguments.cost_id);
    if (tool === "redraw") assert.match(result.summary, /节点已改用新的提示词|already has the new prompt/);
    await call("run", { ...next.arguments, confirm_cost: true, wait_seconds: 0 });
    assert.equal(mock.execution, 1);
    assert.equal(runs(mock)[1].confirm_provider_billing, true);
  });
}

test("a concurrent switch during all_drafts offers only separate provider approvals", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  mock.plan({ items: images });
  for (const id of [paid, local]) mock.choices.set(id, "provider");
  const call = await mock.connect();
  mock.beforeRun = () => { mock.executor = "codex"; };
  const result = await call("run", { project_id, all_drafts: true, wait_seconds: 0 });
  assert.equal(result.state, "needs_confirmation");
  assert.equal(mock.execution, 0);
  assert.equal(runs(mock).length, 1);
  assert.deepEqual(result.next.map(step => step.arguments.node_ids), [[paid], [local]]);
  assert.ok(result.next.every(step => !step.arguments.all_drafts && !step.arguments.confirm_cost));
  assert.notEqual(result.next[0].arguments.cost_id, result.next[1].arguments.cost_id);
});

test("a provider redraw in a Codex project asks before changing even one image", async t => {
  const { mock, call } = await mixed(t);
  const quote = await call("redraw", { node_id: paid, mode: "replace", instruction: "Dusk", wait_seconds: 0, confirm_cost: true });
  assert.equal(quote.state, "needs_confirmation");
  assert.equal(mock.node(paid).excerpt, "Blue");
  assert.equal(runs(mock).length, 0);
  const started = await call("redraw", { ...quote.next[0].arguments, confirm_cost: true });
  assert.equal(runs(mock)[0].require_executor, "provider");
  assert.equal(runs(mock)[0].confirm_provider_billing, true);
  assert.equal(started.executor, "provider");
});

test("a concurrent executor change stops the run and returns current choices without a retry", async t => {
  const { mock, call } = await mixed(t);
  mock.beforeRun = () => {
    mock.choices.set(local, "provider");
    mock.node(local).executor = "provider";
  };
  const result = await call("run", { node_ids: [local], wait_seconds: 0 });
  assert.equal(mock.execution, 0);
  assert.equal(runs(mock).length, 1);
  assert.equal(result.code, "node_executor_changed");
  assert.match(result.summary, /Nothing (?:was )?started|未启动|没有启动/i);
  assert.equal(result.nodes.find(n => n.id === local).executor, "provider");
  assert.equal(result.next[0].tool, "adcraft_canvas");
});

test("draw, redraw and ordinary provider runs pin their effective executor on the wire", async t => {
  for (const executor of ["codex", "provider"]) {
    const mock = await codexMock(t, { executor });
    mock.plan({ items: images });
    const call = await mock.connect();
    const args = { project_id, wait_seconds: 0 };
    await call("draw", { ...args, prompt: "Steam", save: false, open: false });
    await call("redraw", { ...args, node_id: paid, instruction: "Sun", mode: "replace", save: false, open: false });
    await call("run", { ...args, node_ids: [local] });
    assert.deepEqual(runs(mock).map(r => r.require_executor), Array(3).fill(executor));
    assert.ok(runs(mock).every(r => !("confirm_provider_billing" in r)));
  }
});
