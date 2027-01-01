import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { sha } from "../codex-canvas.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const report = { project_id, abilities, agent_model };
const agent = example("claim.request").agent;
const { items } = example("plan.request");
const product = items[1];
const clip = { ...items.find(item => item.item_key === "clip-3"), inputs: [] };

test("Chinese guidance covers consent, planning, review, progress, submission and saving", async t => {
  const mock = await codexMock(t, { executor: "provider" });
  const call = await mock.connect();
  const steps = [];
  async function check(tool, args, expected) {
    const result = success(tool, await call(tool, args));
    const why = result.next.find(step => step.tool === expected)?.why;
    assert.ok(why, tool + " missing " + expected);
    steps.push(why);
    return result;
  }
  await check("takeover", report, "adcraft_takeover");
  await check("takeover", { ...report, use_codex: true }, "adcraft_plan");
  await check("plan", { items: [product] }, "adcraft_canvas");
  await check("takeover", report, "adcraft_run");
  await check("takeover", { ...report, node_id: "node_product_main" }, "adcraft_run");
  await check("chat", { message: "继续" }, "adcraft_tasks");
  const { tasks, next } = await check("run", { all_drafts: true }, "adcraft_claim");
  assert.equal(next[0].arguments.label, "图片子代理");
  const { task_id, node_id } = tasks[0];
  const { claims } = await check("claim", { task_ids: [task_id], ...agent }, "adcraft_tasks");
  await check("report", { task_id, stage: "checking", note: "核对主图" }, "adcraft_tasks");
  const file = join(claims[0].out, "主图.png");
  await writeFile(file, media.image);
  await check("submit", { task_id, agent, file, file_sha256: sha(media.image), method: "native_tool",
    tool: "test", review_note: "核对主图" }, "adcraft_tasks");
  await check("takeover", report, "adcraft_film");
  await check("wait", { node_ids: [node_id], wait_seconds: 0 }, "adcraft_save");
  const saved = success("save", await call("save", { node_ids: [node_id] }));
  assert.match(saved.summary, /保存.*1.*文件/);
  assert.ok(saved.summary.includes(mock.brief.project_name));
  assert.deepEqual(steps.filter(why => !/\p{Script=Han}/u.test(why)), []);
});

test("known missing video is only a blocker in every view until the tools change", async t => {
  const mock = await codexMock(t);
  const call = await mock.connect();
  mock.plan({ items: [clip] });
  success("takeover", await call("takeover", report));
  for (const [tool, args] of [["run", { all_drafts: true }], ["tasks"], ["takeover", report],
    ["canvas"], ["wait", { wait_seconds: 0 }]]) {
    const result = success(tool, await call(tool, args));
    assert.doesNotMatch(result.summary, /可领取/);
    assert.match(result.summary, /第 3 镜.*只能.*受阻.*没有视频生成工具/);
    assert.match(result.next[0].why, /受阻/);
    assert.equal(mock.tasks[0].status, "waiting");
  }
  const available = { ...abilities, video: { state: "available", tool: "test" } };
  const resumed = success("takeover", await call("takeover", { ...report, abilities: available }));
  assert.match(resumed.summary, /1 项任务可领取/);
  assert.equal(resumed.next[0].arguments.role, "video");
});

test("ready work comes before a known blocker and the proposed action records only the blocker", async t => {
  const mock = await codexMock(t);
  mock.brief.language = "en";
  mock.plan({ items: [clip, product] });
  mock.run({ scope: "all_drafts" });
  const call = await mock.connect();
  const video = { ...abilities.video, reason: "No video tool." };
  const mixed = success("takeover", await call("takeover", { ...report, abilities: { ...abilities, video } }));
  assert.match(mixed.summary, /One task is ready to claim/);
  assert.match(mixed.summary, /Shot 3.*blocked.*No video tool/);
  assert.equal(mixed.next[0].arguments.role, "image");
  const next = success("tasks", await call("tasks", { shot_number: 3 })).next[0];
  assert.match(next.why, /blocked/);
  await call(next.tool.slice(8), next.arguments);
  assert.deepEqual(mock.tasks.map(task => task.status), ["blocked", "waiting"]);
});

for (const [key, reason] of [["file_return", "无法交回文件"], ["reference_input", "无法读取参考图"]]) {
  test("the actual inputs and " + key + " decide whether a task can be claimed", async t => {
    const mock = await codexMock(t);
    mock.plan({ items: [product, { ...items[2], inputs: [] }] });
    mock.run({ scope: "all_drafts" });
    const call = await mock.connect();
    const checked = { ...abilities, [key]: { state: "unavailable", reason } };
    success("takeover", await call("takeover", { ...report, abilities: checked }));
    const result = success("tasks", await call("tasks"));
    assert.ok(result.summary.includes(reason), result.summary);
    if (key === "file_return") assert.doesNotMatch(result.summary, /可领取/);
    else {
      assert.match(result.summary, /1 项任务可领取/);
      assert.deepEqual(result.next[0].arguments.task_ids, [mock.tasks[1].task_id]);
    }
  });
}

test("both guides and the agent reference distinguish cuts and retain the chosen model", async () => {
  for (const path of ["../../adcraft/skills/adcraft/references/codex.md",
    "../../../docs/adcraft-skill.md", "../../../docs/adcraft-skill_zh.md"]) {
    const text = await readFile(new URL(path, import.meta.url), "utf8");
    const zh = path.endsWith("_zh.md");
    for (const term of ["automatic: true", zh ? "恢复自动时间线" : "Use the automatic timeline",
      zh ? "未核对" : "not checked"]) assert.ok(text.includes(term), path + " lacks " + term);
    assert.match(text, zh ? /刷新.{0,32}模型/ : /refresh.{0,90}model/is, path);
  }
});
