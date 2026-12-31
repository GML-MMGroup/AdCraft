import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { writeConfig } from "../../adcraft/skills/adcraft/scripts/lib/config.mjs";
import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { open, start, status } from "../../adcraft/skills/adcraft/scripts/lib/ops/system.mjs";
import { startStack } from "../../adcraft/skills/adcraft/scripts/lib/stack.mjs";
import { DEFAULT_WAIT_SECONDS } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";

async function checkout(repo) {
  for (const marker of ["apps/api/pyproject.toml", "apps/api/agent/package.json", "apps/web/package.json"]) {
    const path = join(repo, marker);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  }
}

async function serve(t, busy = false) {
  const server = createServer((req, res) => {
    if (busy) return res.end("Other program");
    res.end(req.url === "/" ? "<title>AdCraft Workspace</title>" : '{"status":"ok","service":"AdCraft","items":[],"defaults":{}}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { server, url: "http://127.0.0.1:" + server.address().port };
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "adcraft folder-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = join(home, "开发 files", "AdCraft");
  const dir = join(home, "settings");
  const { url } = await serve(t);
  const env = {
    USERPROFILE: home, HOME: home, ADCRAFT_CONFIG_DIR: dir, ADCRAFT_NO_BROWSER: "1",
    ADCRAFT_NATIVE_WEB_PORT: new URL(url).port, ADCRAFT_NATIVE_API_PORT: "18208", ADCRAFT_NATIVE_AGENT_PORT: "18209",
  };
  await checkout(repo);
  // A running web app must be detected without calling the launcher or installing dependencies.
  await writeConfig({ output_dir: "art", start_command: [process.execPath, "-e", "process.exit(9)"] }, { env });
  return { env, home, repo, url, dir, file: join(dir, "config.json") };
}

test("a named folder takes precedence for this start and persists even when AdCraft is already running", async (t) => {
  const { env, home, repo, url, file } = await fixture(t);
  const other = await serve(t);
  env.ADCRAFT_REPO = join(home, "different");
  env.ADCRAFT_URL = other.url;
  const ctx = (await createSession({ env, cwd: home })).context();
  const { data } = await start(ctx, { folder: repo });
  assert.equal(data.status, "ready");
  assert.deepEqual(data.started, []);
  assert.equal(data.repo, repo);
  assert.equal(data.web, url);
  for (const key of ["ADCRAFT_REPO", "ADCRAFT_URL"]) assert.match(data.warnings.join(" "), new RegExp(key));
  assert.doesNotMatch(data.warnings.join(" "), /enter a provider key/i);
  assert.ok(!data.next?.some((step) => step.tool === "adcraft_open"), "the next call would target a different address");
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.repo, repo);
  assert.equal(saved.output_dir, "art");
  assert.equal(saved.url, undefined);
});

test("the resolved folder can be a parent, a nested relative path, or under the host's home", async (t) => {
  const { env, home, repo, file } = await fixture(t);
  env.ADCRAFT_URL = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_WEB_PORT;
  env.ADCRAFT_REPO = join(home, "absent");
  for (const folder of [dirname(repo), relative(home, join(repo, "apps/api/agent")), join("~", relative(home, repo)), "~"]) {
    const actual = folder === "~" ? home : repo;
    if (folder === "~") await checkout(home);
    const ctx = (await createSession({ env, cwd: home })).context();
    const { data } = await start(ctx, { folder });
    assert.equal(data.status, "ready");
    assert.equal(data.repo, actual);
    assert.equal(JSON.parse(await readFile(file, "utf8")).repo, actual);
  }
});

test("unknown folders, files and unresolvable relative paths leave existing settings untouched", async (t) => {
  const { env, repo, home, dir, file, url } = await fixture(t);
  env.ADCRAFT_URL = url;
  await writeConfig({ repo }, { env });
  const original = await readFile(file, "utf8");
  const other = join(home, "wrong folder");
  await mkdir(other);
  for (const [folder, cwd] of [[other, home], [join(repo, "missing"), home], [join(repo, "apps/web/package.json"), home], ["relative", null]]) {
    const ctx = (await createSession({ env, cwd })).context();
    await assert.rejects(start(ctx, { folder }), (error) => {
      assert.equal(error.name, "AdcraftError");
      assert.ok(error.message.includes(folder), error.message);
      return true;
    });
    assert.equal(await readFile(file, "utf8"), original);
    assert.deepEqual(await readdir(dir), ["config.json"]);
  }
});

test("a named parent can contain a renamed checkout, but ambiguous parents require an exact folder", async (t) => {
  const { env, home, file } = await fixture(t);
  const parent = join(home, "renamed apps");
  const first = join(parent, "checkout one");
  await checkout(first);
  const ctx = (await createSession({ env, cwd: home })).context();
  assert.equal((await start(ctx, { folder: parent })).data.repo, first);
  const saved = await readFile(file, "utf8");
  await checkout(join(parent, "checkout two"));
  await assert.rejects(start(ctx, { folder: parent }), { code: "invalid_path" });
  assert.equal(await readFile(file, "utf8"), saved);
});

test("a percent anywhere in the checkout path is diagnosed before saving or launching", async (t) => {
  const { env, home, file, dir } = await fixture(t);
  const repo = join(home, "discount 25%", "AdCraft");
  await checkout(repo);
  const before = await readFile(file, "utf8");
  const invalid = { code: "invalid_path", message: /%/, hint: /move/i };
  const ctx = (await createSession({ env, cwd: home })).context();
  await assert.rejects(start(ctx, { folder: repo }), invalid);
  assert.equal(await readFile(file, "utf8"), before);
  env.ADCRAFT_REPO = repo;
  await assert.rejects(startStack((await createSession({ env })).context(), { install: true }), invalid);
  assert.deepEqual(await readdir(dir), ["config.json"]);
  assert.deepEqual(await readdir(repo), ["apps"]);
});

test("a new call in the same host sees the folder just saved by start", async (t) => {
  const { env, repo, home, dir } = await fixture(t);
  const old = join(home, "old");
  await checkout(old);
  await writeConfig({ repo: old }, { env });
  const host = await createSession({ env, cwd: home });
  assert.equal((await start(host.context(), { folder: repo })).data.repo, repo);
  assert.equal((await status(host.context())).data.repo, repo);
  assert.equal((await start(host.context())).data.repo, repo);
  assert.deepEqual(await readdir(dir), ["config.json"]);
});

test("the saved address is preserved and the next call honors its priority", async (t) => {
  const { env, repo, home, url } = await fixture(t);
  const other = await serve(t);
  await writeConfig({ url: other.url }, { env });
  const host = await createSession({ env, cwd: home });
  const { data } = await start(host.context(), { folder: repo });
  assert.equal(data.web, url);
  assert.match(data.warnings.join(" "), /configured URL/);
  assert.equal((await status(host.context())).data.web, other.url);
});

test("selecting a different running checkout retires a connection cached by the host", async (t) => {
  const { env, repo, home, url } = await fixture(t);
  const old = join(home, "older checkout");
  await checkout(old);
  await writeConfig({ repo: old }, { env });
  const previous = await serve(t);
  env.ADCRAFT_NATIVE_WEB_PORT = new URL(previous.url).port;
  const host = await createSession({ env, cwd: home });
  const address = async () => (await open(host.context(), { page: "projects", launch: false })).data.url;
  assert.equal(await address(), previous.url + "/projects");
  env.ADCRAFT_NATIVE_WEB_PORT = new URL(url).port;
  assert.equal((await start(host.context(), { folder: repo })).data.web, url);
  assert.equal(await address(), url + "/projects");
});

test("only successful starts remember searched checkouts, as the last candidate for a cached plugin", async (t) => {
  const { env, repo, home, dir, file, url } = await fixture(t);
  const state = join(dir, "state.json");
  const before = await readFile(file, "utf8");
  const host = await createSession({ env, cwd: join(repo, "apps/web") });
  const ctx = host.context();
  await ctx.state.remember(url, { lastNodeIds: ["node_existing"] });
  const original = await readFile(state, "utf8");
  assert.equal((await status(ctx)).data.status, "ready");
  assert.equal(await readFile(state, "utf8"), original);
  const [busyWeb, busyApi] = await Promise.all([serve(t, true), serve(t, true)]);
  const busy = { ...env, ADCRAFT_NATIVE_WEB_PORT: new URL(busyWeb.url).port, ADCRAFT_NATIVE_API_PORT: new URL(busyApi.url).port };
  const unavailable = (await createSession({ env: busy, cwd: repo })).context();
  assert.equal((await start(unavailable)).data.status, "port_in_use");
  assert.equal(await readFile(state, "utf8"), original);
  assert.equal((await start(host.context({ isolated: true }))).data.status, "ready");
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal(JSON.parse(await readFile(state, "utf8")).repo, repo);
  assert.deepEqual(await ctx.state.lastNodeIds(url), ["node_existing"]);
  await utimes(state, 1000, 1000);
  assert.equal((await start(ctx)).data.status, "ready");
  assert.equal((await stat(state)).mtimeMs, 1_000_000, "a repeated start leaves the remembered folder alone");

  // The checkout containing this test would win over remembered state when importing in place.
  const cached = join(home, "cache/plugins/adcraft/skills/adcraft/scripts/lib");
  await cp(new URL("../../adcraft/skills/adcraft/scripts/lib/", import.meta.url), cached, { recursive: true });
  const { findRepo } = await import(pathToFileURL(join(cached, "config.mjs")));
  const fresh = (await createSession({ env, cwd: home })).context({ isolated: true });
  assert.equal(await findRepo(fresh), repo);
  const desktop = join(home, "Desktop/AdCraft");
  await checkout(desktop);
  assert.equal(await findRepo(fresh), desktop);
  await rm(join(desktop, "apps/web/package.json"));
  assert.equal(await findRepo(fresh), repo);
  const nearby = join(home, "another checkout");
  await checkout(nearby);
  assert.equal(await findRepo({ ...fresh, cwd: nearby }), nearby);
  assert.equal(await findRepo({ ...fresh, cwd: nearby, config: { ...fresh.config, repo } }), repo);
  await rm(join(repo, "apps/web/package.json"));
  assert.equal(await findRepo(fresh), null);
});

test("a damaged history cannot turn a running AdCraft into a failed start", async (t) => {
  const { env, repo, dir } = await fixture(t);
  const state = join(dir, "state.json");
  await writeFile(state, "{bad history");
  const { data } = await start((await createSession({ env, cwd: repo })).context());
  assert.equal(data.status, "ready");
  assert.equal(data.repo, repo);
  assert.equal(await readFile(state, "utf8"), "{bad history");
});

test("a start without wait_seconds observes the shared tool deadline", async (t) => {
  const { env, home, repo } = await fixture(t);
  const { server, url } = await serve(t);
  await new Promise((resolve) => server.close(resolve));
  env.ADCRAFT_URL = url;
  await writeConfig({ repo, start_command: [process.execPath, "-e", "process.exit(0)"] }, { env });
  const host = await createSession({ env, cwd: home });
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => now() + offset);
  const ctx = host.context({
    progress: () => { offset = DEFAULT_WAIT_SECONDS * 1000; },
    signal: AbortSignal.timeout(3000),
  });
  const data = await startStack(ctx);
  assert.equal(data.status, "starting");
  assert.deepEqual(data.started, ["custom"]);
});
