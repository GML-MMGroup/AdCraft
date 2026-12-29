import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOrigin, testUrl } from "./harness.mjs";
import { startStack, statusStack, stopStack } from "./mock-stack.mjs";

const cwd = fileURLToPath(new URL(".", import.meta.url));
// Independent stacks keep media processing and database locks out of the other suites' timing.
const STACKS = Math.max(2, Math.min(5, Math.floor(availableParallelism() / 4)));
const JOBS = Math.max(2, Math.min(10, availableParallelism() - 2));
// The long ones go first, on as many stacks as there are.
const SLOW = ["draw-clips", "draw-live", "e2e", "mcp", "resilience"];

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    interrupted = true;
    process.exitCode = 1;
  });
}

const since = (start) => ((Date.now() - start) / 1000).toFixed(1) + " s";

async function run(name, args, url) {
  const started = Date.now();
  const env = { ...process.env };
  if (url) env.ADCRAFT_TEST_URL = checkOrigin(url);
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (text) => { output += text; });
  }
  const [code] = await once(child, "close");
  const count = (key) => Number(new RegExp("^ℹ " + key + " (\\d+)", "m").exec(output)?.[1] ?? 0);
  const details = [count("pass") && count("pass") + " passed", count("skipped") && count("skipped") + " skipped", since(started)];
  console.log((code === 0 ? "ok    " : "FAIL  ") + name.padEnd(20) + details.filter(Boolean).join(", "));
  if (code === 0) return;
  process.exitCode = 1;
  const failures = output.indexOf("✖ failing tests:");
  console.log(failures < 0 ? output.split("\n").slice(-60).join("\n") : output.slice(failures));
}

async function stacks() {
  if (testUrl) return { urls: [testUrl], stop: async () => {} };
  const dirs = await Promise.all(Array.from({ length: STACKS }, () => mkdtemp(join(tmpdir(), "adcraft-check-"))));
  async function stop() {
    await Promise.all(dirs.map(async (dir) => {
      await stopStack(dir);
      if ((await statusStack(dir)).running) throw new Error("Mock still running in " + dir);
      await rm(dir, { recursive: true, force: true, maxRetries: 8 });
    }));
  }
  const starts = await Promise.allSettled(dirs.map(startStack));
  // Other checkouts may hold some of the mock ports.
  const urls = starts.filter((item) => item.value?.running).map((item) => item.value.url);
  if (!urls.length) {
    await stop();
    throw starts[0].reason ?? new Error("No mock stack is ready");
  }
  return { urls, stop };
}

const started = Date.now();
const names = (await readdir(join(cwd, "test"))).filter((file) => file.endsWith(".test.mjs")).map((file) => file.slice(0, -9));
names.sort((a, b) => SLOW.includes(b) - SLOW.includes(a) || a.localeCompare(b));
const { urls, stop } = await stacks();
console.log("Using " + urls.join(", "));
try {
  const queue = names.map((name) => (url) =>
    run(name, ["--test", "--test-reporter=spec", "test/" + name + ".test.mjs"], url));
  // Whether real hosts find the plugin does not depend on a running AdCraft.
  queue.splice(SLOW.length, 0, () => run("host-check", ["host-check.mjs"]));
  // With more than two suites on one stack, generation takes longer than the tests wait.
  await Promise.all(Array.from({ length: Math.min(JOBS, urls.length * 2) }, async (_, i) => {
    while (queue.length && !interrupted) await queue.shift()(urls[i % urls.length]);
  }));
} finally {
  await stop();
}
console.log("AdCraft checks " + (process.exitCode ? "failed" : "passed") + " in " + since(started));
