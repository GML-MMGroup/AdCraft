import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { assertCleanEnvironment, mockEnvironment, statusStack, stopStack } from "../mock-stack.mjs";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft stack-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("refuse dotenv entries before launching services, without reading them", async (t) => {
  const dir = await scratch(t);
  await assertCleanEnvironment(dir);
  for (const location of [".env", "apps/api/.env", "apps/web/.env.local", "apps/web/.env.development.local"]) {
    // Directories stand in for config files so the check has only metadata to inspect.
    const entry = join(dir, location);
    await mkdir(entry, { recursive: true });
    await assert.rejects(assertCleanEnvironment(dir), /Refusing to start/);
    await rm(entry, { recursive: true });
  }
});

test("the subprocess environment excludes host credentials and startup hooks", () => {
  const home = join(tmpdir(), "example");
  const env = mockEnvironment(home);
  assert.equal(env.MEDIA_DATA_DIR, join(home, "data"));
  assert.equal(env.AGENT_RUNTIME_MODE, "fake");
  assert.equal(env.MEDIA_MODE, "mock");
  assert.equal(env.HOME, home);
  assert.equal(env.PYTHON_DOTENV_DISABLED, "1");
  assert.ok(!Object.keys(env).some((key) => /TOKEN|SECRET|API_KEY|NODE_OPTIONS|PYTHONPATH|HTTP_PROXY/i.test(key)));
});

test("stale PID files cannot authorize stopping another process", async (t) => {
  const dir = await scratch(t);
  await writeFile(join(dir, "api.pid"), String(process.pid));
  assert.equal((await statusStack(dir)).running, false);
  assert.equal((await stopStack(dir)).running, false);
});
