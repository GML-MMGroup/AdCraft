// A shot that fails must not stop the others, and the conversation has to learn how to go on.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { sha } from "../codex-canvas.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const agent = example("claim.request").agent;
const report = { project_id, abilities, agent_model };
const missing = reason => ({ state: "unavailable", reason });
const generator = { state: "available", tool: "test_video", runs_in: "main" };

const keyframe = number => ({ item_key: "key-" + number, purpose: "keyframe", title: "Frame " + number,
  prompt: "Frame " + number, shot: { number, seconds: 5 } });
const clip = number => ({ item_key: "clip-" + number, purpose: "clip", title: "Motion " + number,
  prompt: "Motion " + number, shot: { number, seconds: 5 }, inputs: [{ item_key: "key-" + number }] });

async function setup(t, items, { language = "zh", reported = abilities } = {}) {
  const mock = await codexMock(t);
  mock.brief.language = language;
  const call = await mock.connect();
  const ok = async (tool, args) => success(tool, await call(tool, args));
  await ok("takeover", { ...report, abilities: reported });
  await ok("plan", { items });
  const task = id => mock.latest("node_" + id);
  const finish = async id => {
    const { task_id } = task(id);
    const [work] = (await ok("claim", { task_ids: [task_id], ...agent })).claims;
    const file = join(work.out, "result.png");
    await writeFile(file, media.image);
    return ok("submit", { task_id, file, file_sha256: sha(media.image), agent, method: "native_tool", tool: "test", review_note: "Checked." });
  };
  const fail = (id, retryable = true, stage = "failed") => ok("report", { task_id: task(id).task_id, stage,
    problem: "tool_error", message: language === "zh" ? "图片工具超时" : "The picture tool timed out.", retryable });
  return { mock, call, ok, task, finish, fail };
}

const steps = result => (result.next ?? []).map(({ tool, arguments: { project_id, ...args } }) => [tool, args]);
const shown = (result, id) => result.nodes.find(node => node.id === "node_" + id);

for (const language of ["zh", "en"]) {
  test("after a failed keyframe the conversation retries it and then runs the skipped clip, in " + language, async t => {
    const { mock, ok, finish, fail } = await setup(t, [keyframe(1), keyframe(2), clip(2)], { language });
    await ok("run", { all_drafts: true });
    await finish("key_1");
    await fail("key_2");
    assert.equal(mock.workflow.nodes.find(node => node.node_id === "node_clip_2").latest_attempt.status, "skipped_dependency");

    let canvas = await ok("canvas");
    assert.equal(shown(canvas, "clip_2").status, "blocked");
    assert.match(shown(canvas, "clip_2").error, language === "zh" ? /《Frame 2》/ : /“Frame 2”/);
    assert.doesNotMatch(shown(canvas, "clip_2").error, /node_/);
    const retry = ["adcraft_run", { node_ids: ["node_key_2"], retry_failed: true }];
    assert.deepEqual(steps(await ok("tasks")), [retry]);

    // Running the clip or everything first leads to the same retry, without an answer full of internal IDs.
    for (const args of [{ node_ids: ["node_clip_2"] }, { all_drafts: true }]) {
      const refused = await ok("run", args);
      assert.equal(refused.state, "needs_input");
      assert.deepEqual(steps(refused)[0], retry);
      assert.match(refused.summary, /Frame 2/);
      assert.doesNotMatch(refused.summary, /node_/);
      if (language === "zh") assert.match(refused.summary, /\p{Script=Han}/u);
      else assert.doesNotMatch(refused.summary, /\p{Script=Han}/u);
    }

    await ok("run", retry[1]);
    await finish("key_2");
    const again = ["adcraft_run", { node_ids: ["node_clip_2"] }];
    assert.deepEqual(steps(await ok("tasks")), [again]);
    canvas = await ok("canvas");
    assert.equal(shown(canvas, "clip_2").status, "draft");
    assert.equal(shown(canvas, "clip_2").error, undefined);
    assert.equal(steps(canvas)[0][0], "adcraft_run");
    await ok("run", again[1]);
    assert.equal(mock.latest("node_clip_2").status, "waiting");
  });
}

test("a shot that cannot start leaves the other drafts free to run", async t => {
  const { mock, ok, fail } = await setup(t, [keyframe(1), clip(1)]);
  await ok("run", { all_drafts: true });
  await fail("key_1");
  await ok("plan", { items: [keyframe(1), clip(1), keyframe(2), clip(2)] });
  const result = await ok("run", { all_drafts: true });
  assert.equal(mock.latest("node_key_2").status, "waiting");
  assert.ok(mock.queued.some(item => item.node_id === "node_clip_2"));
  assert.deepEqual(result.skipped.filter(item => item.reason === "reference_unavailable").map(item => item.node_id), ["node_clip_1"]);
  assert.match(result.warnings.join(" "), /第 1 镜|Motion 1/);
  assert.doesNotMatch(result.warnings.join(" "), /node_/);
});

test("work the user cancelled is not offered again", async t => {
  const { ok, task } = await setup(t, [keyframe(1), clip(1)]);
  await ok("run", { all_drafts: true });
  await ok("cancel", { task_id: task("key_1").task_id });
  const runs = async tool => steps(await ok(tool)).filter(([name]) => name === "adcraft_run");
  assert.deepEqual(await runs("tasks"), []);
  assert.deepEqual(await runs("canvas"), []);
  const open = await ok("tasks", { status: "open" });
  assert.deepEqual([open.tasks, open.nodes, steps(open)], [[], [], []]);
  assert.match(open.summary, /已取消/);
  assert.equal(shown(await ok("canvas"), "clip_1").status, "blocked");
  await ok("plan", { items: [keyframe(1), clip(1), keyframe(2)] });
  for (const tool of ["tasks", "canvas"]) {
    assert.deepEqual(await runs(tool), [["adcraft_run", { node_ids: ["node_key_2"] }]], tool);
  }
});

// The input of this shot keeps an earlier result, so only the run of the shot itself says that it was cancelled.
test("a shot the user cancelled before its turn is not offered again either", async t => {
  const { mock, ok, finish, task } = await setup(t, [keyframe(1), clip(1)]);
  await ok("run", { node_ids: ["node_key_1"] });
  await finish("key_1");
  await ok("run", { node_ids: ["node_key_1", "node_clip_1"] });
  for (const { task_id } of [task("key_1"), task("clip_1")]) await ok("cancel", { task_id });
  // On a real server the clip waits for the new keyframe and never gets a task.
  mock.tasks = mock.tasks.filter(item => item.node_id !== "node_clip_1");
  mock.early.set("node_clip_1", { execution_id: "exec_2", status: "cancelled", error: null });
  for (const [tool, args] of [["tasks"], ["canvas"], ["takeover", report]]) {
    const result = await ok(tool, args);
    assert.deepEqual(steps(result).filter(([name]) => name === "adcraft_run"), [], tool);
  }
  const asked = await ok("takeover", { ...report, node_id: "node_clip_1" });
  assert.match(asked.pending.question, /《Motion 1》.*已被取消.*要重新开始吗/);
  assert.deepEqual(steps(asked), [["adcraft_run", { node_ids: ["node_clip_1"] }]]);
  assert.match(asked.next[0].why, /用户同意后/);
});

for (const language of ["zh", "en"]) {
  for (const early of [false, true]) {
    test(`a cancelled redo ${early ? "without" : "with"} a task starts again once the user agrees, in ${language}`, async t => {
      const { mock, ok, finish, task } = await setup(t, [keyframe(1), clip(1)], { language });
      await ok("run", { node_ids: ["node_key_1"] });
      await finish("key_1");
      mock.run({ node_ids: ["node_key_1"] });
      if (early) {
        mock.tasks.pop();
        mock.node("node_key_1").status = "ready";
        mock.early.set("node_key_1", { execution_id: "exec_2", status: "cancelled", error: null });
      } else await ok("cancel", { task_id: task("key_1").task_id });

      const asked = await ok("takeover", { ...report, node_id: "node_key_1" });
      assert.equal(asked.state, "needs_input");
      assert.equal(asked.pending.question, language === "zh" ? "第 1 镜重做已取消，仍显示第 1 版。要重新开始吗？"
        : "The redo for Shot 1 was cancelled. Version 1 is still visible. Should I start it again?");
      assert.ok(asked.summary.endsWith(asked.pending.question), asked.summary);
      const again = ["adcraft_run", { node_ids: ["node_key_1"], retry_failed: true }];
      assert.deepEqual(steps(asked), [again]);
      assert.match(asked.next[0].why, language === "zh" ? /用户同意后/ : /only after the user agrees/i);

      // Without the flag a finished picture stays as it is, also next to a shot that needs it.
      const attempts = () => mock.tasks.filter(item => item.node_id === "node_key_1").length;
      const before = attempts();
      await ok("run", { node_ids: ["node_key_1", "node_clip_1"] });
      assert.equal(attempts(), before);
      assert.equal(task("clip_1").status, "waiting");
      await ok("run", again[1]);
      assert.equal(attempts(), before + 1);
      assert.equal(task("key_1").status, "waiting");
    });
  }

  test("only the user starts cancelled work again, also through a shot that needs it, in " + language, async t => {
    const { mock, ok, task } = await setup(t, [keyframe(1), clip(1), keyframe(2)], { language });
    await ok("run", { node_ids: ["node_key_1"] });
    await ok("cancel", { task_id: task("key_1").task_id });
    const [question, consent] = language === "zh" ? [/《Frame 1》.*已被取消.*要重新开始吗/, /用户同意后/]
      : [/“Frame 1”.*cancelled.*start.*again\?/i, /only after the user agrees/i];

    // The clip never ran, so nothing on it says why it cannot start.
    for (const args of [{}, { node_ids: ["node_clip_1"] }]) {
      const runs = steps(await ok("canvas", args)).filter(([name]) => name === "adcraft_run");
      assert.deepEqual(runs, args.node_ids ? [] : [["adcraft_run", { node_ids: ["node_key_2"] }]]);
    }
    for (const [tool, args] of [["run", { node_ids: ["node_clip_1"] }], ["takeover", { ...report, node_id: "node_key_1" }]]) {
      const asked = await ok(tool, args);
      assert.equal(asked.state, "needs_input", tool);
      assert.match(asked.pending.question, question, tool);
      assert.match(asked.summary, question, tool);
      assert.deepEqual(steps(asked)[0], ["adcraft_run", { node_ids: ["node_key_1"] }], tool);
      assert.match(asked.next[0].why, consent, tool);
    }

    const rest = await ok("run", { all_drafts: true });
    assert.equal(task("key_1").status, "cancelled");
    assert.equal(task("key_2").status, "waiting");
    assert.match(rest.warnings.join(" "), question);
    await ok("run", { node_ids: ["node_key_1"] });
    assert.equal(task("key_1").status, "waiting");
    assert.ok(mock.tasks.filter(item => item.node_id === "node_key_1").length === 2);
  });
}

test("a repeated run that lost its input replaces the older cancellation", async t => {
  const { ok, task, finish, fail } = await setup(t, [{ ...clip(1), inputs: [] }]);
  await ok("run", { all_drafts: true });
  await ok("cancel", { task_id: task("clip_1").task_id });
  // The user wants it after all, now with a keyframe. The keyframe fails first.
  await ok("plan", { items: [keyframe(1), clip(1)] });
  await ok("run", { node_ids: ["node_key_1", "node_clip_1"] });
  await fail("key_1");
  const retry = { node_ids: ["node_key_1"], retry_failed: true };
  assert.deepEqual(steps(await ok("tasks")), [["adcraft_run", retry]]);
  await ok("run", retry);
  await finish("key_1");
  assert.deepEqual(steps(await ok("tasks")), [["adcraft_run", { node_ids: ["node_clip_1"] }]]);
});

test("a failure that cannot be retried is left to the user", async t => {
  const { ok, fail } = await setup(t, [keyframe(1), clip(1)]);
  await ok("run", { all_drafts: true });
  await fail("key_1", false);
  assert.deepEqual(steps(await ok("tasks")), []);
});

test("a clip blocked for its missing tool is offered again once a conversation has that tool", async t => {
  const { ok, call, task } = await setup(t, [{ ...clip(1), inputs: [] }], { reported: { ...abilities, video: missing("没有视频工具") } });
  await ok("run", { all_drafts: true });
  assert.equal((await call("claim", { task_ids: [task("clip_1").task_id], ...agent, role: "video" })).error.code, "codex_ability_missing");
  assert.deepEqual(steps(await ok("tasks")), []);
  const resumed = await ok("takeover", { ...report, abilities: { ...abilities, video: generator } });
  assert.deepEqual(steps(resumed), [["adcraft_run", { node_ids: ["node_clip_1"], retry_failed: true }]]);
});

test("known blockers are listed in shot order, once for each reason", async t => {
  for (const [language, expected] of [
    ["zh", "第 1、2、3 镜只能登记为受阻，原因是没有视频工具。《Song》只能登记为受阻，原因是没有声音工具。"],
    ["en", "Shots 1, 2, 3 can only be recorded as blocked. 没有视频工具. “Song” can only be recorded as blocked. 没有声音工具."],
  ]) {
    const items = [3, 1, 2].map(number => ({ ...clip(number), inputs: [] }));
    items.push({ item_key: "song", purpose: "music", title: "Song", prompt: "Song", seconds: 15 });
    const { mock, ok } = await setup(t, items, { language,
      reported: { ...abilities, video: missing("没有视频工具"), audio: missing("没有声音工具") } });
    const run = await ok("run", { all_drafts: true });
    assert.equal(run.summary, expected);
    assert.deepEqual(run.tasks.filter(task => task.shot_number).map(task => task.shot_number), [1, 2, 3]);
    assert.equal(mock.tasks.length, 4);
  }
});

test("an unfinished film names the shots it still needs instead of only refusing", async t => {
  for (const [language, expected] of [["zh", /时间线未更新.*缺少第 1、2 镜/], ["en", /timeline was not changed.*Shots 1, 2 are missing/]]) {
    const { ok, call } = await setup(t, [keyframe(1), keyframe(2), clip(1), clip(2)], { language });
    await ok("run", { all_drafts: true });
    const { error } = await call("film", { action: "assemble" });
    assert.equal(error.code, "film_shots_missing");
    assert.match(error.message, expected);
    assert.deepEqual(error.details.missing_shot_numbers, [1, 2]);
    assert.match(error.hint, /allow_incomplete/);
  }
});
