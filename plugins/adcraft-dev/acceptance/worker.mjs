import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { comparePage } from "./page.mjs";
import { startStack } from "./stack.mjs";
import { scenario } from "./scenarios.mjs";

const diagnostic = error => String(error.message || error).split(/\r?\n/).filter(Boolean).slice(0, 6).join(" ").slice(0, 600);

export async function runCase({ name, project, picture, ...options }, emit, launch = startStack) {
  let stack;
  let failed = false;
  async function check(label, work) {
    try {
      const value = await work();
      const measurement = value?.frames && value?.samples ? value : undefined;
      emit({ name, label, ok: true, measurement });
      return value;
    } catch (error) {
      emit({ name, label, ok: false, error: diagnostic(error) });
      failed = true;
      throw error;
    }
  }
  try {
    stack = await check("Start isolated real API and Agent", () => launch(options));
    const page = picture && (client => comparePage(stack.web, client, { root: options.root, picture }));
    await scenario(name, stack, project, check, page);
  } catch (error) {
    if (!failed) emit({ name, label: "Scenario", ok: false, error: diagnostic(error) });
    failed = true;
  } finally {
    if (stack) {
      await check("Stop services and verify an empty network log", async () => {
        const entries = await stack.stop();
        assert.equal(entries.length, 0, entries.length + " forbidden connections, see network log");
        if (options.networkLog) assert.equal((await readFile(options.networkLog)).length, 0);
      }).catch(() => {});
    }
  }
  return !failed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.ok(process.send && process.env.ADCRAFT_NETWORK_LOG, "Run acceptance.mjs");
  const options = JSON.parse(process.argv[2]);
  const ok = await runCase({ ...options, networkLog: process.env.ADCRAFT_NETWORK_LOG }, row => process.send(row));
  process.send({ finished: true });
  process.exitCode = ok ? 0 : 1;
}
