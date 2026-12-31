import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";

const { project_id } = example("brief");
const { abilities, agent_model } = example("session-report.request");
const hand = Buffer.concat([media.video, Buffer.from("HAND")]);
const editor = { automatic: false, export: { assetId: "asset_hand" } };
const renders = mock => mock.requests.filter(request => request.path.endsWith("/export"));

async function setup(t, { language = "en", executor = "codex", legacy = false } = {}) {
  const mock = await codexMock(t, { executor });
  mock.legacy = legacy;
  mock.brief.language = language;
  const call = await mock.connect();
  if (executor === "codex") success("takeover", await call("takeover", { project_id, abilities, agent_model }));
  const { items } = example("plan.request");
  mock.plan({ items: items.filter(item => ["clip", "music", "film"].includes(item.purpose)) });
  for (const { node_id, node_type: kind } of mock.brief.nodes) {
    if (["video", "audio"].includes(kind)) mock.store(node_id, { kind, execution: { method: "native_tool" } }, media[kind]);
  }
  mock.assemble();
  mock.bytes.set("asset_hand", hand);
  return { mock, call };
}

test("a current hand-made cut saves the editor file by asset ID even without an automatic timeline", async t => {
  const { mock, call } = await setup(t);
  mock.editor = editor;
  mock.editorCurrent = true;
  mock.editing.manifest = null;
  const result = success("export", await call("export"));
  assert.equal(renders(mock).length, 0);
  assert.deepEqual(await readFile(result.nodes[0].saved_to), hand);
  assert.match(result.summary, /hand-made cut.*not checked by AdCraft/i);
  assert.equal(result.film_state, "preview");
  assert.equal(result.film.hand_cut.export_is_current, true);
  assert.equal(result.nodes[0].asset_id, "asset_hand");
  assert.equal(result.export_id, undefined);
});

for (const language of ["zh", "en"]) {
  test("a missing or stale editor render requires a choice, including while exporting, in " + language, async t => {
    const { mock, call } = await setup(t, { language });
    mock.export();
    const choice = language === "zh" ? /手动剪辑.*编辑器.*自动/ : /hand-made cut.*editor.*automatic/i;
    for (mock.editor of [{}, editor]) {
      for (const name of ["film", "canvas", "wait", "export"]) {
        const result = success(name, await call(name));
        assert.match(result.summary, choice);
        assert.ok(!result.next.some(step => step.tool === "adcraft_export" ||
          (step.tool === "adcraft_save" && step.arguments.node_ids.includes("node_film"))));
        assert.ok(!result.nodes.some(node => node.saved_to));
        assert.ok(!result.nodes.some(node => node.id === "node_film" && node.media_url));
        if (name === "export") assert.equal(result.state, "needs_input");
      }
    }
    mock.editing.active_export = { export_id: "already_started", status: "exporting" };
    const blocked = success("export", await call("export", { wait_seconds: 0 }));
    assert.match(blocked.summary, choice);
    assert.equal(blocked.state, "needs_input");
    assert.equal(renders(mock).length, 0);
    mock.editorCurrent = true;
    for (const name of ["film", "canvas", "wait"]) {
      const result = success(name, await call(name));
      assert.match(result.summary, choice);
      const step = result.next.find(step => step.tool === "adcraft_export");
      assert.equal(step.arguments.automatic, undefined);
      assert.match(step.why, language === "zh" ? /手动剪辑/ : /hand-made cut/i);
    }
  });

  test("an explicit automatic export preserves the choice across waits and states what is omitted in " + language, async t => {
    const { mock, call } = await setup(t, { language });
    mock.editor = editor;
    mock.editorCurrent = true;
    mock.editing.active_export = { export_id: "active", status: "exporting" };
    const waiting = success("export", await call("export", { automatic: true, wait_seconds: 0 }));
    assert.equal(waiting.next[0].arguments.automatic, true);
    assert.match(waiting.next[0].why, language === "zh" ? /等待/ : /wait/i);
    delete mock.editing.active_export;
    const result = success("export", await call("export", waiting.next[0].arguments));
    assert.deepEqual(await readFile(result.nodes[0].saved_to), media.video);
    assert.match(result.summary, language === "zh" ? /自动.*不包含.*编辑器/ : /automatic.*does not include.*editor/i);
    assert.equal(result.film_state, "preview");
    assert.equal(renders(mock).length, 1);
    assert.equal(mock.editor, editor);
  });

  test("saving a hand-made cut never delivers the automatic film instead, in " + language, async t => {
    const { mock, call } = await setup(t, { language });
    mock.export();
    const film = async args => {
      const result = await call("save", args);
      const node = result.nodes?.find(node => node.id === "node_film");
      return { ...result, bytes: node && await readFile(node.saved_to), node };
    };
    for (const args of [{}, { node_ids: ["node_film"] }]) {
      mock.editor = { automatic: true };
      const automatic = success("save", await film(args));
      assert.deepEqual(automatic.bytes, media.video);
      assert.equal(automatic.state, "ready");
      mock.editor = editor;
      mock.editorCurrent = true;
      const own = await film(args);
      assert.deepEqual(own.bytes, hand);
      assert.equal(own.node.asset_id, "asset_hand");
      assert.match(own.node.media_url, /asset_hand/);
      assert.equal(own.state, "partial");
      assert.match(own.summary, language === "zh" ? /手动剪辑.*未核对/ : /hand-made cut.*not checked by AdCraft/i);
      mock.editorCurrent = false;
      const choice = language === "zh" ? /手动剪辑.*编辑器.*自动/ : /hand-made cut.*editor.*automatic/i;
      const stale = await film(args);
      assert.equal(stale.node, undefined);
      if (args.node_ids) assert.match(stale.error.message, choice);
      else assert.ok(stale.files.length && stale.warnings.some(text => choice.test(text)));
    }
    assert.equal(renders(mock).length, 0);
  });

  test("film, canvas and wait prioritize missing shots and a required mix over export in " + language, async t => {
    const { mock, call } = await setup(t, { language });
    mock.export();
    const film = mock.film;
    film.state = "preview";
    film.export.is_current = false;
    film.problems.push({ code: "export_outdated", severity: "blocking", message: "Old export." });
    Object.defineProperty(mock, "film", { value: film });
    for (const name of [language === "zh" ? "wait" : "canvas", "film", language === "zh" ? "canvas" : "wait"]) {
      for (const code of ["voice_missing", "music_missing", "sound_missing", "clip_missing"]) {
        if (code === "clip_missing") film.missing_shot_numbers = [3];
        film.problems.push({ code, severity: "blocking", message: "Unfinished." });
        const result = success(name, await call(name));
        assert.ok(!result.next.some(step => step.tool === "adcraft_export"));
        const next = result.next.find(step => step.tool === "adcraft_tasks");
        assert.ok(next, name + " should offer work for " + code);
        if (code === "clip_missing") assert.match(result.summary, /3/);
        else if (code !== "sound_missing") assert.match(next.why, language === "zh" ? /混音/ : /mix/i);
        film.problems.pop();
        film.missing_shot_numbers = [];
      }
      const ready = success(name, await call(name));
      assert.equal(ready.next.find(step => step.tool === "adcraft_export").arguments.node_id, "node_film");
    }
  });
}

test("optional sound does not block export in a mixed project filtered to the editing node", async t => {
  const { mock, call } = await setup(t);
  mock.choices.set("node_clip_1", "codex");
  mock.executor = "provider";
  const film = mock.film;
  film.problems.push({ code: "sound_missing", severity: "notice", message: "Optional." });
  Object.defineProperty(mock, "film", { value: film });
  for (const name of ["canvas", "wait"]) {
    const result = success(name, await call(name, { node_ids: ["node_film"] }));
    assert.ok(result.next.some(step => step.tool === "adcraft_export"));
    assert.ok(mock.requests.some(r => r.path === "/film"));
  }
});

test("a missing editor file never falls back to a successful automatic export", async t => {
  const { mock, call } = await setup(t);
  mock.export();
  mock.editor = editor;
  mock.editorCurrent = true;
  mock.bytes.delete("asset_hand");
  assert.equal((await call("export")).ok, false);
  assert.equal(renders(mock).length, 0);
});

for (const legacy of [false, true]) {
  test("provider export warns only for a saved hand edit without a film request, legacy=" + legacy, async t => {
    const { mock, call } = await setup(t, { executor: "provider", legacy });
    for (mock.editor of [{}, editor, { automatic: true }]) {
      const result = success("export", await call("export", { project_id }));
      assert.equal(/does not include.*editor/i.test(result.summary), !mock.editor.automatic);
      assert.equal(result.film_state, undefined);
      assert.deepEqual(await readFile(result.nodes[0].saved_to), media.video);
      const saved = success("save", await call("save", { project_id, node_ids: ["node_film"] }));
      assert.equal(/does not include.*editor/i.test(saved.summary), !mock.editor.automatic);
      assert.deepEqual(await readFile(saved.nodes[0].saved_to), media.video);
    }
    assert.equal(renders(mock).length, 3);
    assert.ok(!mock.requests.some(request => request.path === "/film"));
  });
}
