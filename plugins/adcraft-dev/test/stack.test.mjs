import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  findEndpoints, inspectStack, startStack, stopStack,
} from "../../adcraft/skills/adcraft/scripts/lib/stack.mjs";

const local = (port) => `http://127.0.0.1:${port}`;
const health = JSON.stringify({ status: "ok", service: "AdCraft" });
const page = "<title>AdCraft AIGC Workspace</title>";

async function listener(t, handle) {
  const server = createServer(handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { server, port: server.address().port };
}

async function fixture(t, port, startCommand = null) {
  const cwd = await mkdtemp(join(tmpdir(), "adcraft stack-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "config");
  const config = { dir, repo: join(cwd, "repo"), url: local(port), startCommand };
  const env = { ...process.env, ADCRAFT_NO_BROWSER: "1", ADCRAFT_URL: config.url, ADCRAFT_CONFIG_DIR: dir };
  return { config, env, cwd };
}

async function custom(t, source) {
  const { server, port } = await listener(t);
  await new Promise((resolve) => server.close(resolve));
  const ctx = await fixture(t, port, [process.execPath, "-e", source]);
  await mkdir(ctx.config.repo);
  return ctx;
}

test("an explicit URL needs a real AdCraft health response and a real web page", async (t) => {
  let body = '{"status":"ok","service":"Another program"}';
  let index = "";
  const { port } = await listener(t, (req, res) => res.end(req.url === "/" ? index : body));
  const ctx = await fixture(t, port);
  const result = await inspectStack(ctx);
  assert.equal(result.status, "port_in_use");
  assert.deepEqual(result.conflicts, [{ service: "AdCraft", port }]);
  await assert.rejects(findEndpoints(ctx), { code: "adcraft_unreachable" });
  body = health;
  assert.deepEqual(await findEndpoints(ctx), { api: local(port), web: null });
  assert.equal((await inspectStack(ctx)).status, "partial");
  index = page;
  assert.equal((await startStack(ctx)).status, "ready");
  assert.deepEqual(await readdir(ctx.cwd), []);
});

test("foreign agent listener never receives a bearer token or causes service starts", async (t) => {
  const headers = [];
  const agent = await listener(t, (req, res) => {
    headers.push(req.headers.authorization);
    res.writeHead(401);
    res.end("Unauthorised");
  });
  const api = await listener(t, (_, res) => res.end(JSON.stringify({ status: "ok", service: "AdCraft", mode: "mock" })));
  const web = await listener(t, (req, res) => res.end(req.url === "/" ? page : health));
  const ctx = await fixture(t, web.port);
  Object.assign(ctx.env, {
    ADCRAFT_NATIVE_AGENT_PORT: String(agent.port),
    ADCRAFT_NATIVE_API_PORT: String(api.port),
    ADCRAFT_NATIVE_WEB_PORT: String(web.port),
  });
  for (const [dir, file] of [["api", "pyproject.toml"], ["api/agent", "package.json"], ["web", "package.json"]]) {
    const path = join(ctx.config.repo, "apps", dir);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, file), "");
  }
  const result = await startStack(ctx);
  assert.equal(result.status, "port_in_use");
  assert.equal(result.mock, true, "native discovery keeps the API's director mode");
  assert.deepEqual(result.conflicts, [{ service: "agent", port: agent.port }]);
  assert.deepEqual(headers, [undefined]);
  assert.deepEqual(await readdir(ctx.config.repo), ["apps"]);
});

test("a failed custom start reports useful diagnostics without secrets", async (t) => {
  const ctx = await custom(t, `
    console.error("Missing dependency.");
    console.error("Authorization: Bearer hidden1");
    console.error("USER_API_KEY=hidden2");
    console.error("sk-hidden3");
    console.error("agent_runtime_internal_token=hidden4");
    process.exit(1);
  `);
  const before = Date.now();
  await assert.rejects(startStack(ctx), (error) => {
    assert.equal(error.code, "start_failed");
    assert.match(error.details.log, /Missing dependency/);
    assert.doesNotMatch(JSON.stringify(error), /hidden/);
    return true;
  });
  assert.ok(Date.now() - before < 10000);
});

test("two hosts launch a custom service once, it outlives both, stop checks birth identity", async (t) => {
  const ctx = await custom(t, `
    require("node:fs").appendFileSync(process.env.ADCRAFT_CONFIG_DIR + "/launches", "x");
    const server = require("node:http").createServer((req, res) => res.end(
      req.url === "/" ? ${JSON.stringify(page)} : ${JSON.stringify(health)}
    ));
    setTimeout(() => server.listen(Number(new URL(process.env.ADCRAFT_URL).port), "127.0.0.1"), 1250);
    setTimeout(() => process.exit(), 30000).unref();
  `);
  const module = new URL("../../adcraft/skills/adcraft/scripts/lib/stack.mjs", import.meta.url);
  const script = `import { startStack } from "${module.href}";
    const ctx = { ...JSON.parse(process.env.TEST_STACK_CONTEXT), env: process.env };
    const result = await startStack(ctx, { wait_seconds: 12 });
    console.log(JSON.stringify(result));`;
  const host = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ctx.cwd, windowsHide: true, timeout: 20000,
      env: { ...ctx.env, TEST_STACK_CONTEXT: JSON.stringify({ cwd: ctx.cwd, config: ctx.config }) },
    });
    return JSON.parse(stdout);
  };
  try {
    const results = await Promise.all([host(), host()]);
    assert.deepEqual(results.map((result) => result.status), ["ready", "ready"]);
    assert.equal((await startStack(ctx)).status, "ready");
    assert.equal(await readFile(join(ctx.config.dir, "launches"), "utf8"), "x");
    const record = join(ctx.config.dir, "custom.skill.json");
    const original = await readFile(record, "utf8");
    try {
      await writeFile(record, JSON.stringify({ ...JSON.parse(original), identity: "0".repeat(64) }));
      assert.deepEqual(await stopStack(ctx), { skipped: ["custom"], stopped: [] });
      assert.equal((await inspectStack(ctx)).status, "ready");
    } finally {
      await writeFile(record, original);
    }
  } finally {
    const result = await stopStack(ctx);
    assert.deepEqual(result, { stopped: ["custom"], skipped: [] });
  }
  assert.equal((await inspectStack(ctx)).status, "stopped");
});

test("services keep the provider proxy and merge both bypass lists without changing the host", async (t) => {
  const ctx = await custom(t, `
    const { NO_PROXY, no_proxy, HTTP_PROXY, HTTPS_PROXY } = process.env;
    require("node:fs").writeFileSync("proxy.json", JSON.stringify({ NO_PROXY, no_proxy, HTTP_PROXY, HTTPS_PROXY }));
    require("node:http").createServer((req, res) => res.end(req.url === "/" ? ${JSON.stringify(page)} : ${JSON.stringify(health)}))
      .listen(Number(new URL(process.env.ADCRAFT_URL).port), "127.0.0.1");
    setTimeout(() => process.exit(), 10000).unref();
  `);
  const dead = local(9);
  Object.assign(ctx.env, { NO_PROXY: "example.org, localhost", no_proxy: "internal.example,example.org", HTTP_PROXY: dead, HTTPS_PROXY: dead });
  if (process.platform === "win32") ctx.env.No_Proxy = "mixed.example";
  try {
    assert.equal((await startStack(ctx)).status, "ready");
    const env = JSON.parse(await readFile(join(ctx.config.repo, "proxy.json"), "utf8"));
    for (const list of [env.NO_PROXY, env.no_proxy]) {
      const expected = ["127.0.0.1", "::1", "example.org", "internal.example", "localhost"];
      if (process.platform === "win32") expected.push("mixed.example");
      assert.deepEqual(list.split(",").sort(), expected);
    }
    assert.equal(env.HTTP_PROXY, dead);
    assert.equal(env.HTTPS_PROXY, dead);
    assert.equal(ctx.env.NO_PROXY, "example.org, localhost");
    assert.equal(ctx.env.no_proxy, "internal.example,example.org");
  } finally {
    await stopStack(ctx);
  }
});

test("cancelled checks make no changes", async (t) => {
  const ctx = await custom(t, "process.exit(1)");
  ctx.signal = AbortSignal.abort();
  await assert.rejects(startStack(ctx), { code: "cancelled" });
  await assert.rejects(inspectStack(ctx), { code: "cancelled" });
  assert.deepEqual(await readdir(ctx.cwd), ["repo"]);
});

test("a brief Windows denial of PID replacement still publishes both records", {
  skip: process.platform !== "win32",
}, async (t) => {
  const ctx = await custom(t, `
    const fs = require("node:fs");
    const dir = process.env.ADCRAFT_CONFIG_DIR;
    const poll = setInterval(() => {
      if (!fs.existsSync(dir + "/custom.skill.json")) return;
      clearInterval(poll);
      setTimeout(() => fs.rmdirSync(dir + "/custom.pid"), 100);
    }, 20);
    setTimeout(() => process.exit(), 10000);
  `);
  const dir = ctx.config.dir;
  await mkdir(join(dir, "custom.pid"), { recursive: true });
  try {
    assert.deepEqual((await startStack(ctx, { wait_seconds: 0 })).started, ["custom"]);
    const record = JSON.parse(await readFile(join(dir, "custom.skill.json"), "utf8"));
    assert.equal(Number(await readFile(join(dir, "custom.pid"))), record.pid);
  } finally {
    await stopStack(ctx);
  }
});

async function failedPublication(t, blocked, cancel = false) {
  const { server, port } = await listener(t);
  await new Promise((done) => server.close(done));
  const { cwd, env } = await fixture(t, port);
  // Exercise rollback with a Node stand-in in place of Python and a real database.
  const copy = join(cwd, "lib");
  await cp(new URL("../../adcraft/skills/adcraft/scripts/lib/", import.meta.url), copy, { recursive: true });
  const file = join(copy, "stack.mjs");
  await appendFile(file, "\nexport { launch };\n");
  const { launch } = await import(pathToFileURL(file));
  await mkdir(join(cwd, blocked));
  const source = `
    const fs = require("node:fs");
    setInterval(() => { if (fs.existsSync("quit")) process.exit(); }, 30);
    setTimeout(() => require("node:http").createServer((req, res) => {
      fs.writeFileSync("answered", String(process.pid));
      res.writeHead(503).end('{"detail":{"code":"v2_persistence_not_ready","stage":"schema"}}');
    }).listen(${port}, "127.0.0.1"), ${cancel ? 2500 : 1300});
    setTimeout(() => process.exit(), 6000);
  `;
  try {
    const ctx = { dir: cwd, native: { ports: { api: port } } };
    if (cancel) ctx.signal = AbortSignal.timeout(1900);
    await assert.rejects(launch(ctx, "api", {
      cmd: process.execPath, args: ["-e", source], cwd, env,
    }), { code: "start_failed" });
    const pid = Number(await readFile(join(cwd, "answered"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await writeFile(join(cwd, "quit"), "");
  }
}

test("a PID publication failure cannot interrupt the API before its first HTTP response", async (t) => {
  await failedPublication(t, "api.pid");
});

test("cancelling a failed owner write still waits for API preparation and rolls back", async (t) => {
  await failedPublication(t, "api.skill.json", true);
});

test("shared instance supports discovery without starting services", { skip: !process.env.ADCRAFT_TEST_URL }, async (t) => {
  const ctx = await fixture(t, 0);
  ctx.config.url = process.env.ADCRAFT_TEST_URL;
  const result = await findEndpoints(ctx);
  assert.equal(result.api, new URL(ctx.config.url).origin);
  assert.equal((await inspectStack(ctx)).status, result.web ? "ready" : "partial");
  assert.deepEqual(await readdir(ctx.cwd), []);
});

test("a custom launcher still discovers a running stack on the configured native ports", async (t) => {
  const { port } = await listener(t, (req, res) => res.end(req.url === "/" ? page : health));
  const ctx = await fixture(t, port, [process.execPath, "-e", "process.exit(9)"]);
  await mkdir(ctx.config.repo);
  ctx.config.url = null;
  delete ctx.env.ADCRAFT_URL;
  Object.assign(ctx.env, {
    ADCRAFT_NATIVE_WEB_PORT: String(port),
    ADCRAFT_NATIVE_AGENT_PORT: "18206", ADCRAFT_NATIVE_API_PORT: "18207",
  });
  assert.equal((await startStack(ctx)).status, "ready");
  assert.deepEqual(await readdir(ctx.cwd), ["repo"]);
});

test("a Windows PowerShell custom command reports its actual failure through the log", {
  skip: process.platform !== "win32",
}, async (t) => {
  const ctx = await custom(t, "");
  ctx.config.startCommand = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
    "Write-Output 'Launcher failed intentionally.'; exit 5"];
  await assert.rejects(startStack(ctx, { wait_seconds: 3 }), (error) => {
    assert.equal(error.code, "start_failed");
    assert.match(error.details.log, /Launcher failed intentionally/);
    return true;
  });
});
