// A real conversation skipped the guide. Every answer has to lead it to a complete, honest film anyway.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { isLanguageModel } from "../../adcraft/skills/adcraft/scripts/lib/codex-session.mjs";
import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const agent = example("claim.request").agent;
const model = "GPT 6.3 Astra";
const languages = ["zh", "en"];
const writer = { role: "main", label: "Main agent" };
const picture = { item_key: "bowl", purpose: "product_main", title: "Bowl", prompt: "One bowl.",
  inputs: [{ node_id: "node_upload" }] };
const shot = (number, seconds) => [
  { item_key: "key-" + number, purpose: "keyframe", title: "Frame " + number, prompt: "Frame", shot: { number, seconds },
    inputs: [{ item_key: "bowl" }] },
  { item_key: "clip-" + number, purpose: "clip", title: "Motion " + number, prompt: "Motion", shot: { number, seconds },
    inputs: [{ item_key: "key-" + number }] },
];

async function handIn(out) {
  const file = join(out, "bowl.png");
  await writeFile(file, media.image);
  return { file, file_sha256: createHash("sha256").update(media.image).digest("hex") };
}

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
    [{ requested: model, used: model, available: ["gpt-6.2-sol"] }, /GPT 6\.3 Astra is not listed in available.*leave used out/],
    [{ requested: model, used: model, available: [] }, /GPT 6\.3 Astra is not listed in available.*leave used out/],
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
    assert.match(result.summary, language === "zh" ? /还没有排镜头/ : /No shots are planned yet/);
    assert.deepEqual(result.next.map(step => step.tool), ["adcraft_canvas"]);
    result = success("plan", await call("plan", { items: shot(1, 5) }));
    assert.match(result.summary, language === "zh" ? /1 镜，5 秒.*目标 30 秒.*还差 25 秒/ : /1 shot, 5s.*30s.*25s are missing/);
    assert.deepEqual(result.next.map(step => step.tool), ["adcraft_plan", "adcraft_canvas"]);

    const script = { item_key: "script", purpose: "script", title: "Script", text: "Ask a worker to write six shots." };
    const items = [script, ...shot(2, 5), ...shot(3, 20)];
    const unsigned = await call("plan", { items });
    assert.equal(unsigned.error.code, "invalid_arguments");
    assert.match(unsigned.error.message, /script has a text but no writer.*give only the prompt for a worker/);
    result = success("plan", await call("plan", { items, writer }));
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

test("a finished script credits the worker who wrote it, with the agreed model", async t => {
  const { mock, call, takeover } = await connect(t);
  success("takeover", await takeover());
  const script = { item_key: "script", purpose: "script", title: "Script", text: "Shot 1. Steam rises." };
  const planner = { role: "planning", label: "Planner" };
  const refused = await call("plan", { items: [script], writer: { ...planner, model: "someone-else" } });
  assert.equal(refused.error.code, "codex_model_changed");
  const sent = () => mock.requests.filter(r => r.path === "/codex/plan").map(r => r.body.agent);
  assert.deepEqual(sent(), []);
  const result = success("plan", await call("plan", { items: [script], writer: planner }));
  assert.deepEqual(sent(), [{ ...planner, model: agent_model.used }]);
  assert.match(result.summary, /《Script》.*成稿.*Planner/);
  // Another title does not make the supervisor the author.
  const renamed = { items: [{ ...script, title: "Final script" }], writer, replace_finished: true };
  assert.doesNotMatch(success("plan", await call("plan", renamed)).summary, /主代理|执笔/);
  success("plan", await call("plan", { items: [{ ...script, item_key: "intro" }], writer: { role: "planning", label: "none", model: "" } }));
  assert.deepEqual(sent().at(-1), { role: "planning", label: "文案子代理", model: agent_model.used });
});

test("a prompt that only postpones the work never becomes a worker's instruction", async t => {
  const { mock, call, takeover } = await connect(t);
  success("takeover", await takeover());
  const keyframe = (prompt, title = "Shot 1") => ({ item_key: "key-1", purpose: "keyframe", title, prompt, shot: { number: 1, seconds: 5 } });
  // Real conversations wrote these when the user wanted to see one picture first.
  for (const item of [
    keyframe("按脚本生成镜1的关键帧规划，保持产品身份。只规划，不生成。"),
    keyframe("仅写入分镜草案，不生成图片。镜头1关键帧描述，使用上传参考图。"),
    keyframe("当前无视频生成器，只登记规划，不生成。"),
    keyframe("碗中升起热气。不生成关键帧、视频或声音，仅在画布保留分镜画面安排。"),
    keyframe("一碗红亮的燃面。", "镜1关键帧（仅规划）"),
    keyframe("画面规划：本镜暂不生成。"),
    keyframe("One bowl. Planning only."),
    keyframe("One bowl. Do not generate yet."),
    keyframe("One bowl.", "Shot 1 (draft only)"),
    keyframe("A bowl on the table. Do not generate this image yet."),
    keyframe("咖啡杯。本次先不生成这张图片。"),
    { ...keyframe("轻柔钢琴。本次先不生成这段音乐。"), purpose: "music", shot: undefined },
  ]) {
    const { error } = await call("plan", { items: [item] });
    assert.equal(error.code, "invalid_arguments", item.prompt);
    assert.match(error.message, /key-1.*Planning generates nothing/);
  }
  assert.ok(!mock.requests.some(r => r.path === "/codex/plan"));
  for (const prompt of [
    "干净商业摄影构图，16:9。只生成这一张图，不生成其他图片。",
    "仅环境拟音，按下列时点同步，无音乐无人声。只留字幕空间，无文字。",
    "One complete bowl. Do not generate text or logos.",
    "Overhead view of a floor plan only, drawn in blue ink.",
    "A couple planning only their wedding, leafing through a brochure.",
    "一张极简海报，本次不生成任何文字。",
    "放映员只看排片表，随即关灯。",
  ]) success("plan", await call("plan", { items: [keyframe(prompt)] }));
  for (const prompt of ["热气升起，镜头缓推，不生成音乐。", "Steam rises. Do not generate the music."]) {
    success("plan", await call("plan", { items: [{ ...keyframe(prompt), item_key: "clip-1", purpose: "clip" }] }));
  }
  // A planning worker may well be told to write only.
  success("plan", await call("plan", { items: [{ item_key: "script", purpose: "script", title: "Script", prompt: "只规划六镜，不生成。" }] }));
});

test("a script goes to its worker or is finished, never a placeholder in between", async t => {
  const { mock, call, takeover } = await connect(t);
  success("takeover", await takeover());
  const sent = () => mock.requests.findLast(r => r.path === "/codex/plan").body.items[0];
  const script = { item_key: "script", purpose: "script", title: "Script", prompt: "Write six shots." };
  const both = await call("plan", { items: [{ ...script, text: "Waiting for the worker" }] });
  assert.equal(both.error.code, "invalid_arguments");
  assert.match(both.error.message, /script has a prompt and a text/);
  const { prompt, ...finished } = script;
  for (const text of ["Waiting for the script.", "Script pending.", "To be written by the planner", "TBD", "等待脚本", "（待撰写）",
    "脚本：待子代理完成", "由文案子代理撰写", "脚本尚未完成。", "等待 GPT 6.3 Astra 产出完整分镜脚本", "The script is not finished yet."]) {
    assert.match((await call("plan", { items: [{ ...finished, text }], writer })).error.message, /script.*not written yet.*prompt/, text);
  }
  assert.ok(!mock.requests.some(r => r.path === "/codex/plan"));
  for (const text of ["等待，是一碗面的开始。", "由老师傅完成的一碗面。", "Waiting for the first bite.", "To be or not to be.", "走！",
    "Waiting for the script to change? Write your own.", "待定，是我给未来的答案。", "未完成的旅程"]) {
    success("plan", await call("plan", { items: [{ ...finished, text }], writer, replace_finished: true }));
  }
  // The desktop app sends unused fields as empty strings.
  success("plan", await call("plan", { items: [{ ...script, text: "" }] }));
  assert.deepEqual(sent(), script);
  success("plan", await call("plan", { items: [{ ...script, prompt: " ", text: "Shot 1. Steam rises." }], writer }));
  assert.equal(sent().text, "Shot 1. Steam rises.");
  assert.ok(!("prompt" in sent()));
});

test("a shot written as a note is planned as a keyframe and a clip instead", async t => {
  const { mock, call, takeover } = await connect(t);
  success("takeover", await takeover());
  for (const purpose of ["note", "script"]) {
    const item = { item_key: "shot-1", purpose, title: "Shot 1", prompt: "A bowl from above.", shot: { number: 1, seconds: 5 } };
    const { error } = await call("plan", { items: [item] });
    assert.equal(error.code, "invalid_arguments");
    assert.match(error.message, /shot-1.*keyframe and a clip.*drafts/);
  }
  assert.ok(!mock.requests.some(r => r.path === "/codex/plan"));
});

for (const language of languages) {
  test("a plan admits which finished work kept its content, in " + language, async t => {
    const { call, takeover } = await connect(t, language);
    success("takeover", await takeover());
    const script = { item_key: "script", purpose: "script", title: "Script", text: "First draft." };
    success("plan", await call("plan", { items: [script], writer }));
    const items = [{ ...script, text: "Second draft." }];
    let { summary } = success("plan", await call("plan", { items, writer }));
    assert.match(summary, language === "zh" ? /画布没有变化.*《Script》已有结果，新内容没有写入.*replace_finished/
      : /did not change.*“Script” already had a result.*not saved.*replace_finished/);
    assert.doesNotMatch(summary, /已保存|Saved to|成稿|finished text/);
    ({ summary } = success("plan", await call("plan", { items, writer, replace_finished: true })));
    assert.match(summary, language === "zh" ? /已保存到画布.*成稿/ : /Saved to the canvas.*finished text/);
  });
}

for (const language of languages) {
  test("shots without a reference are named before the product changes from shot to shot, in " + language, async t => {
    const { mock, call, takeover } = await connect(t, language);
    success("takeover", await takeover());
    // Someone connected the first keyframe to a node and the third to a picture from the library.
    mock.drawn.set("node_key_1", ["node_bowl"]);
    mock.linked.set("node_key_3", ["asset_table"]);
    const items = [picture, ...shot(1, 10), ...shot(2, 10), ...shot(3, 10)].map(({ inputs, ...item }) =>
      item.purpose === "keyframe" ? item : { ...item, inputs });
    const { summary, next } = success("plan", await call("plan", { items }));
    assert.match(summary, language === "zh" ? /第 2 镜没有参考图/ : /No reference for Shot 2,/);
    assert.deepEqual(next.map(step => step.tool), ["adcraft_plan", "adcraft_canvas"]);
    assert.match(next[0].why, /inputs/);
  });
}

for (const language of languages) {
  test("a product picture without the user's own pictures is named before it is drawn, in " + language, async t => {
    const { mock, call, takeover } = await connect(t, language);
    const [first] = success("takeover", await takeover()).next;
    assert.match(first.why, language === "zh" ? /产品图用 inputs 接上用户的图片/ : /product picture to the user's pictures with inputs/);
    const named = language === "zh" ? /《Bowl》没有接上用户的图片《Uploaded Product Main》，画出来不会是用户的产品/
      : /“Bowl” is not connected to the user's “Uploaded Product Main” and would show an invented product/;
    const { inputs, ...bare } = picture;
    const { summary, next } = success("plan", await call("plan", { items: [bare] }));
    assert.match(summary, named);
    assert.equal(next[0].tool, "adcraft_plan");
    assert.match(next[0].why, /inputs/);
    // Connected in the plan or by hand, there is nothing left to say.
    assert.equal(success("plan", await call("plan", { items: [picture] })).next[0].tool, "adcraft_canvas");
    const [material] = mock.brief.materials;
    assert.equal(material.node_id, inputs[0].node_id);
    mock.drawn.set("node_side", [material.node_id]);
    const side = { ...bare, item_key: "side", purpose: "product_view", title: "Side" };
    assert.doesNotMatch(success("plan", await call("plan", { items: [side] })).summary, /用户的图片|invented/);
    // A portrait or a set is no picture of the product, and neither is a result of this project.
    for (const other of [{ creative_role: "character" }, { origin: "codex" }, { media_type: "video" }]) {
      mock.brief.materials = [{ ...material, ...other }];
      const again = { ...bare, item_key: "bowl-" + Object.values(other)[0], title: "Another" };
      assert.doesNotMatch(success("plan", await call("plan", { items: [again] })).summary, /用户的图片|invented/);
    }
  });
}

test("an unavailable tool may say that it runs nowhere", async t => {
  const { mock, takeover } = await connect(t);
  const video = { state: "unavailable", reason: "No tool generates video.", runs_in: "none" };
  success("takeover", await takeover({ abilities: { ...abilities, video } }));
  const { body } = mock.requests.findLast(r => r.method === "POST" && r.path.endsWith("/codex/sessions"));
  assert.deepEqual(body.abilities.video, { state: "unavailable", reason: "No tool generates video." });
});

test("only the model that made a picture is recorded as its generator", async t => {
  const { mock, call, takeover } = await connect(t);
  const { agent_model } = success("takeover", await takeover());
  const other = agent_model.available.find(name => name !== agent.model);
  const cases = [
    ["native_tool", agent.model.toUpperCase()], ["native_tool", abilities.text.model], ["native_tool", other], ["native_tool", "None"],
    ["native_tool", "n/a"], ["user_file", "real-generator"], ["native_tool", "real-generator", "real-generator"],
  ];
  const keys = cases.map((_, i) => "bowl" + i);
  success("plan", await call("plan", { items: keys.map(item_key => ({ ...picture, item_key, title: item_key })) }));
  success("run", await call("run", { all_drafts: true, wait_seconds: 0 }));
  for (const [i, [method, model, recorded]] of cases.entries()) {
    const { task_id } = mock.latest("node_" + keys[i]);
    const { claims: [{ out }] } = success("claim", await call("claim", { task_ids: [task_id], ...agent }));
    const { file, file_sha256 } = await handIn(out);
    success("submit", await call("submit", { task_id, file, file_sha256, agent, method,
      tool: "image_gen__imagegen", model, review_note: "One complete bowl." }));
    assert.equal(mock.submissions.at(-1).execution.model, recorded, model);
    assert.equal(mock.submissions.at(-1).execution.agent.model, agent.model);
  }
});

test("a credit names the tool and the worker, whatever fills the other fields", async t => {
  const { mock, call, takeover } = await connect(t);
  success("takeover", await takeover());
  success("plan", await call("plan", { items: [picture] }));
  success("run", await call("run", { all_drafts: true, wait_seconds: 0 }));
  const { task_id } = mock.latest("node_bowl");
  const { claims: [{ out }] } = success("claim", await call("claim", { task_ids: [task_id], ...agent, label: "Main agent" }));
  const work = { task_id, ...await handIn(out), method: "native_tool", review_note: "One complete bowl." };
  for (const tool of ["", "none", agent.model, abilities.text.model, "gpt-3.5-turbo"]) {
    const { error } = await call("submit", { ...work, tool, agent });
    assert.match(error.message, /tool that made the result.*image_gen\.imagegen/, tool);
  }
  success("submit", await call("submit", { ...work, tool: abilities.image.tool, agent: { ...agent, label: "", model: "" } }));
  assert.deepEqual(mock.submissions.at(-1).execution.agent, { role: "image", label: "图片子代理", model: agent.model });
});

test("a language model is told apart from a generator by its name", () => {
  const language = ["GPT 6.3 Astra", "gpt-4o", "chatgpt-4o-latest", "o4-mini", "gpt-oss-120b", "codex-mini"];
  const names = [...language, "gpt-image-1", "gpt-4o-mini-tts", "image_gen__imagegen", "sora-3", "codex"];
  assert.deepEqual(names.filter(isLanguageModel), language);
});

for (const available of [["gpt-6.2-sol"], []]) {
  test(`a chosen model that left a list of ${available.length} is not assigned again without a question`, async t => {
    const { mock, call, takeover } = await connect(t);
    success("takeover", await takeover({ agent_model: { requested: model, used: model, available: [model, "gpt-6.2-sol"] } }));
    success("plan", await call("plan", { items: [picture] }));
    success("run", await call("run", { all_drafts: true, wait_seconds: 0 }));
    const again = success("takeover", await takeover({ agent_model: { available } }));
    assert.equal(again.state, "needs_input");
    assert.match(again.pending.question, /改用哪个模型/);
    const { task_id } = mock.latest("node_bowl");
    const refused = await call("claim", { task_ids: [task_id], ...agent, model });
    assert.match(JSON.stringify(refused), /codex_model_changed/);
    assert.equal(mock.latest("node_bowl").status, "waiting");
  });
}

test("a script is saved from its reviewed file or from its text", async t => {
  const { mock, call, takeover } = await connect(t);
  success("takeover", await takeover());
  const planner = { ...agent, role: "planning", label: "Planner" };
  const claimed = async (item, maker) => {
    success("plan", await call("plan", { items: [item] }));
    success("run", await call("run", { all_drafts: true, wait_seconds: 0 }));
    const { task_id } = mock.latest("node_" + item.item_key);
    return success("claim", await call("claim", { task_ids: [task_id], ...maker })).claims[0];
  };
  const handInScript = async (item_key, bytes, more) => {
    const { task_id, out } = await claimed({ item_key, purpose: "script", title: item_key, prompt: "Write six shots." }, planner);
    const file = join(out, "script.md");
    await writeFile(file, bytes);
    return call("submit", { task_id, file, file_sha256: createHash("sha256").update(bytes).digest("hex"), agent: planner,
      method: "model_text", model: agent.model, review_note: "Read in full.", ...more });
  };
  const words = "第 1 镜，热气升起。";
  for (const [key, bytes, more] of [
    ["file", words], ["marked", "\uFEFF" + words], ["both", words + "\r\n", { text: words, file_sha256: undefined }], ["blank", words, { text: "" }],
  ]) {
    success("submit", await handInScript(key, bytes, more));
    const { text, file_sha256 } = mock.submissions.at(-1);
    assert.deepEqual([text, file_sha256], [words, undefined], key);
  }
  // Windows PowerShell can write UTF-16.
  for (const [key, bytes, more, expected] of [
    ["wide", Buffer.from("\uFEFF" + words, "utf16le"), {}, /UTF-8/], ["hollow", " \n", {}, /UTF-8/],
    ["other", words, { file_sha256: "0".repeat(64) }, /changed after review/],
    ["newer", "A newer draft.", { text: words }, /file and the text differ/],
    ["replaced", words, { text: words, file_sha256: "0".repeat(64) }, /changed after review/],
  ]) {
    assert.match((await handInScript(key, bytes, more)).error.message, expected, key);
  }
  const given = await claimed({ item_key: "given", purpose: "script", title: "given", prompt: "The user's script." }, { ...planner, own_file: true });
  const typed = { task_id: given.task_id, agent: planner, method: "user_file", review_note: "Read in full.", text: words };
  assert.match((await call("submit", typed)).error.message, /user's own file/);
  assert.equal(mock.submissions.length, 4);

  // Words are never a picture's result.
  const { task_id, out } = await claimed(picture, agent);
  const drawn = { task_id, ...await handIn(out), agent, method: "native_tool", tool: "image_gen__imagegen", review_note: "One bowl." };
  assert.match((await call("submit", { ...drawn, text: words })).error.message, /only the actual media file/);
  success("submit", await call("submit", { ...drawn, text: "" }));
  assert.equal(mock.submissions.at(-1).text, undefined);
});

test("an ID finds its project, and a connected conversation goes on without reporting again", async t => {
  const { mock, call, takeover } = await connect(t);
  assert.equal(success("projects", await call("projects", { query: project_id })).projects[0].id, project_id);
  assert.equal(success("projects", await call("projects", { query: project_id.slice(0, -1) })).projects.length, 0);
  const answer = async () => success("chat", await call("chat", { project_id, message: "Use the red clay dish." })).next[0].tool;
  assert.equal(await answer(), "adcraft_takeover");
  success("takeover", await takeover());
  assert.equal(await answer(), "adcraft_tasks");
  assert.equal(mock.sessions.size, 1);
});
