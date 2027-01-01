import assert from "node:assert/strict";
import { exec } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { loadConfig } from "../../adcraft/skills/adcraft/scripts/lib/config.mjs";
import { inspectStack, stopStack } from "../../adcraft/skills/adcraft/scripts/lib/stack.mjs";
import { windowsJob } from "../windows-job.mjs";

const health = JSON.stringify({ status: "ok", service: "AdCraft", mode: "mock", items: [], defaults: {} });

async function startInChat(env, install) {
  const chat = windowsJob(env);
  try {
    return await chat.call("adcraft_start", { install, wait_seconds: 10 });
  } finally {
    await chat.close();
  }
}

// The native installer invokes Node as npm. Its local "ci" script can only install
// the stand-ins once the job that started the installer is gone.
const ci = `
  const fs = require("node:fs");
  const release = require("node:path").join(process.env.ADCRAFT_REPO, "release");
  setTimeout(() => process.exit(1), 12000).unref();
  const poll = setInterval(() => {
    if (!fs.existsSync(release)) return;
    clearInterval(poll);
    fs.renameSync("packages", "node_modules");
  }, 50);
`;
const agent = `
  const { AGENT_RUNTIME_INTERNAL_TOKEN, AGENT_RUNTIME_PORT } = process.env;
  if (!process.env.NO_PROXY?.split(",").includes("127.0.0.1")) process.exit(1);
  if ([...process.execArgv, ...process.argv].some(arg => arg.includes(AGENT_RUNTIME_INTERNAL_TOKEN))) process.exit(2);
  require("node:http").createServer((req, res) => {
    const valid = AGENT_RUNTIME_INTERNAL_TOKEN && req.headers.authorization === "Bearer " + AGENT_RUNTIME_INTERNAL_TOKEN;
    if (!valid) return res.writeHead(401).end('{"code":"agent_internal_auth_failed"}');
    res.end('{"status":"ready"}');
  }).listen(Number(AGENT_RUNTIME_PORT), "127.0.0.1");
  setTimeout(() => process.exit(), 20000);
`;
const vite = `
  import http from "node:http";
  export function createServer({ server }) {
    return {
      listen() {
        http.createServer((req, res) => res.end(req.url === "/" ? "<title>AdCraft</title>" : ${JSON.stringify(health)}))
          .listen(server.port, server.host);
        setTimeout(() => process.exit(), 20000);
      },
      printUrls() {},
    };
  }
`;

const windows = { skip: process.platform !== "win32" || !process.versions.node.startsWith("22."), timeout: 45000 };

async function fixture(t, installed = true) {
  const repo = await mkdtemp(join(tmpdir(), "adcraft native job 本地-"));
  const [api, runtime, web] = await Promise.all(["api", "agent", "web"].map(async () => {
    const server = createServer((req, res) => res.end(health)).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return { server, port: String(server.address().port) };
  }));
  const inherited = [
    "APPDATA", "COMSPEC", "LOCALAPPDATA", "PATH", "PATHEXT", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR",
  ];
  const env = {
    ...Object.fromEntries(inherited.map((key) => [key, process.env[key]])),
    ADCRAFT_NO_BROWSER: "1", ADCRAFT_REPO: repo, ADCRAFT_CONFIG_DIR: join(repo, "config"),
    ADCRAFT_URL: "http://127.0.0.1:" + web.port, ADCRAFT_NATIVE_WEB_PORT: web.port,
    ADCRAFT_NATIVE_AGENT_PORT: runtime.port, ADCRAFT_NATIVE_API_PORT: api.port, npm_config_offline: "true",
  };
  const files = {
    "config/config.json": JSON.stringify({ tools: { node: process.execPath, npm: process.execPath } }),
    "apps/api/pyproject.toml": "", "apps/api/agent/package.json": "{}", "apps/web/package.json": "{}",
    "apps/api/agent/ci": ci, "apps/api/agent/src/main.ts": agent,
    "apps/api/agent/packages/tsx/package.json": '{"main":"index.js"}', "apps/api/agent/packages/tsx/index.js": "",
    "apps/web/ci": ci, "apps/web/packages/vite/package.json": '{"type":"module","exports":"./bin/vite.js"}',
    "apps/web/packages/vite/bin/vite.js": vite,
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, name)), { recursive: true });
    await writeFile(join(repo, name), content);
  }
  await mkdir(join(repo, "scripts"));
  for (const name of ["deploy-native-windows.ps1", "native-windows-common.ps1"]) {
    await copyFile(new URL("../../../scripts/" + name, import.meta.url), join(repo, "scripts", name));
  }
  await Promise.all([runtime, web].map(({ server }) => new Promise((resolve) => server.close(resolve))));
  if (installed) {
    for (const app of ["apps/api/agent", "apps/web"]) {
      await rename(join(repo, app, "packages"), join(repo, app, "node_modules"));
    }
  }
  const ctx = { env, cwd: repo, config: await loadConfig({ env }) };
  t.after(async () => {
    await stopStack(ctx);
    await rm(repo, { recursive: true, force: true, maxRetries: 5 });
  });
  return { repo, env, ctx, api: api.server };
}

test("native installer, agent and web survive their Windows jobs, leaving an existing API alone", windows, async (t) => {
  const { repo, env, ctx } = await fixture(t, false);
  const installation = await startInChat(env, true);
  assert.equal(installation.status, "installing");
  assert.deepEqual(installation.started, ["install"]);
  assert.match(installation.summary, /Installation keeps running after the chat closes/);
  assert.equal((await inspectStack(ctx)).status, "installing", "closing the job killed the installer");
  await writeFile(join(repo, "release"), "");
  const deadline = Date.now() + 8000;
  let progress;
  do {
    await sleep(150);
    progress = await inspectStack(ctx);
  } while (progress.status === "installing" && Date.now() < deadline);
  assert.equal(progress.status, "partial");
  const started = await startInChat(env, false);
  assert.deepEqual(started.started, ["agent", "web"]);
  assert.equal(started.status, "ready");
  assert.match(started.summary, /AdCraft keeps running after the chat closes/);
  const second = await startInChat(env, false);
  assert.equal(second.status, "ready");
  assert.deepEqual(second.started, []);
  assert.doesNotMatch(second.summary, /chat closes/);
  assert.equal((await inspectStack(ctx)).status, "ready", "closing the job killed a native service");
  // The user can paste the command anywhere, including a terminal in another folder.
  const { stdout } = await promisify(exec)(second.stop_command, { env, cwd: tmpdir(), windowsHide: true });
  assert.match(stdout, /Stopped web, agent\./);
  assert.deepEqual((await inspectStack(ctx)).services, { web: "stopped", agent: "stopped", api: "ready" });
});

test("a native database failure during startup ends the wait and blocks another launch", windows, async (t) => {
  const { repo, env, api } = await fixture(t);
  const marker = join(repo, "runtime-data/native/web.pid");
  api.removeAllListeners("request");
  api.on("request", (_, res) => {
    if (!existsSync(marker)) return res.end(health);
    res.writeHead(503).end('{"detail":{"code":"v2_persistence_not_ready","stage":"schema"}}');
  });
  const chat = windowsJob(env);
  try {
    for (const started of [["agent", "web"], []]) {
      const result = await chat.request("adcraft_start", { wait_seconds: 6 });
      assert.equal(result.state, "failed");
      assert.equal(result.stage, "schema");
      assert.deepEqual(result.started, started);
      assert.ok(result.warnings.join(" ").includes(join(repo, "runtime-data", "native", "api.err.log")));
      assert.match(result.stop_command, /^node "[^"]+\/adcraft\.mjs" stop --folder "[^"]+"$/);
      assert.ok(result.stop_command.endsWith('"' + repo.replaceAll("\\", "/") + '"'));
      if (started.length) assert.match(result.summary, /started agent.*web/i);
    }
  } finally {
    await chat.close();
  }
});

test("a failed Windows start names only the sibling it started and continues on retry", windows, async (t) => {
  const { repo, env, ctx } = await fixture(t);
  const blocked = join(repo, "runtime-data/native/web.out.log");
  await mkdir(blocked, { recursive: true });
  const chat = windowsJob(env);
  try {
    const { error } = await chat.request("adcraft_start", { wait_seconds: 5 });
    assert.equal(error.code, "start_failed");
    assert.match(error.message, /started.*agent/i);
    assert.doesNotMatch(error.message, /\bapi\b/i);
    assert.match(error.message, /next start.*missing/i);
  } finally {
    await chat.close();
  }
  assert.equal((await inspectStack(ctx)).services.agent, "ready");
  await rm(blocked, { recursive: true });
  assert.deepEqual((await startInChat(env, false)).started, ["web"]);
});

test("the Windows helper reads mixed-case port variables on first start", windows, async (t) => {
  const { repo, env, ctx } = await fixture(t);
  // A regression must never probe a real default port, even on the failing run.
  const copy = join(repo, "plugin");
  await cp(new URL("../../adcraft/skills/adcraft/scripts/", import.meta.url), copy, { recursive: true });
  const file = join(copy, "lib/stack.mjs");
  const source = await readFile(file, "utf8");
  const safe = source.replace("web: 5189", "web: " + env.ADCRAFT_NATIVE_AGENT_PORT);
  assert.notEqual(safe, source);
  await writeFile(file, safe);
  const vars = { ...env, adcraft_native_web_port: env.ADCRAFT_NATIVE_WEB_PORT };
  delete vars.ADCRAFT_NATIVE_WEB_PORT;
  const chat = windowsJob(vars, join(copy, "adcraft.mjs"));
  try {
    assert.equal((await chat.call("adcraft_start", { wait_seconds: 5 })).web, env.ADCRAFT_URL);
    assert.equal((await inspectStack(ctx)).status, "ready");
  } finally {
    await chat.close();
  }
});
