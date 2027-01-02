import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { open, start, status } from "../../adcraft/skills/adcraft/scripts/lib/ops/system.mjs";

async function host(t, url) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-system-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ADCRAFT_URL: url, ADCRAFT_CONFIG_DIR: dir, ADCRAFT_NO_BROWSER: "1", ADCRAFT_REPO: join(dir, "absent") };
  return (await createSession({ env })).context();
}

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { server, url: "http://127.0.0.1:" + server.address().port };
}

const media = ["image", "video", "audio"];
const model = (provider, output_type, unavailable_reason) => ({
  provider, output_type, model_id: provider + ":" + output_type, available: !unavailable_reason, unavailable_reason,
});
const real = media.map((type) => model("studio", type));
const fake = media.map((type) => model("fake", type));
const configured = { image: "studio:image", video: "studio:video", audio: "studio:audio", agent: "studio:writer" };

async function catalog(t, { mode = "real", defaults = configured, items = real, runnable = items.filter((m) => m.available) } = {}) {
  const requests = [];
  const { url } = await serve(t, (req, res) => {
    requests.push(req.method + " " + req.url);
    if (req.url === "/") return res.end("<title>AdCraft Workspace</title>");
    const paths = {
      "/api/v2/health": { status: "ok", service: "AdCraft", mode },
      "/api/v1/model-defaults": { defaults: { ...defaults, api_key: "private1" } },
      "/api/v2/provider-models/capabilities": { items: runnable },
      "/api/v2/provider-models/capabilities?include_unavailable=true": { items },
      "/api/v1/models": { items: [
        ...runnable.map((m) => ({ model_ref: m.model_id, provider_id: m.provider, capability: m.output_type })),
        { model_ref: "studio:writer", provider_id: "studio", capability: "text", config: "private2",
          capability_metadata: { agent_compatible: true } },
      ] },
    };
    if (paths[req.url]) return res.end(JSON.stringify(paths[req.url]));
    const unknown = { detail: { code: "workflow_not_found", message: "Workflow was not found." } };
    res.writeHead(404).end(req.url.endsWith("/codex") ? JSON.stringify(unknown) : "");
  });
  return { ctx: await host(t, url), requests };
}

test("status only lists usable models and names each provider missing credentials once", async (t) => {
  const missing = "provider_credentials_missing";
  const { ctx } = await catalog(t, {
    items: [
      { ...fake[0], token: "private3" }, real[1], model("vendor", "image", missing), model("vendor", "audio", missing),
      model("another", "video", missing), model("retired", "video", "provider_model_retired"),
      model("broken", "image", "private4"), model("unverified", "image"),
    ],
    runnable: [fake[0], real[1]],
    defaults: { ...configured, image: "fake:image" },
  });
  const { data } = await status(ctx);
  assert.equal(data.status, "ready");
  assert.equal(data.stop_command, undefined, "the plugin did not start this one");
  assert.deepEqual(data.models.map((m) => [m.model_ref, m.available, m.default]), [
    ["studio:video", true, true], ["studio:writer", true, false],
  ]);
  assert.equal(data.models.at(-1).agent_default, true);
  assert.deepEqual(data.providers_needing_keys, ["another", "vendor"]);
  assert.doesNotMatch(JSON.stringify(data), /private|api_key|token|retired|unverified|vendor:|another:/);
  assert.deepEqual(await readdir(ctx.config.dir), []);
});

for (const op of [status, start]) {
  test(op.name + " explains test placeholders and the missing director before the first generation", async (t) => {
    const { ctx, requests } = await catalog(t, {
      items: [...fake, ...real],
      defaults: { image: "fake:image", video: "fake:video", audio: "fake:audio", text: "studio:writer", agent: null },
    });
    const { data, summary } = await op(ctx);
    assert.equal(data.status, "ready");
    assert.equal(data.state, "ready");
    assert.match(summary, /running/i);
    const warning = data.warnings.join(" ");
    for (const word of ["pictures", "clips", "sound", "placeholders", "director"]) {
      assert.ok(warning.toLowerCase().includes(word), warning);
    }
    assert.match(summary, /providers.*keys.*Codex.*without/i);
    assert.doesNotMatch(warning, /enter a provider key/i);
    assert.equal(data.next[0].tool, "adcraft_open");
    assert.deepEqual(data.next[0].arguments, { page: "projects" });
    const paths = ["GET /", "GET /api/v2/health", "GET /api/v1/model-defaults", "GET /api/v2/workflows/none/codex"];
    if (op === start) {
      paths.push("GET /api/v2/provider-models/capabilities");
      assert.deepEqual(data.started, []);
      assert.equal(data.models, undefined);
    } else {
      paths.push("GET /api/v2/provider-models/capabilities?include_unavailable=true", "GET /api/v1/models");
    }
    assert.deepEqual(requests.sort(), paths.sort());
    assert.deepEqual(await readdir(ctx.config.dir), []);
  });

  test(op.name + " only flags missing defaults, and the mock director needs no key", async (t) => {
    const { ctx } = await catalog(t, {
      mode: "mock", defaults: { ...configured, video: "locked:video", agent: null },
      items: [...real, model("locked", "video", "provider_credentials_missing")],
    });
    const { data } = await op(ctx);
    assert.match(data.warnings[0], /clips/i);
    assert.doesNotMatch(data.warnings[0], /pictures|sound|director|placeholders/i);
    assert.equal(data.next[0].arguments.page, "projects");
  });

  test(op.name + " distinguishes a test director from a configured one in real mode", async (t) => {
    const { ctx } = await catalog(t, { defaults: { ...configured, agent: "fake:writer" } });
    const { data } = await op(ctx);
    assert.match(data.warnings[0], /director/i);
    assert.doesNotMatch(data.warnings[0], /pictures|clips|sound/i);
    assert.equal(data.next[0].arguments.page, "projects");
  });

  test(op.name + " keeps the usual project link when real defaults are ready", async (t) => {
    const { ctx } = await catalog(t, { items: [...fake, ...real] });
    const { data, summary } = await op(ctx);
    assert.match(summary, /Codex.*without a provider key/i);
    assert.doesNotMatch(summary, /providers need/i, "the providers have their keys");
    assert.equal(data.warnings, undefined);
    assert.equal(data.providers_needing_keys, undefined);
    assert.deepEqual(data.next[0].arguments, { page: "projects" });
  });
}

test("not found, port in use and API-only return distinct actionable states", async (t) => {
  let api = false;
  const { server, url } = await serve(t, (req, res) => {
    res.end(api && req.url === "/api/v2/health" ? '{"status":"ok","service":"AdCraft"}' : "other service");
  });
  const ctx = await host(t, url);
  const busy = await start(ctx);
  assert.equal(busy.data.status, "port_in_use");
  assert.equal(busy.data.conflicts[0].port, Number(new URL(url).port));
  assert.equal(busy.data.next[0].tool, "adcraft_status");
  api = true;
  const partial = await status(ctx);
  assert.equal(partial.data.status, "partial");
  assert.equal(partial.data.api, url);
  assert.equal(partial.data.web, null);
  assert.ok(partial.data.warnings[0].includes("catalog"));
  await assert.rejects(open(ctx), { code: "web_unavailable" });
  await new Promise((resolve) => server.close(resolve));
  const absent = await status(ctx);
  assert.equal(absent.data.status, "not_found");
  assert.match(absent.summary, /ask.*user.*adcraft_start.*folder/i);
  assert.doesNotMatch(absent.summary, /ADCRAFT_REPO|ADCRAFT_URL/);
  assert.ok(!absent.data.next?.length);
  assert.deepEqual(await readdir(ctx.config.dir), []);
});

test("status retires the shared connection when another program takes the port", async (t) => {
  let replaced = false;
  const { url } = await serve(t, (req, res) => {
    if (replaced) return res.writeHead(404).end();
    res.end(req.url === "/" ? "<title>AdCraft</title>" : '{"service":"AdCraft","status":"ok"}');
  });
  const { env } = await host(t, url);
  const { context } = await createSession({ env });
  assert.equal((await context().getApi()).origin, url);
  replaced = true;
  assert.equal((await status(context())).data.status, "port_in_use");
  await assert.rejects(context().getApi(), { code: "adcraft_unreachable" });
});

test("a persistence 503 ends both start and status with safe recovery instructions", async (t) => {
  let stage = "event_import";
  const { url } = await serve(t, (req, res) => {
    if (req.url === "/") return res.end("<title>AdCraft</title>");
    const detail = { code: "v2_persistence_not_ready", stage, message: "private failure" };
    res.writeHead(503).end(JSON.stringify({ detail }));
  });
  const ctx = await host(t, url);
  for (const op of [start, status]) {
    const result = await op(ctx);
    assert.equal(result.data.state, "failed");
    assert.equal(result.data.next, undefined);
    assert.match(result.summary, /database.*event_import.*upgrade may already have changed the data/i);
    const message = [result.summary, ...result.data.warnings].join(" ");
    assert.doesNotMatch(message, /nothing was deleted/i);
    assert.match(message, /folder.*backups.*unchanged.*checked/i);
    assert.match(message, /API log/);
    assert.match(message, /docs\/local-maintenance\.md/);
    assert.match(message, /v2\/migration-backups\/database/);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  stage = "lock";
  const locked = await status(ctx);
  assert.match(locked.summary, /lock stage.*nothing was changed.*start it again/i);
  assert.doesNotMatch(JSON.stringify(locked), /upgrade|backup/i);
  stage = "private arbitrary response";
  assert.doesNotMatch(JSON.stringify(await status(ctx)), /private/);
});

test("an unreadable catalog cannot turn a healthy start into a failure or a claim about missing keys", async (t) => {
  const { url } = await serve(t, (req, res) => {
    if (req.url === "/") return res.end("<title>AdCraft</title>");
    if (req.url === "/api/v2/health") return res.end('{"status":"ok","service":"AdCraft","mode":"real"}');
    res.writeHead(500).end("private provider error");
  });
  const ctx = await host(t, url);
  const { data } = await start(ctx);
  assert.equal(data.status, "ready");
  assert.deepEqual(data.started, []);
  assert.match(data.warnings[0], /catalog/i);
  assert.doesNotMatch(JSON.stringify(data), /private|provider key/);
  assert.equal(data.next[0].arguments.page, "projects");
});

test("canvas resolves a project, logs use its workflow, and launch false never opens", async () => {
  const web = "http://localhost:15202";
  const calls = [];
  const remembered = [];
  const ctx = {
    config: {}, session: { project: null },
    getEndpoints: async () => ({ web, api: web }),
    getApi: async () => ({ origin: web, get: async () => ({ data: { name: "Sample", project_id: "proj_1", workflow_id: "wf_2" } }) }),
    state: { remember: async (origin, change) => { if (change.canvasOpened) remembered.push([origin, change.project.id]); } },
    openBrowser: async (address) => { calls.push(address); return { opened: true }; },
  };
  assert.equal((await open(ctx, { launch: false })).data.url, web + "/workflow");
  const canvas = await open(ctx, { project_id: "proj_1", launch: false });
  assert.equal(canvas.data.url, web + "/workflow/proj_1");
  assert.equal(canvas.data.opened, false);
  assert.deepEqual(calls, []);
  const logs = await open(ctx, { page: "logs", project_id: "proj_1" });
  assert.equal(logs.data.opened, true);
  assert.deepEqual(calls, [web + "/logs/wf_2"]);
  assert.deepEqual(remembered, []);
  assert.equal((await open(ctx, { project_id: "proj_1" })).data.opened, true);
  assert.deepEqual(calls.splice(1), [web + "/workflow/proj_1"]);
  assert.deepEqual(remembered, [[web, "proj_1"]]);
  ctx.getEndpoints = async () => ({ web: "https://example.invalid" });
  ctx.config.allowRemote = true;
  const address = await open(ctx, { page: "models" });
  assert.equal(address.data.url, "https://example.invalid/api-space");
  assert.equal(address.data.opened, false);
  assert.equal(calls.length, 1);
  ctx.signal = AbortSignal.abort();
  await assert.rejects(open(ctx), { code: "cancelled" });
});

test("opening a canvas records its original API origin without reconnecting after launch", async () => {
  const web = "http://localhost:15203";
  const api = "http://localhost:18203";
  let launched = false;
  const ctx = {
    config: {}, session: { project: null },
    getEndpoints: async () => ({ web, api }),
    async getApi() {
      assert.equal(launched, false, "no API lookup after opening the browser");
      return { origin: api, get: async () => ({ data: { project_id: "proj_a", workflow_id: "wf_a", name: "A" } }) };
    },
    state: { async remember(origin, { canvasOpened }) {
      assert.equal(origin, api);
      if (canvasOpened) throw new Error("private storage failure");
    } },
    openBrowser: async () => { launched = true; return { opened: true }; },
  };
  const result = await open(ctx, { project_id: "proj_a" });
  assert.equal(result.data.opened, true);
  assert.match(result.data.warnings[0], /remember|record/i);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

const live = process.env.ADCRAFT_TEST_URL;
test("live status and open use the shared origin without launching a browser", { skip: !live }, async (t) => {
  const ctx = await host(t, live);
  const result = await status(ctx);
  assert.equal(result.data.status, "ready");
  assert.ok(result.data.models.some((model) => typeof model.available === "boolean"));
  const resultPage = await open(ctx, { page: "models" });
  assert.equal(resultPage.data.url, new URL("/api-space", live).href);
  assert.equal(resultPage.data.opened, false);
  assert.match(resultPage.data.warnings[0], /ADCRAFT_NO_BROWSER/);
});
