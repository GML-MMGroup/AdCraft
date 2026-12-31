import { fork } from "node:child_process";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { mockEnvironment } from "../mock-stack.mjs";
import { browserFolder } from "./page.mjs";
import { cases } from "./scenarios.mjs";

const scope = "AdCraft acceptance with scripted FFmpeg media. This does not test Codex image or video generation.";
const string = { type: "string" };

export function options(args) {
  const { values } = parseArgs({ args, options: { root: string, data: string, project: string, only: string } });
  for (const key of Object.keys(values)) if (!values[key].trim()) throw new Error("Empty --" + key);
  if (values.only && !Object.hasOwn(cases, values.only)) throw new Error("--only must be A1 through A6");
  return {
    names: values.only ? [values.only] : Object.keys(cases),
    root: values.root && resolve(values.root), data: values.data && resolve(values.data), project: values.project,
  };
}

async function run(name, { browsers, ...config }, dir, emit) {
  const log = join(dir, name + ".jsonl");
  const env = { ...mockEnvironment(dir), ADCRAFT_NETWORK_LOG: log };
  if (browsers) {
    env.PLAYWRIGHT_BROWSERS_PATH = browsers;
    config.picture = join(dir, name + ".png");
  }
  // Keep TEMP short for Windows media storage. Each worker creates a private stack home.
  env.TMPDIR = env.TEMP = env.TMP = tmpdir();
  const child = fork(new URL("./worker.mjs", import.meta.url), [JSON.stringify({ name, ...config })], {
    env, windowsHide: true, execArgv: ["--import", new URL("./network.mjs", import.meta.url).href],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let failure = "", reported = false, finished = false;
  child.stderr.setEncoding("utf8").on("data", chunk => { failure = (failure + chunk).slice(-600); });
  child.on("message", row => {
    if (row.finished) {
      finished = true;
      return;
    }
    reported ||= !row.ok;
    emit(row);
  });
  const code = await new Promise(done => {
    child.once("error", error => { failure = error.message; });
    child.once("close", done);
  });
  if (!finished || (code !== 0 && !reported)) {
    emit({ name, ok: false, label: "Worker terminated", error: failure || "Exit " + code });
  }
}

async function main(args) {
  const { names, ...config } = options(args);
  const dir = await mkdtemp(join(tmpdir(), "adcraft-results-"));
  // Workers and the Agent use --import. Cover the command-line supervisor as well.
  process.env.ADCRAFT_NETWORK_LOG = join(dir, "supervisor.jsonl");
  await import("./network.mjs");
  const output = join(dir, "results.json");
  const checks = [];
  const start = Date.now();
  console.log(scope);
  const browsers = browserFolder(config.root);
  if (!browsers) console.log("SKIP The canvas page. Build apps/web and install its Playwright browser to check it.");
  function emit(row) {
    checks.push(row);
    const metrics = row.measurement;
    const detail = metrics ? [metrics.seconds + "s", metrics.frames + " frames", metrics.fps + " fps"].join(", ") : row.error;
    console.log([row.name, row.ok ? "PASS" : "FAIL", row.label, detail].filter(Boolean).join(" ").replace(/\s+/g, " "));
  }
  await Promise.all(names.map(name => run(name, { ...config, browsers }, dir, emit).catch(error => {
    emit({ name, ok: false, label: "Start worker", error: error.message });
  })));
  if ((await stat(process.env.ADCRAFT_NETWORK_LOG)).size) {
    emit({ name: "Supervisor", ok: false, label: "Forbidden network attempt" });
  }
  const ok = checks.every(row => row.ok);
  await writeFile(output, JSON.stringify({ scope, names, ok, page_checked: Boolean(browsers), elapsed_ms: Date.now() - start, checks }, null, 2) + "\n");
  console.log("Results " + output);
  return ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
