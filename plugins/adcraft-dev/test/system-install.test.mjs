import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { dependencies, installer } from "../../adcraft/skills/adcraft/scripts/lib/config.mjs";
import { start, status } from "../../adcraft/skills/adcraft/scripts/lib/ops/system.mjs";

const windows = process.platform === "win32";
const script = windows ? "deploy-native-windows.ps1" : "deploy-native-linux.sh";
const common = windows ? "native-windows-common.ps1" : "lib/native-linux-common.sh";

async function fixture(t) {
  const repo = await mkdtemp(join(tmpdir(), "adcraft install-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const name of [script, common]) {
    const file = join(repo, "scripts", name);
    await mkdir(dirname(file), { recursive: true });
    await copyFile(new URL("../../../scripts/" + name, import.meta.url), file);
  }
  const dir = join(repo, "settings");
  const env = {
    ...process.env, ADCRAFT_REPO: repo, ADCRAFT_NO_BROWSER: "1", ADCRAFT_CONFIG_DIR: dir,
    npm_config_offline: "true", UV_OFFLINE: "1",
  };
  // Use node as the npm executable. "npm ci" runs our local ci file with no package manager or network.
  const config = { repo, dir, tools: { node: process.execPath, npm: process.execPath, uv: process.execPath } };
  return { env, config, cwd: repo };
}

test("each native dependency stage excludes deployment, unrelated installs and token rotation", async (t) => {
  const ctx = await fixture(t);
  for (const service of ["api", "agent", "web"]) {
    const { args } = await installer(ctx, { ...ctx.config.tools, install: [service] });
    const command = args.at(-1);
    assert.match(command, service === "api" ? /\bsync\b/ : /\bci --progress=true/);
    assert.equal((command.match(/(?:NativeStage|native_stage) [345] 8/g) || []).length, 1);
    assert.doesNotMatch(command, /native_stop_process|Stop-AdCraftNativeProcess|native_write_state|Write-AdCraftNativeState|native_open_browser|Start-Process/);
    assert.match(command, /AdCraft dependencies installed\./);
  }
  await writeFile(join(ctx.config.repo, "scripts", script), "unexpected format");
  await assert.rejects(installer(ctx, { install: ["web"] }), { code: "installer_unavailable" });
});

test("configured node works without PATH, and dependency checks only inspect missing services", async (t) => {
  const ctx = await fixture(t);
  for (const key of Object.keys(ctx.env)) if (key.toUpperCase() === "PATH") delete ctx.env[key];
  const { missing, tools, prerequisites } = await dependencies(ctx, ["agent"]);
  assert.deepEqual(tools.install, ["agent"]);
  assert.match(missing[0], /tsx/);
  if (process.versions.node.startsWith("22.")) assert.equal(tools.node, process.execPath);
  else assert.notEqual(tools.node, process.execPath);
  if (!tools.node) assert.match(prerequisites[0], /Node.js 22.*https:/);
  assert.equal(tools.python, undefined);
});

test("a configured file that is not a program is passed over", async (t) => {
  const ctx = await fixture(t);
  const broken = join(ctx.config.repo, windows ? "broken.exe" : "broken");
  await writeFile(broken, "not a program", { mode: 0o755 });
  ctx.config.tools = { node: broken, ffmpeg: broken, ffprobe: broken };
  const { tools } = await dependencies(ctx, ["api", "agent", "web"]);
  for (const name of ["node", "ffmpeg", "ffprobe"]) assert.notEqual(tools[name], broken);
  assert.equal(Boolean(tools.ffmpeg), Boolean(tools.ffprobe));
});

async function pythonFixture(ctx) {
  const venv = join(ctx.config.repo, "apps/api/.venv");
  const site = join(venv, windows ? "Lib/site-packages" : "lib/python3.12/site-packages");
  const base = join(ctx.config.repo, "base/python.exe");
  const manifest = join(ctx.config.repo, "apps/api/pyproject.toml");
  for (const file of [join(venv, windows ? "Scripts/python.exe" : "bin/python"), base]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "not a program", { mode: 0o755 });
  }
  await writeFile(join(venv, "pyvenv.cfg"), `home = ${dirname(base)}\nversion_info = 3.12\n`);
  for (const name of ["uvicorn", "fastapi", "sqlalchemy", "alembic"]) {
    await mkdir(join(site, name), { recursive: true });
    await writeFile(join(site, name, "__init__.py"), "");
    await mkdir(join(site, name + "-1.0.dist-info"));
  }
  const project = `[project]
dependencies = [
  "uvicorn[standard]", "fastapi", "SQLAlchemy>=1,<3", 'alembic',
  "python-dotenv>=1.2.2",
  "conditional; sys_platform == 'linux'", # "ignored"
]
[dependency-groups]
dev = ["pytest"]`;
  await writeFile(manifest, project);
  return { site, base, manifest, project };
}

test("the Python environment is judged by its files, and nothing in the folder is run", async (t) => {
  const ctx = await fixture(t);
  const { site, base, manifest, project } = await pythonFixture(ctx);
  const install = async () => (await dependencies(ctx, ["api"])).tools.install;
  const dotenv = join(site, "python_dotenv-1.2.2.dist-info");
  await writeFile(dotenv, "");
  assert.deepEqual(await install(), ["api"], "only dist-info directories count");
  await rm(dotenv);
  await mkdir(dotenv);
  assert.deepEqual(await install(), []);
  if (windows) {
    await rm(base);
    assert.deepEqual(await install(), ["api"], "the interpreter behind the environment is gone");
    await writeFile(base, "");
  }
  await writeFile(manifest, project.replace("'alembic'", "'alembic', 'New.Package-X'"));
  assert.deepEqual(await install(), ["api"], "a new dependency after updating AdCraft");
  await mkdir(join(site, "new_package_x-1.0.dist-info"));
  assert.deepEqual(await install(), []);
  await rm(join(site, "fastapi-1.0.dist-info"), { recursive: true });
  assert.deepEqual(await install(), ["api"], "a package is missing");
});

test("npm packages from before an update of AdCraft are found by their files", async (t) => {
  const ctx = await fixture(t);
  const write = async (name, content) => {
    const file = join(ctx.config.repo, "apps/api/agent", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  };
  const check = async (install) => (await dependencies(ctx, ["agent"], [], install)).missing;
  const outdated = ["Agent npm packages (out of date)"];
  await write("node_modules/tsx/package.json", "{}");
  assert.deepEqual(await check(), [], "installed without lock files");

  const packages = { "": {}, "node_modules/model": { version: "1.0.0" } };
  const lock = (more) => write("package-lock.json", { packages: { ...packages, ...more } });
  await write("node_modules/.package-lock.json", { packages });
  await lock({ "node_modules/for-another-system": { version: "1.0.0", optional: true }, "node_modules/tool": { version: "1.0.0", dev: true } });
  assert.deepEqual(await check(), []);
  await lock({ "node_modules/new": { version: "1.0.0" } });
  assert.deepEqual(await check(), outdated, "a new package");
  await lock({ "node_modules/model": { version: "1.0.1" } });
  assert.deepEqual(await check(), [], "another version rarely matters, so it does not block a start");
  assert.deepEqual(await check(true), outdated, "with permission to download, it is brought up to date");
  await lock({});
  assert.deepEqual(await check(true), []);

  // patch-package changes an installed file, and neither lock file shows it.
  const model = "node_modules/model/index.js";
  await write(model, "start();\nold();\nend();\nfirst(a + b);\n");
  const patch = (...lines) => `diff --git a/${model} b/${model}\nindex 1..2 100644\n--- a/${model}\n+++ b/${model}\n@@ -1,3 +1,${lines.length + 2} @@\n`
    + [" start();", "-old();", ...lines.map((line) => "+" + line), " end();"].join("\n") + "\n";
  await write("patches/model+1.0.0.patch", patch("first(a + b);"));
  assert.deepEqual(await check(), outdated, "a patch that was never applied");
  await write(model, "start();\nfirst(a + b);\nend();\n");
  assert.deepEqual(await check(true), []);
  await write("patches/for-another-system+1.0.0.patch", patch("other();").replaceAll("/model/", "/for-another-system/"));
  assert.deepEqual(await check(true), [], "npm leaves out optional packages for other systems");
  await write("patches/model+1.0.0.patch", patch("first(a + b);", "", "second();").replaceAll("\n", "\r\n"));
  assert.deepEqual(await check(), outdated, "a patch that grew");
  await write(model, "start();\nfirst(a + b);\n\nsecond();\nend();\n");
  assert.deepEqual(await check(), []);
  await write("patches/model+1.0.0+001+first.patch", patch("replaced();"));
  assert.deepEqual(await check(), [], "a later patch has changed the same lines again");
  await rm(join(ctx.config.repo, "apps/api/agent", model));
  assert.deepEqual(await check(), outdated, "the patched file is gone");
});

async function listener(t) {
  const server = createServer((req, res) => res.end(JSON.stringify({
    status: "ok", service: "AdCraft", items: [], defaults: {},
  })));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { server, port: String(server.address().port) };
}

async function monitor(ctx) {
  const deadline = Date.now() + 10_000;
  let data;
  let progress = false;
  do {
    ({ data } = await status(ctx));
    if (data.status !== "installing") break;
    progress ||= data.log?.includes("Installing");
    await sleep(150);
  } while (Date.now() < deadline);
  return { data, progress };
}

test("install true repairs an API missing python-dotenv through the uv sync stage", async (t) => {
  const ctx = await fixture(t);
  const { site } = await pythonFixture(ctx);
  const { repo } = ctx.config;
  for (const marker of ["api/agent/package.json", "api/agent/node_modules/tsx/package.json",
    "web/package.json", "web/node_modules/vite/bin/vite.js"]) {
    const file = join(repo, "apps", marker);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{}");
  }
  const [api, agent, web] = await Promise.all([listener(t), listener(t), listener(t)]);
  await Promise.all([api, agent, web].map(({ server }) => new Promise((resolve) => server.close(resolve))));
  ctx.config.url = "http://127.0.0.1:" + web.port;
  Object.assign(ctx.env, {
    ADCRAFT_URL: ctx.config.url, ADCRAFT_NATIVE_API_PORT: api.port, ADCRAFT_NATIVE_AGENT_PORT: agent.port,
    ADCRAFT_NATIVE_WEB_PORT: web.port,
  });
  // The installer invokes Node as uv. Its local sync script supplies only the missing distribution.
  const dotenv = join(site, "python_dotenv-1.2.2.dist-info");
  await writeFile(join(repo, "apps/api/sync"), `require("node:fs").mkdirSync(${JSON.stringify(dotenv)})`);
  const initial = await status(ctx);
  assert.equal(initial.data.status, "not_installed");
  assert.deepEqual(initial.data.next[0].arguments, { install: true });
  assert.deepEqual((await start(ctx, { install: true })).data.started, ["install"]);
  assert.equal((await monitor(ctx)).data.status, "stopped");
  assert.deepEqual(await readdir(dotenv), []);
});

test("the real native installer runs offline stages in the background and can retry a failed postinstall", {
  skip: !process.versions.node.startsWith("22."),
}, async (t) => {
  const ctx = await fixture(t);
  const { repo } = ctx.config;
  const [api, agent, web] = await Promise.all([listener(t), listener(t), listener(t)]);
  for (const socket of [agent, web]) await new Promise((resolve) => socket.server.close(resolve));
  ctx.config.url = "http://localhost:" + web.port;
  Object.assign(ctx.env, {
    ADCRAFT_URL: ctx.config.url, ADCRAFT_NATIVE_API_PORT: api.port, ADCRAFT_NATIVE_AGENT_PORT: agent.port,
    ADCRAFT_NATIVE_WEB_PORT: web.port,
  });
  const ci = `
    const fs = require('node:fs');
    const web = process.cwd().endsWith("web");
    const marker = web ? "node_modules/vite/bin/vite.js" : "node_modules/tsx/package.json";
    fs.mkdirSync(require("node:path").dirname(marker), {recursive:true});
    fs.writeFileSync(marker, "");
    fs.appendFileSync("calls", "x");
    console.log("Installing test packages");
    if (web && !process.env.TEST_RETRY) console.error("postinstall failed. API_KEY=private-test-value");
    setTimeout(() => process.exit(web && !process.env.TEST_RETRY ? 1 : 0), 750);
  `;
  for (const name of ["api/agent", "web"]) {
    const folder = join(repo, "apps", name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "package.json"), "{}");
    await writeFile(join(folder, "ci"), ci);
  }
  await writeFile(join(repo, "apps/api/pyproject.toml"), "");
  const initial = await status(ctx);
  assert.equal(initial.data.status, "not_installed");
  assert.deepEqual(initial.data.next[0].arguments, { install: true });
  assert.deepEqual((await readdir(repo)).sort(), ["apps", "scripts"]);
  assert.equal((await start(ctx)).data.state, "needs_confirmation");
  const background = await start(ctx, { install: true });
  assert.equal(background.data.status, "installing");
  const failed = await monitor(ctx);
  assert.equal(failed.data.status, "install_failed");
  assert.match(failed.data.log, /postinstall failed/);
  assert.doesNotMatch(JSON.stringify(failed.data), /private-test-value/);
  ctx.env.TEST_RETRY = "1";
  assert.equal((await start(ctx, { install: true })).data.status, "installing");
  // Identifying a process takes a while. Overlapping checks catch the installer finishing in the middle of one.
  const checks = await Promise.all([0, 130, 260].map(async (ms) => {
    await sleep(ms);
    return monitor(ctx);
  }));
  for (const { data } of checks) assert.equal(data.status, "partial");
  const [retried] = checks;
  assert.ok(failed.progress || retried.progress);
  for (const folder of ["api/agent", "web"]) {
    assert.equal(await readFile(join(repo, "apps", folder, "calls"), "utf8"), "xx");
  }
  assert.equal(retried.data.services.api, "ready");
});
