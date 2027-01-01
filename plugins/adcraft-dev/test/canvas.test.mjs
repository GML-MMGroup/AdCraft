import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import {
  cancel, canvas, generationResult, summarizeNodes, wait, waitForNodes,
} from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { run } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";

const endpoints = { web: "http://localhost:15189", api: "http://localhost:18100" };
const project = { id: "proj_demo", workflow_id: "wf_demo", name: "Example", canvas_url: endpoints.web + "/workflow/proj_demo" };
const path = "/api/v2/workflows/wf_demo";
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64",
);

function node(id, status = "draft", fields = {}) {
  return {
    node_id: id, node_type: "image", title: "Photo " + id, creative_role: "general_image", status,
    generation_prompt: "full prompt", summary_prompt: "summary", metadata: { digest: "internal" },
    ...(status === "ready" && { output_asset_id: "asset_" + id, output_asset_version_id: "ver_" + id }),
    ...fields,
  };
}

function fixture(nodes = [], runtime = {}) {
  const workflow = { nodes, bindings: [] };
  const calls = [];
  const progress = [];
  const controller = new AbortController();
  const api = {
    origin: endpoints.web,
    timeline: { items: [] },
    async get(url, options) {
      if (url === path + "/codex") throw new AdcraftError("http_404", "Not found", { status: 404 });
      calls.push(url);
      if (url === "/api/v2/projects/proj_demo") return { data: { ...project, project_id: project.id } };
      if (url === path) return { data: workflow };
      if (url === path + "/chat/timeline") return { data: api.timeline };
      if (url.startsWith(path + "/chat/turns/")) return { data: await api.turn(url.split("/").at(-1), options.signal) };
      if (url === path + "/runtime") return { data: runtime };
      if (url.endsWith("/preview") || url.endsWith("/poster")) {
        assert.ok(options.query.v);
        return { data: new Response(pixel) };
      }
      assert.fail("Unexpected GET " + url);
    },
    async post(url, { json }) {
      calls.push(url);
      assert.deepEqual(json, { reason: "user_cancelled" });
      return { data: { cancelled_node_ids: ["a"] } };
    },
  };
  const ctx = {
    state: { async remember() {} }, session: { project },
    getApi: async () => api, getEndpoints: async () => endpoints, signal: controller.signal,
    progress: (message) => progress.push(message),
  };
  return { ctx, workflow, api, calls, controller, progress };
}

test("versioned content links prefer the web origin and also work with the API alone", () => {
  const workflow = { nodes: [node("a", "ready", { output_asset_id: "asset_a/b", output_asset_version_id: "v +1" })] };
  const [image] = summarizeNodes(workflow, {}, { endpoints });
  assert.deepEqual(image, {
    id: "a", type: "image", role: "general_image", title: "Photo a", status: "ready", asset_id: "asset_a/b",
    asset_version_id: "v +1", media_url: endpoints.web + "/api/v2/assets/asset_a%2Fb/content?v=v+%2B1",
  });
  const [direct] = summarizeNodes(workflow, {}, { endpoints: { api: endpoints.api }, includePrompts: true });
  assert.equal(new URL(direct.media_url).origin, endpoints.api);
  assert.equal(direct.prompt, "full prompt");
});

test("a text that was cleared is a draft again, and older fields do not stand in for it", () => {
  const texts = [{ content: "", script_text: "Old words" }, {}, { content: "New words" }, { script_text: "Old words" }];
  const nodes = texts.map((structured_content, i) => node("n" + i, "ready", { node_type: "script", structured_content }));
  assert.deepEqual(summarizeNodes({ nodes }, {}).map(({ status }) => status), ["draft", "draft", "ready", "ready"]);
});

test("canvas keeps 100 nodes compact, filters connections and adds at most four requested previews",
  async () => {
    const { ctx, workflow, calls } = fixture(Array.from({ length: 100 }, (_, i) => node("n" + i, "ready", {
      generation_prompt: "private".repeat(1000), structured_content: { digest: "internal" },
    })));
    workflow.bindings = [
      { source: { source_node_id: "n0" }, target_node_id: "n1", input_role: "image_reference" },
      { source: { source_asset_id: "asset_a", source_asset_version_id: "v1" }, target_node_id: "n1", input_role: "image_reference" },
      { source: { source_node_id: "n2" }, target_node_id: "n3", input_role: "image_reference", enabled: false },
    ];
    const result = await canvas(ctx, {});
    assert.equal(result.data.nodes.length, 100);
    assert.ok(JSON.stringify(result.data).length < 30000);
    assert.doesNotMatch(JSON.stringify(result.data), /digest|internal|prompt|private|metadata/);
    assert.equal(result.images, undefined);
    assert.equal(result.data.connections[2].enabled, false);
    const filtered = await canvas(ctx, { node_ids: ["n1"], include_prompts: true });
    assert.equal(filtered.data.nodes[0].prompt, "private".repeat(1000));
    assert.deepEqual(filtered.data.connections, [
      { from: "n0", to: "n1", role: "image_reference" },
      { from: "asset_a", to: "n1", role: "image_reference", asset_version_id: "v1" },
    ]);
    const previews = await canvas(ctx, { previews: true });
    assert.equal(previews.images.length, 4);
    assert.equal(calls.filter((url) => url.endsWith("/preview")).length, 4);
  });

test("runtime phases and latest attempts override the previous result of a regeneration", async () => {
  const { ctx } = fixture([
    node("a", "ready"), node("b", "ready", { latest_attempt: { status: "failed", error: { message: "No input" } } }),
    node("c", "draft", { latest_attempt: { status: "running" } }), node("d", "ready"),
  ], { node_runtime: {
    a: { visible_status: "ready", phase: "queued" }, b: { visible_status: "ready" },
    d: { visible_status: "ready", phase: "waiting_provider" },
  } });
  const result = await wait(ctx, { node_ids: ["a", "b", "c", "d"], wait_seconds: 0 });
  assert.equal(result.data.state, "working");
  assert.deepEqual(result.data.nodes.map((n) => n.status), ["queued", "failed", "working", "working"]);
  assert.equal(result.data.next[0].tool, "adcraft_wait");
  assert.deepEqual(result.data.next[0].arguments, { project_id: "proj_demo", node_ids: ["a", "b", "c", "d"] });
  assert.equal(result.images, undefined);
  const failure = await wait(ctx, { node_ids: ["b"], wait_seconds: 50 });
  assert.equal(failure.data.state, "failed");
  assert.equal(failure.data.nodes[0].error, "No input");
  assert.equal(failure.data.nodes[0].asset_id, undefined);
  assert.equal(failure.summary, "Generation failed: No input.");
});

test("generation summaries describe the user's media progress", async () => {
  const { ctx, workflow } = fixture([node("a", "working"), node("b", "ready")]);
  let result = await wait(ctx, { node_ids: ["a", "b"], wait_seconds: 0 });
  assert.equal(result.summary, "1 of 2 images is ready, 1 is still being generated.");
  workflow.nodes[0] = node("a", "ready");
  result = await wait(ctx, { node_ids: ["a", "b"], wait_seconds: 0 });
  assert.equal(result.summary, "2 images are ready.");
  workflow.nodes[0] = node("a", "failed", { error: { message: "Provider stopped" } });
  result = await wait(ctx, { node_ids: ["a"], wait_seconds: 0 });
  assert.equal(result.summary, "Generation failed: Provider stopped.");
});

test("failed, waiting and blocked nodes keep useful diagnostics without credentials or stack frames", async () => {
  const error = { code: "provider_error", message: "Provider refused token=synthetic_value\n    at simulated (file:1:2)" };
  const { ctx } = fixture([
    node("attempt", "failed", { latest_attempt: { status: "failed", error } }),
    node("live", "failed"), node("direct", "failed", { error }),
    node("waiting", "draft", { latest_attempt: { status: "waiting", error } }),
    node("blocked", "draft", { latest_attempt: { status: "blocked", error } }),
  ], { node_runtime: { live: { error }, blocked: { blocked_by_node_ids: ["attempt"] } } });
  const result = await canvas(ctx, {});
  for (const item of result.data.nodes) {
    assert.match(item.error, /Provider refused/);
    const single = await wait(ctx, { node_ids: [item.id], wait_seconds: 0 });
    assert.doesNotMatch(JSON.stringify(single), /synthetic_value|simulated/);
  }
  assert.doesNotMatch(JSON.stringify(result), /synthetic_value|simulated/);
});

function codexState(...tasks) {
  return {
    generation_executor: "codex",
    nodes: tasks.map(({ node_id, rewritten = false, ...task }) =>
      ({ node_id, executor: "codex", task: task.status ? task : null, rewritten })),
  };
}

test("a Codex node shows how its own task ended and a failure before any task", () => {
  const ended = (id, status, message) => node(id, "failed", {
    latest_attempt: { execution_id: "new", status, error: message && { message } },
  });
  const workflow = { nodes: [
    ended("clip", "failed", "No video tool."), ended("tool", "failed", "The tool stopped."),
    ended("start", "failed", "This direction cannot be used here."), { ...ended("off", "cancelled"), status: "draft" },
  ] };
  const task = (node_id, status, message, execution_id = "new") =>
    ({ node_id, task_id: "task_" + node_id, execution_id, status, error: message && { message } });
  const state = codexState(
    task("clip", "blocked", "No video tool."), task("tool", "failed", "The tool stopped."),
    task("start", "blocked", "No picture tool.", "old"), task("off", "cancelled"),
  );
  const nodes = summarizeNodes(workflow, {}, { state });
  assert.deepEqual(nodes.map((n) => n.status), ["blocked", "failed", "failed", "cancelled"]);
  assert.deepEqual(nodes.slice(0, 3).map((n) => n.error),
    ["No video tool.", "The tool stopped.", "This direction cannot be used here."]);
});

test("text written by hand after a failed run is ready", () => {
  const latest_attempt = { execution_id: "e", status: "failed", updated_at: "2026-01-01T10:00:00Z", error: { message: "Stopped" } };
  // A new title or prompt also moves the node's own time.
  const script = (id, content = "Shot 1.") => node(id, "ready", {
    node_type: "script", output_asset_id: null, updated_at: "2026-01-01T11:00:00Z", latest_attempt, structured_content: { content },
  });
  const workflow = { nodes: [script("retitled"), script("written"), script("cleared", " ")] };
  const shown = (state) => summarizeNodes(workflow, {}, { state }).map((n) => [n.status, n.error]);
  const rewritten = true;
  const state = codexState({ node_id: "retitled" }, { node_id: "written", rewritten }, { node_id: "cleared", rewritten });
  const failed = ["failed", "Stopped"];
  assert.deepEqual(shown(state), [failed, ["ready", undefined], ["draft", undefined]]);
  assert.deepEqual(shown(undefined), [failed, failed, failed]);
  Object.assign(latest_attempt, { status: "cancelled", error: null });
  assert.deepEqual(shown(state), [["cancelled", undefined], ["ready", undefined], ["draft", undefined]]);
  // A run that began after the state was read is not over.
  latest_attempt.status = "running";
  assert.deepEqual(shown(state).map(([status]) => status), ["working", "working", "working"]);
});

test("a retry step for a failed video asks for cost approval again before making any changes", async (t) => {
  const error = {
    code: "provider_failed", message: "Provider timed out.", retryable: true,
    actionable_failure: { failure_class: "transient", retry_scope: "execution", user_action: "retry", retryable: true },
  };
  const video = node("clip", "failed", { node_type: "video", latest_attempt: { status: "failed", error } });
  const model = {
    model_id: "studio:clip", provider: "studio", provider_model_id: "clip", output_type: "video", available: true,
    accepted_input_types: ["text"], supported_parameters: [],
  };
  const responses = {
    ["/api/v2/projects/" + project.id]: { ...project, project_id: project.id },
    [path]: { nodes: [video], bindings: [] },
    [path + "/runtime"]: { node_runtime: {} },
    "/api/v1/model-defaults": { defaults: { video: model.model_id } },
    "/api/v1/models": { items: [{ model_ref: model.model_id, provider_id: model.provider, provider_model_id: model.provider_model_id, capability: "video" }] },
    "/api/v2/provider-models/capabilities": { items: [model] },
  };
  const methods = new Set();
  const server = createServer((request, response) => {
    methods.add(request.method);
    const data = responses[request.url.split("?")[0]];
    if (data) response.end(JSON.stringify(data));
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const api = new ApiClient({ origin: "http://127.0.0.1:" + server.address().port });
  const { ctx } = fixture();
  ctx.getApi = async () => api;
  const result = await wait(ctx, { node_ids: ["clip"], wait_seconds: 0 });
  const retry = result.data.next?.find((step) => step.tool === "adcraft_run");
  assert.ok(retry);
  assert.deepEqual(retry.arguments, { project_id: project.id, node_ids: ["clip"], retry_failed: true });
  assert.match(JSON.stringify(result), /(?:charg|bill).*again/i);
  const confirmation = await run(ctx, retry.arguments);
  assert.equal(confirmation.data.state, "needs_confirmation");
  assert.equal(confirmation.data.next[0].arguments.retry_failed, true);
  assert.deepEqual([...methods], ["GET"]);
});

test("revision advice asks for a different prompt instead of retrying the failed request", async () => {
  const error = {
    code: "provider_declined", message: "Request declined.", retryable: false,
    actionable_failure: { failure_class: "deterministic", retry_scope: "none", user_action: "revise", retryable: false },
  };
  const { ctx } = fixture([node("picture", "failed", { latest_attempt: { status: "failed", error } })]);
  for (const result of [await canvas(ctx, {}), await wait(ctx, {}), await generationResult(ctx, project, ["picture"])]) {
    assert.match(JSON.stringify(result), /(?:different|change|revise|new|edit|rewrite).*prompt/i);
    assert.ok(!result.data.next?.some((step) => step.tool === "adcraft_run"));
  }
});

test("draw, redraw and run use media names for single, mixed and partial results", async () => {
  const { ctx, workflow } = fixture([
    node("a", "ready"), node("b", "ready"), node("c", "working"), node("d", "queued"),
    node("v", "working", { node_type: "video" }), node("s", "ready", { node_type: "audio" }),
  ]);
  const summary = async (...ids) => (await generationResult(ctx, project, ids, { waitSeconds: 0 })).summary;
  assert.equal(await summary("a"), "The image is ready.");
  assert.equal(await summary("s"), "The audio clip is ready.");
  assert.equal(await summary("v"), "The video is still being generated.");
  assert.equal(await summary("a", "b", "c", "d"), "2 of 4 images are ready, 2 are still being generated.");
  assert.equal(await summary("a", "s"), "2 results are ready.");
  workflow.nodes[1] = node("b", "failed", { error: { message: "The provider timed out." } });
  assert.match(await summary("a", "b"), /1 of 2 images is ready.*1 failed.*provider timed out/i);
});

function scheduled(...sources) {
  return {
    execution_id: "run", phase: "waiting_for_input", waiting_reason: "waiting_for_input",
    waiting_for_node_ids: sources, missing_required_source_node_ids: sources, blocked_by_node_ids: [],
  };
}

test("a storyboard between scheduler waves stays active even after every upstream image is ready", async () => {
  const runtime = {
    active_execution_id: "run", execution_status: "waiting",
    node_runtime: { film: scheduled("frame"), frame: scheduled("a", "b") },
  };
  const { ctx, workflow } = fixture([
    node("film", "draft", { node_type: "video" }), node("frame"), node("a", "ready"), node("b", "ready"),
  ], runtime);
  const first = await canvas(ctx, { node_ids: ["film"] });
  assert.equal(first.data.state, "working");
  assert.equal(first.data.nodes[0].status, "queued");
  assert.equal(first.data.nodes[0].error, undefined);
  assert.deepEqual(first.data.next[0].arguments, { project_id: project.id, node_ids: ["film"] });
  ctx.progress = () => {
    for (const n of workflow.nodes.slice(0, 2)) {
      Object.assign(n, { status: "ready", latest_attempt: { status: "succeeded", execution_id: "run" } });
    }
  };
  assert.equal((await wait(ctx, { node_ids: ["film"], wait_seconds: 3 })).data.state, "ready");
});

test("prompt preparation is automatic, but terminal blocks, missing inputs and old executions are not", async () => {
  const runtime = {
    active_execution_id: "run", execution_status: "waiting",
    node_runtime: {
      frame: { ...scheduled(), phase: "blocked_by_upstream" }, clip: scheduled("frame"),
      stopped: { ...scheduled("a"), phase: "blocked_by_upstream", blocked_by_node_ids: ["a"] },
      missing: scheduled("a", "absent"), old: { ...scheduled("a"), execution_id: "past" },
    },
  };
  const { ctx } = fixture([
    node("frame", "draft", { prompt_preparation: { status: "working" }, latest_attempt: { status: "waiting" } }),
    node("clip"), node("a", "ready"), node("stopped"), node("missing"), node("old"),
  ], runtime);
  const poll = (id) => wait(ctx, { node_ids: [id], wait_seconds: 0 });
  assert.equal((await poll("clip")).data.state, "working");
  for (const id of ["stopped", "missing", "old"]) {
    const result = await poll(id);
    assert.equal(result.data.state, "needs_input", id);
    assert.match(result.summary, /run|reconnect|check|fix|retry/i);
  }
  assert.match((await poll("missing")).summary, /absent/);
  assert.doesNotMatch((await poll("missing")).summary, /from a,/);
});

test("only generated placeholders on the requested output versions point to model setup", async () => {
  const { ctx, workflow } = fixture([
    node("fake", "ready"), node("paid", "ready", { model_ref: "fake:old" }),
    node("upload", "ready", { execution_mode: "source_only" }), node("later", "draft"),
  ]);
  workflow.assets = [
    { asset_id: "asset_fake", version_id: "ver_fake", provider: "fake" },
    { asset_id: "asset_paid", version_id: "old", provider: "fake" },
    { asset_id: "asset_paid", version_id: "ver_paid", provider: "studio" },
    { asset_id: "asset_upload", version_id: "ver_upload", provider: "fake" },
  ];
  for (const read of [wait, canvas]) {
    const result = await read(ctx, { node_ids: ["paid", "fake"] });
    assert.equal(result.data.warnings.length, 1);
    assert.match(result.data.warnings[0], /built-in test model.*only.*placeholder/i);
    const settings = result.data.next.filter((step) => step.tool === "adcraft_open");
    assert.equal(settings.length, 1);
    assert.deepEqual(settings[0].arguments, { page: "models" });
    const actual = await read(ctx, { node_ids: ["paid", "upload"] });
    assert.equal(actual.data.warnings, undefined);
    assert.ok(!actual.data.next?.some((step) => step.tool === "adcraft_open"));
  }
});

test("only visible ready results from the matching attempt count toward one reference warning", async () => {
  const nodes = Array.from({ length: 100 }, (_, i) => node("n" + i, "ready", {
    latest_attempt: { execution_id: "current", status: "succeeded" },
  }));
  const limited = {
    execution_id: "current",
    omitted_optional_inputs: [{ binding_id: "direct", reason_code: "omitted_provider_reference_limit",
      asset_id: "asset_upload", asset_version_id: "ver_upload", media_type: "image", checksum: "private" }],
  };
  const node_runtime = Object.fromEntries(nodes.map((n) => [n.node_id, limited]));
  node_runtime.n0 = { ...limited, execution_id: "old" };
  nodes[1] = node("n1", "working");
  const { ctx } = fixture(nodes, { node_runtime });
  const { data } = await canvas(ctx, {});
  assert.equal(data.warnings?.length, 1);
  assert.match(data.warnings[0], /98.*Photo n2.*model.*fewer references/i);
  assert.doesNotMatch(data.warnings[0], /private|asset_upload|omitted_provider_reference_limit/);
  const filtered = await canvas(ctx, { node_ids: ["n0", "n1"] });
  assert.equal(filtered.data.warnings, undefined);
  const one = await wait(ctx, { node_ids: ["n9"], wait_seconds: 0 });
  assert.match(one.data.warnings[0], /Photo n9.*model.*fewer references/i);
  const missing = ["n3", "n4"].map((source_node_id) => ({ source_node_id, reason_code: "omitted_no_output" }));
  node_runtime.n9 = { execution_id: "current", omitted_optional_inputs: missing };
  const multiple = await wait(ctx, { node_ids: ["n9"] });
  assert.equal(multiple.data.warnings.length, 1);
  assert.match(multiple.data.warnings[0], /Photo n9.*Photo n3.*Photo n4/);
  missing.push(...limited.omitted_optional_inputs);
  const mixed = await canvas(ctx, { node_ids: ["n9"] });
  assert.equal(mixed.data.warnings.length, 1);
  assert.match(mixed.data.warnings[0], /Photo n9.*Photo n3.*Photo n4.*model.*fewer references/i);
});

test("director failure recovery comes first and model setup appears only once", async () => {
  const { ctx, api } = fixture([node("a", "failed", { error: { code: "provider_credentials_missing" } })]);
  api.timeline = { items: [{ speaker: "user", entry_type: "message", metadata: { turn_id: "turn_1" } }] };
  api.turn = () => ({
    turn_id: "turn_1", status: "failed", turn_kind: "message", request: { text: "Film a cup" },
    error_code: "provider_credentials_missing",
  });
  for (const result of [await canvas(ctx, {}), await wait(ctx, {}), await wait(ctx, { turn_id: "turn_1" })]) {
    assert.equal(result.data.error_code, "provider_credentials_missing");
    assert.match(result.data.reply, /director.*provider key/i);
    assert.deepEqual(result.data.next.map((s) => s.tool), ["adcraft_open", "adcraft_chat"]);
    assert.deepEqual(result.data.next[0].arguments, { page: "models" });
    assert.match(result.data.next[0].why, /default text model/i);
    assert.deepEqual(result.data.next[1].arguments, { project_id: project.id, message: "Film a cup" });
  }
});

test("blocked and waiting nodes return their upstream reasons immediately when no work is running", async () => {
  const { ctx, progress } = fixture([node("a"), node("b")], {
    active_execution_id: "run", execution_status: "waiting",
    node_runtime: {
      a: { phase: "blocked_by_upstream", blocked_by_node_ids: ["c"] },
      b: { phase: "waiting_for_input", missing_required_source_node_ids: ["d", "e"] },
    },
  });
  const result = await wait(ctx, { node_ids: ["b", "a"], wait_seconds: 10 });
  assert.deepEqual(progress, []);
  assert.equal(result.data.state, "needs_input");
  assert.deepEqual(result.data.nodes.map((n) => n.status), ["waiting", "waiting"]);
  assert.match(result.data.nodes[0].error, /input.*d, e/);
  assert.match(result.data.nodes[1].error, /Blocked.*c/);
});

test("missing and failed results are individually reported alongside successful results", async () => {
  const { ctx } = fixture([node("a", "ready"), node("b", "failed",
    { error: { code: "provider_reference_delivery_unavailable", message: "Transport failed." } })]);
  const result = await generationResult(ctx, project, ["a", "b", "c"], { waitSeconds: 0 });
  assert.equal(result.data.state, "partial");
  assert.match(result.summary, /image reference.*describe the clip in the prompt/);
  assert.doesNotMatch(result.summary, /replace mode/);
  assert.deepEqual(result.data.nodes.map((n) => n.status), ["ready", "failed", "failed"]);
  assert.match(result.data.nodes[2].error, /not found/);
  assert.equal(result.images.length, 1);
});

test("cancelled calls stop polling during sleep without cancelling the execution", async () => {
  const { ctx, controller, progress, calls } = fixture([node("a", "working")], { active_execution_id: "run" });
  ctx.progress = (message) => {
    progress.push(message);
    setTimeout(() => controller.abort(), 10);
  };
  const start = Date.now();
  await assert.rejects(waitForNodes(ctx, project, ["a"], { waitSeconds: 10 }), { code: "cancelled" });
  assert.ok(Date.now() - start < 1000);
  assert.match(progress[0], /1 working/);
  assert.deepEqual(calls, [path + "/runtime", path]);
  await assert.rejects(wait(ctx, {}), { code: "cancelled" });
  assert.equal(calls.length, 2);
});

test("wait for everything follows running jobs to completion and excludes unrelated old errors",
  async () => {
    const { ctx, workflow, progress } = fixture([node("old", "failed"), node("a", "working"), node("earlier", "ready")]);
    ctx.progress = (message) => {
      progress.push(message);
      workflow.nodes[1] = node("a", "ready");
    };
    const result = await wait(ctx, { wait_seconds: 2 });
    assert.equal(progress.length, 1);
    assert.equal(result.data.state, "ready");
    assert.deepEqual(result.data.nodes.map((n) => n.id), ["a"]);
    assert.equal(result.images.length, 1);
    const save = result.data.next?.find((step) => step.tool === "adcraft_save");
    assert.deepEqual(save?.arguments, { project_id: project.id, node_ids: ["a"] });
  });

test("wait offers to save just the requested results that have finished media", async () => {
  const { ctx } = fixture([
    node("clip", "ready", { node_type: "video" }), node("audio", "ready", { node_type: "audio" }),
    node("failed", "failed"), node("unrelated", "ready"), node("text", "ready", { node_type: "text", output_asset_id: null }),
  ]);
  const result = await wait(ctx, { node_ids: ["clip", "failed", "text", "audio"] });
  assert.equal(result.data.state, "partial");
  const saves = result.data.next?.filter((step) => step.tool === "adcraft_save");
  assert.deepEqual(saves?.map((s) => s.arguments), [{ project_id: project.id, node_ids: ["clip", "audio"] }]);
});

test("waiting for a large batch gives save steps within the tool's 32-node limit", async () => {
  const nodes = Array.from({ length: 33 }, (_, i) => node("clip" + i, "ready", { node_type: "video" }));
  const result = await wait(fixture(nodes).ctx, {});
  const saves = result.data.next?.filter((step) => step.tool === "adcraft_save") ?? [];
  assert.ok(saves.every((step) => step.arguments.node_ids.length <= 32));
  assert.deepEqual(saves.flatMap((step) => step.arguments.node_ids), nodes.map((n) => n.node_id));
});

test("turn waits preserve the director's reply, current question and continuation arguments",
  async () => {
    const { ctx, calls, api } = fixture();
    let rounds = 0;
    api.turn = (id) => {
      assert.equal(id, "turn_1");
      rounds++;
      return { turn_id: id, status: rounds < 3 ? "running" : "completed" };
    };
    api.timeline = {
      items: [{
        entry_type: "message", speaker: "adcraft_video_agent", content: "Which style?", metadata: { turn_id: "turn_1" },
      }],
      current_session_actions: [{ action_id: "q1", action: "set_creative_authority", state: "pending", label: "Choose" }],
    };
    const current = await wait(ctx, { turn_id: "turn_1", wait_seconds: 0 });
    assert.equal(current.data.state, "working");
    assert.equal(current.data.next[0].arguments.turn_id, "turn_1");
    const result = await wait(ctx, { turn_id: "turn_1", wait_seconds: 3 });
    assert.equal(result.data.reply, "Which style?");
    assert.equal(result.data.state, "needs_input");
    assert.match(result.data.pending.id, /^q1/);
    assert.ok(!calls.includes(path));
  });

test("only explicit cancel posts to the observed active run, tolerating a race with completion", async () => {
  const runtime = {};
  const { ctx, api, calls } = fixture([], runtime);
  assert.deepEqual((await cancel(ctx, {})).data.cancelled_node_ids, []);
  runtime.active_execution_id = "run/1";
  const result = await cancel(ctx, {});
  assert.deepEqual(result.data.cancelled_node_ids, ["a"]);
  assert.match(result.data.warnings[0], /bill/);
  assert.equal(calls.at(-1), path + "/runs/run%2F1/cancel");
  api.post = async () => { throw new AdcraftError("execution_already_terminal", "Finished"); };
  assert.deepEqual((await cancel(ctx, {})).data.cancelled_node_ids, []);
  api.post = async () => { throw new AdcraftError("execution_cancel_failed", "Unable to cancel"); };
  await assert.rejects(cancel(ctx, {}), { code: "execution_cancel_failed" });
});

test("a waiting selection follows upstream work, including chains and cyclic links", async () => {
  const { ctx } = fixture([node("a"), node("b"), node("c", "working")], {
    node_runtime: {
      a: { phase: "waiting_for_input", waiting_for_node_ids: ["b"] },
      b: { phase: "waiting_for_input", waiting_for_node_ids: ["a", "c"] },
    },
  });
  const result = await wait(ctx, { node_ids: ["a"], wait_seconds: 0 });
  assert.equal(result.data.state, "working");
  assert.equal(result.data.nodes.length, 1);
  assert.match(result.data.nodes[0].error, /input from b/);
});

test("the latest terminal attempt wins over a stale running phase and links to model settings", async () => {
  const { ctx } = fixture([node("a", "ready", {
    latest_attempt: { execution_id: "run", status: "failed", error: { code: "provider_credentials_missing" } },
  })], { node_runtime: { a: { execution_id: "run", phase: "running" } } });
  const result = await wait(ctx, { node_ids: ["a"], wait_seconds: 0 });
  assert.equal(result.data.state, "failed");
  assert.equal(result.data.next[0].tool, "adcraft_open");
  assert.deepEqual(result.data.next[0].arguments, { page: "models" });
});

test("idle canvas and wait suggest runnable drafts without pre-approving generation", async () => {
  const { ctx, workflow, api } = fixture([
    node("upload", "draft", { execution_mode: "source_only" }), node("edit", "draft", { node_type: "editing" }),
    node("empty", "draft", { generation_prompt: "", prompt_preparation: { status: "waiting_user" } }),
    node("preparing", "draft", { prompt_preparation: { status: "queued" } }),
    node("failed", "failed"),
  ]);
  for (const read of [canvas, wait]) {
    const options = { wait_seconds: 0 };
    assert.ok(!(await read(ctx, options)).data.next?.some((s) => s.tool === "adcraft_run"));
    workflow.nodes.push(node("clip", "draft", { node_type: "video" }));
    const result = await read(ctx, options);
    const run = result.data.next.find((s) => s.tool === "adcraft_run");
    assert.equal(run.arguments.project_id, project.id);
    assert.equal(run.arguments.all_drafts, true);
    assert.ok(!run.arguments.confirm_cost);
    assert.ok(!run.arguments.retry_failed);
    workflow.nodes.push(node("other"), node("finished", "ready"));
    const finished = await read(ctx, { node_ids: ["finished"] });
    assert.ok(!finished.data.next?.some((s) => s.tool === "adcraft_run"));
    const subset = await read(ctx, { node_ids: ["clip", "empty", "finished"] });
    assert.deepEqual(subset.data.next.filter((s) => s.tool === "adcraft_run").map((s) => s.arguments),
      [{ project_id: project.id, node_ids: ["clip"] }]);
    workflow.nodes.splice(-2);
    workflow.nodes.push(node("busy", "working"));
    assert.deepEqual((await read(ctx, options)).data.next.map((s) => s.tool), ["adcraft_wait"]);
    workflow.nodes.pop();
    api.timeline = { items: [], current_session_actions: [
      { action_id: "q1", action: "set_creative_authority", state: "pending", label: "Choose" },
    ] };
    const pending = await read(ctx, options);
    assert.ok(pending.data.pending);
    assert.ok(!pending.data.next?.some((s) => s.tool === "adcraft_run"));
    api.timeline = { items: [] };
    workflow.nodes.pop();
  }
});

test("export suggestions check enabled clips, the timeline preview and soundtrack", async () => {
  const manifest = { manifest_revision: 1, video_entries: [{ binding_id: "clip" }, { asset_id: "unused", enabled: false }],
    bgm: { asset_id: "track" } };
  const content = { manifest };
  const { ctx, workflow } = fixture([
    node("edit", "draft", { node_type: "editing", structured_content: content }),
    node("video", "ready", { node_type: "video" }),
  ]);
  workflow.bindings.push({ binding_id: "clip", source: { source_node_id: "video" }, target_node_id: "edit" });
  workflow.assets = [{ asset_id: "asset_video", status: "ready", media_type: "video" }];
  const check = async (possible) => {
    for (const read of [canvas, wait]) {
      const { data } = await read(ctx, {});
      const exports = data.next?.filter((s) => s.tool === "adcraft_export") ?? [];
      assert.equal(exports.length, Number(possible));
      if (possible) assert.deepEqual(exports[0].arguments, { project_id: project.id, node_id: "edit" });
    }
  };
  await check(false);
  workflow.assets.push({ asset_id: "track", status: "ready", media_type: "audio" });
  await check(true);
  content.preview = { clips: [{ reference_id: "clip", availability: "pending", warning: "source_media_invalid" }] };
  await check(false);
  content.preview.clips[0].availability = "available";
  delete content.preview.clips[0].warning;
  content.preview.bgm_availability = "failed";
  await check(false);
  manifest.bgm.enabled = false;
  await check(true);
  manifest.video_entries[0].enabled = false;
  await check(false);
  manifest.video_entries[0].enabled = true;
  manifest.manifest_revision = 0;
  await check(false);
});

test("a zero-wait canvas read includes a slow director response from the local server", async (t) => {
  const server = createServer((request, response) => {
    const url = request.url.split("?")[0];
    const send = (data) => response.end(JSON.stringify(data));
    if (url === "/api/v2/projects/proj_demo") send({ ...project, project_id: project.id });
    else if (url === path) send({ nodes: [node("a", "ready")], bindings: [] });
    else if (url === path + "/runtime") send({ node_runtime: {} });
    else if (url === path + "/chat/timeline") setTimeout(() => send({ items: [] }), 2800);
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const api = new ApiClient({ origin: "http://127.0.0.1:" + server.address().port });
  const { ctx } = fixture();
  ctx.getApi = async () => api;
  const result = await canvas(ctx, {});
  assert.equal(result.data.nodes[0].id, "a");
  assert.equal(result.data.state, "ready");
});

test("later polls are still bounded by the requested wait plus the usual grace period", { timeout: 6500 }, async () => {
  const { ctx, api } = fixture();
  let reads = 0;
  api.turn = () => ++reads === 1 ? { status: "running", turn_id: "turn_1" } : new Promise(() => {});
  await assert.rejects(wait(ctx, { turn_id: "turn_1", wait_seconds: 1 }), { code: "timeout", retryable: true });
  assert.equal(reads, 2);
});

test("a stalled director read cannot exceed the fifteen-second first-read budget or outlive cancellation",
  { timeout: 20000 }, async () => {
    const { ctx, controller, api } = fixture();
    let blocked;
    api.turn = (_id, signal) => {
      blocked = signal;
      return new Promise(() => {});
    };
    const first = Date.now();
    await assert.rejects(wait(ctx, { turn_id: "slow", wait_seconds: 0 }), { code: "timeout", retryable: true });
    assert.ok(Date.now() - first >= 14_900);
    assert.equal(blocked.aborted, true);
    const start = Date.now();
    const pending = wait(ctx, { turn_id: "slow", wait_seconds: 45 });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(pending, { code: "cancelled" });
    assert.equal(blocked.aborted, true);
    assert.ok(Date.now() - start < 1000);
  });
