import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TOOLS } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { faultProxy } from "../fault-proxy.mjs";
import { createEmpty, verifyFake, workflow } from "../harness.mjs";

const script = new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url);
const tools = new URL("./lib/tools.mjs", script);
const guard = new URL("../isolate.mjs", import.meta.url);
const meta = (version = "2026-07-28", capabilities = {}) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientCapabilities": capabilities,
});
const stub = `
  import { findTool } from "${tools.href}";
  let release;
  findTool("adcraft_draw").run = async (ctx, args) => {
    console.log("library diagnostic");
    process.stdout.write("direct diagnostic\\n");
    ctx.progress("phase one", 0.5);
    ctx.progress("phase two", 0.5);
    if (args.prompt === "fail") throw new Error("sensitive detail");
    if (args.prompt === "hang") await new Promise(() => setInterval(() => {}, 5000));
    if (args.prompt === "wait") {
      await new Promise((resolve) => ctx.signal.addEventListener("abort", () => {
        console.error("wait aborted");
        resolve();
      }, { once: true }));
      ctx.progress("too late");
    }
    if (args.prompt === "hold") await new Promise((resolve) => { release = resolve; });
    if (["resume", "release", "send"].includes(args.prompt)) setImmediate(release);
    const previous = ctx.session.project?.id ?? null;
    const previousIds = [...ctx.session.lastNodeIds];
    const previousSaves = Object.fromEntries(ctx.session.saveChoices);
    if (args.prompt === "look" || args.prompt === "release") {
      ctx.session.project.name = "Renamed in the browser";
    } else if (args.prompt === "send") {
      ctx.session.accepted++;
    } else if (args.prompt === "forget") {
      ctx.session.lastNodeIds = [];
    } else if (/^(switch|create)/.test(args.prompt)) {
      ctx.session.project = { id: args.prompt };
      ctx.session.lastNodeIds = [];
      if (args.prompt.startsWith("create")) ctx.session.accepted++;
      if (args.prompt.endsWith("fail")) throw new Error("No access");
      ctx.progress("switched");
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
    } else {
      // In-place edits expose shallow copies of both parts of the conversation.
      ctx.session.project ??= {};
      ctx.session.project.id = args.prompt;
      ctx.session.lastNodeIds[0] = "node_" + args.prompt;
      ctx.session.saveChoices.set("node_" + args.prompt, args.save);
      if (args.prompt === "draw and fail") throw new Error("Lost while waiting");
    }
    return {
      summary: "已完成", data: { cwd: ctx.cwd, previous, previousIds, previousSaves, args },
      images: [{ data: Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"), mimeType: "image/gif" }],
    };
  };
`;

async function server(t, { mock = false, env = {}, entry = fileURLToPath(script) } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-mcp-"));
  const args = ["--import", guard.href];
  if (mock) args.push("--import", "data:text/javascript," + encodeURIComponent(stub));
  const start = performance.now();
  const child = spawn(process.execPath, [...args, entry, "mcp"], {
    cwd: dir, windowsHide: true, env: {
      ...process.env, CLAUDE_PROJECT_DIR: "", ADCRAFT_NO_BROWSER: "1",
      ADCRAFT_URL: process.env.ADCRAFT_TEST_URL || "http://127.0.0.1:1",
      ADCRAFT_CONFIG_DIR: dir, ADCRAFT_REPO: join(dir, "absent"), ADCRAFT_TEST_PROXY: "", ...env,
    },
  });
  const exit = once(child, "close");
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exit;
    await rm(dir, { recursive: true, force: true });
  });
  const raw = (line) => child.stdin.write(line + "\n");
  const send = (id, method, params) => raw(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  const call = (id, args, _meta) => send(id, "tools/call", { name: "adcraft_draw", arguments: args, _meta });
  async function read() {
    const line = await output.next();
    assert.ok(!line.done, stderr || "MCP server exited early");
    const message = JSON.parse(line.value);
    for (const part of Array.isArray(message) ? message : [message]) assert.equal(part.jsonrpc, "2.0");
    return message;
  }
  async function initialize(protocolVersion = "2025-11-25", capabilities = {}) {
    send(0, "initialize", { protocolVersion, capabilities, clientInfo: { name: "test", version: "1" } });
    const { id, result } = await read();
    assert.equal(id, 0);
    send(undefined, "notifications/initialized");
    return result;
  }
  async function close() {
    child.stdin.end();
    assert.deepEqual(await exit, [0, null], stderr);
    return stderr;
  }
  return { raw, send, call, read, initialize, close, start, dir };
}

function body(message) {
  assert.ok(!("structuredContent" in message.result));
  const [block] = message.result.content;
  assert.equal(block.type, "text");
  const value = JSON.parse(block.text);
  assert.equal(JSON.stringify(value), block.text);
  return value;
}

test("legacy negotiation, UTF-8 BOM, protocol errors and discovery without valid settings", { timeout: 6000 }, async (t) => {
  const p = await server(t, { env: { ADCRAFT_URL: "https://invalid.example" } });
  p.raw('\uFEFF{"jsonrpc":"2.0","method":"ping","id":0}');
  assert.deepEqual((await p.read()).result, {});
  const init = await p.initialize("2024-11-05");
  assert.equal(init.protocolVersion, "2024-11-05");
  assert.match(init.instructions, /adcraft_answer/);
  assert.match(init.instructions, /confirm_cost/);
  assert.match(init.instructions, /Codex[^.]*without provider keys/i);
  const visible = init.instructions.slice(0, 250);
  for (const word of ["provider", "adcraft_takeover", "adcraft_claim", "adcraft_submit", "review"]) {
    assert.ok(visible.toLowerCase().includes(word), word);
  }
  p.send(1, "tools/list");
  const { tools } = (await p.read()).result;
  assert.deepEqual(tools, TOOLS.map(({ positional, run, ...rest }) => rest));
  assert.equal(tools.length, 26);
  p.raw("{");
  p.raw("[]");
  p.raw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
  p.send(undefined, "notifications/unknown");
  p.send(2, "missing");
  p.send(3, "tools/call", { name: "adcraft_stop" });
  p.send(4, "tools/call", { name: "adcraft_draw", arguments: [] });
  for (const code of [-32700, -32600, -32600, -32601, -32602, -32602]) assert.equal((await p.read()).error.code, code);
  p.call(5, { prompt: "x", count: 8 });
  const invalid = await p.read();
  assert.equal(invalid.result.isError, true);
  assert.match(body(invalid).error.message, /count.*1.*4/);
  p.call(6, { prompt: "x" });
  assert.equal(body(await p.read()).error.code, "remote_not_allowed");
  await p.close();
});

test("March 2025 batches combine asynchronous replies and exclude notifications", { timeout: 4000 }, async (t) => {
  const p = await server(t, { mock: true });
  assert.equal((await p.initialize("2025-03-26")).protocolVersion, "2025-03-26");
  p.raw(JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "adcraft_draw", arguments: { prompt: "a" } } },
    { jsonrpc: "2.0", method: "notifications/unknown" },
    { jsonrpc: "2.0", id: 3, method: "unknown" },
  ]));
  const replies = await p.read();
  assert.equal(replies.length, 3);
  assert.deepEqual(replies.find(({ id }) => id === 1).result, {});
  assert.equal(body(replies.find(({ id }) => id === 2)).ok, true);
  assert.equal(replies.find(({ id }) => id === 3).error.code, -32601);
  await p.close();
});

test("future handshake clients get the latest handshake revision", { timeout: 4000 }, async (t) => {
  const p = await server(t);
  assert.equal((await p.initialize("2099-01-01")).protocolVersion, "2025-11-25");
  await p.close();
});

// Codex empties the folder of the old version when it installs a new one, even while conversations use it.
test("an open conversation keeps its tools after an update removed the plugin's files", { timeout: 8000 }, async (t) => {
  const copy = await mkdtemp(join(tmpdir(), "adcraft-update-"));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(new URL(".", script), copy, { recursive: true });
  const p = await server(t, { entry: join(copy, "adcraft.mjs") });
  await p.initialize();
  await rm(join(copy, "lib"), { recursive: true });
  const project_id = "proj_1";
  const calls = { status: {}, projects: {}, draw: { project_id, prompt: "x" }, canvas: { project_id }, save: { project_id },
    chat: { project_id, message: "x" }, tasks: { project_id }, film: { project_id }, export: { project_id } };
  for (const [id, [verb, args]] of Object.entries(calls).entries()) {
    p.send(id + 1, "tools/call", { name: "adcraft_" + verb, arguments: args });
    const { ok, error } = body(await p.read());
    assert.ok(ok || !["internal_error", "invalid_arguments"].includes(error.code), verb + " " + error?.code);
  }
  await p.close();
});

test("modern requests negotiate independently, use input_required for roots and isolate projects", { timeout: 5000 }, async (t) => {
  const p = await server(t, { mock: true });
  p.send(1, "server/discover");
  assert.equal((await p.read()).error.code, -32602);
  p.send(2, "server/discover", { _meta: meta("2099-01-01") });
  const { error } = await p.read();
  assert.equal(error.code, -32022);
  assert.ok(error.data.supported.includes("2026-07-28"));
  p.send(3, "server/discover", { _meta: meta() });
  const { result } = await p.read();
  assert.equal(result.resultType, "complete");
  assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "adcraft");
  assert.deepEqual(result.supportedVersions, error.data.supported);
  p.send("list", "tools/list", { _meta: meta() });
  const list = (await p.read()).result;
  for (const cacheable of [result, list]) {
    assert.ok(Number.isInteger(cacheable.ttlMs) && cacheable.ttlMs >= 0);
    assert.equal(cacheable.cacheScope, "public");
  }
  assert.equal(list.tools.length, TOOLS.length);
  const params = { name: "adcraft_draw", arguments: { prompt: "a" }, _meta: meta(undefined, { roots: {} }) };
  p.send(4, "tools/call", params);
  const request = (await p.read()).result;
  assert.equal(request.resultType, "input_required");
  assert.deepEqual(request.inputRequests.roots, { method: "roots/list" });
  const root = join(p.dir, "项目 A");
  p.send(5, "tools/call", { ...params, inputResponses: { roots: { roots: [{ uri: pathToFileURL(root).href }] } } });
  assert.equal(body(await p.read()).cwd, root);
  p.call(6, { prompt: "b" }, meta());
  assert.equal(body(await p.read()).cwd, null);
  p.call(7, { prompt: "c" }, meta());
  assert.equal(body(await p.read()).previous, null);
  await p.close();
});

test("overlapping Codex calls keep projects and latest nodes by thread across turns and roots", { timeout: 5000 }, async (t) => {
  const p = await server(t, { mock: true });
  const a = { ...meta(), threadId: "01a2baf0-001", sessionId: "shared" };
  const b = { ...a, threadId: "01a2baf0-002" };
  p.call(1, { prompt: "soda" }, a);
  assert.equal(body(await p.read()).previous, null);
  p.call(2, { prompt: "coffee" }, b);
  assert.equal(body(await p.read()).previous, null);
  p.call(3, { prompt: "hold" }, { ...a, callId: "another-turn", progressToken: 3 });
  for (let i = 0; i < 3; i++) assert.equal((await p.read()).params.progressToken, 3);
  p.call(4, { prompt: "resume" }, b);
  const replies = [await p.read(), await p.read()];
  for (const [id, name] of [[3, "soda"], [4, "coffee"]]) {
    const response = body(replies.find((item) => item.id === id));
    assert.equal(response.previous, name);
    assert.deepEqual(response.previousIds, ["node_" + name]);
  }
  const root = join(p.dir, "new root");
  p.send(5, "tools/call", {
    name: "adcraft_draw", arguments: { prompt: "a again" }, _meta: { ...a, ...meta(undefined, { roots: {} }) },
    inputResponses: { roots: { roots: [{ uri: pathToFileURL(root).href }] } },
  });
  const moved = body(await p.read());
  assert.equal(moved.cwd, root);
  assert.equal(moved.previous, "hold");
  p.call(6, { prompt: "b again" }, b);
  assert.equal(body(await p.read()).previous, "resume");
  await p.close();
});

for (const host of ["Codex", "legacy"]) {
  test(`${host} calls snapshot the same conversation and the last arrival wins`, { timeout: 5000 }, async (t) => {
    const p = await server(t, { mock: true });
    if (host === "legacy") await p.initialize();
    const thread = host === "legacy" ? {} : { ...meta(), threadId: "same" };
    p.call(1, { prompt: "initial" }, thread);
    assert.equal(body(await p.read()).previous, null);
    p.call(2, { prompt: "hold" }, { ...thread, progressToken: 2 });
    for (let i = 0; i < 3; i++) assert.equal((await p.read()).params.progressToken, 2);
    p.call(3, { prompt: "resume" }, thread);
    for (const id of [3, 2]) {
      const reply = await p.read();
      assert.equal(reply.id, id);
      const snapshot = body(reply);
      assert.equal(snapshot.previous, "initial");
      assert.deepEqual(snapshot.previousIds, ["node_initial"]);
    }
    p.call(4, { prompt: "next" }, thread);
    const next = body(await p.read());
    assert.equal(next.previous, "resume");
    assert.deepEqual(next.previousIds, ["node_resume"]);

    // A later call that changes nothing, such as a status check, keeps the result of the earlier one.
    p.call(5, { prompt: "hold" }, thread);
    p.call(6, { prompt: "look" }, thread);
    p.call(7, { prompt: "release" }, thread);
    const answers = [body(await p.read()), body(await p.read()), body(await p.read())];
    assert.deepEqual(answers.map((answer) => answer.previous), ["next", "next", "next"]);
    p.call(8, { prompt: "last" }, thread);
    assert.equal(body(await p.read()).previous, "hold");

    // A message to the director has no result yet, but the user is working there now.
    p.call("draw", { prompt: "hold" }, thread);
    p.call("message", { prompt: "send" }, thread);
    assert.deepEqual([(await p.read()).id, (await p.read()).id], ["message", "draw"]);
    p.call("after", { prompt: "look" }, thread);
    assert.equal(body(await p.read()).previous, "last");

    // Each of two overlapping drawings keeps its own wish about saving.
    p.call(9, { prompt: "hold", save: false }, thread);
    p.call(10, { prompt: "resume", save: false }, thread);
    assert.deepEqual([(await p.read()).id, (await p.read()).id], [10, 9]);
    p.call(11, { prompt: "look" }, thread);
    const { previousSaves } = body(await p.read());
    assert.deepEqual([previousSaves.node_hold, previousSaves.node_resume], [false, false]);
    await p.close();
  });

  test(`${host} calls that fail or are cancelled do not switch the project, but keep what they started`, { timeout: 5000 }, async (t) => {
    const p = await server(t, { mock: true });
    if (host === "legacy") await p.initialize();
    const thread = host === "legacy" ? {} : { ...meta(), threadId: "same" };
    let id = 0;
    const fail = async (prompt) => {
      p.call(++id, { prompt }, thread);
      assert.equal(body(await p.read()).ok, false);
    };
    const next = async (prompt, args) => {
      p.call(++id, { prompt, ...args }, thread);
      return body(await p.read());
    };
    await fail("switch and fail");
    assert.equal((await next("first")).previous, null, "a failed first call selected a project it only looked up");
    await fail("switch and fail");
    assert.equal((await next("second")).previous, "first");
    for (const reason of ["the project a failed call created was lost", "more work accepted there was lost"]) {
      await fail("create and fail");
      assert.equal((await next("second")).previous, "create and fail", reason);
    }
    p.call(++id, { prompt: "switch and wait" }, { ...thread, progressToken: 1 });
    while ((await p.read()).params.message !== "switched");
    p.send(undefined, "notifications/cancelled", { requestId: id });
    assert.equal((await next("third")).previous, "second");
    await fail("draw and fail");
    const last = await next("fourth");
    assert.equal(last.previous, "draw and fail");
    assert.deepEqual(last.previousIds, ["node_draw and fail"]);
    // Drawing the same node again changes only whether to save it.
    await next("fourth", { save: false });
    const saves = (await next("look")).previousSaves;
    assert.equal(saves["node_fourth"], false);
    assert.equal(saves["node_third"], true);
    // The director may have changed the canvas, so the latest result is no longer known.
    await next("forget");
    assert.deepEqual((await next("look")).previousIds, []);
    await p.close();
  });
}

test("modern requests without a usable thread ID remain isolated", { timeout: 5000 }, async (t) => {
  const p = await server(t, { mock: true });
  let id = 0;
  for (const threadId of [undefined, null, 20, {}, "", "  ", "bad\\nkey", "bad\nkey", " id ", "x".repeat(1024)]) {
    for (let i = 0; i < 2; i++) {
      p.call(++id, { prompt: "private" }, { ...meta(), sessionId: "same", threadId });
      const response = body(await p.read());
      assert.equal(response.previous, null);
      assert.deepEqual(response.previousIds, []);
    }
  }
  await p.close();
});

test("Codex drops the least recently used conversation after 128 threads", { timeout: 5000 }, async (t) => {
  const p = await server(t, { mock: true });
  let id = 0;
  async function touch(n) {
    p.call(++id, { prompt: "picture-" + n }, { ...meta(), threadId: "thread-" + n });
    return body(await p.read()).previous;
  }
  for (let i = 0; i < 128; i++) assert.equal(await touch(i), null);
  assert.equal(await touch(0), "picture-0");
  assert.equal(await touch(128), null);
  assert.equal(await touch(0), "picture-0");
  assert.equal(await touch(1), null);
  await p.close();
});

test("reverse roots request, changed roots, session memory, image framing and stderr isolation", { timeout: 5000 }, async (t) => {
  const p = await server(t, { mock: true, env: { CLAUDE_PROJECT_DIR: tmpdir() } });
  await p.initialize("2025-06-18", { roots: { listChanged: true } });
  const root = join(p.dir, "画布 A");
  p.call(1, { prompt: "汽水", count: "2", references: "a.png" });
  const request = await p.read();
  assert.equal(request.method, "roots/list");
  const roots = [{ uri: "https://invalid.example/" }, { uri: pathToFileURL(root).href }];
  p.raw(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { roots } }));
  const message = await p.read();
  const data = body(message);
  assert.equal(data.cwd, root);
  assert.equal(data.args.count, 2);
  assert.deepEqual(data.args.references, ["a.png"]);
  assert.equal(data.args.confirm_cost, false);
  assert.deepEqual(message.result.content[1], {
    type: "image", mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  });
  p.call(2, { prompt: "again" });
  const repeated = body(await p.read());
  assert.equal(repeated.previous, "汽水");
  assert.deepEqual(repeated.previousIds, ["node_汽水"]);
  p.send(undefined, "notifications/roots/list_changed");
  p.call(3, { prompt: "fallback" });
  const changed = await p.read();
  assert.equal(changed.method, "roots/list");
  p.raw(JSON.stringify({ jsonrpc: "2.0", id: changed.id, result: { roots: [] } }));
  const fallback = body(await p.read());
  assert.equal(fallback.cwd, tmpdir());
  assert.equal(fallback.previous, "again");
  p.call(4, { prompt: "fail" });
  const failed = await p.read();
  assert.equal(failed.result.isError, true);
  assert.doesNotMatch(JSON.stringify(failed), /sensitive detail|Error:|\.mjs:/);
  assert.match(await p.close(), /library diagnostic[\s\S]*direct diagnostic/);
});

test("overlapping calls, monotone token 0, cancellation without late replies, EOF during an uncooperative call",
  { timeout: 6000 }, async (t) => {
    const p = await server(t, { mock: true });
    await p.initialize();
    p.call(1, { prompt: "wait" }, { progressToken: 0 });
    let previous = -1;
    for (let i = 0; i < 3; i++) {
      const { method, params } = await p.read();
      assert.equal(method, "notifications/progress");
      assert.equal(params.progressToken, 0);
      assert.ok(params.progress > previous);
      previous = params.progress;
    }
    p.call("1", { prompt: "fast" });
    const fast = await p.read();
    assert.equal(fast.id, "1");
    assert.equal(body(fast).cwd, null);
    p.send(undefined, "notifications/cancelled", { requestId: 1 });
    p.send(undefined, "notifications/cancelled", { requestId: 123 });
    p.call(2, { prompt: "hang" }, { progressToken: "last" });
    for (let i = 0; i < 3; i++) assert.equal((await p.read()).params.progressToken, "last");
    p.send(3, "ping");
    assert.equal((await p.read()).id, 3);
    const end = performance.now();
    assert.match(await p.close(), /wait aborted/);
    assert.ok(performance.now() - end < 1500);
  });

test("two real Codex-style draws without a project ID stay on one canvas",
  { skip: !process.env.ADCRAFT_TEST_URL, timeout: 100_000 }, async (t) => {
    await verifyFake();
    const p = await server(t);
    async function draw(id, prompt) {
      const args = { prompt, open: false, save: false, wait_seconds: 45, model: "fake:deterministic-image" };
      p.call(id, args, { ...meta(), threadId: "thread-a", callId: "call-" + id });
      const result = body(await p.read());
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.equal(result.state, "ready", result.summary);
      return result;
    }
    const first = await draw(1, "Lime soda");
    p.send(2, "tools/call", {
      name: "adcraft_new_project", arguments: { name: "Coffee", open: false }, _meta: { ...meta(), threadId: "thread-b" },
    });
    const other = body(await p.read());
    assert.notEqual(other.project.id, first.project.id);
    const second = await draw(3, "Orange soda");
    assert.equal(second.project.id, first.project.id);
    assert.notEqual(second.nodes[0].id, first.nodes[0].id);
    t.diagnostic(`Both draws used ${first.project.id}. The other thread used ${other.project.id}.`);
    await p.close();
  });

test("reading another canvas during model lookup cannot redirect an implicit draw",
  { skip: !process.env.ADCRAFT_TEST_URL, timeout: 20_000 }, async (t) => {
    await verifyFake();
    const [a, b] = await Promise.all([createEmpty(), createEmpty()]);
    const proxy = await faultProxy(t);
    const p = await server(t, { env: { ADCRAFT_TEST_PROXY: proxy.url } });
    const thread = { ...meta(), threadId: "one" };
    async function canvas(id, project_id) {
      p.send(id, "tools/call", { name: "adcraft_canvas", arguments: { project_id }, _meta: thread });
      const reply = await p.read();
      assert.equal(reply.id, id);
      const result = body(reply);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.project.id;
    }
    assert.equal(await canvas(1, a.project_id), a.project_id);
    let started, resume;
    const lookup = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { resume = resolve; });
    proxy.rule = async ({ path }) => {
      if (path === "/api/v1/model-defaults") {
        started();
        await gate;
      }
    };
    p.call(2, { prompt: "Lemon soda", open: false, save: false, wait_seconds: 0 }, thread);
    await lookup;
    try {
      assert.equal(await canvas(3, b.project_id), b.project_id);
    } finally {
      resume();
    }
    const draw = body(await p.read());
    assert.equal(draw.ok, true, draw.summary);
    const canvases = await Promise.all([workflow(a.workflow_id), workflow(b.workflow_id)]);
    assert.deepEqual(canvases.map(({ nodes }) => nodes.some(node => node.node_id === draw.nodes[0].id)), [true, false]);
    assert.equal(draw.project.id, a.project_id);
    assert.equal(await canvas(4), b.project_id);
    await p.close();
  });

test("a new session of an older host cannot implicitly redraw another session's persisted project",
  { skip: !process.env.ADCRAFT_TEST_URL, timeout: 60_000 }, async (t) => {
    await verifyFake();
    const one = await server(t);
    const two = await server(t, { env: { ADCRAFT_CONFIG_DIR: one.dir } });
    async function use(p, id, name, args) {
      p.send(id, "tools/call", { name, arguments: args });
      return body(await p.read());
    }
    for (const p of [one, two]) await p.initialize();
    const created = await use(one, 1, "adcraft_new_project", { name: "Session isolation", open: false });
    assert.equal(created.ok, true, JSON.stringify(created.error));
    const fresh = await use(two, 1, "adcraft_redraw", { instruction: "make it blue", open: false });
    assert.equal(fresh.error?.code, "no_project");
    const explicit = await use(two, 2, "adcraft_open", { project_id: "last", launch: false });
    assert.equal(explicit.project.id, created.project.id);
    for (const p of [one, two]) await p.close();
  });
test("a new Codex thread cannot implicitly redraw the previous thread's persisted project",
  { skip: !process.env.ADCRAFT_TEST_URL, timeout: 60_000 }, async (t) => {
    await verifyFake();
    const p = await server(t);
    async function use(id, threadId, name, args) {
      p.send(id, "tools/call", { name, arguments: args, _meta: { ...meta(), threadId } });
      return body(await p.read());
    }
    const created = await use(1, "one", "adcraft_new_project", { name: "Thread isolation", open: false });
    assert.equal(created.ok, true, JSON.stringify(created.error));
    const fresh = await use(2, "two", "adcraft_redraw", { instruction: "make it blue", open: false });
    assert.equal(fresh.error?.code, "no_project");
    const current = await use(3, "one", "adcraft_open", { launch: false });
    assert.equal(current.project.id, created.project.id);
    const explicit = await use(4, "two", "adcraft_open", { project_id: "last", launch: false });
    assert.equal(explicit.project.id, created.project.id);
    await p.close();
  });

test("real stdio server lists tools then reads projects from the mock service",
  { skip: !process.env.ADCRAFT_TEST_URL, timeout: 60_000 }, async (t) => {
    const p = await server(t);
    await p.initialize();
    p.send(1, "tools/list");
    assert.equal((await p.read()).result.tools.length, 26);
    t.diagnostic(`Spawn through tools/list: ${Math.round(performance.now() - p.start)} ms`);
    p.send(2, "tools/call", { name: "adcraft_projects", arguments: { limit: "1" } });
    const data = body(await p.read());
    assert.equal(data.ok, true, JSON.stringify(data.error));
    assert.ok(data.projects.length <= 1);
    await p.close();
  });
