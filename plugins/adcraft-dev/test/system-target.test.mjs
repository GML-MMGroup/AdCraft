import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { startStack, stopStack } from "../../adcraft/skills/adcraft/scripts/lib/stack.mjs";

const cli = fileURLToPath(new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));
const run = promisify(execFile);
const windows = process.platform === "win32";
const api = `
  require("node:http").createServer((_, res) => res.writeHead(503).end(
    '{"detail":{"code":"v2_persistence_not_ready","stage":"lock"}}'
  )).listen(Number(process.env.ADCRAFT_NATIVE_API_PORT), "127.0.0.1");
  setTimeout(() => process.exit(), 25000);
`;

async function checkout(t, external = false, prefix = "AdCraft 副本 & O'Brien-") {
  const repo = await mkdtemp(join(tmpdir(), prefix));
  const dir = join(repo, "runtime-data/native");
  const env = { ...process.env, ADCRAFT_REPO: repo, ADCRAFT_NO_BROWSER: "1", ADCRAFT_CONFIG_DIR: join(repo, "settings") };
  const servers = [];
  let launcher;
  t.after(async () => {
    if (launcher) await stopStack(launcher);
    for (const server of servers) if (server.listening) server.close();
    await rm(repo, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const path of ["apps/api/pyproject.toml", "apps/api/agent/package.json", "apps/web/package.json"]) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), "");
  }
  await mkdir(dir, { recursive: true });
  const settings = [];
  for (const name of ["API", "WEB", "AGENT"]) {
    const server = createServer((_, res) => res.end('{"service":"AdCraft","status":"ok"}')).listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const key = "ADCRAFT_NATIVE_" + name + "_PORT";
    env[key] = String(server.address().port);
    settings.push(key + "=" + env[key]);
  }
  settings.push("ADCRAFT_NATIVE_AGENT_RUNTIME_TOKEN=" + "1".repeat(64));
  await writeFile(join(dir, "native.env"), settings.join("\n") + "\n");
  await Promise.all(servers.slice(external ? 1 : 0).map((s) => new Promise((done) => s.close(done))));
  env.ADCRAFT_URL = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_WEB_PORT;
  const address = "http://127.0.0.1:" + env.ADCRAFT_NATIVE_API_PORT;
  // A custom launch supplies real PID and ownership files for the API stand-in or a stale web record.
  const name = external ? "web" : "api";
  const startCommand = [process.execPath, "-e", external ? "setTimeout(() => {}, 25000)" : api];
  launcher = { env, config: { repo, dir, url: external ? env.ADCRAFT_URL : address, startCommand } };
  await startStack(launcher, { wait_seconds: external ? 0 : 4 });
  for (const suffix of [".pid", ".skill.json"]) await copyFile(join(dir, "custom" + suffix), join(dir, name + suffix));
  if (external) await stopStack(launcher);
  const opts = { env, cwd: tmpdir(), windowsHide: true, timeout: 10000 };
  const call = async (...args) => (await run(process.execPath, [cli, ...args], opts).catch((e) => e)).stdout;
  return { repo, env, opts, call, health: () => fetch(address + "/api/v2/health", { signal: AbortSignal.timeout(1500) }) };
}

async function paste(stop_command, target) {
  const shell = windows ? join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe") : "/bin/sh";
  const args = windows ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(stop_command, "utf16le").toString("base64")]
    : ["-c", stop_command];
  await run(shell, args, { ...target.opts, cwd: target.repo });
}

test("a pasted stop command targets the named checkout despite a different shell configuration", async (t) => {
  const [a, b] = await Promise.all([checkout(t), checkout(t)]);
  const { stop_command } = JSON.parse(await b.call("start", "--folder", join(a.repo, "apps/api"), "--json"));
  const file = join(b.env.ADCRAFT_CONFIG_DIR, "config.json");
  const settings = JSON.stringify({ repo: b.repo, url: b.env.ADCRAFT_URL });
  await writeFile(file, settings);
  await paste(stop_command, b);
  assert.equal((await b.health()).status, 503, "the shell's original installation must survive");
  await assert.rejects(a.health());
  assert.match(stop_command, /\bstop --folder\b/);
  assert.ok(stop_command.includes(a.repo.replaceAll("\\", "/")));
  assert.equal(await readFile(file, "utf8"), settings);
});

test("a pasted folder stays literal when its name includes a shell variable", async (t) => {
  const a = await checkout(t, false, "AdCraft $HOME-");
  const { stop_command } = JSON.parse(await a.call("status", "--json"));
  assert.match(stop_command, /--folder/);
  await paste(stop_command, a);
  await assert.rejects(a.health());
});

test("stop with a folder ignores addresses even when this shell cannot use them", async (t) => {
  const a = await checkout(t);
  const file = join(a.env.ADCRAFT_CONFIG_DIR, "config.json");
  await mkdir(a.env.ADCRAFT_CONFIG_DIR);
  const settings = JSON.stringify({ url: "https://unrelated.invalid" });
  await writeFile(file, settings);
  a.env.ADCRAFT_URL = "invalid address";
  const args = ["stop", "--folder", a.repo, "--json"];
  assert.deepEqual(JSON.parse(await a.call(...args)).stopped, ["api"]);
  delete a.env.ADCRAFT_URL;
  assert.deepEqual(JSON.parse(await a.call(...args)).stopped, []);
  assert.equal(await readFile(file, "utf8"), settings);
});

test("terminal installation advice never drops a required folder", async (t) => {
  const [a, b] = await Promise.all([checkout(t, true), checkout(t)]);
  const args = ["start", "--folder", a.repo];
  const { next } = JSON.parse(await b.call(...args, "--json"));
  assert.deepEqual(next[0].arguments, { install: true, folder: a.repo });
  const plain = await b.call(...args);
  assert.match(plain, /missing dependencies/i);
  const command = /^Next\s+(.+)$/m.exec(plain)?.[1];
  assert.ok(!command || command.includes("--folder"), command);
});

test("a dead web record does not conceal a running external API", async (t) => {
  const a = await checkout(t, true);
  const { summary } = JSON.parse(await a.call("stop", "--json"));
  assert.equal((await a.health()).status, 200);
  assert.doesNotMatch(summary, /AdCraft is not running/i);
  assert.match(summary, /API is still running.*no record of starting it/i);
  assert.ok(summary.includes(windows ? "scripts/stop-native-windows.ps1" : "scripts/stop-native-linux.sh"));
});
