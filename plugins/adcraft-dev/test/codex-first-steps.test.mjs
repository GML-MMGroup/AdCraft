// A real conversation skipped the guide. Every answer has to lead it to a complete, honest film anyway.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { codexMock } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const agent = example("claim.request").agent;
const model = "GPT 6.3 Astra";
const languages = ["zh", "en"];
const picture = { item_key: "bowl", purpose: "product_main", title: "Bowl", prompt: "One bowl." };
const shot = (number, seconds) => [
  { item_key: "key-" + number, purpose: "keyframe", title: "Frame " + number, prompt: "Frame", shot: { number, seconds } },
  { item_key: "clip-" + number, purpose: "clip", title: "Motion " + number, prompt: "Motion", shot: { number, seconds },
    inputs: [{ item_key: "key-" + number }] },
];

async function connect(t, language = "zh") {
  const mock = await codexMock(t);
  mock.brief.language = language;
  mock.brief.target_seconds = 30;
  const call = await mock.connect();
  const takeover = report => call("takeover", { project_id, open: false, abilities, agent_model, ...report });
  return { mock, call, takeover };
}

test("the requested model is used when this session lists it, without a question about another one", async t => {
  const { mock, call, takeover } = await connect(t);
  const report = { requested: model, available: ["gpt-6.2-sol", model] };
  assert.equal(success("takeover", await takeover({ agent_model: report })).agent_model.used, model);
  success("plan", await call("plan", { items: [picture] }));
  const run = success("run", await call("run", { all_drafts: true, wait_seconds: 0 }));
  assert.equal(run.pending, null);
  assert.equal(run.next[0].tool, "adcraft_claim");
  assert.equal(run.next[0].arguments.model, model);
  const { task_id } = mock.latest("node_bowl");
  assert.equal(success("claim", await call("claim", { task_ids: [task_id], ...agent, model })).claims.length, 1);
});

test("a contradictory or missing model names the exact field to correct", async t => {
  const { mock, takeover } = await connect(t);
  for (const [report, expected] of [
    [{ requested: model, available: [model], reason: "The user chose it." }, /GPT 6\.3 Astra is listed as available.*used/],
    [{ requested: model, available: ["gpt-6.2-sol"] }, /GPT 6\.3 Astra is not listed in available.*reason/],
    [{ requested: model, available: [model, "gpt-6.2-sol"], used: "gpt-6.2-sol" }, /used differs from the requested model/],
  ]) {
    const { error } = await takeover({ agent_model: report });
    assert.equal(error.code, "invalid_arguments");
    assert.match(error.message, expected);
  }
  assert.equal(mock.sessions.size, 0);
});

test("a generator is reported by the name in the tool list", async t => {
  const { mock, takeover } = await connect(t);
  for (const kind of ["image", "video", "audio"]) {
    for (const tool of ["image generation", undefined]) {
      const { error } = await takeover({ abilities: { ...abilities, [kind]: { state: "available", tool } } });
      assert.equal(error.code, "invalid_arguments", kind);
      assert.match(error.message, new RegExp(`exact.*${kind}`));
    }
  }
  assert.equal(mock.sessions.size, 0);
});

for (const language of languages) {
  test("taking over names the guide, what a whole film needs and the abilities to look up, in " + language, async t => {
    const { mock, takeover } = await connect(t, language);
    mock.brief.plan = { exists: false, item_count: 0, shot_count: 0, planned_seconds: 0 };
    let result = success("takeover", await takeover());
    assert.match(result.guide, /^(?!.*\\).*\/references\/codex\.md$/);
    assert.match(await readFile(result.guide, "utf8"), /# Direct an AdCraft project in Codex/);
    assert.equal(result.next[0].tool, "adcraft_plan");
    assert.match(result.next[0].why, /guide/);
    assert.match(result.next[0].why, language === "zh" ? /30 秒.*不会开始生成/ : /30 seconds.*generates nothing/);
    assert.equal(/\p{Script=Han}/u.test(result.next[0].why), language === "zh");

    const unknown = { state: "unknown", reason: "Not checked" };
    result = success("takeover", await takeover({ abilities: { ...abilities, video: unknown } }));
    assert.deepEqual(result.next.map(step => step.tool), ["adcraft_takeover", "adcraft_plan"]);
    assert.match(result.next[0].why, /video/);
  });

  test("a plan shorter than the film and a script saved as finished text are both pointed out, in " + language, async t => {
    const { call, takeover } = await connect(t, language);
    success("takeover", await takeover());
    // A picture alone is not a film that lacks shots.
    let result = success("plan", await call("plan", { items: [picture] }));
    assert.deepEqual(result.next.map(step => step.tool), ["adcraft_canvas"]);
    result = success("plan", await call("plan", { items: shot(1, 5) }));
    assert.match(result.summary, language === "zh" ? /1 镜，5 秒.*目标 30 秒.*还差 25 秒/ : /1 shot, 5s.*30s.*25s are missing/);
    assert.deepEqual(result.next.map(step => step.tool), ["adcraft_plan", "adcraft_canvas"]);

    const script = { item_key: "script", purpose: "script", title: "Script", text: "Ask a worker to write six shots." };
    result = success("plan", await call("plan", { items: [script, ...shot(2, 5), ...shot(3, 20)] }));
    assert.match(result.summary, language === "zh" ? /《Script》.*成稿.*不会再分派/ : /“Script”.*finished text.*not be delegated/);
    assert.doesNotMatch(result.summary, language === "zh" ? /还差|多出/ : /missing|too long/);
    assert.deepEqual(result.next.map(step => step.tool), ["adcraft_canvas"]);

    result = success("plan", await call("plan", { items: shot(4, 6), target_seconds: 30 }));
    assert.match(result.summary, language === "zh" ? /多出 6 秒/ : /6s too long/);

  });
}

test("status offers Codex before provider keys when this project has no usable model", async t => {
  const { mock, call } = await connect(t);
  mock.executor = mock.brief.generation_executor = "provider";
  const result = success("status", await call("status", { project_id }));
  assert.deepEqual(result.next.map(({ tool, arguments: args }) => [tool, args.use_codex ?? args.page]),
    [["adcraft_takeover", true], ["adcraft_open", "models"]]);
  assert.match(result.next[0].why, /only if the user asked for Codex/i);
  assert.match(result.warnings.join(" "), /Codex needs no provider key/);
});
