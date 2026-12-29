import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));

// Interrupt only the child CLI. Hold the final rename past its normal 150 ms exit timer.
const interrupt = `
  import fs from "node:fs/promises";
  import { basename } from "node:path";
  import { syncBuiltinESMExports } from "node:module";
  import { setTimeout as sleep } from "node:timers/promises";
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (basename(to) === "custom.pid") {
      process.emit("SIGINT");
      await sleep(350);
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-interrupt-"));
  t.after(async () => {
    await writeFile(join(dir, "done"), "");
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const url = "http://127.0.0.1:" + socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const env = { ...process.env, ADCRAFT_URL: url, ADCRAFT_REPO: dir, ADCRAFT_CONFIG_DIR: dir, ADCRAFT_NO_BROWSER: "1" };
  const service = `
    require("node:fs").writeFileSync("started", String(process.pid));
    const { existsSync } = require("node:fs");
    setInterval(() => { if (existsSync("done") || !existsSync("config.json")) process.exit(); }, 25);
    setTimeout(() => process.exit(), 35000);
  `;
  await writeFile(join(dir, "config.json"), JSON.stringify({ start_command: [process.execPath, "-e", service] }));
  const run = (...args) => spawnSync(process.execPath, [...args, "--json"], {
    env, cwd: dir, encoding: "utf8", windowsHide: true, timeout: 31000,
  });
  return { dir, run, url, env };
}

test("Ctrl+C during start finishes both ownership records so CLI stop can end the service", async (t) => {
  const { dir, run } = await fixture(t);
  const start = run("--import", "data:text/javascript," + encodeURIComponent(interrupt), cli, "start");
  assert.equal(start.status, 130, start.stdout + start.stderr);
  assert.equal(JSON.parse(start.stdout).error.code, "cancelled");
  const owner = JSON.parse(await readFile(join(dir, "custom.skill.json"), "utf8"));
  assert.equal(Number(await readFile(join(dir, "custom.pid"))), owner.pid);
  const stop = run(cli, "stop");
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.deepEqual(JSON.parse(stop.stdout).stopped, ["custom"]);
});

test("Ctrl+C reports the PID if recording fails and the API never opens its port", async (t) => {
  const { dir, run, url } = await fixture(t);
  const copy = join(dir, "scripts");
  await cp(dirname(cli), copy, { recursive: true });
  // Send the stand-in through the API recording path, without a real database.
  const stack = join(copy, "lib/stack.mjs");
  const source = await readFile(stack, "utf8");
  const code = source.replace("launch(ctx, name, spec,", `launch({ ...ctx, native: { ports: { api: ${new URL(url).port} } } }, "api", spec,`);
  assert.notEqual(code, source);
  await writeFile(stack, code);
  await mkdir(join(dir, "api.skill.json"));
  const signal = interrupt.replace("custom.pid", "api.skill.json").replace("sleep(350)", "sleep(1)");
  const start = run("--import", "data:text/javascript," + encodeURIComponent(signal), join(copy, "adcraft.mjs"), "start");
  const pid = Number(await readFile(join(dir, "started"), "utf8"));
  assert.equal(start.status, 130, start.stdout + start.stderr);
  const { error } = JSON.parse(start.stdout);
  assert.equal(error.code, "cancelled");
  assert.ok(error.message.includes(String(pid)), error.message);
  assert.match(error.message, /left running/);
  process.kill(pid, 0);
});

test("a custom command with no checkout keeps a plain, usable stop command", async (t) => {
  const { env, run } = await fixture(t);
  delete env.ADCRAFT_REPO;
  const start = run(cli, "start", "--wait-seconds", "0");
  assert.equal(start.status, 0, start.stderr + start.stdout);
  assert.match(JSON.parse(start.stdout).stop_command, /adcraft\.mjs" stop$/);
  const stop = run(cli, "stop");
  assert.deepEqual(JSON.parse(stop.stdout).stopped, ["custom"]);
});
