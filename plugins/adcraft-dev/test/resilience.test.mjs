import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { faultProxy, json } from "../fault-proxy.mjs";
import {
  connectMcp, createEmpty, events, integration, original, request, runtime, sandbox, success, workflow,
} from "../harness.mjs";
import { checkSaved, preview } from "../media-check.mjs";

const cases = [];
function scenario(name, exercise) {
  cases.push([name, async t => {
    const proxy = await faultProxy(t);
    const options = await sandbox(t, proxy.url);
    const send = await connectMcp(options);
    const wf = await createEmpty();
    const wid = wf.workflow_id;
    const call = (verb, input) => send(verb, { project_id: wf.project_id, ...input });
    const draw = input => call("draw", { prompt: name, wait_seconds: 15, save: false, ...input });
    await exercise({ t, proxy, send, call, draw, options, wf, wid });
    assert.ok(proxy.hits, "The fault rule was never exercised");
  }]);
}

const matches = (method, tail) => call => call.method === method && call.path.endsWith(tail);
const newNode = matches("POST", "/nodes");
const run = matches("POST", "/runs");

function notReady(result) {
  assert.notEqual(result.state, "ready", "Reported ready despite missing result");
  if (!result.ok) {
    assert.ok(result.error.code && result.error.message);
    assert.doesNotMatch(result.error.message, /\n\s*at /);
  } else assert.ok(["working", "partial", "failed", "needs_input"].includes(result.state), result.summary);
}

async function once(wid, id) {
  // On a busy computer the result can arrive after the call that waited for it has returned.
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(300)) {
    if ((await workflow(wid)).nodes.find(n => n.node_id === id)?.status === "ready") break;
  }
  const history = await events(wid);
  for (const event of ["execution_queued", "node_generation_started", "node_output_published"]) {
    const items = history.filter(e => e.event_type === event);
    assert.equal(items.length, 1, "Expected exactly one " + event);
    if (items[0].node_id) assert.equal(items[0].node_id, id);
  }
  const wf = await workflow(wid);
  const node = wf.nodes.find(n => n.node_id === id);
  assert.equal(node.status, "ready");
  const bytes = await original(node.output_asset_id, node.output_asset_version_id);
  assert.ok(bytes.length > 0);
  return node;
}

scenario("stale If-Match during a concurrent canvas edit", async ({ proxy, draw, wid }) => {
  let edit;
  proxy.rule = async call => {
    if (!newNode(call) || edit) return;
    const response = await request("/workflows/" + wid + "/nodes", {
      method: "POST", headers: { "Content-Type": "application/json", "If-Match": call.etag },
      body: JSON.stringify({
        node_type: "image", creative_role: "general_image", title: "Browser edit",
        generation_prompt: "Keep this draft", position: { x: 0, y: 0 },
      }),
    });
    edit = (await response.json()).node;
    return {};
  };
  const result = success("draw", await draw());
  const creates = proxy.calls.filter(newNode);
  assert.deepEqual(creates.map(c => c.status), [412, 201]);
  assert.notEqual(creates[0].etag, creates[1].etag);
  const wf = await workflow(wid);
  assert.equal(wf.nodes.length, 2);
  const preserved = wf.nodes.find(n => n.node_id === edit.node_id);
  assert.deepEqual(preserved, edit, "Concurrent draft was modified");
  const added = await once(wid, result.nodes[0].id);
  assert.notDeepEqual(added.position, edit.position);
});

for (const status of [500, 502, 503]) {
  scenario(status + " on generation submission after node creation", async ({ proxy, draw, wid, call }) => {
    proxy.rule = c => run(c) && { reply: json(status, { detail: "Temporary outage" }) };
    const response = await draw();
    notReady(response);
    const wf = await workflow(wid);
    assert.equal(wf.nodes.length, 1);
    const [draft] = wf.nodes;
    assert.equal(draft.status, "draft");
    assert.equal((await runtime(wid)).active_execution_id, null);
    assert.equal((await events(wid)).filter(e => e.event_type === "execution_queued").length, 0);
    assert.ok(JSON.stringify(response).includes(draft.node_id), "Result does not identify the recoverable draft");
    proxy.rule = () => null;
    const retry = success("run", await call("run", { node_ids: [draft.node_id], wait_seconds: 15 }));
    assert.equal(retry.state, "ready", retry.summary);
    await once(wid, draft.node_id);
    assert.equal((await workflow(wid)).nodes.length, 1);
  });
}

scenario("lost reply after a committed node creation", async ({ proxy, draw, wid, call, send, t }) => {
  proxy.rule = c => newNode(c) && !proxy.hits && { lost: true };
  const result = await draw();
  const wf = await workflow(wid);
  assert.equal(proxy.calls.filter(newNode)[0].status, 201);
  assert.equal(wf.nodes.length, 1, "A lost reply duplicated the node");
  const [node] = wf.nodes;
  const history = await events(wid);
  assert.ok(history.filter(e => e.event_type === "execution_queued").length <= 1);
  if (node.status !== "ready") notReady(result);
  t.diagnostic("After commit: " + node.status + ", returned " + (result.state ?? result.error?.code));
  // Reproduce the recovery advice exactly, only on this fresh, verified fake project.
  const hint = result.error?.hint ?? "";
  if (result.error?.retryable && /adcraft_start.*try again/i.test(hint) && !/canvas/i.test(hint)) {
    success("start", await send("start", { wait_seconds: 3 }));
    await draw();
    const after = await workflow(wid);
    t.diagnostic("Following the retry hint left " + after.nodes.length + " nodes: " + after.nodes.map(n => n.status).join(", "));
    assert.equal(after.nodes.length, 1, "Following the suggested retry duplicated a committed node");
  }
  const canvas = success("canvas", await call("canvas"));
  assert.ok(canvas.nodes.some(n => n.id === node.node_id));
  const advice = [result.summary, result.error?.message, hint, ...result.warnings ?? []].join(" ");
  assert.ok(JSON.stringify(result).includes(node.node_id) || /canvas|inspect.*project/i.test(advice),
    "Lost node acknowledgement leaves a hidden draft and no advice to inspect the canvas");
  assert.ok(!result.next?.some(n => n.tool === "adcraft_draw"), "Follow-up suggests another creation");
});

scenario("cut in the middle of an accepted run response", async ({ proxy, draw, call, wid, t }) => {
  proxy.rule = c => run(c) && !proxy.hits && { cut: true };
  const result = await draw();
  const submissions = proxy.calls.filter(run);
  assert.equal(submissions[0].status, 202);
  assert.equal(new Set(submissions.map(c => c.key)).size, 1);
  const wf = await workflow(wid);
  assert.equal(wf.nodes.length, 1);
  const [node] = wf.nodes;
  if (node.status !== "ready") notReady(result);
  t.diagnostic("Truncated 202 returned " + (result.state ?? result.error?.code));
  const recovered = success("wait", await call("wait", { node_ids: [node.node_id], wait_seconds: 15 }));
  const actual = await once(wid, node.node_id);
  assert.equal(recovered.state, "ready", recovered.summary);
  assert.equal(recovered.nodes[0].asset_version_id, actual.output_asset_version_id);
  assert.ok(JSON.stringify(result).includes(node.node_id), "Accepted run was lost to the host");
});

scenario("lost 202 after a confirmed fake video run", async ({ proxy, draw, wid, call, t }) => {
  proxy.rule = c => run(c) && !proxy.hits && { lost: true };
  let result = await draw({ media: "video", duration_seconds: 2, resolution: "480p", confirm_cost: true });
  const calls = proxy.calls.filter(run);
  assert.equal(calls[0].status, 202);
  assert.ok(calls[0].key);
  assert.equal(new Set(calls.map(c => c.key)).size, 1, "A new idempotency key risks a second paid run");
  const wf = await workflow(wid);
  assert.equal(wf.nodes.length, 1);
  const [node] = wf.nodes;
  if (result.state === "ready") assert.equal(node.status, "ready");
  else result = await call("wait", { node_ids: [node.node_id], wait_seconds: 15 });
  const completed = await once(wid, node.node_id);
  assert.equal(result.state, "ready", result.summary ?? result.error?.message);
  assert.equal(result.nodes[0].asset_version_id, completed.output_asset_version_id);
  t.diagnostic("Run requests " + calls.length + ", one key, one generation, one published asset");
});

scenario("503 while reading progress after an accepted run", async ({ proxy, draw, call, wid, t }) => {
  proxy.rule = c => c.path.endsWith("/runtime") && proxy.calls.some(r => run(r) && r.status === 202)
    && { reply: json(503, { detail: "Runtime unavailable" }) };
  const interrupted = await draw({ wait_seconds: 0 });
  const wf = await workflow(wid);
  assert.equal(wf.nodes.length, 1);
  const [node] = wf.nodes;
  const shown = interrupted.nodes?.find(n => n.id === node.node_id);
  t.diagnostic("Server node " + node.status + ", reported " + (interrupted.state ?? interrupted.error?.code));
  if (node.status !== "ready") {
    notReady(interrupted);
    assert.notEqual(shown?.status, "ready");
  }
  assert.ok(shown, "No node id for the already accepted run");
  assert.ok(!interrupted.next?.some(n => ["adcraft_draw", "adcraft_run"].includes(n.tool)),
    "The follow-up would resubmit an accepted run");
  proxy.rule = () => null;
  const recovered = success("wait", await call("wait", { node_ids: [shown.id], wait_seconds: 15 }));
  const actual = await once(wid, node.node_id);
  assert.equal(recovered.state, "ready");
  assert.equal(recovered.nodes[0].asset_version_id, actual.output_asset_version_id);
});

scenario("truncated preview and connection cut mid-download", async ({ proxy, call, draw, wid, options }) => {
  proxy.rule = c => c.path.endsWith("/preview") && {
    edit(reply) { reply.body = reply.body.subarray(0, Math.floor(reply.body.length / 2)); },
  };
  const result = success("draw", await draw());
  assert.ok(proxy.hits > 0, "Server did not request the damaged preview");
  if (result.images.length) preview(result);
  const id = result.nodes[0].id;
  const node = await once(wid, id);
  const output_dir = join(options.cwd, "recovery");
  proxy.rule = c => c.path.endsWith("/content") && { cut: true };
  const failed = await call("save", { node_ids: [id], output_dir });
  assert.ok(proxy.hits >= 2 && proxy.calls.some(c => c.path.endsWith("/content")));
  notReady(failed);
  assert.deepEqual(await readdir(output_dir).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  }), [], "Truncated file left behind");
  proxy.rule = () => null;
  const saved = success("save", await call("save", { node_ids: [id], output_dir }));
  const files = await readdir(output_dir);
  assert.equal(files.length, 1);
  assert.ok(JSON.stringify(saved).includes(JSON.stringify(join(output_dir, files[0]))));
  await checkSaved(output_dir, join(output_dir, files[0]), node);
});

scenario("JPEG with an invalid quantization table but intact markers", async ({ proxy, draw, wid }) => {
  proxy.rule = c => c.path.endsWith("/preview") && {
    edit({ body }) {
      const table = body.indexOf(Buffer.from([0xff, 0xdb]));
      assert.ok(table > 0, "Expected a JPEG preview with a quantization table");
      body[table + 4] = 0xff;
    },
  };
  const result = success("draw", await draw());
  await once(wid, result.nodes[0].id);
  // Dropping the preview or providing a decodable fallback are both safe.
  if (result.images.length) preview(result);
});

scenario("unconfirmed video without a project cannot create one", async ({ proxy, send }) => {
  proxy.rule = c => c.method === "GET" && c.path.endsWith("/health") && {};
  const ask = success("draw", await send("draw", { media: "video", prompt: "Ice in a glass" }));
  assert.equal(ask.state, "needs_confirmation");
  assert.deepEqual(proxy.calls.filter(c => c.method !== "GET").map(c => c.path), []);
});

scenario("model becomes unavailable before creation", async ({ proxy, wid, wf, draw }) => {
  proxy.rule = c => c.path.endsWith("/provider-models/capabilities") && {
    edit(reply) {
      const catalog = JSON.parse(reply.body);
      for (const model of catalog.items.filter(item => item.output_type === "image")) {
        model.available = false;
        model.unavailable_reason = "Model unavailable";
      }
      reply.body = Buffer.from(JSON.stringify(catalog));
    },
  };
  const result = await draw();
  notReady(result);
  assert.equal((await workflow(wid)).revision, wf.revision);
  assert.ok(!proxy.calls.some(c => c.method !== "GET"));
});

scenario("foreign service returns HTTP 200 on the configured port", async ({ proxy, send, draw }) => {
  proxy.rule = () => ({ reply: json(200, { status: "ok", service: "Unrelated", mode: "mock" }) });
  notReady(await send("status"));
  notReady(await draw());
  assert.ok(proxy.calls.some(c => c.path === "/api/v2/health"));
  assert.ok(proxy.calls.every(c => c.method === "GET" && ["/", "/api/v2/health"].includes(c.path)),
    "Sent application data to a foreign service");
});

scenario("a zero-second wait reads a slow server once and returns its real state", async ({ proxy, call, wid, t }) => {
  proxy.rule = c => c.path.endsWith("/workflows/" + wid) && { delay: 5500 };
  const started = Date.now();
  const result = success("wait", await call("wait", { wait_seconds: 0 }));
  const elapsed = Date.now() - started;
  t.diagnostic("wait_seconds=0 took " + elapsed + " ms");
  assert.ok(elapsed < 11_000, "a second slow read would take this long, not " + elapsed + " ms");
  assert.equal(result.state, "ready");
  assert.equal((await runtime(wid)).active_execution_id, null);
});

test("MCP through a fault-injecting HTTP proxy", { ...integration, concurrency: 3 }, t =>
  Promise.all(cases.map(([name, runCase]) => t.test(name, runCase))));
