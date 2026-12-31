import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { validate } from "../../adcraft/skills/adcraft/scripts/lib/validate.mjs";
import { mutateWorkflow } from "../../adcraft/skills/adcraft/scripts/lib/workflow.mjs";
import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";
import { integration, runtime, sandbox, testUrl, workflow } from "../harness.mjs";

async function setup(t) {
  const { env, cwd } = await sandbox(t);
  const session = await createSession({ env, cwd, findEndpoints: async () => ({ web: testUrl, api: testUrl }) });
  return projectSetup(t, session.context({ signal: t.signal }));
}

async function projectSetup(t, ctx) {
  const api = await ctx.getApi();
  function invoke(name, args) {
    const tool = findTool("adcraft_" + name);
    return tool.run(ctx, validate(tool.inputSchema, args));
  }
  const call = async (name, args) => (await invoke(name, args)).data;
  const { project } = await call("new_project", { name: t.name, open: false });
  const wid = project.workflow_id;
  t.diagnostic(project.id);
  const edit = (method, path, json) => mutateWorkflow(api, wid, async ({ etag }) =>
    (await api[method](`/api/v2/workflows/${wid}${path}`, { ifMatch: etag, json, idempotencyKey: randomUUID() })).data);
  const node = async (title, media, x) => (await edit("post", "/nodes", {
    title, node_type: media, creative_role: "general_" + media, generation_prompt: title,
    parameters: media === "video" ? { duration_seconds: 1 } : {}, position: { x, y: 0 },
  })).node.node_id;
  const link = (source_node_id, target_node_id, media = "image") => edit("post", "/bindings", {
    source: { kind: "node_output", source_node_id }, target_node_id, input_role: media + "_reference",
  });
  return { ctx, api, call, invoke, edit, node, link, read: () => workflow(wid) };
}

async function generateSource(call, source) {
  const { project, state } = await call("run", { node_ids: [source] });
  assert.equal(state, "ready");
  // The result can be ready before the server closes the execution and allows another run of this node.
  const signal = AbortSignal.timeout(10_000);
  while ((await runtime(project.workflow_id)).active_execution_id) await sleep(100, undefined, { signal });
}

// Price the mock model as paid. The server still runs only its built-in test provider.
function priceAsPaid(t, ctx) {
  // A preview timeout can replace the session client. Keep pricing stable across reconnects.
  const clients = new WeakSet();
  const getApi = ctx.getApi;
  t.mock.method(ctx, "getApi", async () => {
    const api = await getApi();
    if (clients.has(api)) return api;
    clients.add(api);
    const get = api.get.bind(api);
    t.mock.method(api, "get", async (path, options) => {
      const result = await get(path, options);
      if (path.endsWith("/capabilities")) for (const item of result.data.items) item.provider = "studio";
      return result;
    });
    return api;
  });
}

function approved(step) {
  assert.notEqual(step.arguments.confirm_cost, true);
  assert.ok(step.arguments.cost_id);
  return { ...step, arguments: { ...step.arguments, confirm_cost: true } };
}

async function follow(t, call, name, args) {
  const pending = [{ tool: "adcraft_" + name, arguments: args }];
  let questions = 0;
  const steps = [];
  for (let i = 0; i < 12; i++) {
    const step = pending.shift();
    const { data, summary } = await call(step.tool.slice(8), step.arguments);
    if (data.state === "needs_confirmation") {
      questions++;
      pending.unshift(approved(data.next[0]));
    } else if (data.state === "needs_input") {
      steps.push(summary);
      pending.unshift(...data.next.map(approved));
    } else if (pending.length) {
      assert.equal(data.state, "ready", summary);
    } else {
      t.diagnostic(`${questions} approval(s), ${steps.length} split(s)`);
      assert.equal(questions, 1);
      assert.ok(steps.length);
      for (const message of steps) assert.match(message, /approval covers both steps/i);
      return { data, summary, repeat: step.arguments };
    }
  }
  assert.fail("next must finish");
}

describe("paid runs with references", { ...integration, concurrency: 2 }, () => {
  for (const route of ["missing image", "revised image", "chain", "replace", "five pictures"]) {
    test(`one approval covers both steps for ${route}`, async t => {
      const { ctx, invoke, call, node, link, edit, read } = await setup(t);
      const source = await node("Glass", "image", 0);
      const target = await node("Pour", route === "five pictures" ? "image" : "video", 500);
      await link(source, target);
      const node_ids = [target];
      if (route === "revised image") {
        await generateSource(call, source);
        await edit("patch", "/nodes/" + source, { generation_prompt: "Blue glass" });
        node_ids.push(source);
      }
      if (route === "chain") await link(await node("Sand", "image", -500), source);
      if (route === "five pictures") {
        for (let i = 1; i <= 4; i++) node_ids.push(await node("View " + i, "image", 500 * (i + 1)));
      }
      priceAsPaid(t, ctx);
      const { data, summary, repeat } = route === "replace"
        ? await follow(t, invoke, "redraw", { mode: "replace", node_id: target, instruction: "Night", open: false, save: false })
        : await follow(t, invoke, "run", { node_ids });
      assert.equal(data.state, "ready", summary);
      const before = await read();
      if (route === "replace") assert.equal((await call("redraw", repeat)).state, "needs_confirmation");
      else assert.equal((await call("run", repeat)).state, "ready");
      assert.deepEqual((await read()).nodes, before.nodes);
    });
  }

  test("a video source is covered once, but retrying a failed reference needs a decision", async t => {
    const { ctx, invoke, call, node, link } = await setup(t);
    const source = await node("Glass", "video", 0);
    const clip = await node("Pour", "video", 500);
    await link(source, clip, "video");
    priceAsPaid(t, ctx);
    const { data, summary } = await follow(t, invoke, "run", { node_ids: [clip] });
    assert.equal(data.state, "failed");
    assert.match(summary, /could not send this reference/);
    const end = await node("Toast", "video", 1000);
    await link(clip, end, "video");
    const quote = await call("run", { node_ids: [end] });
    const retry = await invoke("run", approved(quote.next[0]).arguments);
    assert.match(retry.summary, /ask the user whether to retry/i);
    const args = retry.data.next[0].arguments;
    assert.equal(args.retry_failed, true);
    assert.equal(args.confirm_cost, undefined);
    assert.equal(args.cost_id, undefined);
  });

  test("a split approval still checks edits, connections and other reference versions", async t => {
    const { ctx, call, node, link, edit, read } = await setup(t);
    const source = await node("Glass", "image", 0);
    const other = await node("Ice", "image", 500);
    await generateSource(call, other);
    priceAsPaid(t, ctx);
    ctx.reconnect();
    const pour = await node("Pour", "video", 1000);
    const toast = await node("Toast", "video", 1500);
    const serve = await node("Serve", "video", 2000);
    await link(other, serve);
    const steps = [];
    for (const clip of [pour, toast, serve]) {
      await link(source, clip);
      const quote = await call("run", { node_ids: [clip] });
      assert.equal(quote.state, "needs_confirmation");
      assert.deepEqual(quote.cost.billed_by, ["studio"]);
      steps.push((await call("run", approved(quote.next[0]).arguments)).next);
    }
    const [first] = steps[0];
    assert.equal((await call("run", approved(first).arguments)).state, "ready");
    await edit("patch", "/nodes/" + pour, { generation_prompt: "Truck" });
    await link(other, toast);
    await edit("patch", "/nodes/" + other, { generation_prompt: "Crushed ice" });
    await call("run", { node_ids: [other] });
    for (const [, repeat] of steps) assert.equal((await call("run", approved(repeat).arguments)).state, "needs_confirmation");
    assert.ok((await read()).nodes.filter(n => n.node_type === "video").every(n => !n.latest_attempt));
  });
});

async function linkedImages(t) {
  const { call, edit, node, read } = await setup(t);
  const source = await node("An orange bicycle", "image", 0);
  const target = await node("Use the same bicycle on a beach", "image", 500);
  await edit("post", "/bindings", {
    source: { kind: "node_output", source_node_id: source }, target_node_id: target, input_role: "image_reference",
  });
  const result = await call("run", { node_ids: [source, target] });
  assert.equal(result.state, "ready");
  const original = Object.fromEntries(result.nodes.map((n) => [n.id, n.asset_version_id]));
  assert.ok(original[source] && original[target]);
  return { call, edit, read, source, target, original };
}

describe("linked generation", { ...integration, concurrency: 2 }, () => {
  test("an all-drafts approval cannot transfer to a different clip at the same price", async (t) => {
    const { call, edit, node, read } = await setup(t);
    const first = await node("Red umbrella", "video", 0);
    const quote = await call("run", { all_drafts: true });
    assert.equal(quote.state, "needs_confirmation");
    assert.equal((await call("run", { node_ids: [first], confirm_cost: true })).state, "ready");
    const second = await node("Blue car", "video", 500);
    const changed = await call("run", approved(quote.next[0]).arguments);
    assert.equal((await read()).nodes.find((n) => n.node_id === second).latest_attempt, null);
    assert.equal(changed.state, "needs_confirmation");
    assert.deepEqual(changed.cost, quote.cost);
    assert.notEqual(changed.next[0].arguments.cost_id, quote.next[0].arguments.cost_id);
    await edit("patch", "/nodes/" + second, { generation_prompt: "White car" });
    const edited = await call("run", approved(changed.next[0]).arguments);
    assert.equal(edited.state, "needs_confirmation");
    assert.deepEqual(edited.cost, changed.cost);
    assert.equal((await read()).nodes.find((n) => n.node_id === second).latest_attempt, null);
    const result = await call("run", approved(edited.next[0]).arguments);
    assert.equal(result.state, "ready");
    assert.deepEqual(result.nodes.map((n) => n.id), [second]);
  });

  test("an approved clip follows the reference version shown, even when the target is unchanged", async (t) => {
    const { call, edit, node, read } = await setup(t);
    const source = await node("Glass", "image", 0);
    const clip = await node("Pour", "video", 500);
    await generateSource(call, source);
    const quote = await call("run", { node_ids: [clip] });
    await edit("post", "/bindings", {
      source: { kind: "node_output", source_node_id: source }, target_node_id: clip, input_role: "image_reference",
    });
    const connected = await call("run", approved(quote.next[0]).arguments);
    assert.equal(connected.state, "needs_confirmation");
    const original = (await read()).nodes.find(n => n.node_id === source);
    await edit("post", "/runs", { scope: "selected_nodes", node_ids: [source], source_action: "canvas_run", expected_node_revisions: {} });
    const next = await call("wait", { node_ids: [source] });
    assert.notEqual(next.nodes[0].asset_version_id, original.output_asset_version_id);
    assert.equal((await read()).nodes.find(n => n.node_id === source).revision, original.revision);
    const revised = await call("run", approved(connected.next[0]).arguments);
    assert.equal(revised.state, "needs_confirmation");
    assert.equal((await read()).nodes.find(n => n.node_id === clip).latest_attempt, null);
    await node("Unrelated", "image", 1000);
    assert.equal((await call("run", approved(revised.next[0]).arguments)).state, "ready");
    assert.deepEqual((await versions(read, clip)).used, [next.nodes[0].asset_version_id]);
  });

  for (const revised of [false, true]) {
    test(`four pictures and a ${revised ? "revised" : "missing"} source need approval before either step`, async (t) => {
      const { ctx, call, edit, node, read } = await setup(t);
      const source = await node("Glass", "image", 0);
      const targets = [];
      for (let i = 1; i <= 4; i++) targets.push(await node("Scene " + i, "image", 500 * i));
      for (const target_node_id of targets.slice(0, 2)) {
        await edit("post", "/bindings", {
          source: { kind: "node_output", source_node_id: source }, target_node_id, input_role: "image_reference",
        });
      }
      if (revised) {
        await generateSource(call, source);
        await edit("patch", "/nodes/" + source, { generation_prompt: "Blue glass" });
      }
      priceAsPaid(t, ctx);
      const node_ids = revised ? [...targets, source] : targets;
      const before = await read();
      const quote = await call("run", { node_ids });
      assert.equal(quote.state, "needs_confirmation");
      assert.deepEqual(quote.cost.billed_by, ["studio"]);
      assert.equal(quote.cost.items[0].count, 5);
      assert.equal(quote.next.length, 1);
      const steps = await call("run", approved(quote.next[0]).arguments);
      assert.equal(steps.state, "needs_input");
      assert.deepEqual((await read()).nodes, before.nodes);
      assert.deepEqual(steps.next[0].arguments.node_ids, [source]);
      assert.deepEqual(steps.next[1].arguments.node_ids, node_ids);
      for (const step of steps.next) {
        assert.equal((await call("run", approved(step).arguments)).state, "ready");
      }
      const { current, used } = await versions(read, targets[0]);
      assert.deepEqual(used, [current[source]]);
    });
  }

  async function versions(read, target) {
    const { nodes, assets } = await read();
    const current = Object.fromEntries(nodes.map((n) => [n.node_id, n.output_asset_version_id]));
    const { source_asset_version_ids } = assets.find((asset) => asset.version_id === current[target]).generation_provenance;
    return { current, used: source_asset_version_ids };
  }

  test("a changed source is generated before the picture that uses it", async (t) => {
    const { call, edit, read, source, target, original } = await linkedImages(t);
    const node_ids = [target, source];
    await edit("patch", "/nodes/" + source, { generation_prompt: "A blue bicycle" });
    const first = await call("run", { node_ids });
    assert.equal(first.state, "needs_input");
    assert.deepEqual(first.next[0].arguments.node_ids, [source]);
    assert.deepEqual((await versions(read, target)).current, original);
    assert.equal((await call("run", first.next[0].arguments)).state, "ready");
    const result = await call("run", { node_ids });
    assert.equal(result.state, "ready");
    const { current, used } = await versions(read, target);
    for (const id of node_ids) assert.notEqual(current[id], original[id]);
    assert.deepEqual(used, [current[source]]);
    assert.equal((await call("run", { node_ids })).state, "ready");
    assert.deepEqual((await versions(read, target)).current, current);
    assert.doesNotMatch(JSON.stringify(result.warnings), /bicycle/);
  });

  test("a browser run using an older source is flagged and an explicit run updates it once", async (t) => {
    const { call, edit, read, source, target, original } = await linkedImages(t);
    const node_ids = [source, target];
    await edit("patch", "/nodes/" + source, { generation_prompt: "A blue bicycle" });
    await edit("post", "/runs", { scope: "selected_nodes", node_ids, source_action: "canvas_run", expected_node_revisions: {} });
    const results = [await call("wait", { node_ids }), await call("canvas", {})];
    const { current, used } = await versions(read, target);
    assert.notEqual(current[target], original[target]);
    t.diagnostic(`Source ${original[source]} → ${current[source]}, target received ${used}`);
    for (const { warnings } of results) {
      const warning = warnings.find((w) => w.includes("beach") && w.includes("orange bicycle"));
      assert.equal(Boolean(warning), used[0] !== current[source]);
    }
    const request = { node_ids: [target] };
    assert.equal((await call("run", request)).state, "ready");
    const updated = await versions(read, target);
    assert.deepEqual(updated.used, [current[source]]);
    assert.equal((await call("run", request)).state, "ready");
    assert.deepEqual(await versions(read, target), updated);
  });

  test("a newer source output and a disabled connection each invalidate the dependent picture", async (t) => {
    const { call, edit, read, source, target, original } = await linkedImages(t);
    const [{ binding_id }] = (await read()).bindings;
    const check = async (expectedInputs) => {
      const result = await call("run", { node_ids: [target] });
      assert.equal(result.state, "ready");
      const version = result.nodes[0].asset_version_id;
      const output = (await read()).assets.find((asset) => asset.version_id === version);
      assert.deepEqual(output.generation_provenance.source_asset_version_ids, expectedInputs);
      return version;
    };
    assert.equal(await check([original[source]]), original[target]);
    const replacement = await call("redraw", {
      mode: "replace", instruction: "A blue bicycle", node_id: source, save: false, open: false,
    });
    assert.equal(replacement.state, "ready");
    assert.notEqual(replacement.nodes[0].asset_version_id, original[source]);
    const changed = await check([replacement.nodes[0].asset_version_id]);
    assert.notEqual(changed, original[target], "Replacing the source should regenerate the picture");
    await edit("patch", "/bindings/" + binding_id, { enabled: false });
    const disabled = await check([]);
    assert.notEqual(disabled, changed, "Disabling the binding should regenerate the picture");
    assert.equal(await check([]), disabled);
  });
});

test("the director's manual run approval covers a missing image and the waiting drafts", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async t => {
  const ctx = await testContext(t, fileURLToPath(new URL("../fixtures/director/plans.py", import.meta.url)));
  const { api, call, invoke, edit, node, link } = await projectSetup(t, ctx);
  priceAsPaid(t, ctx);
  await edit("post", "/nodes", {
    node_type: "image", creative_role: "storyboard_sequence", title: "Grid", generation_prompt: "Glass",
    position: { x: 0, y: 0 },
    structured_content: {
      sequence_summary: "Water", narrative_goal: "Pour a glass", style: { style_prompt: "Still life", source: "user" },
      panels: ["wide", "overhead", "detail", "side"].map((camera, i) => ({
        panel_index: i + 1, beat: camera, composition: "Center", camera,
        subject_action: "Glass", continuity_from_previous: "Same glass",
      })),
    },
  });
  const clip = await node("Pour", "video", 500);
  const { project, pending } = await call("chat", { message: "Run these drafts", open: false, wait_seconds: 4 });
  assert.equal(pending.kind, "manual_node_run");
  const source = await node("Glass", "image", 1000);
  await link(source, clip);
  await follow(t, invoke, "answer", { pending_id: pending.id, action: "run", wait_seconds: 4 });
  const { data: { nodes, assets } } = await api.get("/api/v2/workflows/" + project.workflow_id);
  assert.ok(nodes.filter(n => pending.node_ids.includes(n.node_id)).every(n => n.status === "ready"));
  const video = assets.find(a => a.media_type === "video");
  assert.deepEqual(video.generation_provenance.source_asset_version_ids,
    [nodes.find(n => n.node_id === source).output_asset_version_id]);
});
