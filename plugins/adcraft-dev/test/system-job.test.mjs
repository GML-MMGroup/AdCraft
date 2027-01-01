import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { startStack } from "../../adcraft/skills/adcraft/scripts/lib/stack.mjs";
import { cliStartInJob, windowsJob } from "../windows-job.mjs";

const entry = fileURLToPath(new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));
const windows = { skip: process.platform !== "win32", timeout: 25000 };
const page = "<title>AdCraft</title>";
const health = JSON.stringify({ status: "ok", service: "AdCraft", mode: "mock", items: [], defaults: {} });

const standIn = `
  import { existsSync, renameSync, writeFileSync } from "node:fs";
  import { createServer } from "node:http";
  const { ADCRAFT_URL: url, ADCRAFT_OPEN_URL: target } = process.env;
  if (target && target !== url + "/projects") process.exit(1);
  if (existsSync("started")) process.exit(1);
  writeFileSync("starting", String(process.pid), { flag: "wx" });
  renameSync("starting", "started");
  if (!target && !existsSync("preparing")) {
    createServer((req, res) => res.end(req.url === "/" ? ${JSON.stringify(page)} : ${JSON.stringify(health)}))
      .listen(Number(new URL(url).port), "127.0.0.1");
  }
  setInterval(() => { if (existsSync("done")) process.exit(); }, 30);
  setTimeout(() => process.exit(), 20000);
`;

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(check, why, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, why);
    await sleep(15);
  }
}

async function fixture(t, { browser = false, refuse = false, dropReply = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft job 画布-"));
  const server = createServer((req, res) => res.end(req.url === "/" ? page : health));
  const hosts = [];
  const mark = join(dir, "started");
  const pid = async () => Number(await readFile(mark, "utf8"));
  t.after(async () => {
    await Promise.all(hosts.map((host) => host.close()));
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await writeFile(join(dir, "done"), "");
    if (existsSync(mark)) {
      const child = await pid();
      await until(() => !alive(child), "stand-in did not stop");
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = {
    ...process.env, ADCRAFT_CONFIG_DIR: dir, ADCRAFT_REPO: dir, ADCRAFT_NO_BROWSER: "1",
    ADCRAFT_URL: "http://127.0.0.1:" + server.address().port,
  };
  await writeFile(join(dir, "stand-in.mjs"), standIn);
  let script = entry;
  const copy = join(dir, "scripts");
  if (browser || refuse || dropReply) {
    await cp(dirname(entry), copy, { recursive: true });
    script = join(copy, "adcraft.mjs");
  }
  if (dropReply) {
    const file = join(copy, "lib/stack.mjs");
    const source = await readFile(file, "utf8");
    const send = "socket.end(JSON.stringify({ result })";
    assert.ok(source.includes(send));
    await writeFile(file, source.replace(send, "return socket.end(); " + send));
  }
  if (refuse) {
    const file = join(copy, "lib/stack.mjs");
    const source = await readFile(file, "utf8");
    const command = "Invoke-CimMethod -ClassName Win32_Process";
    assert.ok(source.includes(command));
    await writeFile(file, source.replace(command, "Invoke-CimMethod -ClassName Missing_AdCraft_Test_Class"));
  }
  if (browser) {
    // Substitute the final browser command in an isolated copy before enabling launch.
    const file = join(copy, "lib/browser.mjs");
    const source = await readFile(file, "utf8");
    const command = "Start-Process -FilePath $env:ADCRAFT_OPEN_URL";
    assert.ok(source.includes(command));
    const stub = "Start-Process -WindowStyle Hidden -FilePath $env:ADCRAFT_TEST_NODE " +
      "-ArgumentList 'stand-in.mjs' -WorkingDirectory $env:ADCRAFT_CONFIG_DIR";
    await writeFile(file, source.replace(command, stub));
    assert.doesNotMatch(await readFile(file, "utf8"), /Start-Process.*ADCRAFT_OPEN_URL/);
    env.ADCRAFT_TEST_NODE = process.execPath;
    env.ADCRAFT_NO_BROWSER = "0";
  } else {
    await new Promise((resolve) => server.close(resolve));
    await writeFile(join(dir, "config.json"), JSON.stringify({ start_command: [process.execPath, "stand-in.mjs"] }));
  }

  function host() {
    const handle = windowsJob(env, script);
    hosts.push(handle);
    return handle;
  }
  async function stop() {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, "stop", "--json"], {
      env, cwd: dir, windowsHide: true, timeout: 8000,
    });
    assert.deepEqual(JSON.parse(stdout).stopped, ["custom"]);
    const child = await pid();
    await until(() => !alive(child), "stop did not end the service");
  }
  async function started() {
    await until(() => existsSync(mark), "the stand-in did not start", 9000);
    return pid();
  }
  return { dir, env, host, stop, started };
}

test("the command line keeps the service inside the Windows job", windows, async (t) => {
  const f = await fixture(t);
  const result = await cliStartInJob(f.env);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.started, ["custom"]);
  assert.doesNotMatch(result.summary, /chat closes/i);
  const pid = await f.started();
  await until(() => !alive(pid), "the CLI service outlived its job");
});

test("an MCP service survives its Windows job, is reused by another chat and stops from the CLI", windows, async (t) => {
  const f = await fixture(t);
  const first = f.host();
  const started = await first.call("adcraft_start", { wait_seconds: 8 });
  assert.equal(started.status, "ready");
  assert.deepEqual(started.started, ["custom"]);
  const pid = await f.started();
  await first.close();
  await sleep(200);
  assert.ok(alive(pid), "closing the job killed AdCraft");
  assert.match(started.summary, /keeps running after the chat closes/i);
  const second = f.host();
  const again = await second.call("adcraft_start", { wait_seconds: 8 });
  assert.equal(again.status, "ready");
  assert.deepEqual(again.started, []);
  assert.doesNotMatch(again.summary, /chat closes/i);
  await second.close();
  await f.stop();
});

test("closing the Windows job between spawn and publication leaves a stoppable service", windows, async (t) => {
  const f = await fixture(t);
  const host = f.host();
  host.send("adcraft_start", { wait_seconds: 8 });
  const pid = await f.started();
  const record = join(f.dir, "custom.skill.json");
  assert.equal(existsSync(record), false, "missed the spawn-to-publication window");
  await host.close();
  await until(() => existsSync(join(f.dir, "custom.pid")), "the service has no PID record");
  assert.equal(JSON.parse(await readFile(record, "utf8")).pid, pid);
  assert.ok(alive(pid));
  await f.stop();
});

test("a browser launched by MCP survives the Windows job that opened it", windows, async (t) => {
  const f = await fixture(t, { browser: true });
  const host = f.host();
  assert.equal((await host.call("adcraft_open", { page: "projects" })).opened, true);
  const pid = await f.started();
  await host.close();
  await sleep(200);
  assert.ok(alive(pid), "closing the job killed the browser stand-in");
});

test("when CIM refuses, MCP starts directly and warns once about the job", windows, async (t) => {
  const f = await fixture(t, { refuse: true });
  const host = f.host();
  const result = await host.call("adcraft_start", { wait_seconds: 8 });
  assert.equal(result.status, "ready");
  assert.doesNotMatch(result.summary, /keeps running/);
  const second = f.host();
  const status = await second.call("adcraft_status", {});
  for (const reply of [result, status]) {
    const warnings = reply.warnings?.filter((s) => /AdCraft stops when this app closes/i.test(s));
    assert.equal(warnings?.length, 1);
    assert.match(warnings[0], /keep .*app open until AdCraft is ready/i);
  }
  const pid = await f.started();
  await host.close();
  await until(() => !alive(pid), "the fallback service outlived its job");
  assert.doesNotMatch(JSON.stringify(await second.call("adcraft_status", {})), /app closes/i);
});

test("another chat sees the job warning before the fallback service opens its port", windows, async (t) => {
  const f = await fixture(t, { refuse: true });
  await writeFile(join(f.dir, "preparing"), "");
  const initial = await f.host().call("adcraft_start", { wait_seconds: 0 });
  const later = await f.host().call("adcraft_status", {});
  for (const result of [initial, later]) {
    assert.equal(result.status, "starting");
    assert.match(result.warnings?.join(" ") ?? "", /app closes.*keep .*app open until AdCraft is ready/i);
  }
});

test("a lost Windows reply still identifies services already recorded by this call", windows, async (t) => {
  const f = await fixture(t, { dropReply: true });
  const { error } = await f.host().request("adcraft_start", { wait_seconds: 0 });
  assert.equal(error.code, "start_failed");
  assert.match(error.message, /started.*custom/i);
  assert.match(error.message, /next start.*missing/i);
  await f.stop();
});

test("a refused CIM browser launch leaves the browser outside the job", windows, async (t) => {
  const f = await fixture(t, { browser: true, refuse: true });
  const result = await f.host().call("adcraft_open", { page: "projects" });
  assert.equal(result.opened, false);
  assert.match(result.warnings[0], /manually/);
  assert.equal(existsSync(join(f.dir, "started")), false);
});

test("the Windows launcher returns an immediate crash with a redacted log", windows, async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.dir, "stand-in.mjs"), 'console.error("Missing module.\\nAPI_KEY=hidden"); process.exit(1);');
  const before = Date.now();
  const result = await f.host().request("adcraft_start", { wait_seconds: 15 });
  assert.equal(result.error.code, "start_failed");
  assert.match(result.error.details.log, /Missing module/);
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
  assert.ok(Date.now() - before < 10000);
});

test("a failed PID write does not leave a service running without ownership", windows, async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.dir, "custom.pid"));
  const result = await f.host().request("adcraft_start", { wait_seconds: 8 });
  const pid = await f.started();
  await until(() => !alive(pid), "the unpublished service is still running");
  assert.equal(result.error.code, "start_failed");
  assert.match(result.error.message, /record/);
  assert.equal(existsSync(join(f.dir, "custom.skill.json")), false);
});

test("cancelling a dispatched Windows start ends the wait and still publishes ownership", windows, async (t) => {
  const f = await fixture(t);
  const session = await createSession({ env: f.env, mcp: true });
  const controller = new AbortController();
  const ctx = session.context({ signal: controller.signal, progress: () => controller.abort() });
  await assert.rejects(startStack(ctx), { code: "cancelled" });
  await f.started();
  await f.stop();
});
