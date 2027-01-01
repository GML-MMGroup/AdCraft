import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { status, stop } from "../../adcraft/skills/adcraft/scripts/lib/ops/system.mjs";
import { startStack, stopStack } from "../../adcraft/skills/adcraft/scripts/lib/stack.mjs";

const cli = fileURLToPath(new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));

async function fixture(t) {
  const repo = await mkdtemp(join(tmpdir(), "adcraft stop-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const dir = join(repo, "runtime-data/native");
  await mkdir(dir, { recursive: true });
  for (const marker of ["apps/api/pyproject.toml", "apps/api/agent/package.json", "apps/web/package.json"]) {
    await mkdir(dirname(join(repo, marker)), { recursive: true });
    await writeFile(join(repo, marker), "");
  }
  const env = { ADCRAFT_REPO: repo, ADCRAFT_NO_BROWSER: "1", ADCRAFT_CONFIG_DIR: join(repo, "settings") };
  const servers = [];
  for (const name of ["WEB", "API", "AGENT", "OTHER"]) {
    const server = createServer((_, res) => res.end());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.push(server);
    t.after(() => server.close());
    if (name === "OTHER") env.ADCRAFT_URL = "http://127.0.0.1:" + server.address().port;
    else env["ADCRAFT_NATIVE_" + name + "_PORT"] = String(server.address().port);
  }
  const ctx = async () => (await createSession({ env, cwd: repo })).context();
  return { dir, repo, env, servers, ctx };
}

async function record(dir, name, pid) {
  const { dev, ino } = await stat(join(dir, "../.."), { bigint: true });
  await writeFile(join(dir, name + ".pid"), String(pid));
  await writeFile(join(dir, name + ".skill.json"), JSON.stringify({ pid, identity: "0".repeat(64), folder: dev + ":" + ino }));
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { windowsHide: true, stdio: "ignore" });
  await once(child, "exit");
  return child.pid;
}

async function withPreparingApi(t, run) {
  const { dir, repo, env, servers } = await fixture(t);
  env.ADCRAFT_URL = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_API_PORT;
  await new Promise((done) => servers[1].close(done));
  const program = `
    const fs = require("node:fs");
    const poll = setInterval(() => {
      if (!fs.existsSync("listen")) return;
      clearInterval(poll);
      require("node:http").createServer((req, res) => {
        if (!fs.existsSync("respond")) return fs.writeFileSync("waiting", "");
        if (req.url === "/standin/paid") return res.write("generating");
        if (fs.existsSync("healthy")) return res.end('{"service":"AdCraft","status":"ok"}');
        fs.writeFileSync("answered", "503");
        res.writeHead(503).end('{"detail":{"code":"v2_persistence_not_ready","stage":"schema"}}');
      }).listen(Number(process.env.ADCRAFT_NATIVE_API_PORT), "127.0.0.1", () => fs.writeFileSync("bound", ""));
    }, 30);
    setTimeout(() => process.exit(), 40000);
  `;
  const options = { cwd: repo, env: { ...process.env, ...env }, windowsHide: true, timeout: 30000 };
  const launcher = { env: options.env, config: { repo, dir, url: env.ADCRAFT_URL, startCommand: [process.execPath, "-e", program] } };
  const stopApi = async () => JSON.parse((await promisify(execFile)(process.execPath, [cli, "stop", "--json"], options)).stdout);
  await startStack(launcher, { wait_seconds: 0 });
  try {
    // Give the stand-in genuine ownership records, retaining the originals for cleanup on failure.
    for (const suffix of [".pid", ".skill.json"]) await copyFile(join(dir, "custom" + suffix), join(dir, "api" + suffix));
    const pid = Number(await readFile(join(dir, "api.pid"), "utf8"));
    await run({ repo, pid, stopApi, env });
  } finally {
    await stopStack(launcher);
  }
}

test("CLI stop waits for the API to open its port and accepts even HTTP 503", async (t) => {
  await withPreparingApi(t, async ({ repo, stopApi }) => {
    await writeFile(join(repo, "respond"), "");
    const [result] = await Promise.all([stopApi(), sleep(1600).then(() => writeFile(join(repo, "listen"), ""))]);
    assert.deepEqual(result.stopped, ["api"]);
    assert.equal(await readFile(join(repo, "answered"), "utf8"), "503");
  });
});

test("stop ignores a foreign answer while the API is preparing its database", async (t) => {
  await withPreparingApi(t, async ({ repo, env, stopApi }) => {
    const other = createServer((_, res) => {
      res.writeHead(404).end("unrelated");
      other.close(() => writeFile(join(repo, "listen"), ""));
    }).listen(Number(env.ADCRAFT_NATIVE_API_PORT), "127.0.0.1");
    await once(other, "listening");
    t.after(() => other.close());
    await writeFile(join(repo, "respond"), "");
    assert.deepEqual((await stopApi()).stopped, ["api"]);
    assert.equal(await readFile(join(repo, "answered"), "utf8"), "503");
  });
});

async function bind(repo) {
  await writeFile(join(repo, "respond"), "");
  await writeFile(join(repo, "listen"), "");
  const deadline = Date.now() + 3000;
  while (await readFile(join(repo, "bound")).catch(() => null) === null) {
    assert.ok(Date.now() < deadline, "the API did not bind");
    await sleep(20);
  }
}

test("a copied checkout cannot stop the original, but an alias of the original can", async (t) => {
  await withPreparingApi(t, async ({ repo, env, pid }) => {
    await bind(repo);
    const root = await mkdtemp(join(tmpdir(), "adcraft copies-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const copy = join(root, "copy");
    const alias = join(root, "alias");
    await cp(repo, copy, { recursive: true });
    await symlink(repo, alias, "junction");
    const ctx = (await createSession({ env: { ...env, ADCRAFT_REPO: copy }, cwd: copy })).context();
    const { data } = await status(ctx);
    const result = await stop(ctx);
    assert.deepEqual(result.data.stopped, []);
    process.kill(pid, 0);
    assert.equal(data.stop_command, undefined);
    const folder = process.platform === "win32" ? alias.toUpperCase().replaceAll("\\", "/") : alias;
    assert.deepEqual((await stop(ctx, { folder })).data.stopped, ["api"]);
  });
});

test("the stop command warns that stopping can interrupt a billed generation", async (t) => {
  await withPreparingApi(t, async ({ repo, env, stopApi }) => {
    await writeFile(join(repo, "healthy"), "");
    await bind(repo);
    const work = await fetch(env.ADCRAFT_URL + "/standin/paid", { signal: AbortSignal.timeout(8000) });
    const finished = work.text().then(() => true, () => false);
    const { data } = await status((await createSession({ env, cwd: repo })).context());
    assert.ok(data.stop_command);
    assert.deepEqual((await stopApi()).stopped, ["api"]);
    assert.equal(await finished, false);
    assert.match(data.stop_note, /interrupt.*running generations.*may still be billed/i);
  });
});

test("a live API with only the ownership record cannot be advertised as stoppable", async (t) => {
  await withPreparingApi(t, async ({ repo, env }) => {
    await bind(repo);
    await rm(join(repo, "runtime-data/native/api.pid"));
    const { data } = await status((await createSession({ env, cwd: repo })).context());
    assert.equal(data.status, "database_failed");
    assert.equal(data.stop_command, undefined);
  });
});

test("stop leaves an API alone until its port is open, even if it never answers there", async (t) => {
  await withPreparingApi(t, async ({ repo, pid, stopApi }) => {
    const before = Date.now();
    const result = await stopApi();
    assert.deepEqual(result.stopped, []);
    assert.ok(Date.now() - before >= 18000);
    process.kill(pid, 0);
    assert.ok(result.summary.includes(String(pid)));
    assert.match(result.summary, /database/i);
    assert.match(result.summary, /minute/i);
    await writeFile(join(repo, "listen"), "");
    assert.deepEqual((await stopApi()).stopped, ["api"]);
    assert.equal(await readFile(join(repo, "waiting"), "utf8"), "");
  });
});

test("a program with a recorded PID does not make a stopped AdCraft stoppable", async (t) => {
  const { dir, env, servers, ctx } = await fixture(t);
  for (const server of servers) server.close();
  env.ADCRAFT_URL = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_WEB_PORT;
  await record(dir, "api", process.pid);
  const { data } = await status(await ctx());
  assert.ok(Object.values(data.services).every((state) => state === "stopped"));
  assert.equal(data.stop_command, undefined);
});

test("stop removes dead records and limits its claim to services the skill started", async (t) => {
  const { dir, env, servers, ctx } = await fixture(t);
  for (const server of servers) server.close();
  env.ADCRAFT_URL = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_WEB_PORT;
  await Promise.all(["web", "api", "agent"].map(async (name) => record(dir, name, await deadPid())));
  const { summary, data } = await stop(await ctx());
  assert.deepEqual(data, { state: "ready", stopped: [], skipped: [] });
  assert.match(summary, /services.*skill.*already stopped/i);
  assert.deepEqual(await readdir(dir), []);
});

test("stop keeps live mismatched processes and replacement PID files", async (t) => {
  const { dir, env, ctx } = await fixture(t);
  env.ADCRAFT_URL = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_WEB_PORT;
  await record(dir, "web", await deadPid());
  await writeFile(join(dir, "web.pid"), String(process.pid));
  await record(dir, "api", process.pid);
  const { summary, data } = await stop(await ctx());
  assert.deepEqual(data, { state: "partial", stopped: [], skipped: ["web", "api"] });
  assert.match(summary, /could not safely stop/i);
  assert.equal(await readFile(join(dir, "web.pid"), "utf8"), String(process.pid));
  assert.deepEqual((await readdir(dir)).sort(), ["api.pid", "api.skill.json", "web.pid"]);
});

test("CLI stop fails clearly when ADCRAFT_URL points away from the selected folder", async (t) => {
  const { dir, repo, env, servers } = await fixture(t);
  await record(dir, "web", process.pid);
  await assert.rejects(promisify(execFile)(process.execPath, [cli, "stop", "--json"], {
    env: { ...process.env, ...env }, cwd: repo, windowsHide: true, timeout: 8000,
  }), (failure) => {
    assert.equal(failure.code, 1);
    const { error } = JSON.parse(failure.stdout);
    assert.match(error.message, /ADCRAFT_URL/);
    assert.match(error.message, /not stop|nothing was stopped/i);
    assert.ok(error.hint.includes(env.ADCRAFT_NATIVE_WEB_PORT));
    return true;
  });
  assert.ok(servers.every((server) => server.listening));
  assert.deepEqual((await readdir(dir)).sort(), ["web.pid", "web.skill.json"]);
});

test("stop checks the current checkout even when the URL overrides discovery", async (t) => {
  const { dir, env, ctx } = await fixture(t);
  delete env.ADCRAFT_REPO;
  await record(dir, "api", process.pid);
  await assert.rejects(stop(await ctx()), { code: "stop_target_mismatch" });
  assert.deepEqual((await readdir(dir)).sort(), ["api.pid", "api.skill.json"]);
});
