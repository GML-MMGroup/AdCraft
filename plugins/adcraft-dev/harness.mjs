import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { TOOLS, findTool } from "../adcraft/skills/adcraft/scripts/lib/tools.mjs";

const entry = fileURLToPath(new URL("../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));
const args = ["--import", new URL("./isolate.mjs", import.meta.url).href, entry];
export const testUrl = process.env.ADCRAFT_TEST_URL;
export const integration = { skip: !testUrl && "Set ADCRAFT_TEST_URL to a disposable fake instance", timeout: 180_000 };

export function checkOrigin(value) {
  assert.match(value, /^http:\/\/127\.0\.0\.1:(?:15189|18100|1530\d|1830\d)$/, "Use an isolated test origin");
  return value;
}

// The oracle uses fetch directly. It never shares the skill's HTTP code or goes through fault injection.
export async function request(path, init = {}) {
  const api = path.startsWith("/api/v1/") ? "" : "/api/v2";
  const response = await fetch(checkOrigin(testUrl) + api + path, {
    signal: AbortSignal.timeout(12_000), redirect: "error", ...init,
  });
  assert.ok(response.ok, (init.method ?? "GET") + " " + path + " returned " + response.status);
  return response;
}

export const read = async path => (await request(path)).json();
export const workflow = id => read("/workflows/" + id);
export const runtime = id => read("/workflows/" + id + "/runtime");
export const events = async id => (await read("/workflows/" + id + "/events?limit=500")).items;

export async function verifyFake() {
  const health = await read("/health");
  assert.equal(health.status, "ok");
  assert.equal(health.service, "AdCraft");
  assert.equal(health.mode, "mock", "Refusing to call a real director");
  const { defaults } = await read("/api/v1/model-defaults");
  const { items } = await read("/provider-models/capabilities");
  for (const media of ["image", "video", "audio"]) {
    const model = items.find(item => item.model_id === defaults[media] && item.output_type === media);
    assert.ok(model?.available && model.provider === "fake", "Refusing a non-fake or unavailable " + media + " default");
  }
}

export async function createEmpty() {
  return (await request("/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ name: "QA " + randomUUID(), mode: "creation", description: "" }),
  })).json();
}

export async function original(asset, version) {
  const response = await request("/assets/" + encodeURIComponent(asset) + "/content?v=" + encodeURIComponent(version));
  return Buffer.from(await response.arrayBuffer());
}

export async function sandbox(t, proxy) {
  await verifyFake();
  const dir = await mkdtemp(join(tmpdir(), "adcraft-qa-"));
  const options = { cwd: dir, windowsHide: true };
  t.after(async () => {
    try {
      await options.close?.();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  const env = {
    HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    ADCRAFT_URL: testUrl, ADCRAFT_CONFIG_DIR: join(dir, "config"), ADCRAFT_OUTPUT_DIR: join(dir, "outputs"),
    ADCRAFT_NO_BROWSER: "1", ADCRAFT_REPO: dir, CLAUDE_PROJECT_DIR: dir,
  };
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (proxy) env.ADCRAFT_TEST_PROXY = checkOrigin(proxy);
  options.env = env;
  return options;
}

function decode(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(label + " did not return one JSON object");
  }
}

function childFailure(label, code, stderr) {
  const lines = String(stderr).split(/\r?\n/).map(line => line.trim());
  const detail = lines.filter(line => /^(?:[\w.]*Error|assert\(|at Parser\.|Node\.js )/.test(line));
  return new Error(label + " exited " + code + " " + detail.slice(0, 4).join(" "));
}

function unpack(response) {
  assert.ok(!("structuredContent" in response), "MCP should keep previews in content");
  const [text, ...images] = response.content;
  assert.equal(text.type, "text");
  const result = decode(text.text, "tools/call");
  assert.equal(result.ok, !response.isError, "MCP isError disagrees with JSON");
  assert.ok(images.length <= 4);
  for (const image of images) assert.equal(image.type, "image");
  return { ...result, images };
}

export async function connectMcp(options) {
  const child = spawn(process.execPath, [...args, "mcp"], options);
  const pending = new Map();
  let id = 0;
  let failure;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  function fail(error) {
    failure ??= error;
    for (const call of pending.values()) call.reject(error);
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  const closed = new Promise(resolve => child.on("close", code => {
    if (pending.size || code) fail(childFailure("MCP", code, stderr));
    resolve(code);
  }));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", line => {
    try {
      const frame = decode(line, "MCP stdout");
      assert.equal(frame.jsonrpc, "2.0");
      if (frame.method && frame.id === undefined) return;
      const call = pending.get(frame.id);
      assert.ok(call, "Unexpected MCP response id");
      if (frame.error) call.reject(new Error(frame.error.message));
      else call.resolve(frame.result);
    } catch (error) {
      fail(error);
    }
  });
  options.close = async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2500);
    const code = await closed;
    clearTimeout(timer);
    if (failure) throw failure;
    assert.equal(code, 0, "MCP should exit cleanly on EOF");
  };
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  function rpc(method, params) {
    if (failure) throw failure;
    const current = ++id;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for " + method)), 55_000);
      pending.set(current, { resolve, reject });
      write({ method, params, id: current });
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(current);
    });
  }
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "adcraft-qa", version: "1" },
  });
  assert.ok(init.capabilities.tools);
  write({ method: "notifications/initialized" });
  const { tools } = await rpc("tools/list", {});
  assert.deepEqual(tools.map(tool => tool.name).sort(), TOOLS.map(tool => tool.name).sort());
  for (const tool of tools) assert.deepEqual(tool.inputSchema, findTool(tool.name).inputSchema);
  return async (verb, input = {}, _meta) => unpack(await rpc("tools/call", { name: "adcraft_" + verb, arguments: input, _meta }));
}

export function cli(options) {
  const run = promisify(execFile);
  const dash = name => name.replaceAll("_", "-");
  return async (verb, input = {}) => {
    const flags = [dash(verb), "--json"];
    const { positional } = findTool("adcraft_" + verb);
    for (const [name, value] of Object.entries(input)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (name === positional) flags.push(String(item));
        else if (typeof item === "boolean") flags.push("--" + (item ? "" : "no-") + dash(name));
        else flags.push("--" + dash(name), typeof item === "object" ? JSON.stringify(item) : String(item));
      }
    }
    const { stdout, code = 0 } = await run(process.execPath, [...args, ...flags], {
      ...options, timeout: 55_000, maxBuffer: 6_000_000,
    }).catch(error => {
      if (!error.stdout || error.killed) throw childFailure(verb, error.signal ?? error.code, error.stderr);
      return error;
    });
    const result = decode(stdout, verb + " --json");
    assert.equal(result.ok, code === 0, verb + " exit code disagrees with JSON");
    return result;
  };
}

export function success(verb, result) {
  assert.equal(result.ok, true, verb + " failed: " + JSON.stringify(result.error ?? result.summary));
  assert.ok(result.summary?.trim(), verb + " missing summary");
  return result;
}
