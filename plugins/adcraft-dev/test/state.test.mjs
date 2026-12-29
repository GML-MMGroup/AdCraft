import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createStateStore, withFileLock } from "../../adcraft/skills/adcraft/scripts/lib/state.mjs";

const origin = "http://127.0.0.1:15201";
const project = { id: "proj_test", workflow_id: "wf_test", name: "中文", canvas_url: null };
const moduleUrl = new URL("../../adcraft/skills/adcraft/scripts/lib/state.mjs", import.meta.url);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "adcraft-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "new settings");
  return { dir, file: path.join(dir, "state.json"), state: createStateStore({ dir }) };
}

function child(dir, script) {
  return promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { createStateStore, withFileLock } from "${moduleUrl}";
    const dir = process.env.ADCRAFT_CONFIG_DIR;
    ${script}
  `], { env: { ...process.env, ADCRAFT_CONFIG_DIR: dir, ADCRAFT_NO_BROWSER: "1" }, windowsHide: true });
}

test("reading empty history creates no files or directories", async (t) => {
  const { state, dir } = await fixture(t);
  assert.equal(await state.project(origin), null);
  assert.deepEqual(await state.lastNodeIds(origin), []);
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});

test("history is keyed by origin, preserved for the same project and reset when projects change", async (t) => {
  const { dir, state } = await fixture(t);
  await state.remember(origin, { project, lastNodeIds: ["node_A"] });
  const second = createStateStore({ dir });
  await second.remember(origin, { project: { ...project, name: "updated" } });
  assert.deepEqual(await state.lastNodeIds(origin), ["node_A"]);
  assert.equal((await state.project(origin)).name, "updated");
  assert.equal(await state.project("http://localhost:15202"), null);
  await state.remember(origin, { project: { ...project, id: "proj_next" } });
  assert.deepEqual(await second.lastNodeIds(origin), []);
  await second.remember(origin, { lastNodeIds: ["node_B"] });
  assert.equal((await state.project(origin)).id, "proj_next");
  assert.deepEqual(await state.lastNodeIds(origin), ["node_B"]);
  await assert.rejects(state.remember("__proto__", { project }), { code: "invalid_url" });
});

test("partial writes to an initially empty origin preserve both fields in either order", async (t) => {
  const { state } = await fixture(t);
  await state.remember(origin, { lastNodeIds: ["node_A"] });
  await state.remember(origin, { project });
  assert.deepEqual(await state.lastNodeIds(origin), ["node_A"]);
  assert.deepEqual(await state.project(origin), project);
});

test("an opened canvas counts as open for an hour, for that project only", async (t) => {
  const { file, state } = await fixture(t);
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), false);
  await state.remember(origin, { project });
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), false);
  await state.remember(origin, { canvasOpened: true });
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), true);
  await state.remember(origin, { project, canvasOpened: true });
  await state.remember(origin, { project, lastNodeIds: ["node_A"] });
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), true);
  assert.equal(await state.canvasRecentlyOpened(origin, "proj_other"), false);
  assert.equal(await state.canvasRecentlyOpened("http://localhost:15202", project.id), false);

  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  for (const [minutes, open] of [[59, true], [61, false], [-5, false]]) {
    saved.origins[origin].canvases[project.id] = new Date(Date.now() - minutes * 60_000).toISOString();
    await fs.writeFile(file, JSON.stringify(saved));
    assert.equal(await state.canvasRecentlyOpened(origin, project.id), open, `${minutes} minutes ago`);
  }
  await state.remember(origin, { project, canvasOpened: true });
  await state.remember(origin, { project: { ...project, id: "proj_next" } });
  assert.equal(await state.canvasRecentlyOpened(origin, "proj_next"), false);
  await state.remember(origin, { project });
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), true);
});

test("a late browser confirmation cannot overwrite the latest project and its results", async (t) => {
  const { state, dir } = await fixture(t);
  const next = { ...project, id: "proj_other" };
  await state.remember(origin, { project });
  await state.remember(origin, { project: next, lastNodeIds: ["node_other"] });
  await state.remember(origin, { project: next, canvasOpened: true });
  const other = createStateStore({ dir });
  await other.remember(origin, { project, canvasOpened: true });
  assert.deepEqual(await state.project(origin), next);
  assert.deepEqual(await state.lastNodeIds(origin), ["node_other"]);
  assert.equal(await state.canvasRecentlyOpened(origin, next.id), true);
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), true);
});

test("repo history and canvas state merge atomically with legacy origin history", async (t) => {
  const { state, dir, file } = await fixture(t);
  await fs.mkdir(dir);
  const now = new Date().toISOString();
  const legacy = { project, updated_at: now, canvas_opened_at: now, last_node_ids: ["node_1"] };
  await fs.writeFile(file, JSON.stringify({ version: 1, origins: { [origin]: legacy } }));
  assert.equal(await state.repo(), null);
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), true);
  await Promise.all([
    state.rememberRepo(dir),
    createStateStore({ dir }).remember(origin, { lastNodeIds: ["node_2"] }),
  ]);
  assert.equal(await state.repo(), dir);
  assert.deepEqual(await state.lastNodeIds(origin), ["node_2"]);
  assert.equal(await state.canvasRecentlyOpened(origin, project.id), true);
});

test("corrupt or incompatible history blocks updates even for a different origin", async (t) => {
  const { dir, file, state } = await fixture(t);
  await fs.mkdir(dir);
  for (const contents of ["", "{secret-text", "null", "{}", '{"version":2,"origins":{}}',
    '{"version":1,"origins":[]}', '{"version":1,"origins":{},"repo":"relative"}',
    '{"version":1,"origins":{"http://localhost":{"project":1}}}',
    '{"version":1,"origins":{"http://localhost":{"project":null,"last_node_ids":[],"updated_at":"2026-01-01","canvas_opened_at":"soon"}}}']) {
    await fs.writeFile(file, contents);
    await assert.rejects(state.project(origin), (error) => {
      assert.equal(error.code, "invalid_state");
      assert.ok(error.hint);
      assert.match(error.message, /state\.json/);
      assert.doesNotMatch(JSON.stringify(error), /secret-text/);
      return true;
    });
    await assert.rejects(state.remember(origin, { project }), { code: "invalid_state" });
    assert.equal(await fs.readFile(file, "utf8"), contents);
  }
  assert.deepEqual(await fs.readdir(dir), ["state.json"]);
});

test("concurrent processes preserve all origins while readers always see valid history", async (t) => {
  const { dir, state, file } = await fixture(t);
  await state.remember(origin, { project });
  const writers = Array.from({ length: 5 }, (_, i) => child(dir, `
    const state = createStateStore({ dir });
    for (let j = 0; j < 10; j++) {
      await state.remember("http://localhost:" + (18200 + ${i}), { lastNodeIds: ["node_" + j] });
    }
  `));
  await Promise.all([...writers, (async () => {
    for (let i = 0; i < 100; i++) assert.deepEqual(await state.project(origin), project);
  })()]);
  for (let i = 0; i < writers.length; i++) {
    assert.deepEqual(await state.lastNodeIds("http://localhost:" + (18200 + i)), ["node_9"]);
  }
  assert.deepEqual(await fs.readdir(dir), ["state.json"]);
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o077, 0);
});

test("a dead lock owner is recovered and contenders cannot both enter", async (t) => {
  const { dir, file, state } = await fixture(t);
  await child(dir, 'await withFileLock(dir + "/state.json", () => process.exit(0));');
  await Promise.all([state.remember(origin, { project }), state.remember("http://localhost:15202", { project })]);
  assert.deepEqual(await state.project(origin), project);
  assert.deepEqual(await state.project("http://localhost:15202"), project);
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
});

test("active writers cannot be displaced, and cancellation or a failed callback frees the lock", async (t) => {
  const { dir, file } = await fixture(t);
  await withFileLock(file, async () => {
    await assert.rejects(withFileLock(file, assert.fail, { timeoutMs: 5 }), { code: "lock_timeout" });
    await assert.rejects(withFileLock(file, assert.fail, { signal: AbortSignal.timeout(30) }), { code: "cancelled" });
  });
  await assert.rejects(withFileLock(file, () => { throw new Error("callback failed"); }), /callback failed/);
  assert.equal(await withFileLock(file, () => 42), 42);
  assert.deepEqual(await fs.readdir(dir), []);
});
