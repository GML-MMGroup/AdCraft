// scripts/ starts AdCraft for a person at a terminal. Its helpers run here in a throw-away folder with stand-ins.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

const windows = process.platform === "win32";
// On Windows "bash" is usually WSL, which is somebody's Linux installation. Name another one to run these tests there.
const bash = windows ? process.env.ADCRAFT_TEST_BASH : "/bin/bash";
const onWindows = { skip: !windows, timeout: 90_000 };
const onLinux = { skip: !bash, timeout: 60_000 };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "adcraft launcher 启动-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await cp(new URL("../../../scripts/", import.meta.url), join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "runtime-data/native"), { recursive: true });
  return root;
}

const run = (file, args, cwd, env = {}) => new Promise((resolve) => {
  const started = Date.now();
  execFile(file, args, { cwd, env: { ...process.env, ...env }, windowsHide: true, timeout: 80_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code : 0, text: stdout + stderr, stdout: stdout.trim(), seconds: (Date.now() - started) / 1000 });
  });
});

const shell = join(process.env.SystemRoot ?? "", "System32/WindowsPowerShell/v1.0/powershell.exe");
const script = (root, file, env) => run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], root, env);

async function powershell(root, helpers, lines, env) {
  const file = join(root, "run.ps1");
  // Windows PowerShell needs the mark to read UTF-8.
  await writeFile(file, "\ufeff" + ["[Console]::OutputEncoding = [Text.UTF8Encoding]::new()", `. ./scripts/${helpers}`, ...lines].join("\n"));
  return script(root, file, env);
}

const native = (root, lines, env) => powershell(root, "native-windows-common.ps1", lines, env);
const docker = (root, lines, env) => powershell(root, "windows-common.ps1", lines, env);
const linux = (root, lines) => run(bash, ["-c", ["source scripts/lib/native-linux-common.sh", "sleep() { :; }", ...lines].join("\n")], root,
  { PATH: dirname(bash) + delimiter + process.env.PATH });

async function service(t, unready) {
  let asked = 0;
  const server = createServer((_, res) => res.writeHead(asked++ < unready ? 503 : 200).end());
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  return { url: "http://127.0.0.1:" + server.address().port, asked: () => asked };
}

const nobody = "http://127.0.0.1:9";

test("the native launcher uses the first of several matching tools", onWindows, async (t) => {
  const root = await fixture(t);
  // npm comes as npm.cmd and npm in one folder, and a second Node.js adds another pair.
  for (const folder of ["first", "second"]) {
    await mkdir(join(root, folder));
    for (const name of ["adcraft-tool.cmd", "adcraft-tool"]) await writeFile(join(root, folder, name), "@exit /b 0");
  }
  const PATH = [join(root, "first"), join(root, "second"), process.env.PATH].join(delimiter);
  const found = await native(root, ["Get-AdCraftNativeCommandPath 'adcraft-tool' 'hint'"], { PATH });
  assert.equal(found.stdout, join(root, "first", "adcraft-tool.cmd"), found.text);
  const missing = await native(root, ["Get-AdCraftNativeCommandPath 'adcraft-none' 'Install it first.'"]);
  assert.equal(missing.code, 1);
  assert.match(missing.text, /adcraft-none.*Install it first\./s);
});

test("the native launcher waits for a service that needs a moment", onWindows, async (t) => {
  const root = await fixture(t);
  const { url, asked } = await service(t, 2);
  const waited = await native(root, [`Wait-AdCraftNativeUrl 'API' '${url}'`]);
  assert.equal(waited.code, 0, waited.text);
  assert.match(waited.text, /\[API\] 服务已就绪/);
  assert.equal(asked(), 3);
});

test("the native launcher stops waiting when the service has ended", onWindows, async (t) => {
  const root = await fixture(t);
  const ended = await native(root, [
    "$service = Start-Process -FilePath $env:NODE -ArgumentList '-e', '0' -WindowStyle Hidden -PassThru",
    "Set-Content -LiteralPath $script:NativeAgentPidFile $service.Id",
    `Wait-AdCraftNativeUrl 'Agent' '${nobody}' @{} $script:NativeAgentPidFile`,
  ], { NODE: process.execPath });
  assert.equal(ended.code, 1);
  assert.match(ended.text, /Agent.*已退出/s);
  assert.ok(ended.seconds < 60, `gave up after ${ended.seconds} s`);
});

test("the native launcher stops waiting when only the API's reloader is left", onWindows, async (t) => {
  const root = await fixture(t);
  for (const line of [
    "ERROR:    Application startup failed. Exiting.",
    "Process SpawnProcess-1:",
    "V2 persistence bootstrap failed: code=v2_migration_failed stage=schema",
  ]) {
    const failed = await native(root, [
      "Set-Content -LiteralPath $script:NativeApiPidFile $PID",
      `Set-Content -LiteralPath $script:NativeApiErrorLog 'INFO:     Started reloader process', '${line}'`,
      `Wait-AdCraftNativeUrl 'API' '${nobody}' @{} $script:NativeApiPidFile $script:NativeApiErrorLog`,
    ]);
    assert.equal(failed.code, 1, line);
    assert.match(failed.text, /API.*启动失败/s, line);
  }
});

test("a failed Windows launcher shows the logs", onWindows, async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "runtime-data/native/agent.err.log"), "the reason is in this log\n");
  // The folder holds no project, so the first stage fails before anything is installed, stopped or started.
  const failed = await script(root, join(root, "scripts/deploy-native-windows.ps1"));
  assert.equal(failed.code, 1);
  assert.match(failed.text, /ERROR/);
  assert.match(failed.text, /the reason is in this log/);
});

test("the Docker launcher reads back the state it has written", onWindows, async (t) => {
  const root = await fixture(t);
  const state = await docker(root, [
    "Write-AdCraftState 8080", "$first = Read-AdCraftState", "Get-AdCraftUrl",
    "Write-AdCraftState 8081", "$second = Read-AdCraftState", "Get-AdCraftUrl",
    "$first.ADCRAFT_AGENT_RUNTIME_TOKEN -eq $second.ADCRAFT_AGENT_RUNTIME_TOKEN",
  ]);
  assert.equal(state.code, 0, state.text);
  assert.deepEqual(state.stdout.split(/\r?\n/), ["http://127.0.0.1:8080", "http://127.0.0.1:8081", "True"]);
  await writeFile(join(root, "runtime-data/deployment.env"), "ADCRAFT_PORT=8080\n");
  const damaged = await docker(root, ["Read-AdCraftState"]);
  assert.match(damaged.text, /deployment\.env 缺少字段/);
});

test("the Docker launcher waits for its containers and reports one that has stopped", onWindows, async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin/docker.cmd"), `@"${process.execPath}" "${join(root, "bin/docker.mjs")}" %*`);
  await writeFile(join(root, "bin/docker.mjs"), `
    import fs from "node:fs";
    const [command] = process.argv.slice(2), name = process.argv.at(-1);
    if (command === "compose") console.log("id-" + name);
    else {
      fs.appendFileSync("asked", "x");
      const count = fs.readFileSync("asked", "utf8").length;
      console.log(count > 3 ? process.env.LATER : "starting");
    }
  `);
  await writeFile(join(root, "compose.yaml"), "");
  const wait = (LATER) => docker(root, ["Write-AdCraftState 8080", "Wait-AdCraftServices"],
    { LATER, PATH: join(root, "bin") + delimiter + process.env.PATH });
  const ready = await wait("healthy");
  assert.equal(ready.code, 0, ready.text);
  assert.match(ready.text, /已全部健康/);
  assert.equal((await readFile(join(root, "asked"), "utf8")).length, 6);
  await rm(join(root, "asked"));
  const stopped = await wait("exited");
  assert.equal(stopped.code, 1);
  assert.match(stopped.text, /agent=exited/);
});

test("the Linux launcher waits for a slow service and stops when it has ended", onLinux, async (t) => {
  const root = await fixture(t);
  const ready = await linux(root, [
    "asked=0", "curl() { (( ++asked > 3 )); }", "echo $$ > pid", "native_wait_for_url API http://x '' pid log", "echo asked $asked",
  ]);
  assert.equal(ready.code, 0, ready.text);
  assert.match(ready.text, /\[API\] 服务已就绪[^]*asked 4/);
  const ended = await linux(root, ["curl() { return 7; }", "( exit 3 ) & echo $! > pid", "native_wait_for_url Agent http://x '' pid log"]);
  assert.equal(ended.code, 1, ended.text);
  assert.match(ended.text, /Agent.*已退出/);
  const failed = await linux(root, [
    "curl() { return 7; }", "echo $$ > pid", "echo 'ERROR:    Application startup failed. Exiting.' > log",
    "native_wait_for_url API http://x '' pid log",
  ]);
  assert.equal(failed.code, 1, failed.text);
  assert.match(failed.text, /API.*启动失败/);
});
