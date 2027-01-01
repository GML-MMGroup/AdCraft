import assert from "node:assert/strict";
import test from "node:test";

import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const report = { project_id, abilities: { ...abilities, video: { state: "available", tool: "test" } }, agent_model };
const clip = { ...example("plan.request").items.find(item => item.item_key === "clip-3"), inputs: [] };
const node_id = "node_clip_3";
const selected = { node_ids: [node_id] };

async function setup(t, language = "zh") {
  const mock = await codexMock(t);
  mock.brief.language = language;
  mock.plan({ items: [clip] });
  const call = await mock.connect();
  success("takeover", await call("takeover", report));
  function attempt(status, message) {
    mock.run(selected);
    const task = mock.latest(node_id);
    task.created_at = new Date(task.attempt_no * 1000).toISOString();
    if (status === "succeeded") {
      mock.publish(task, { execution: { agent: { role: "main", label: "Supervisor" }, method: "user_file" } }, media.video);
    } else if (status !== "waiting") {
      Object.assign(task, { status, finished_at: task.created_at });
      if (message) task.error = { code: "codex_tool_error", message };
      const node = mock.node(node_id);
      node.status = node.has_result ? "ready" : status === "cancelled" ? "draft" : "failed";
    }
    return task;
  }
  return { mock, call, attempt };
}

const views = {
  tasks: {}, takeover: report, canvas: selected, wait: { ...selected, wait_seconds: 0 },
};

test("successful attempts retire historical failures without removing them from the task history", async t => {
  const { call, attempt } = await setup(t);
  for (const status of ["blocked", "succeeded", "cancelled", "failed", "succeeded"]) attempt(status);
  const list = success("tasks", await call("tasks"));
  assert.equal(list.summary, "1 项任务已完成。");
  assert.deepEqual(list.nodes.map(n => n.status), ["succeeded"]);
  assert.deepEqual(list.tasks.map(t => t.status), ["succeeded", "failed", "cancelled", "succeeded", "blocked"]);
  const resumed = success("takeover", await call("takeover", report));
  assert.match(resumed.summary, /1 项任务已完成/);
  assert.deepEqual(resumed.tasks, []);
});

test("a newly queued retry replaces the last task in current counts", async t => {
  const { mock, call, attempt } = await setup(t);
  const { kind, shot_number, title } = attempt("failed");
  mock.queued.push({ node_id, kind, title, shot_number, waiting_for_node_ids: ["node_missing"] });
  const list = success("tasks", await call("tasks"));
  assert.equal(list.summary, "1 项任务正在等待输入。");
  assert.deepEqual(list.nodes.map(n => n.status), ["queued"]);
  assert.equal(list.tasks[0].status, "failed");
});

test("a full history page cannot hide current work on an older node", async t => {
  const { mock, call, attempt } = await setup(t);
  mock.plan({ items: [{ ...clip, item_key: "clip-4", shot: { number: 4, seconds: 5 } }] });
  mock.run({ node_ids: ["node_clip_4"] });
  const waiting = mock.tasks[0];
  waiting.created_at = new Date(0).toISOString();
  for (let n = 0; n < 100; n++) attempt("failed");
  for (const view of ["tasks", "takeover"]) {
    const result = success(view, await call(view, views[view]));
    assert.match(result.summary, /1 项任务可领取。1 项任务失败。/);
    assert.deepEqual(result.next[0].arguments.task_ids, [waiting.task_id]);
    assert.ok(result.tasks.some(task => task.task_id === waiting.task_id));
  }
});

test("a retry opened during the history read replaces the prior outcome", async t => {
  const { mock, call, attempt } = await setup(t);
  attempt("failed");
  const tasks = mock.tasks;
  Object.defineProperty(mock, "tasks", { configurable: true, get() {
    if (mock.requests.at(-1)?.path === "/codex/tasks") {
      Object.defineProperty(mock, "tasks", { value: tasks });
      attempt("waiting");
    }
    return tasks;
  } });
  const list = success("tasks", await call("tasks"));
  assert.equal(list.summary, "1 项任务可领取。");
  assert.deepEqual(list.next[0].arguments.task_ids, [tasks[1].task_id]);
});

for (const [view, args] of Object.entries(views)) {
  test(view + " distinguishes each stopped redo from the visible clip, including restored versions", async t => {
    const { mock, call, attempt } = await setup(t);
    attempt("succeeded");
    for (const [status, label] of [["cancelled", "已取消"], ["blocked", "受阻"], ["failed", "失败"]]) {
      attempt(status, status === "cancelled" ? undefined : "工具不可用");
      const result = await call(view, args);
      assert.ok(result.summary.includes(`第 3 镜重做${label}，仍使用第 1 版。`), result.summary);
      if (view !== "takeover") assert.equal(result.nodes[0].status, status);
    }
    const v1 = mock.versions.get(node_id)[0];
    mock.store(node_id, { ...v1, restored_from_version_id: v1.version_id }, media.video);
    attempt("cancelled");
    assert.match((await call(view, args)).summary, /重做已取消，仍使用第 2 版/);
  });
}

for (const [view, args] of Object.entries(views)) {
  test(view + " does not call a redo ready that was cancelled before it had a task", async t => {
    const { mock, call, attempt } = await setup(t);
    attempt("succeeded");
    mock.early.set(node_id, { execution_id: "exec_9", status: "cancelled", error: null });
    const result = success(view, await call(view, args));
    assert.match(result.summary, /(^|。)第 3 镜重做已取消，仍使用第 1 版。/);
    if (view !== "takeover") assert.equal(result.nodes[0].status, "cancelled");
    assert.ok(!result.next?.some(step => ["adcraft_save", "adcraft_run"].includes(step.tool)));
  });

  test(view + " says which text has to be shorter before a task can start", async t => {
    for (const language of ["zh", "en"]) {
      const { mock, call, attempt } = await setup(t, language);
      mock.plan({ items: [{ item_key: "script", purpose: "script", title: "Script", text: "Steam." }] });
      const task = attempt("waiting");
      // The server shows the open task like this until the text is shorter.
      Object.assign(task, { status: "blocked", brief: null, error: {
        code: "codex_text_too_long", message: 'Text in "Script" exceeds the Codex limit of 60000 characters.',
        retryable: true, details: { node_id: "node_script", limit: 60000 },
      } });
      mock.plan({ items: [{ ...clip, item_key: "clip-4", shot: { number: 4, seconds: 5 } }] });
      for (const other of [false, true]) {
        if (other) mock.run({ node_ids: ["node_clip_4"] });
        for (const more of view === "tasks" ? [{}, { status: "open" }] : [{}]) {
          const result = success(view, await call(view, { ...args, ...more, ...(args.node_ids && other && { node_ids: [node_id, "node_clip_4"] }) }));
          const reason = language === "zh" ? /《Script》的文字超过 60000 个字符，缩短后才能继续。/ : /Text in “?"?Script"? exceeds the Codex limit of 60000 characters\./;
          if (view !== "canvas" || other) assert.match(result.summary, reason, view + other);
          const listed = result.tasks?.find(item => item.task_id === task.task_id);
          if (listed) assert.match(listed.error.message, /60000/);
          else assert.match(result.nodes.find(item => item.id === node_id).error, reason);
          assert.ok(!JSON.stringify(result.next ?? []).includes(task.task_id));
        }
      }
    }
  });
}

test("a tasks filter also applies to work that was cancelled before it had a task", async t => {
  const { mock, call, attempt } = await setup(t);
  attempt("succeeded");
  mock.early.set(node_id, { execution_id: "exec_9", status: "cancelled", error: null });
  for (const args of [{ shot_number: 3 }, { node_id }]) assert.match((await call("tasks", args)).summary, /第 3 镜重做已取消/);
  for (const args of [{ shot_number: 4 }, { node_id: "node_upload" }]) {
    assert.equal((await call("tasks", args)).summary, "当前没有待处理的任务。");
  }
});

for (const view of ["canvas", "wait"]) {
  test(view + " describes blocked, failed, cancelled and finished work in Chinese", async t => {
    const { call, attempt } = await setup(t);
    for (const [status, expected, reason] of [
      ["blocked", /受阻/, "缺少视频工具"], ["failed", /失败/, "测试读取失败"],
      ["cancelled", /取消/], ["succeeded", /就绪|完成/],
    ]) {
      attempt(status, reason);
      const result = await call(view, views[view]);
      assert.match(result.summary, expected);
      assert.doesNotMatch(result.summary, /[a-z]+/i);
      if (reason && view === "wait") assert.ok(result.summary.includes(reason));
    }
  });
}

test("an English project never calls a cancelled redo ready, even while another shot can be claimed", async t => {
  const { mock, call, attempt } = await setup(t, "en");
  attempt("succeeded");
  attempt("cancelled");
  for (const active of [false, true]) {
    if (active) {
      mock.plan({ items: [{ ...clip, item_key: "clip-4", shot: { number: 4, seconds: 5 } }] });
      mock.run({ node_ids: ["node_clip_4"] });
    }
    for (const view of Object.keys(views)) {
      const result = await call(view, view === "takeover" ? report : view === "wait" ? { wait_seconds: 0 } : {});
      assert.match(result.summary, /Shot 3.*cancelled.*version 1/i);
      assert.doesNotMatch(result.summary, /video is ready|第 3 镜/);
      if (active) assert.equal(result.next[0].tool, "adcraft_claim");
    }
  }
});

test("wait keeps a stopped node in the response without offering the earlier clip as a fresh download", async t => {
  const { mock, call, attempt } = await setup(t);
  attempt("succeeded");
  attempt("cancelled");
  const result = await call("wait", views.wait);
  assert.ok(!result.next?.some(step => step.tool === "adcraft_save"));
  mock.plan({ items: [{ ...clip, item_key: "clip-4", shot: { number: 4, seconds: 5 } }] });
  mock.run({ node_ids: ["node_clip_4"] });
  const mixed = await call("wait", { wait_seconds: 0 });
  assert.equal(mixed.nodes.find(node => node.id === node_id)?.status, "cancelled");
});
