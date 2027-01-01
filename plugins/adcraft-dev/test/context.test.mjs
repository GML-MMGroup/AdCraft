import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createSession, failure } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { projectRef } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";
import { open } from "../../adcraft/skills/adcraft/scripts/lib/ops/system.mjs";

async function settings(t) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-context-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    ADCRAFT_CONFIG_DIR: dir, ADCRAFT_NO_BROWSER: "1", ADCRAFT_REPO: join(dir, "absent"),
    ADCRAFT_URL: process.env.ADCRAFT_TEST_URL || "http://127.0.0.1:1",
  };
}

async function localServer(t, handler) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("typed error replies keep actionable details and omit credentials and traces", () => {
  const cause = new AdcraftError("provider_failed", "Login failed. Bearer example-value", {
    status: 502, hint: "Open the models page.", details: {
      model: "test", api_key: "hidden", nested: { access_token: "hidden", stack: "trace" },
    },
  });
  const { error } = failure(cause);
  assert.equal(error.status, 502);
  assert.equal(error.details.model, "test");
  assert.equal(error.hint, "Open the models page.");
  assert.doesNotMatch(JSON.stringify(error), /example-value|hidden|trace/);
});

test("session scopes memory, state survives a new session, browser failure is nonfatal", async (t) => {
  const env = await settings(t);
  const logs = [];
  const root = await createSession({ env, log: (message) => logs.push(message), openBrowser() { throw Error("no desktop"); } });
  const first = root.context({ progress: (message, fraction) => logs.push([message, fraction]) });
  assert.ok(Object.isFrozen(first.config));
  assert.equal(first.config.url, env.ADCRAFT_URL);
  assert.equal(first.cwd, null);
  first.log("diagnostic");
  first.progress("working", 0.25);
  assert.deepEqual(logs, ["diagnostic", ["working", 0.25]]);
  const project = { id: "proj_one", workflow_id: "wf_one", name: "汽水", canvas_url: null };
  first.session.project = project;
  first.session.lastNodeIds = ["node_one"];
  await first.state.remember(first.config.url, first.session);
  assert.equal(root.context().session, first.session);
  assert.equal(root.context({ isolated: true }).session.project, null);
  assert.equal((await first.openBrowser(env.ADCRAFT_URL)).opened, false);
  const second = (await createSession({ env, cwd: tmpdir() })).context();
  assert.equal(second.cwd, tmpdir());
  assert.deepEqual(second.session, { project: null, lastNodeIds: [], accepted: 0, saveChoices: new Map() });
  assert.deepEqual(await second.state.project(second.config.url), project);
  assert.deepEqual(await second.state.lastNodeIds(second.config.url), ["node_one"]);
  assert.equal((await second.openBrowser(env.ADCRAFT_URL)).opened, false);
});

test("discovery is lazy and retried after startup, lost connections and non-AdCraft responses", async (t) => {
  const env = await settings(t);
  let checks = 0;
  let web = false;
  let projects = (res) => res.writeHead(412).end("{}");
  env.ADCRAFT_URL = await localServer(t, (req, res) => {
    if (req.url === "/") return res.end(web ? "<title>AdCraft</title>" : "");
    if (req.url === "/api/v2/health") {
      if (++checks === 1) return res.writeHead(503).end();
      return res.end('{"service":"AdCraft","status":"ok"}');
    }
    if (req.url === "/api/v2/projects") return projects(res);
    res.writeHead(404).end();
  });
  const { context } = await createSession({ env });
  const first = context();
  assert.equal(first.config.url, env.ADCRAFT_URL);
  assert.equal(checks, 0);
  await assert.rejects(first.getApi(), { code: "adcraft_unreachable" });
  const [api, other] = await Promise.all([first.getApi(), context().getApi()]);
  assert.ok(api instanceof ApiClient);
  assert.notEqual(api, other);
  assert.equal(api, await first.getApi());
  assert.equal((await first.getEndpoints()).web, null);
  assert.equal(checks, 2);

  await assert.rejects(api.get("/api/v2/projects"), { status: 412 });
  assert.equal((await first.getEndpoints()).web, null);
  assert.equal(checks, 2);
  web = true;
  projects = (res) => res.writeHead(503).end("{}");
  await assert.rejects(api.get("/api/v2/projects"), { status: 503 });
  assert.equal((await context().getEndpoints()).web, env.ADCRAFT_URL);
  assert.equal(checks, 3);
  const reconnected = await first.getApi();
  assert.notEqual(api, reconnected);
  projects = (res) => res.end("not JSON");
  await assert.rejects(other.get("/api/v2/projects"), { code: "unexpected_response" });
  await context().getEndpoints();
  assert.equal(checks, 3, "a late error from an old request must not evict a fresh connection");
  await assert.rejects(reconnected.get("/api/v2/projects"), { code: "unexpected_response" });
  await context().getApi();
  assert.equal(checks, 4);
  projects = (res) => res.destroy();
  await assert.rejects((await first.getApi()).post("/api/v2/projects"), { code: "adcraft_unreachable", retryable: false });
  await context().getApi();
  assert.equal(checks, 5);
});

test("API-only discovery lasts one call and a restored web app stays cached", async (t) => {
  const env = await settings(t);
  let online = false;
  let pages = 0;
  let health = 0;
  env.ADCRAFT_URL = await localServer(t, (req, res) => {
    if (req.url === "/") {
      pages++;
      return online ? res.end("<title>AdCraft</title>") : res.writeHead(503).end();
    }
    if (req.url === "/api/v2/health") {
      health++;
      return res.end('{"service":"AdCraft","status":"ok"}');
    }
    res.writeHead(404).end();
  });
  const { context } = await createSession({ env });
  const project = { projectId: "proj_soda", workflowId: "wf_soda", name: "Soda" };
  const home = { page: "home", launch: false };
  const first = context();
  await assert.rejects(open(first, home), { code: "web_unavailable" });
  assert.equal((await first.getApi()).origin, env.ADCRAFT_URL);
  assert.equal((await projectRef(first, project)).canvas_url, null);
  assert.deepEqual([health, pages], [1, 1]);

  await assert.rejects(open(context(), home), { code: "web_unavailable" });
  assert.deepEqual([health, pages], [2, 2]);
  online = true;
  assert.equal((await open(context(), home)).data.url, env.ADCRAFT_URL + "/");
  assert.equal((await projectRef(context(), project)).canvas_url, env.ADCRAFT_URL + "/workflow/proj_soda");
  assert.deepEqual([health, pages], [3, 3]);
});

test("a connection that status finds closed is checked again instead of trusted", async (t) => {
  const env = await settings(t);
  const found = ["http://127.0.0.1:1/", "http://127.0.0.1:2/"];
  const { context } = await createSession({ env, findEndpoints: async () => ({ api: found[0], web: found.shift() }) });
  const first = await context().getEndpoints();
  assert.equal(await context().getEndpoints(), first);
  context().reconnect();
  assert.notEqual((await context().getEndpoints()).api, first.api);
});

test("cancelling one of two callers preserves their shared probe and independent HTTP signals", { timeout: 2000 }, async (t) => {
  const env = await settings(t);
  let checks = 0;
  let requests = 0;
  let startProbe, startRead;
  const probe = new Promise((resolve) => { startProbe = resolve; });
  const read = new Promise((resolve) => { startRead = resolve; });
  env.ADCRAFT_URL = await localServer(t, (req, res) => {
    if (req.url === "/") return res.end("<title>AdCraft</title>");
    if (req.url === "/api/v2/health") {
      if (++checks === 1) return startProbe(res);
      return res.end('{"service":"AdCraft","status":"ok"}');
    }
    if (req.url === "/api/v2/projects" && ++requests === 1) return startRead();
    res.end('{"ok":true}');
  });
  const { context } = await createSession({ env });
  const a = new AbortController();
  const b = new AbortController();
  const first = context({ signal: a.signal }).getApi();
  const second = context({ signal: b.signal }).getApi();
  const response = await probe;
  a.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(checks, 1);
  assert.equal(response.destroyed, false);
  response.end('{"service":"AdCraft","status":"ok"}');
  const api = await second;
  const pending = api.get("/api/v2/projects");
  await read;
  b.abort();
  await assert.rejects(pending, { code: "cancelled" });
  await assert.rejects(api.get("/api/v2/projects"), { code: "cancelled" });
  const other = await context().getApi();
  assert.equal((await other.get("/api/v2/projects")).data.ok, true);
  assert.equal(requests, 2);
  assert.equal(checks, 1);
});

test("the last cancelled waiter abandons discovery and the next call can start fresh", async (t) => {
  const env = await settings(t);
  let first;
  const { context } = await createSession({
    env, async findEndpoints({ signal }) {
      if (first) return { api: env.ADCRAFT_URL };
      first = signal;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      signal.throwIfAborted();
    },
  });
  const controller = new AbortController();
  const request = context({ signal: controller.signal }).getApi();
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(first.aborted, true);
  assert.equal((await context().getApi()).origin, env.ADCRAFT_URL);
});

test("the real stack and client agree on a checked mock endpoint", { skip: !process.env.ADCRAFT_TEST_URL }, async (t) => {
  const env = await settings(t);
  const ctx = (await createSession({ env })).context();
  const endpoints = await ctx.getEndpoints();
  assert.equal(endpoints.api, env.ADCRAFT_URL);
  const api = await ctx.getApi();
  assert.equal((await api.get("/api/v2/health")).data.service, "AdCraft");
});
