import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { draw, redraw, run } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";
import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { validate } from "../../adcraft/skills/adcraft/scripts/lib/validate.mjs";

const image = {
  model_id: "fake:image", output_type: "image", provider: "fake", available: true,
  accepted_input_types: ["text", "image"], reference_limits: { image: 2 }, max_references: 2,
  supported_parameters: ["aspect_ratio"], supported_aspect_ratios: ["1:1", "16:9"],
};
const paid = { ...image, model_id: "studio:image", provider: "studio" };
const video = {
  model_id: "fake:video", output_type: "video", provider: "fake", available: true,
  accepted_input_types: ["text", "video", "image"], reference_limits: { image: 9, video: 2 }, max_references: 11,
  supported_parameters: ["duration_seconds", "aspect_ratio", "resolution", "generate_audio"],
  supported_aspect_ratios: ["16:9"], supported_resolutions: ["720p"], duration_range_seconds: [2, 9],
  supports_native_audio: true, default_parameters: { duration_seconds: 5, resolution: "720p" },
};
const unavailable = { ...paid, model_id: "studio:off", available: false, unavailable_reason: "provider_credentials_missing" };

function draft(index, media = "image", fields = {}) {
  return {
    node_id: `node_${index}`, title: `Draft ${index}`, revision: 1, status: "draft",
    node_type: media, creative_role: `general_${media}`, execution_mode: "generative", parameters: {},
    model_selection_mode: "default", generation_prompt: "An orange", position: { x: index * 500, y: 0 },
    ...fields,
  };
}

function setup(nodes = []) {
  const project = { id: "proj_1", name: "test", workflow_id: "wf_1", canvas_url: "http://localhost/workflow/proj_1" };
  const path = "/api/v2/workflows/wf_1";
  const workflow = { project_id: project.id, workflow_id: project.workflow_id, revision: 1, nodes, bindings: [], assets: [] };
  const posts = [];
  const defaults = { image: image.model_id, video: video.model_id, agent: "studio:agent", text: "fake:text" };
  const models = [image, paid, video, unavailable];
  const records = models.filter((model) => model.available).map((model) => ({
    model_ref: model.model_id, capability: model.output_type, provider_id: model.provider,
    provider_model_id: model === paid ? "picture-native" : model.model_id.split(":")[1],
  }));
  records.push({ model_ref: "studio:agent", capability: "text", provider_id: "studio", capability_metadata: { agent_compatible: true } });
  const api = {
    origin: "http://localhost",
    async get(url) {
      if (url === path + "/codex") throw new AdcraftError("http_404", "Not found", { status: 404 });
      if (url === "/api/v1/models") return { data: { items: records } };
      if (url === "/api/v1/model-defaults") return { data: { defaults } };
      if (url === "/api/v2/provider-models/capabilities") return { data: { items: models } };
      if (url === "/api/v2/projects/proj_1") return { data: { ...project, project_id: project.id } };
      if (url === path) return { data: structuredClone(workflow), etag: String(workflow.revision) };
      if (url === path + "/runtime") return { data: { node_runtime: {} } };
      if (url === path + "/assets") return { data: { assets: workflow.assets } };
      assert.fail(`Unexpected GET ${url}`);
    },
    async post(url, options) {
      posts.push({ url, ...options });
      const { json } = options;
      assert.equal(options.ifMatch, String(workflow.revision));
      if (url === path + "/nodes") {
        const node = draft(nodes.length + 1, json.node_type, json);
        nodes.push(node);
        workflow.revision++;
        return { data: { node, workflow } };
      }
      if (url === path + "/bindings") {
        workflow.bindings.push(json);
        workflow.revision++;
        return { data: { binding: json, workflow } };
      }
      assert.equal(url, path + "/runs");
      // Without Codex routes this is an earlier AdCraft, which refuses unknown fields.
      assert.deepEqual(Object.keys(json).sort(),
        ["expected_node_revisions", "node_ids", "retry_failed", "scope", "source_action"]);
      assert.ok(options.idempotencyKey);
      const ids = json.scope === "all_drafts" ? nodes.filter((node) => node.status === "draft").map((node) => node.node_id) : json.node_ids;
      for (const node of nodes) if (ids.includes(node.node_id)) node.status = "working";
      return { data: { accepted_node_ids: ids, joined_node_ids: [] } };
    },
    async patch(url, options) {
      posts.push({ url, ...options });
      const node = nodes.find((item) => url.endsWith("/" + item.node_id));
      Object.assign(node, options.json);
      node.revision++;
      workflow.revision++;
      return { data: { node, workflow } };
    },
  };
  let persisted = [];
  const ctx = {
    getApi: async () => api, getEndpoints: async () => ({ web: api.origin, api: api.origin }),
    signal: new AbortController().signal, cwd: null, progress() {},
    session: { project, lastNodeIds: [] },
    state: {
      async project() { return project; },
      async lastNodeIds() { return persisted; },
      async remember(origin, patch) { if (patch.lastNodeIds) persisted = patch.lastNodeIds; },
    },
  };
  return { ctx, api, workflow, defaults, posts, models };
}

const instant = { wait_seconds: 0, save: false, open: false };
const ready = { status: "ready", output_asset_id: "asset_1", output_asset_version_id: "v1" };
const asset = (id, version_id = "v1") => ({ asset_id: id, version_id, media_type: "image", status: "ready" });

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

function userConsent({ summary, data }) {
  assert.equal(data.state, "needs_confirmation");
  assert.match(summary, /nothing was created or started/i);
  assert.match(data.next[0].why, /\buser\b/i);
  assert.match(data.next[0].why, /agree|approv|consent|confirm/i);
  assert.doesNotMatch(summary + " " + data.next[0].why, /\byou(?:r)?\b/i);
  const args = data.next[0].arguments;
  assert.notEqual(args.confirm_cost, true);
  assert.match(data.next[0].why, /confirm_cost/);
  assert.match(args.cost_id, /^[a-f0-9]{12}$/);
  if (data.project) assert.equal(args.project_id, data.project.id);
  return { ...args, confirm_cost: true };
}

for (const mode of ["draw", "replace", "variant"]) {
  test("one concurrent " + mode + " approval makes one edit and starts one run", async () => {
    const original = draft(1, "video", ready);
    const { ctx, posts } = setup([original]);
    const tool = mode === "draw" ? draw : redraw;
    const input = mode === "draw" ? { prompt: "Waves", media: "video" }
      : { node_id: original.node_id, instruction: "Waves", mode };
    const args = userConsent(await tool(ctx, { ...input, ...instant }));
    const copy = Object.fromEntries(Object.entries(args).reverse());
    const [first, second] = await Promise.all([tool(ctx, args), tool({ ...ctx, session: { ...ctx.session } }, copy)]);
    assert.equal(posts.filter(p => p.url.includes("/nodes")).length, 1);
    assert.equal(posts.filter(p => p.url.endsWith("/runs")).length, 1);
    assert.deepEqual(first, second);
    const runs = () => posts.filter(p => p.url.endsWith("/runs")).length;
    // A host repeats a call whose answer it lost, sometimes from a new process.
    for (const session of [ctx.session, { project: ctx.session.project }]) {
      if (mode === "replace") {
        await assert.rejects(tool({ ...ctx, session }, args), { code: "node_already_working" });
        continue;
      }
      const again = await tool({ ...ctx, session }, args);
      const next = userConsent(again);
      assert.equal(runs(), 1);
      assert.match(again.summary, /already used for “.+” \(node_2\).*another one/);
      assert.deepEqual(again.data.next[1], { ...again.data.next[1], tool: "adcraft_canvas",
        arguments: { project_id: "proj_1", node_ids: ["node_2"] } });
      assert.notEqual(next.cost_id, args.cost_id);
    }
    if (mode === "replace") return;
    // The user can still want another take of the same thing.
    await tool(ctx, userConsent(await tool(ctx, args)));
    assert.equal(runs(), 2);
  });
}

for (const [name, tool] of Object.entries({ draw, redraw })) {
  test("two processes with one approval start one " + name, async () => {
    const { ctx, api, posts } = setup([draft(1, "video", ready)]);
    const input = tool === draw ? { prompt: "Waves", media: "video" } : { node_id: "node_1", instruction: "Waves" };
    const args = userConsent(await tool(ctx, { ...input, ...instant }));
    const { post } = api;
    let twin;
    api.post = async (url, options) => {
      if (!twin && url.endsWith("/nodes")) {
        // The other process gets its node in first, so the server refuses this one.
        twin = tool({ ...ctx, cwd: "elsewhere", session: { project: ctx.session.project } }, args);
        await twin;
        throw new AdcraftError("workflow_revision_conflict", "Stale", { status: 412 });
      }
      return post(url, options);
    };
    await assert.rejects(tool(ctx, args), { code: "request_already_started" });
    assert.equal((await twin).data.state, "working");
    assert.deepEqual(posts.map(p => p.url.split("/").at(-1)), ["nodes", "runs"]);
  });
}

test("a new project of one conversation is not created twice for one approval", async () => {
  const { ctx, api } = setup();
  const keys = [];
  api.post = async (url, options) => {
    if (url !== "/api/v2/projects") throw new AdcraftError("stop", "Stop here");
    keys.push(options.idempotencyKey);
    return { data: { project_id: "proj_1", workflow_id: "wf_1", status: "active" } };
  };
  const start = async (thread, prompt = "Waves", fields = {}) => {
    const fresh = { ...ctx, session: {}, codexIdentity: thread && { sessionId: "cxs_" + keys.length, thread } };
    const args = userConsent(await draw(fresh, { ...instant, media: "video", prompt, ...fields }));
    await draw(fresh, args).catch(error => assert.equal(error.code, "stop"));
  };
  for (const args of [["a"], ["a"], ["b"], ["a", "Snow"], ["a", "Waves", { duration_seconds: 3 }], [], []]) await start(...args);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set(keys).size, 6);
});

test("a replacement refused by a changed executor leaves the node as it was", async () => {
  for (const edited of [null, { title: "Renamed" }, { generation_prompt: "Storm" }]) {
    const original = draft(1, "video", { ...ready, parameters: { duration_seconds: 2 }, title: "Sea" });
    const { ctx, api, workflow, posts } = setup([original, draft(2, "image", { ...ready, output_asset_id: "asset_2" })]);
    workflow.assets.push(asset("asset_2"));
    const before = structuredClone(original);
    const { post } = api;
    api.post = async (url, options) => {
      if (url.endsWith("/bindings")) {
        const { data } = await post(url, options);
        workflow.bindings.at(-1).binding_id = "bind_1";
        return { data: structuredClone(data) };
      }
      if (edited) Object.assign(original, edited, { revision: original.revision + 1 });
      throw new AdcraftError("node_executor_changed", "Changed", { status: 409 });
    };
    api.request = async (method, url, options) => {
      assert.deepEqual([method, url, options.ifMatch], ["DELETE", "/api/v2/workflows/wf_1/bindings/bind_1", String(workflow.revision)]);
      workflow.bindings.length = 0;
      workflow.revision++;
    };
    const args = { ...instant, node_id: "node_1", mode: "replace", instruction: "Night", title: "Dark sea", duration_seconds: 4, references: ["node_2"] };
    const { data, summary } = await redraw(ctx, userConsent(await redraw(ctx, args)));
    assert.equal(data.code, "node_executor_changed");
    assert.match(summary, /Nothing started/);
    // The answer shows the node as it is now.
    const { title, generation_prompt } = original;
    assert.deepEqual(data.nodes.map(node => [node.title, node.prompt]), [[title, generation_prompt]]);
    if (edited) {
      // Somebody else has changed the node since, so its text is theirs to keep.
      assert.deepEqual([title, generation_prompt], [edited.title ?? "Dark sea", edited.generation_prompt ?? "Night"]);
      assert.match(summary, edited.title ? /already has the new prompt/ : /edited meanwhile/);
    } else {
      const { revision, ...rest } = original;
      assert.deepEqual({ ...rest, revision: before.revision }, before);
      assert.deepEqual(workflow.bindings, []);
      assert.doesNotMatch(summary, /new prompt|meanwhile/);
    }
    assert.ok(posts.length);
  }
});

test("a retry flag that changes nothing cannot buy the same picture twice", async () => {
  const { ctx, posts, workflow } = setup([draft(1, "video"), draft(2, "video")]);
  const args = userConsent(await run(ctx, { all_drafts: true, wait_seconds: 0 }));
  const { all_drafts, ...approved } = args;
  for (const input of [args, { ...args, retry_failed: true }, { ...approved, node_ids: ["node_2", "node_1"] }]) {
    await run(ctx, input);
    for (const node of workflow.nodes) node.status = "draft";
  }
  assert.equal(new Set(posts.map(p => p.idempotencyKey)).size, 1);
  assert.deepEqual(posts.map(p => p.json.retry_failed), [false, false, false]);
});

test("different pictures at the same price are independent even while the first is pending", async () => {
  const { ctx, posts, api } = setup();
  const args = userConsent(await draw(ctx, { ...instant, media: "video", prompt: "Cold" }));
  const post = api.post;
  let release, signal;
  const started = new Promise(resolve => { signal = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  api.post = async (url, options) => {
    const response = await post(url, options);
    if (url.endsWith("/runs") && posts.length === 2) {
      signal();
      await pending;
    }
    return response;
  };
  const first = draw(ctx, args);
  await started;
  const other = draw(ctx, { ...args, prompt: "Hot" });
  release();
  await Promise.all([first, other]);
  assert.deepEqual(posts.filter(p => p.url.endsWith("/nodes")).map(p => p.json.generation_prompt), ["Cold", "Hot"]);
});

test("a provider retry needs a new decision after each failed or cancelled generation", async () => {
  const node = draft(1, "video");
  const { ctx, posts } = setup([node]);
  const args = { node_ids: [node.node_id], retry_failed: true, wait_seconds: 0 };
  let choice = userConsent(await run(ctx, args));
  for (const status of ["failed", "failed", "cancelled"]) {
    await run(ctx, choice);
    node.status = status === "cancelled" ? "draft" : status;
    node.latest_attempt = { execution_id: "e" + posts.length, status };
    const retry = userConsent(await run(ctx, choice));
    assert.notEqual(retry.cost_id, choice.cost_id);
    choice = retry;
  }
  assert.equal(new Set(posts.map(p => p.idempotencyKey)).size, 3);
});

test("an approval does not pay again for a node that the user has run on the canvas since", async () => {
  for (const [tool, before, input] of [[run, {}, { node_ids: ["node_1"] }],
    [redraw, ready, { node_id: "node_1", mode: "replace", instruction: "Night" }]]) {
    const node = draft(1, "video", { ...before });
    const { ctx, posts } = setup([node]);
    const args = userConsent(await tool(ctx, { ...instant, ...input }));
    const attempt = { execution_id: "manual", member_id: "m1", updated_at: "2026-12-31T10:00:00Z" };
    Object.assign(node, { status: "working", latest_attempt: { ...attempt, status: "running" } });
    await assert.rejects(tool(ctx, args), { code: "node_already_working" });
    Object.assign(node, ready, { output_asset_version_id: "v9", latest_attempt: { ...attempt, status: "succeeded" } });
    const { summary, data } = await tool(ctx, args);
    if (tool === run) assert.match(summary, /^Nothing was generated because the requested results are ready/);
    else {
      assert.equal(data.state, "needs_confirmation");
      assert.match(summary, /^The plan changed since the user agreed/);
    }
    assert.deepEqual(posts, []);
  }
});

test("reordering the same approved selection replays the identical request and key", async () => {
  const { ctx, posts, workflow } = setup([draft(1, "video"), draft(2)]);
  const args = userConsent(await run(ctx, { node_ids: ["node_2", "node_1"], wait_seconds: 0 }));
  await run(ctx, args);
  for (const node of workflow.nodes) node.status = "draft";
  await run(ctx, { ...args, node_ids: args.node_ids.toReversed() });
  assert.equal(posts.length, 2);
  assert.equal(posts[1].idempotencyKey, posts[0].idempotencyKey);
  assert.deepEqual(posts[1].json, posts[0].json);
});

test("a legacy provider run key describes the decision, including every failed or cancelled attempt", async () => {
  const source = draft(1, "image", ready);
  const node = draft(2, "image", { parameters: { seed: 1, aspect_ratio: "1:1" } });
  const { ctx, defaults, workflow, posts } = setup([source, node]);
  workflow.bindings.push({ source: { source_node_id: source.node_id }, target_node_id: node.node_id, input_role: "image_reference" });
  const key = async (retry_failed = false) => {
    node.status = node.latest_attempt?.status === "failed" ? "failed" : "draft";
    await run(ctx, { node_ids: [node.node_id], retry_failed, wait_seconds: 0 });
    return posts.at(-1).idempotencyKey;
  };
  const first = await key();
  workflow.revision++;
  node.parameters = { aspect_ratio: "1:1", seed: 1 };
  assert.equal(await key(), first, "unrelated edits and object property order do not change the decision");
  const keys = [first];
  node.parameters.seed = 2;
  keys.push(await key());
  defaults.image = paid.model_id;
  keys.push(await key());
  source.output_asset_version_id = "v2";
  keys.push(await key());
  node.revision++;
  keys.push(await key());
  assert.equal(await key(true), keys.at(-1), "a retry flag without a failure does not change the decision");
  for (const status of ["cancelled", "cancelled", "failed", "failed", "failed"]) {
    node.latest_attempt = { execution_id: "e" + keys.length, status };
    keys.push(await key(true));
    assert.equal(await key(true), keys.at(-1));
  }
  assert.equal(new Set(keys).size, keys.length);
});

test("a refused admission retains the key only if the reloaded selection is unchanged", async () => {
  const { ctx, api, workflow } = setup([draft(1)]);
  const keys = [];
  const post = api.post;
  api.post = async (path, options) => {
    keys.push(options.idempotencyKey);
    if (keys.length === 1) {
      workflow.revision++;
      throw new AdcraftError("workflow_revision_conflict", "Stale", { status: 412 });
    }
    if (keys.length === 2) {
      workflow.nodes[0].parameters.seed = 17;
      workflow.nodes[0].revision++;
      throw new AdcraftError("run_intent_stale", "Changed", { status: 409 });
    }
    return post(path, options);
  };
  await run(ctx, { all_drafts: true, wait_seconds: 0 });
  assert.equal(keys.length, 3);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
});

test("an unconfirmed video checks local media but creates no project, upload or run", async (t) => {
  const { ctx, workflow, posts } = setup();
  ctx.session.project = null;
  ctx.cwd = await mkdtemp(join(tmpdir(), "adcraft-check-"));
  t.after(() => rm(ctx.cwd, { recursive: true, force: true }));
  const input = { prompt: "Waves", media: "video", count: 2, references: ["asset_wave.png"] };
  const file = join(ctx.cwd, input.references[0]);
  await assert.rejects(draw(ctx, input), { code: "file_not_found" });
  await writeFile(file, Buffer.from("000000146674797068656963000000006d696631", "hex"));
  await assert.rejects(draw(ctx, input), /HEIC.*JPEG.*PNG/);
  await writeFile(file, Buffer.concat([png, Buffer.from("trailing data")]));
  const result = await draw(ctx, input);
  userConsent(result);
  const { data } = result;
  assert.deepEqual(data.cost.items, [{ media: "video", model: "fake:video", count: 2, duration_seconds: 5, resolution: "720p" }]);
  assert.deepEqual(data.next[0].arguments, { ...input, cost_id: data.next[0].arguments.cost_id });
  assert.deepEqual([workflow.revision, workflow.nodes.length, posts.length], [1, 0, 0]);
});

test("draw pins the current or last project and rechecks the quoted duration before creating a node", async () => {
  for (const project_id of [undefined, "last"]) {
    const { ctx, posts } = setup();
    if (project_id) ctx.session.project = null;
    const args = userConsent(await draw(ctx, { ...instant, project_id, prompt: "Waves", media: "video", duration_seconds: 2 }));
    assert.equal(args.project_id, "proj_1");
    ctx.session.project = { id: "proj_other" };
    ctx.state.project = async () => ctx.session.project;
    const changed = await draw(ctx, { ...args, duration_seconds: 5 });
    const updated = userConsent(changed);
    assert.match(changed.summary, /changed/i);
    assert.notEqual(updated.cost_id, args.cost_id);
    assert.equal(changed.data.cost.items[0].duration_seconds, 5);
    assert.equal(posts.length, 0);
    assert.equal((await draw(ctx, { ...updated, prompt: "Blue waves" })).data.state, "working");
    assert.equal(posts[0].json.generation_prompt, "Blue waves");
    assert.deepEqual(posts.map((post) => post.url), ["/api/v2/workflows/wf_1/nodes", "/api/v2/workflows/wf_1/runs"]);
  }
});

test("an agreed draw stays on the current canvas when the host leaves out the project ID", async () => {
  const { ctx, posts } = setup();
  const { project_id, ...approved } = userConsent(await draw(ctx, { ...instant, prompt: "Waves", media: "video" }));
  assert.equal(project_id, "proj_1");
  const { data } = await draw(ctx, approved);
  assert.equal(data.project.id, "proj_1");
  assert.ok(posts.length && posts.every(({ url }) => url !== "/api/v2/projects"));
});

test("both redraw modes re-quote a longer video before editing the canvas", async () => {
  for (const mode of ["variant", "replace"]) {
    const original = draft(1, "video", { ...ready, parameters: { duration_seconds: 2 } });
    const { ctx, posts } = setup([original]);
    const approved = userConsent(await redraw(ctx, { ...instant, mode, node_id: original.node_id, instruction: "At dawn" }));
    original.parameters.duration_seconds = 5;
    original.revision++;
    const updated = await redraw(ctx, approved);
    const next = userConsent(updated);
    assert.match(updated.summary, /changed/i);
    assert.notEqual(next.cost_id, approved.cost_id);
    assert.equal(updated.data.cost.items[0].duration_seconds, 5);
    assert.equal(posts.length, 0);
    assert.equal((await redraw(ctx, next)).data.state, "working");
  }
});

test("a changed all_drafts approval cannot start a bigger batch across calls", async (t) => {
  const { ctx, api, workflow, posts } = setup([draft(1, "video")]);
  await serve(t, ctx, api);
  const approved = userConsent(await run(ctx, { all_drafts: true, wait_seconds: 0 }));
  workflow.nodes.push(draft(2));
  workflow.revision++;
  const changed = await run(ctx, approved);
  const next = userConsent(changed);
  assert.match(changed.summary, /changed/i);
  assert.notEqual(next.cost_id, approved.cost_id);
  assert.deepEqual(changed.data.cost.items.map((item) => item.media).sort(), ["image", "video"]);
  assert.equal(posts.length, 0);
  assert.equal((await run(ctx, next)).data.state, "working");
  assert.equal(posts.length, 1);
});

test("a queued replacement blocks drawing before a draft exists", async () => {
  const source = draft(1, "image", { ...ready, latest_attempt: { status: "queued" } });
  const { ctx, workflow, posts } = setup([source]);
  workflow.assets.push(asset("asset_1"));
  await assert.rejects(draw(ctx, { ...instant, prompt: "Sunset", references: ["node_1"] }), (error) => {
    assert.match(error.message, /Draft 1.*wait.*repeat/i);
    const [step] = error.details.next;
    assert.equal(step.tool, "adcraft_wait");
    assert.deepEqual(step.arguments, { project_id: "proj_1", node_ids: ["node_1"] });
    return true;
  });
  assert.equal(posts.length, 0);
});

test("the revision used for generation takes precedence over the completion timestamp", async () => {
  const time = "2026-01-01T00:00:00Z";
  const node = draft(1, "image", { ...ready, updated_at: time, revision: 2,
    latest_attempt: { status: "succeeded", updated_at: time } });
  const { ctx, workflow, posts } = setup([node]);
  workflow.assets.push({ ...asset("asset_1"), generation_provenance: { node_revision: 1 } });
  const request = { node_ids: ["node_1"], wait_seconds: 0 };
  assert.equal((await run(ctx, request)).data.state, "working");
  Object.assign(node, { status: "ready", updated_at: "2026-01-01T00:00:01Z" });
  workflow.assets[0].generation_provenance.node_revision = 2;
  assert.equal((await run(ctx, request)).data.state, "ready");
  assert.equal(posts.length, 1);
  // AdCraft can add one revision during the run when it fills in parameters. A later edit still counts.
  Object.assign(node, { revision: 3, updated_at: time, parameter_provenance: { resolution: { origin: "role_default" } } });
  assert.equal((await run(ctx, request)).data.state, "ready");
  assert.equal(posts.length, 1);
  node.updated_at = "2026-01-01T00:00:01Z";
  assert.equal((await run(ctx, request)).data.state, "working");
  assert.equal(posts.length, 2);
});

test("only a known older version of the same reference invalidates a finished picture", async () => {
  const done = (updated_at) => ({ status: "succeeded", updated_at });
  const source = draft(1, "image", { ...ready, latest_attempt: done("2026-01-01T00:00:00Z") });
  const target = draft(2, "image", { ...ready, output_asset_id: "asset_2", output_asset_version_id: "poster",
    latest_attempt: done("2026-01-01T00:00:01Z") });
  const { ctx, api, workflow, posts } = setup([source, target]);
  workflow.bindings.push({ source: { source_node_id: "node_1" }, target_node_id: "node_2", input_role: "image_reference" });
  const provenance = { node_revision: 1 };
  workflow.assets.push({ ...asset("asset_1"), created_at: source.latest_attempt.updated_at },
    { ...asset("asset_2", "poster"), generation_provenance: provenance });
  const old = { ...asset("asset_1", "old"), created_at: "2025-12-31T23:59:59Z" };
  const get = api.get;
  api.get = (url) => url.endsWith("/assets")
    ? { data: { assets: [old, asset("asset_3", "product"), ...workflow.assets] } } : get(url);
  const request = { node_ids: ["node_2"], wait_seconds: 0 };
  for (const used of [["v1", "product"], [], ["product"]]) {
    provenance.source_asset_version_ids = used;
    assert.equal((await run(ctx, request)).data.state, "ready");
    assert.equal((await run(ctx, request)).data.state, "ready");
  }
  assert.equal(posts.length, 0);
  provenance.source_asset_version_ids = ["old"];
  assert.equal((await run(ctx, request)).data.state, "working");
  assert.deepEqual(posts[0].json.node_ids, ["node_2"]);
});

test("each changed source finishes before the selected nodes that use it", async () => {
  const time = (n) => `2026-01-01T00:00:00.00000${n}Z`;
  const done = { ...ready, updated_at: time(1), latest_attempt: { status: "succeeded", updated_at: time(1) } };
  const { ctx, workflow, posts } = setup([
    draft(1, "image", { ...done, updated_at: time(2) }), draft(2, "image", done),
    draft(3, "video", done), draft(4, "video", done),
  ]);
  for (const [from, to] of [[1, 2], [2, 3], [1, 4]]) {
    workflow.bindings.push({
      source: { source_node_id: "node_" + from }, target_node_id: "node_" + to,
      input_role: "image_reference", enabled: to !== 4, updated_at: time(1),
    });
  }
  const node_ids = ["node_3", "node_2", "node_1", "node_4"];
  // A prompt edit alone leaves the source's last output in place.
  assert.equal((await run(ctx, { node_ids: ["node_2"] })).data.state, "ready");
  for (const index of [1, 2]) {
    const { summary, data } = await run(ctx, { node_ids, confirm_cost: true });
    assert.equal(data.state, "needs_input");
    assert.match(summary, new RegExp(`previous version of “Draft ${index}”.*first.*repeat`));
    assert.deepEqual(data.next[0].arguments, { project_id: "proj_1", node_ids: ["node_" + index] });
    assert.deepEqual([data.next[1].tool, data.next[1].arguments],
      ["adcraft_run", { project_id: "proj_1", node_ids }]);
    Object.assign(workflow.nodes[index - 1], {
      output_asset_version_id: "v2", latest_attempt: { status: "succeeded", updated_at: time(index + 2) },
    });
  }
  assert.equal(posts.length, 0);
  const next = userConsent(await run(ctx, { node_ids, wait_seconds: 0 }));
  // An edit between the quote and the agreement counts, although its node had nothing to do before.
  const [first] = workflow.nodes;
  const { updated_at } = first;
  first.updated_at = time(5);
  const revised = userConsent(await run(ctx, next));
  assert.deepEqual((await run(ctx, revised)).data.next[0].arguments.node_ids, ["node_1"]);
  first.updated_at = updated_at;
  await run(ctx, next);
  assert.deepEqual(posts.map((post) => post.json.node_ids), [["node_3"]]);
});

test("retrying a chain whose first picture never worked makes progress with every step", async () => {
  const time = (n) => `2026-01-01T00:00:00.00000${n}Z`;
  const done = { ...ready, updated_at: time(1), latest_attempt: { status: "succeeded", updated_at: time(1) } };
  const { ctx, workflow, posts } = setup([
    draft(1, "image", { status: "failed", latest_attempt: { status: "failed", updated_at: time(2) } }),
    draft(2, "image", done), draft(3, "image", done),
  ]);
  for (const to of [2, 3]) {
    workflow.bindings.push({
      source: { source_node_id: "node_" + (to - 1) }, target_node_id: "node_" + to,
      input_role: "image_reference", updated_at: time(1),
    });
  }
  const request = { node_ids: ["node_1", "node_2", "node_3"], retry_failed: true, wait_seconds: 0 };
  const { summary, data } = await run(ctx, request);
  assert.match(summary, /previous version of “Draft 2” \(node_2\)\..*failed for “Draft 1”/);
  assert.deepEqual(data.next[0].arguments, { project_id: "proj_1", node_ids: ["node_2", "node_1"], retry_failed: true });
  assert.equal((await run(ctx, { ...data.next[0].arguments, wait_seconds: 0 })).data.state, "working");
  assert.deepEqual(posts[0].json.node_ids, ["node_1", "node_2"]);
  for (const node of workflow.nodes.slice(0, 2)) {
    Object.assign(node, ready, { output_asset_version_id: "v2", latest_attempt: { status: "succeeded", updated_at: time(3) } });
  }
  await run(ctx, request);
  assert.deepEqual(posts[1].json.node_ids, ["node_3"]);
});

test("a source in progress is awaited despite its older result, and a failed one is only retried if the user agrees", async () => {
  const source = draft(2, "image", { ...ready, status: "working" });
  const { ctx, workflow, posts } = setup([draft(1, "image", { ...ready, output_asset_id: "asset_9" }), source]);
  workflow.bindings.push({
    source: { source_node_id: "node_2" }, target_node_id: "node_1", input_role: "image_reference",
  });
  // The latest result will be the reference once that is ready, so the second step has to name the picture.
  ctx.session.lastNodeIds = ["node_1"];
  const change = { ...instant, instruction: "Night", mode: "replace" };
  const again = { node_ids: ["node_1"], retry_failed: true };
  const requests = [[() => run(ctx, again), "adcraft_run", again],
    [() => redraw(ctx, change), "adcraft_redraw", { ...change, node_id: "node_1" }]];
  workflow.nodes[0].latest_attempt = { status: "succeeded", updated_at: "2026-01-01T00:00:00Z" };
  Object.assign(source, { status: "ready", latest_attempt: { status: "queued" } });
  assert.equal((await run(ctx, again)).data.next[0].tool, "adcraft_wait");
  Object.assign(source, { status: "working", latest_attempt: null });
  workflow.nodes[0].latest_attempt = { status: "failed" };
  for (const [request, tool, args] of requests) {
    const { summary, data } = await request();
    assert.deepEqual([data.next[1].tool, data.next[1].arguments], [tool, { ...args, project_id: "proj_1" }]);
    assert.match(summary, /still running for “Draft 2”/);
    assert.match(summary, /repeat.*arguments.*next/i);
    assert.deepEqual(data.next[0], { ...data.next[0], tool: "adcraft_wait", arguments: { project_id: "proj_1", node_ids: ["node_2"] } });
  }
  Object.assign(source, { status: "failed", output_asset_id: null, output_asset_version_id: null });
  for (const [request] of requests) {
    const { summary, data } = await request();
    assert.match(summary, /last attempt failed for “Draft 2”.*ask the user/i);
    assert.match(summary, /repeat.*arguments.*next/i);
    assert.deepEqual(data.next[0], { ...data.next[0], tool: "adcraft_run",
      arguments: { project_id: "proj_1", node_ids: ["node_2"], retry_failed: true } });
    assert.match(data.next[0].why, /only if the user/i);
  }
  assert.equal(posts.length, 0);
});

test("a selected ready video does not add a charge to an image run", async () => {
  const time = "2026-01-01T00:00:00.000000Z";
  const done = draft(1, "video", { ...ready, updated_at: time, latest_attempt: { status: "succeeded", updated_at: time } });
  const { ctx, posts } = setup([done, draft(2)]);
  const { data } = await run(ctx, { node_ids: ["node_1", "node_2"], wait_seconds: 0 });
  assert.equal(data.state, "working");
  assert.deepEqual(posts[0].json.node_ids, ["node_2"]);
  assert.equal(data.nodes.find((node) => node.id === done.node_id).status, "ready");
});

test("a failed replacement with a retained result is included only on explicit retry", async () => {
  const source = draft(1, "image", { ...ready, latest_attempt: { status: "failed" } });
  const { ctx, workflow, posts } = setup([source]);
  await run(ctx, { all_drafts: true, wait_seconds: 0 });
  workflow.nodes.push(draft(2));
  workflow.bindings.push({ source: { source_node_id: "node_1" }, target_node_id: "node_2", input_role: "image_reference" });
  const retry = { all_drafts: true, retry_failed: true, wait_seconds: 0 };
  const { data } = await run(ctx, retry);
  assert.equal(data.state, "needs_input");
  assert.deepEqual(data.next[0].arguments, { project_id: "proj_1", node_ids: ["node_1"], retry_failed: true });
  assert.equal(posts.length, 0);
  workflow.nodes.pop();
  workflow.bindings = [];
  await run(ctx, retry);
  assert.equal(posts[0].json.scope, "selected_nodes");
  assert.deepEqual(posts[0].json.node_ids, ["node_1"]);
  assert.equal(posts[0].json.retry_failed, true);
});

test("a mixed video quote returns the finished result and charges only for the draft", async () => {
  const { ctx, posts } = setup([draft(1, "video", ready), draft(2, "video")]);
  const plan = await run(ctx, { node_ids: ["node_1", "node_2"], wait_seconds: 0 });
  const next = userConsent(plan);
  assert.deepEqual(next.node_ids, ["node_1", "node_2"]);
  assert.equal(plan.data.cost.items[0].count, 1);
  assert.equal(plan.data.nodes[0].asset_version_id, "v1");
  assert.equal(posts.length, 0);
  await run(ctx, next);
  assert.deepEqual(posts[0].json.node_ids, ["node_2"]);
});

test("a repeated run with no evidence of edits requires neither a model nor a runtime read", async () => {
  const { ctx, api, workflow, posts } = setup([draft(1, "video", ready)]);
  workflow.assets.push({ ...asset("asset_1"), provider: "fake", media_type: "video" });
  const get = api.get;
  api.get = (url) => {
    assert.ok(!/runtime|models|defaults/.test(url));
    return get(url);
  };
  const { data, summary } = await run(ctx, { node_ids: ["node_1"], confirm_cost: true });
  assert.equal(posts.length, 0);
  assert.equal(data.state, "ready");
  assert.equal(data.nodes[0].asset_version_id, ready.output_asset_version_id);
  assert.match(summary, /nothing.*generated.*adcraft_redraw.*replace/i);
  assert.match(data.warnings[0], /placeholder/i);
});

test("a missing reference version blocks run and replace, while disabled and text bindings are ignored", async () => {
  const original = draft(1, "video", { ...ready, updated_at: "2026-02-02T00:00:00Z",
    latest_attempt: { status: "succeeded", updated_at: "2026-02-02T00:00:00Z" } });
  const { ctx, workflow, posts } = setup([original, draft(2, "image", { output_asset_id: "asset_2" })]);
  const edge = {
    source: { kind: "node_output", source_node_id: "node_2" }, input_role: "image_reference",
    target_node_id: "node_1", created_at: "2026-02-02T00:00:00.000001Z",
  };
  workflow.bindings.push(edge);
  const selected = { node_ids: ["node_1"], confirm_cost: true, wait_seconds: 0 };
  const blocked = await run(ctx, selected);
  assert.equal(blocked.data.state, "needs_input");
  assert.deepEqual(blocked.data.next[0].arguments, { project_id: "proj_1", node_ids: ["node_2"] });
  assert.match(blocked.summary, /first.*repeat.*arguments.*next/i);
  const replace = await redraw(ctx, { node_id: "node_1", instruction: "Night", mode: "replace" });
  assert.match(replace.summary, /repeat.*arguments.*next/i);
  assert.equal(replace.data.state, "needs_input");
  assert.deepEqual(replace.data.next[0].arguments.node_ids, ["node_2"]);
  assert.equal(posts.length, 0);
  edge.enabled = false;
  Object.assign(workflow.nodes[1], ready, { output_asset_id: "asset_2" });
  workflow.assets.push(asset("asset_2"));
  await assert.rejects(redraw(ctx, { node_id: "node_1", instruction: "Night", mode: "replace", references: ["node_2"] }),
    /switched off.*canvas/i);
  workflow.nodes[1] = draft(2);
  workflow.bindings.push({ ...edge, enabled: true, input_role: "text_context" });
  assert.equal((await run(ctx, selected)).data.state, "working");
  assert.equal(posts.length, 1);
});

test("a replacement counts every missing picture up the reference chain before offering steps", async () => {
  const { ctx, defaults, workflow, posts } = setup([1, 2, 3, 4, 5].map(i => draft(i)));
  defaults.image = paid.model_id;
  for (let i = 1; i < 5; i++) {
    workflow.bindings.push({
      source: { source_node_id: "node_" + i }, target_node_id: "node_" + (i + 1), input_role: "image_reference",
    });
  }
  const quote = await redraw(ctx, { mode: "replace", node_id: "node_5", instruction: "Blue" });
  const agreed = userConsent(quote);
  assert.equal(quote.data.cost.items[0].count, 5);
  const { data } = await redraw(ctx, agreed);
  assert.deepEqual(data.next[0].arguments.node_ids, ["node_4"]);
  assert.equal(data.next[1].tool, "adcraft_redraw");
  assert.notEqual(data.next[1].arguments.confirm_cost, true);
  assert.equal(posts.length, 0);
});

test("a replacement may name a picture it already uses", async () => {
  const { ctx, workflow, posts } = setup([draft(1, "image", ready), draft(2, "image", { ...ready, output_asset_id: "asset_2" })]);
  workflow.assets.push(asset("asset_1"), asset("asset_2"));
  workflow.bindings.push({
    source: { kind: "node_output", source_node_id: "node_2" }, input_role: "image_reference", target_node_id: "node_1",
  });
  const { data } = await redraw(ctx, { ...instant, node_id: "node_1", instruction: "Night", mode: "replace", references: ["node_2"] });
  assert.equal(data.state, "working");
  assert.deepEqual(posts.map(({ url }) => url.split("/").pop()), ["node_1", "runs"]);
  assert.equal(workflow.bindings.length, 1);
});

test("a lost model after authoring keeps the API Space recovery step", async (t) => {
  const { ctx, api, models, posts } = setup();
  const post = api.post;
  api.post = async (path, options) => {
    const result = await post(path, options);
    models[0] = { ...image, available: false, unavailable_reason: "provider_credentials_missing" };
    return result;
  };
  await serve(t, ctx, api);
  const { data } = await draw(ctx, { ...instant, prompt: "Rain" });
  assert.equal(data.state, "partial");
  assert.equal(data.nodes[0].status, "draft");
  assert.equal(posts.length, 1);
  assert.deepEqual(data.next.find((step) => step.tool === "adcraft_open")?.arguments, { page: "models" });
  assert.ok(data.next.some((step) => step.tool === "adcraft_canvas"));
});

test("a model default changed during authoring leaves one draft and re-quotes that draft", async () => {
  const { ctx, api, models, posts, workflow } = setup();
  const post = api.post;
  api.post = async (path, options) => {
    const result = await post(path, options);
    if (path.endsWith("/nodes")) models[2] = { ...video, default_parameters: { duration_seconds: 8, resolution: "720p" } };
    return result;
  };
  const request = { ...instant, prompt: "Slow sunrise", media: "video", confirm_cost: true };
  const { data, summary } = await draw(ctx, request);
  assert.equal(data.state, "needs_confirmation");
  assert.equal(data.nodes[0].status, "draft");
  assert.match(summary, /changed.*draft/i);
  assert.equal(data.cost.items[0].duration_seconds, 8);
  assert.equal(posts.length, 1);
  const next = data.next[0];
  assert.equal(next.tool, "adcraft_run");
  const input = validate(findTool(next.tool).inputSchema, { ...next.arguments, confirm_cost: true });
  assert.deepEqual(input.node_ids, [data.nodes[0].id]);
  assert.equal((await run(ctx, input)).data.state, "working");
  assert.equal(workflow.nodes.length, 1);
});

test("a HEIC photo with an unfamiliar file name gets conversion advice before an image upload", async (t) => {
  const { ctx, posts } = setup();
  ctx.cwd = await mkdtemp(join(tmpdir(), "adcraft-photo-"));
  t.after(() => rm(ctx.cwd, { recursive: true, force: true }));
  await writeFile(join(ctx.cwd, "photo.bin"), Buffer.from("00000014667479706d6966310000000068656963", "hex"));
  await assert.rejects(draw(ctx, { prompt: "Poster", references: ["photo.bin"] }), /HEIC.*JPEG.*PNG/);
  assert.equal(posts.length, 0);
});

test("a pending redraw uses the default project folder unless saving was disabled", async () => {
  const { ctx } = setup([draft(1, "image", ready)]);
  const args = { node_id: "node_1", instruction: "Sunset", open: false, wait_seconds: 0 };
  const { data } = await redraw(ctx, args);
  assert.deepEqual(data.next.map((entry) => entry.tool), ["adcraft_wait", "adcraft_save"]);
  assert.deepEqual(data.next[1].arguments, { project_id: "proj_1", node_ids: ["node_2"] });
  const withoutSave = await redraw(ctx, { ...args, save: false });
  assert.deepEqual(withoutSave.data.next.map((entry) => entry.tool), ["adcraft_wait"]);
});

test("a later wait offers saving except for results that the user did not want as files", async (t) => {
  const { ctx, workflow, api } = setup([draft(1, "image", ready)]);
  await serve(t, ctx, api);
  const started = await draw(ctx, { ...instant, prompt: "No file", save: false });
  assert.equal(started.data.state, "working");
  const id = started.data.nodes[0].id;
  Object.assign(workflow.nodes[1], ready, { output_asset_id: "asset_2" });
  const { data } = await wait(ctx, { project_id: "proj_1", node_ids: ["node_1", id] });
  assert.equal(data.state, "ready");
  const saves = data.next.filter((step) => step.tool === "adcraft_save");
  assert.deepEqual(saves.map((step) => step.arguments.node_ids), [["node_1"]]);
});

async function serve(t, ctx, api) {
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname.startsWith("/api/v2/assets/")) {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(png);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const { data, etag } = req.method === "GET" ? await api.get(pathname) : await api.post(pathname, {
        json: JSON.parse(Buffer.concat(chunks)), ifMatch: req.headers["if-match"],
        idempotencyKey: req.headers["idempotency-key"],
      });
      res.writeHead(200, { "content-type": "application/json", ...(etag && { etag }) });
      res.end(JSON.stringify(data));
    } catch (error) {
      if (!(error instanceof AdcraftError)) throw error;
      res.writeHead(error.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: error }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = new ApiClient({ origin: "http://127.0.0.1:" + server.address().port });
  ctx.getApi = async () => client;
}

test("delayed HTTP results give usable wait and save calls for only the unsaved files", async (t) => {
  const { api, ctx, workflow } = setup();
  const dir = await mkdtemp(join(tmpdir(), "adcraft-slow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const finish = (node) => {
    const id = "asset_" + node.node_id;
    Object.assign(node, { status: "ready", output_asset_id: id, output_asset_version_id: "v1" });
    workflow.assets.push(asset(id));
  };
  const get = api.get;
  let polls = 0;
  api.get = (path) => {
    if (path.endsWith("/runtime")) {
      polls++;
      if (polls === 1) finish(workflow.nodes[0]);
      if (polls === 3) finish(workflow.nodes[1]);
    }
    return get(path);
  };
  await serve(t, ctx, api);
  const output_dir = join(dir, "海报");
  const first = await draw(ctx, { prompt: "Rain", count: 2, wait_seconds: 0, open: false, output_dir });
  assert.equal(first.data.state, "working");
  assert.equal(first.data.nodes[0].saved_to, join(output_dir, "Rain 1.png"));
  assert.deepEqual(first.data.next.map((step) => step.tool), ["adcraft_wait", "adcraft_save"]);
  const [wait, save] = first.data.next;
  assert.deepEqual(save.arguments, { project_id: "proj_1", node_ids: ["node_2"], output_dir });
  const follow = (step) => {
    const tool = findTool(step.tool);
    return tool.run(ctx, validate(tool.inputSchema, step.arguments));
  };
  const finished = await follow(wait);
  assert.equal(finished.data.state, "ready");
  assert.deepEqual(finished.data.next.find((step) => step.tool === "adcraft_save").arguments, save.arguments);
  const result = await follow(save);
  assert.equal(result.data.state, "ready");
  assert.equal(result.data.files.length, 1);
  assert.deepEqual(await readFile(result.data.files[0].path), png);
  assert.deepEqual((await readdir(output_dir)).sort(), ["Rain 1.png", "Rain 2.png"]);
});

test("model, file, parameter and reference errors precede all writes", async () => {
  const { ctx, workflow, posts } = setup();
  const drawWith = (fields) => draw(ctx, { prompt: "New poster", ...fields });
  await assert.rejects(drawWith({ aspect_ratio: "9:16" }), /1:1.*16:9/);
  await assert.rejects(drawWith({ duration_seconds: 5 }), { code: "invalid_duration_seconds" });
  await assert.rejects(drawWith({ model: "studio:off" }), (error) => /adcraft_open.*models/.test(error.hint));
  await assert.rejects(drawWith({ model: video.model_id }), { code: "model_capability_mismatch" });
  await assert.rejects(drawWith({ references: ["local.webp"] }), { code: "invalid_path" });
  await assert.rejects(drawWith({ prompt: "   " }), { code: "invalid_prompt" });
  workflow.assets.push({ asset_id: "asset_1", version_id: "v1", media_type: "video", status: "ready" });
  await assert.rejects(drawWith({ references: ["asset_1"] }), { code: "unsupported_reference" });
  workflow.assets[0].media_type = "image";
  await assert.rejects(drawWith({ references: Array(3).fill("asset_1") }), /2 image/);
  await assert.rejects(drawWith({ media: "video", confirm_cost: true, references: Array(9).fill("asset_1") }), /8 references/);
  assert.equal(posts.length, 0);
});

test("run prices explicit overrides and script agent defaults, never the stale model summary", async () => {
  const drafts = Array.from({ length: 4 }, (_, i) => draft(i, "image", {
    model_selection_mode: "explicit", model_ref: paid.model_id, model_summary: { provider_id: "fake" },
  }));
  drafts.push(draft(4, "script"), draft(5), draft(6, "editing"));
  const { ctx, posts } = setup(drafts);
  const result = await run(ctx, { all_drafts: true });
  userConsent(result);
  assert.deepEqual(result.data.cost.billed_by, ["studio"]);
  assert.deepEqual(result.data.cost.items.map((item) => [item.model, item.count]),
    [["studio:image", 4], ["studio:agent", 1], ["fake:image", 1]]);
  assert.equal(posts.length, 0);
});

test("all_drafts cannot admit a working video that was cancelled without changing the authoring revision", async () => {
  const { ctx, api, posts, workflow } = setup([draft(1), draft(2, "video", { status: "working" })]);
  const post = api.post;
  api.post = (path, options) => {
    workflow.nodes[1].status = "draft";
    return post(path, options);
  };
  const { data } = await run(ctx, { ...instant, all_drafts: true });
  assert.equal(data.state, "working");
  assert.equal(posts[0].json.scope, "selected_nodes");
  assert.deepEqual(posts[0].json.node_ids, ["node_1"]);
  assert.equal(workflow.nodes[1].status, "draft");
});

test("a stale approved run cannot extend its cost to an additional video", async () => {
  const { ctx, api, workflow } = setup([draft(1, "video")]);
  let calls = 0;
  api.post = async () => {
    calls++;
    workflow.nodes.push(draft(2, "video"));
    workflow.revision++;
    throw new AdcraftError("workflow_state_conflict", "Stale");
  };
  const { data } = await run(ctx, { all_drafts: true, confirm_cost: true });
  assert.equal(calls, 1);
  assert.equal(data.state, "needs_confirmation");
  assert.equal(data.cost.items[0].count, 2);
});

for (const [code, status] of [["run_intent_stale", "working"], ["workflow_state_conflict", "ready"]]) {
  test(`all_drafts reloads after ${code} and reports the last draft is already ${status}`, async (t) => {
    const { ctx, api, workflow } = setup([draft(1)]);
    let attempts = 0;
    api.post = async (path, options) => {
      attempts++;
      assert.equal(path, "/api/v2/workflows/wf_1/runs");
      assert.equal(options.ifMatch, "1");
      workflow.revision++;
      workflow.nodes[0] = draft(1, "image", status === "ready" ? ready : { status });
      throw new AdcraftError(code, "Node authoring changed before Run admission.", { status: 409 });
    };
    await serve(t, ctx, api);
    const { data, summary } = await run(ctx, { all_drafts: true, wait_seconds: 0 });
    assert.equal(attempts, 1);
    assert.equal(data.state, status);
    assert.doesNotMatch(summary, /could (not )?be started|stale|admission/i);
    if (status === "working") {
      assert.match(summary, /running|being generated|in progress|working/i);
      assert.equal(data.next[0].tool, "adcraft_wait");
      assert.equal(data.next[0].arguments.project_id, "proj_1");
    } else {
      assert.match(summary, /\bready\b|finished|complete/i);
      assert.ok(!data.next?.some((entry) => entry.tool === "adcraft_wait"));
    }
  });
}

test("explicit scopes, failed retries and non-generative nodes are checked before sending a run", async () => {
  const { ctx, posts } = setup([draft(1, "image", { status: "failed" }), draft(2, "editing"),
    draft(3, "image", { execution_mode: "source_only" }), draft(4, "image", { status: "working" })]);
  for (const input of [{}, { all_drafts: true, node_ids: ["node_1"] }, { node_ids: ["node_1", "node_1"] }]) {
    await assert.rejects(run(ctx, input), { code: "invalid_run_scope" });
  }
  for (const id of [1, 2, 3, 4]) await assert.rejects(run(ctx, { node_ids: [`node_${id}`] }), AdcraftError);
  assert.equal(posts.length, 0);
  const result = await run(ctx, { ...instant, node_ids: ["node_1"], retry_failed: true });
  assert.equal(result.data.state, "working");
  assert.equal(posts[0].json.retry_failed, true);
});

test("video variants reuse the prompt and settings without sending footage, and replace still needs consent", async () => {
  const original = draft(1, "video", {
    status: "ready", output_asset_id: "asset_1", output_asset_version_id: "v1",
    parameters: { duration_seconds: 4, resolution: "720p", generate_audio: true, seed: 42 },
  });
  const { ctx, posts, workflow } = setup([original]);
  ctx.session.lastNodeIds = ["node_1"];
  const input = { ...instant, instruction: "Add blue shadows" };
  for (const mode of ["variant", "replace"]) {
    await assert.rejects(redraw(ctx, { ...input, mode, references: ["node_source.png"] }), { code: "invalid_path" });
    const result = await redraw(ctx, { ...input, mode });
    userConsent(result);
    const { data, summary } = result;
    if (mode === "variant") assert.match(summary, /new take.*same prompt.*original footage.*differ/i);
    else assert.doesNotMatch(summary, /new take/i);
    assert.equal(data.next[0].arguments.node_id, "node_1");
    assert.equal(data.cost.items[0].duration_seconds, 4);
    assert.deepEqual([workflow.revision, workflow.nodes.length, posts.length], [1, 1, 0]);
  }
  const result = await redraw(ctx, { ...input, duration_seconds: 6, confirm_cost: true });
  assert.equal(original.generation_prompt, "An orange");
  assert.equal(posts[0].json.generation_prompt, "An orange\n\n" + input.instruction);
  assert.deepEqual(posts[0].json.parameters, { ...original.parameters, duration_seconds: 6 });
  assert.deepEqual(posts[1].json.node_ids, ["node_2"]);
  assert.match(result.summary, /video.*still being generated.*new take.*same prompt.*differ/i);
  assert.deepEqual(result.data.next.map((entry) => entry.tool), ["adcraft_wait"]);
});

test("image variants use the original model, falling back to its prompt only when the original won't fit", async () => {
  for (const limit of [0, 1, 2]) {
    const original = draft(1, "image", { ...ready, title: "海报" });
    const { ctx, workflow, models, posts } = setup([original]);
    models[1] = { ...paid, reference_limits: { image: limit } };
    workflow.assets.push({ ...asset("asset_1"), provider: "studio", model_id: "picture-native" }, asset("asset_2"));
    const references = limit ? ["asset_2"] : [];
    const result = await redraw(ctx, { ...instant, node_id: "node_1", references, instruction: "Add a border", title: "印刷版" });
    assert.equal(posts[0].json.model_ref, paid.model_id);
    assert.equal(posts[0].json.title, "印刷版");
    const sources = workflow.bindings.map((b) => b.source.source_node_id ?? b.source.source_asset_id);
    if (limit === 2) {
      assert.deepEqual(sources, ["node_1", "asset_2"]);
      assert.equal(posts[0].json.generation_prompt, "Add a border");
      assert.doesNotMatch(result.summary, /new take/i);
    } else {
      assert.deepEqual(sources, references);
      assert.equal(posts[0].json.generation_prompt, "An orange\n\nAdd a border");
      assert.match(result.summary, /new take.*same prompt.*original image.*differ/i);
    }
  }
});

test("a new take keeps usable pinned images in order, skipping stale, disabled and repeated references", async () => {
  const { ctx, workflow, api, posts } = setup([draft(1, "video", ready), draft(2), draft(3, "image", {
    ...ready, output_asset_id: "asset_3",
  })]);
  workflow.assets.push(asset("asset_2", "new"), asset("asset_3"), asset("asset_4"));
  const get = api.get;
  api.get = async (url) => url.endsWith("/assets")
    ? { data: { assets: [asset("asset_2", "old"), ...workflow.assets] } } : get(url);
  const binding = (order, source) => ({ order, source, input_role: "image_reference", target_node_id: "node_1" });
  const pinned = { kind: "image_asset", source_asset_id: "asset_2", source_asset_version_id: "old" };
  const fromNode = { kind: "node_output", source_node_id: "node_3" };
  workflow.bindings.push(binding(3, { kind: "node_output", source_node_id: "node_2" }),
    binding(2, pinned), binding(1, fromNode), binding(4, { ...pinned, source_asset_version_id: "missing" }),
    { ...binding(0, { ...pinned, source_asset_version_id: "new" }), enabled: false });
  const request = { ...instant, node_id: "node_1", instruction: "At night", references: ["asset_4"], confirm_cost: true };
  await redraw(ctx, request);
  assert.deepEqual(posts.slice(1, -1).map((p) => p.json.source), [
    fromNode, pinned, { kind: "image_asset", source_asset_id: "asset_4", source_asset_version_id: "v1" },
  ]);
  posts.length = 0;
  await redraw(ctx, { ...request, instruction: "At dawn", references: ["node_3"] });
  assert.equal(posts.filter((p) => p.url.endsWith("/bindings")).length, 2);
});

test("replace refuses an existing clip binding before consent, while run leaves delivery to the server", async () => {
  const { ctx, workflow, posts } = setup([draft(1, "video"), draft(2, "video", ready)]);
  workflow.bindings.push({
    source: { kind: "node_output", source_node_id: "node_2" }, target_node_id: "node_1", input_role: "video_reference",
  });
  await assert.rejects(redraw(ctx, { node_id: "node_1", mode: "replace", instruction: "Night" }), /image|describe/i);
  assert.equal(posts.length, 0);
  await run(ctx, { ...instant, node_ids: ["node_1"], confirm_cost: true });
  assert.ok(posts[0].url.endsWith("/runs"));
});

test("a variant keeps a product number unless a base title or differently numbered sibling exists", async () => {
  for (const [title, sibling, expected] of [
    ["iPhone 15", null, "iPhone 15 2"],
    ["iPhone 15", "iPhone 15", "iPhone 15 2"],
    ["iPhone 15 2", "iPhone 15", "iPhone 15 3"],
    ["海报 2", "海报 3", "海报 4"],
  ]) {
    const nodes = [draft(1, "image", { ...ready, title })];
    if (sibling) nodes.push(draft(2, "image", { title: sibling }));
    const { ctx } = setup(nodes);
    const result = await redraw(ctx, { ...instant, node_id: "node_1", instruction: "Pencil lines" });
    assert.equal(result.data.nodes[0].title, expected);
  }
});

test("variant title numbering is recalculated after a concurrent edit", async () => {
  const { ctx, workflow, api } = setup([
    draft(1, "image", { ...ready, title: "海报 2" }), draft(2, "image", { title: "海报" }),
  ]);
  const post = api.post;
  api.post = (path, options) => {
    if (workflow.nodes.length === 2) {
      assert.equal(options.json.title, "海报 3");
      workflow.nodes.push(draft(3, "image", { title: "海报 3" }));
      workflow.revision++;
      throw new AdcraftError("workflow_revision_conflict", "Stale");
    }
    return post(path, options);
  };
  const result = await redraw(ctx, { ...instant, node_id: "node_1", instruction: "Pencil lines" });
  assert.equal(result.data.nodes[0].title, "海报 4");
});

test("replace re-runs a ready node, retaining earlier version information and settings", async () => {
  const original = draft(1, "image", {
    status: "ready", output_asset_id: "asset_1", output_asset_version_id: "v1", parameters: { aspect_ratio: "16:9" },
  });
  const { ctx, posts } = setup([original]);
  ctx.session.project = null;
  await ctx.state.remember("http://localhost", { lastNodeIds: ["node_1"] });
  const args = { ...instant, mode: "replace", instruction: "Orange on a plate" };
  await assert.rejects(redraw(ctx, args), { code: "no_project" });
  assert.equal((await redraw(ctx, { ...args, project_id: "proj_1" })).data.state, "needs_input");
  assert.equal(posts.length, 0);
  const { data } = await redraw(ctx, { ...args, project_id: "last" });
  assert.deepEqual(data.previous, { asset_id: "asset_1", asset_version_id: "v1" });
  assert.deepEqual(posts[0].json, { generation_prompt: "Orange on a plate", parameters: { aspect_ratio: "16:9" } });
  assert.deepEqual(posts[1].json.node_ids, ["node_1"]);
});

test("a competing edit of the replace target is never overwritten on retry", async () => {
  const { ctx, api, workflow } = setup([draft(1)]);
  let edits = 0;
  api.patch = async () => {
    edits++;
    workflow.nodes[0].revision++;
    workflow.nodes[0].generation_prompt = "Browser edit";
    throw new AdcraftError("workflow_revision_conflict", "Stale");
  };
  await assert.rejects(redraw(ctx, { mode: "replace", node_id: "node_1", instruction: "Change" }),
    { code: "node_revision_conflict" });
  assert.equal(edits, 1);
  assert.equal(workflow.nodes[0].generation_prompt, "Browser edit");
});

test("after lost connectivity the response still names every acknowledged node", async () => {
  const { ctx, api, workflow, posts } = setup();
  const post = api.post;
  api.post = async (path, options) => {
    if (workflow.nodes.length === 2) {
      ctx.getApi = ctx.getEndpoints = async () => { throw new AdcraftError("adcraft_unreachable", "Offline"); };
      return ctx.getApi();
    }
    return post(path, options);
  };
  const result = await draw(ctx, { ...instant, prompt: "Autumn walk", count: 4 });
  assert.equal(result.data.state, "partial");
  assert.deepEqual(result.data.nodes.map((node) => node.id), ["node_1", "node_2"]);
  assert.equal(posts.some(({ url }) => url.endsWith("/runs")), false);
  assert.equal(result.data.next[0].tool, "adcraft_canvas");
});

test("unrunnable empty drafts do not add a video charge to a runnable batch", async () => {
  const blank = draft(2, "video", { generation_prompt: null, prompt_preparation: { status: "waiting_user" } });
  const { ctx, posts, workflow } = setup([draft(1), blank, draft(3, "image", { status: "ready" })]);
  const { data } = await run(ctx, { ...instant, all_drafts: true });
  assert.equal(data.state, "working");
  assert.deepEqual(posts[0].json.node_ids, ["node_1"]);
  assert.equal(workflow.nodes[1].status, "draft");
  assert.equal(data.skipped.find((item) => item.node_id === blank.node_id).reason, "node_prompt_empty");
});

test("all drafts skips chains with unusable references and quotes only the independent video", async () => {
  for (const source of [
    draft(1, "image", { generation_prompt: null, prompt_preparation: { status: "waiting_user" } }),
    draft(1, "image", { prompt_preparation: { status: "working" } }),
    draft(1, "image", { execution_mode: "source_only" }), draft(1, "editing"),
  ]) {
    const { ctx, workflow, posts } = setup([draft(3, "video"), draft(2), source, draft(4, "video")]);
    for (const to of [3, 2]) workflow.bindings.push({
      source: { source_node_id: "node_" + (to - 1) }, target_node_id: "node_" + to, input_role: "image_reference",
    });
    const quote = await run(ctx, { all_drafts: true, wait_seconds: 0 });
    const args = userConsent(quote);
    assert.deepEqual(quote.data.cost.items.map((i) => [i.media, i.count]), [["video", 1]]);
    const { data } = await run(ctx, args);
    assert.deepEqual(posts.map((post) => post.json.node_ids), [["node_4"]]);
    for (const id of ["node_2", "node_3"]) assert.match(data.skipped.find((n) => n.node_id === id).reason, /reference/);
  }
});

test("a disconnected binding during authoring leaves a draft and never sends the wrong prompt alone", async () => {
  const original = draft(1, "image", {
    status: "ready", output_asset_id: "asset_1", output_asset_version_id: "v1",
  });
  const { ctx, api, posts, workflow } = setup([original]);
  const post = api.post;
  api.post = async (path, options) => {
    const reply = await post(path, options);
    if (path.endsWith("/bindings")) {
      workflow.bindings = [];
      workflow.revision++;
    }
    return reply;
  };
  const { data } = await redraw(ctx, { ...instant, node_id: original.node_id, instruction: "Make it black" });
  assert.equal(data.state, "partial");
  assert.equal(data.nodes[0].status, "draft");
  assert.deepEqual(data.nodes[0].references, []);
  assert.equal(posts.length, 2);
  assert.match(data.warnings[0], /disconnected/);
});

test("asset-like filenames are local paths and a previous batch takes priority over other hosts", async () => {
  const { ctx, posts } = setup([draft(1), draft(2), draft(3)]);
  await assert.rejects(draw(ctx, { prompt: "Print", references: ["node_1.jpg"] }), { code: "invalid_path" });
  await ctx.state.remember("http://localhost", { lastNodeIds: ["node_3"] });
  ctx.session.lastNodeIds = ["node_1", "node_2"];
  const { data } = await redraw(ctx, { instruction: "Warmer" });
  assert.equal(data.state, "needs_input");
  assert.deepEqual(data.nodes.map((node) => node.id), ctx.session.lastNodeIds);
  assert.equal(posts.length, 0);
});

test("a lost creation response is reconciled without guessing who authored other new nodes", async () => {
  const { ctx, api, workflow, posts } = setup();
  const post = api.post;
  api.post = async (path, options) => {
    const response = await post(path, options);
    if (workflow.nodes.length === 2) {
      workflow.nodes.push(draft(3, "image", { title: "Someone else's edit" }));
      throw new AdcraftError("timeout", "No confirmation received.");
    }
    return response;
  };
  const { data } = await draw(ctx, { ...instant, prompt: "Three hills", count: 4 });
  assert.equal(data.state, "partial");
  assert.deepEqual(data.nodes.map((n) => n.id), ["node_1"]);
  assert.deepEqual(data.unconfirmed_nodes.map((n) => n.id), ["node_2", "node_3"]);
  assert.equal(data.next[0].arguments.node_ids, undefined);
  assert.equal(posts.length, 2);
});
