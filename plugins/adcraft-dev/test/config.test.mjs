import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { findRepo, loadConfig, writeConfig } from "../../adcraft/skills/adcraft/scripts/lib/config.mjs";

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), "adcraft-config-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, "配置 with spaces");
  return { cwd, dir, env: { ADCRAFT_CONFIG_DIR: dir, ADCRAFT_NO_BROWSER: "1" } };
}

test("loading settings is read only and defaults are immutable", async (t) => {
  const options = await fixture(t);
  const config = await loadConfig(options);
  assert.deepEqual(config, {
    dir: options.dir, file: path.join(options.dir, "config.json"), repo: null, url: null,
    outputDir: path.join(options.dir, "outputs"), startCommand: null, tools: {}, allowRemote: false,
  });
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.tools));
  assert.deepEqual(await fs.readdir(options.cwd), []);
});

test("environment takes precedence without being saved, and file paths are relative to config", async (t) => {
  const options = await fixture(t);
  const stored = {
    repo: "repo", output_dir: "out", url: "http://localhost:15203/",
    tools: { node: "tools/node" }, start_command: ["run adcraft", "--port", "18202"],
  };
  const env = { ...options.env, ADCRAFT_REPO: "override", ADCRAFT_OUTPUT_DIR: "output", ADCRAFT_URL: "http://localhost:15205" };
  const effective = await writeConfig(stored, { env, cwd: options.cwd });
  assert.equal(effective.repo, path.join(options.cwd, "override"));
  assert.equal(effective.outputDir, path.join(options.cwd, "output"));
  assert.equal(effective.url, env.ADCRAFT_URL);
  const config = await loadConfig(options);
  assert.equal(config.repo, path.join(options.dir, "repo"));
  assert.equal(config.outputDir, path.join(options.dir, "out"));
  assert.equal(config.tools.node, path.join(options.dir, "tools", "node"));
  assert.equal(config.url, "http://localhost:15203");
  assert.deepEqual(config.startCommand, stored.start_command);
  assert.ok(Object.isFrozen(config.startCommand));
  await assert.rejects(loadConfig({ env, cwd: null }), { code: "invalid_path" });
});

test("URLs require explicit remote opt-in, and rejected addresses cannot disclose credentials", async (t) => {
  const { env } = await fixture(t);
  env.ADCRAFT_URL = "https://example.invalid";
  await assert.rejects(loadConfig({ env }), { code: "remote_not_allowed" });
  env.ADCRAFT_ALLOW_REMOTE = "1";
  assert.equal((await loadConfig({ env })).url, env.ADCRAFT_URL);
  for (const url of ["https://user:do-not-print@example.invalid", "file:///do-not-print", "do-not-print"]) {
    env.ADCRAFT_URL = url;
    await assert.rejects(loadConfig({ env }), (error) => {
      assert.equal(error.code, "invalid_url");
      assert.doesNotMatch(JSON.stringify(error), /do-not-print/);
      return true;
    });
  }
});

test("bad settings block reads and updates without disclosing or replacing the file", async (t) => {
  const options = await fixture(t);
  const file = path.join(options.dir, "config.json");
  await fs.mkdir(options.dir);
  for (const damaged of ['{"url":"do-not-print"', "null", "[]", '{"version":2}', '{"tools":{"node":3}}',
    '{"start_command":[]}', '{"start_command":"do-not-print"}', '{"url":"https://user:do-not-print@localhost"}']) {
    await fs.writeFile(file, damaged);
    await assert.rejects(loadConfig(options), (error) => {
      assert.equal(error.code, "invalid_config");
      assert.match(error.message, /config\.json/);
      assert.doesNotMatch(JSON.stringify(error), /do-not-print/);
      assert.ok(error.hint);
      return true;
    });
    await assert.rejects(writeConfig({ repo: "new path" }, options), { code: "invalid_config" });
    assert.equal(await fs.readFile(file, "utf8"), damaged);
  }
  assert.deepEqual(await fs.readdir(options.dir), ["config.json"]);
});

test("separate host processes merge settings including individual tool paths", async (t) => {
  const options = await fixture(t);
  const moduleUrl = new URL("../../adcraft/skills/adcraft/scripts/lib/config.mjs", import.meta.url);
  const patches = [{ repo: "new" }, { output_dir: "out" }, { tools: { ffmpeg: "ffmpeg" } }, { tools: { node: "node" } }];
  await Promise.all(patches.map((patch) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { writeConfig } from "${moduleUrl}";
    await writeConfig(${JSON.stringify(patch)});
  `], { env: { ...process.env, ...options.env }, windowsHide: true })));
  const saved = JSON.parse(await fs.readFile(path.join(options.dir, "config.json"), "utf8"));
  assert.deepEqual(saved, { version: 1, repo: "new", output_dir: "out", tools: { ffmpeg: "ffmpeg", node: "node" } });
  assert.deepEqual(await fs.readdir(options.dir), ["config.json"]);
});

test("findRepo detects a source checkout without dependencies and honors an explicit missing path", async (t) => {
  const { env, cwd } = await fixture(t);
  for (const marker of ["apps/api/pyproject.toml", "apps/api/agent/package.json", "apps/web/package.json"]) {
    const file = path.join(cwd, marker);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "");
  }
  const nested = path.join(cwd, "apps", "web");
  const config = await loadConfig({ env });
  assert.equal(await findRepo({ config, env, cwd: nested }), cwd);
  assert.equal(await findRepo({ config: { repo: cwd }, env, cwd: null }), cwd);
  assert.equal(await findRepo({ config: { repo: nested }, env, cwd }), null);
});
