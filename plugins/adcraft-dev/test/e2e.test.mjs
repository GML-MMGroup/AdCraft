import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  cli, connectMcp, createEmpty, events, integration, original, read, runtime, sandbox, success, testUrl, workflow,
} from "../harness.mjs";
import { checkSaved, cliPreview, fixture, preview } from "../media-check.mjs";

function canvasUrl(address, id) {
  const url = new URL(address);
  assert.equal(url.origin, testUrl);
  assert.equal(url.pathname, "/workflow/" + id);
}

function ready(result, wf, type) {
  assert.equal(result.state, "ready", result.summary);
  assert.equal(result.nodes.length, 1);
  const [reported] = result.nodes;
  const actual = wf.nodes.find(node => node.node_id === reported.id);
  assert.ok(actual, "Reported node not found on canvas");
  assert.equal(actual.status, "ready");
  assert.equal(reported.status, actual.status);
  assert.equal(actual.node_type, type);
  assert.ok(actual.output_asset_id && actual.output_asset_version_id);
  assert.equal(reported.asset_id, actual.output_asset_id);
  assert.equal(reported.asset_version_id, actual.output_asset_version_id);
  return actual;
}

async function noChanges(wf, history) {
  const now = await workflow(wf.workflow_id);
  assert.equal(now.revision, wf.revision);
  for (const field of ["nodes", "assets", "bindings"]) assert.deepEqual(now[field], wf[field]);
  assert.equal((await runtime(wf.workflow_id)).active_execution_id, null);
  assert.equal((await events(wf.workflow_id)).length, history.length);
}

async function journey(t, protocol) {
  const options = await sandbox(t);
  const mcp = protocol === "MCP";
  const send = mcp ? await connectMcp(options) : cli(options);
  const call = async (verb, args) => success(verb, await send(verb, args));
  const outputs = options.env.ADCRAFT_OUTPUT_DIR;

  await t.test("start finds the running mock", async () => {
    const start = await call("start", { wait_seconds: 4 });
    assert.equal(start.state, "ready", start.summary);
    assert.ok(JSON.stringify(start).includes(testUrl));
  });

  await t.test("draw, wait, inspect the preview, save twice, variant and replace", async steps => {
    const prompt = "冰镇汽水 on a blue background";
    const draw = await call("draw", { prompt, wait_seconds: 0 });
    const { id, workflow_id: wid, canvas_url } = draw.project;
    canvasUrl(canvas_url, id);
    assert.equal((await read("/projects/" + id)).workflow_id, wid);
    const target = mcp ? {} : { project_id: id };
    const node_ids = [draw.nodes[0].id];
    assert.ok(["working", "ready"].includes(draw.state));
    const waited = await call("wait", { ...target, node_ids, wait_seconds: 40 });
    const wf = await workflow(wid);
    assert.equal(wf.nodes.length, 1);
    const image = ready(waited, wf, "image");
    assert.equal(image.generation_prompt, prompt);
    assert.equal(image.node_id, node_ids[0]);
    if (mcp) preview(waited);
    else await cliPreview(waited);
    await steps.test("canvas shows the ready node, its full prompt and preview", async () => {
      const canvas = await call("canvas", { ...target, node_ids, previews: true, include_prompts: true });
      ready(canvas, wf, "image");
      assert.ok(JSON.stringify(canvas).includes(prompt));
      if (mcp) preview(canvas);
      else await cliPreview(canvas);
    });
    const folder = join(options.cwd, "海报 exports");
    const save = async count => {
      const { files } = await call("save", { ...target, node_ids, output_dir: folder });
      assert.equal(files.length, 1);
      assert.equal((await readdir(folder)).length, count, "Needless copy, overwritten or unfinished file");
      await checkSaved(folder, files[0].path, image);
      return files[0].path;
    };
    const saved = await save(1);
    assert.equal(await save(1), saved, "Saving again made a second copy");
    await writeFile(saved, "edited by the user");
    const copy = await save(2);
    assert.notEqual(copy, saved);
    assert.equal(await readFile(saved, "utf8"), "edited by the user");
    const variant = await call("redraw", {
      ...target, node_id: image.node_id, instruction: "Add a lime wedge", mode: "variant", wait_seconds: 40,
    });
    const changed = await workflow(wid);
    assert.equal(changed.nodes.length, 2);
    const second = ready(variant, changed, "image");
    assert.notEqual(second.node_id, image.node_id);
    assert.equal(second.generation_prompt, "Add a lime wedge");
    const kept = changed.nodes.find(node => node.node_id === image.node_id);
    assert.equal(kept.generation_prompt, prompt);
    assert.equal(kept.output_asset_version_id, image.output_asset_version_id);
    assert.ok(changed.bindings.some(b => b.enabled && b.input_role === "image_reference" &&
      b.target_node_id === second.node_id && (b.source.source_node_id === image.node_id ||
        b.source.source_asset_id === image.output_asset_id)), "Variant does not reference original");
    const earlier = await checkSaved(outputs, variant.nodes[0].saved_to, second);
    const replacement = await call("redraw", {
      ...target, node_id: second.node_id, instruction: "Show a midnight sky", mode: "replace", wait_seconds: 40,
    });
    const final = await workflow(wid);
    const third = ready(replacement, final, "image");
    assert.equal(final.nodes.length, 2);
    assert.equal(third.node_id, second.node_id);
    assert.equal(third.generation_prompt, "Show a midnight sky");
    assert.notEqual(third.output_asset_version_id, second.output_asset_version_id);
    assert.ok(earlier.equals(await readFile(variant.nodes[0].saved_to)), "An earlier local file was overwritten");
    assert.ok(earlier.equals(await original(second.output_asset_id, second.output_asset_version_id)));
    assert.equal(final.nodes.find(n => n.node_id === image.node_id).output_asset_version_id, image.output_asset_version_id);
    await checkSaved(folder, copy, image);
  });

  await t.test("new project, search, canvas address, upload and disk reference", async () => {
    const name = "冰汽水 " + randomUUID();
    const { project } = await call("new_project", { name, open: false });
    const { id: project_id, workflow_id: wid } = project;
    const byId = await read("/projects/" + project_id);
    assert.equal(byId.name, name);
    assert.equal(byId.workflow_id, wid);
    assert.equal((await workflow(wid)).nodes.length, 0);
    const list = await call("projects", { query: name });
    assert.ok(JSON.stringify(list).includes(project_id) && JSON.stringify(list).includes(name));
    const opened = await call("open", { project_id, page: "canvas", launch: false });
    canvasUrl(opened.url ?? opened.canvas_url ?? opened.project?.canvas_url, project_id);
    assert.notEqual(opened.opened, true);
    const product = fixture(options.cwd, "orange");
    await call("upload", { project_id, paths: [product] });
    const uploaded = await workflow(wid);
    assert.equal(uploaded.nodes.length, 1);
    assert.equal(uploaded.assets.length, 1);
    const [asset] = uploaded.assets;
    assert.ok((await readFile(product)).equals(await original(asset.asset_id, asset.version_id)));
    assert.equal(uploaded.nodes[0].output_asset_id, asset.asset_id);
    const ref = fixture(options.cwd, "cyan");
    const draw = await call("draw", {
      project_id, prompt: "Use this palette", references: [ref], wait_seconds: 40,
    });
    const wf = await workflow(wid);
    const image = ready(draw, wf, "image");
    const binding = wf.bindings.find(b => b.enabled && b.target_node_id === image.node_id && b.input_role === "image_reference");
    assert.ok(binding, "Missing reference binding");
    const source = binding.source.source_asset_id ??
      wf.nodes.find(n => n.node_id === binding.source.source_node_id)?.output_asset_id;
    const reference = wf.assets.find(a => a.asset_id === source);
    assert.ok(reference, "Missing reference asset");
    assert.ok((await readFile(ref)).equals(await original(source, reference.version_id)));
    await checkSaved(outputs, draw.nodes[0].saved_to, image);
    if (mcp) preview(draw);
  });

  await t.test("unconfirmed video leaves no trace, exact confirmed follow-up runs once", async videoTest => {
    // Keep other journeys runnable even when a large download kills the host process.
    const isolated = await sandbox(videoTest);
    const videoCall = mcp ? await connectMcp(isolated) : cli(isolated);
    const wf = await createEmpty();
    const wid = wf.workflow_id;
    const history = await events(wid);
    const prompt = "Slow dolly past the glass";
    const input = {
      project_id: wf.project_id, prompt, media: "video", duration_seconds: 2, resolution: "480p",
      references: [fixture(options.cwd, "green")], wait_seconds: 40,
    };
    const ask = success("draw", await videoCall("draw", input));
    await noChanges(wf, history);
    assert.equal(ask.state, "needs_confirmation");
    assert.ok(ask.cost.billed_by);
    const [item] = ask.cost.items;
    assert.equal(item.media, "video");
    assert.equal(item.count, 1);
    assert.ok(item.model);
    const repeat = ask.next.find(next => next.tool === "adcraft_draw");
    assert.ok(repeat, "Missing quotation");
    assert.notEqual(repeat.arguments.confirm_cost, true);
    for (const field of ["project_id", "prompt", "media", "duration_seconds", "resolution", "references"]) {
      assert.deepEqual(repeat.arguments[field], input[field], "Confirmation changed " + field);
    }
    let confirmed;
    try {
      confirmed = success("draw", await videoCall("draw", { ...repeat.arguments, confirm_cost: true }));
    } finally {
      const completed = await workflow(wid);
      const videos = completed.nodes.filter(n => n.node_type === "video");
      const starts = (await events(wid)).filter(e => e.event_type === "node_generation_started");
      videoTest.diagnostic("Server recorded " + starts.length + " generation(s), video status " + videos[0]?.status);
      assert.equal(videos.length, 1);
      assert.equal(starts.length, 1);
      assert.equal((await read("/workflows/" + wid + "/agent-settings")).media_execution_mode, "manual");
    }
    const video = ready(confirmed, await workflow(wid), "video");
    await checkSaved(isolated.env.ADCRAFT_OUTPUT_DIR, confirmed.nodes[0].saved_to, video);
  });

  await t.test("cancel a live batch and confirm the runtime is idle", async () => {
    const { project_id, workflow_id: wid } = await createEmpty();
    await call("draw", { project_id, count: 4, prompt: "Four labels", wait_seconds: 0, save: false });
    await call("cancel", { project_id });
    for (let i = 0; i < 10 && (await runtime(wid)).active_execution_id; i++) await sleep(200);
    assert.equal((await runtime(wid)).active_execution_id, null);
    const history = await events(wid);
    assert.ok(history.some(e => e.event_type.includes("cancel")), "No cancellation recorded by API");
    assert.equal(history.filter(e => e.event_type === "execution_queued").length, 1);
  });

  await t.test("a message reaches the director and produces a reply or question", async () => {
    const { project_id, workflow_id: wid } = await createEmpty();
    const message = "Plan a 15 second ad for iced coffee.";
    let result = await call("chat", { project_id, message, wait_seconds: 8 });
    if (result.state === "working") {
      assert.ok(result.turn_id);
      result = await call("wait", { project_id, turn_id: result.turn_id, wait_seconds: 10 });
    }
    const timeline = await read("/workflows/" + wid + "/chat/timeline");
    assert.ok(JSON.stringify(timeline.items).includes(message), "Message missing from timeline");
    const turns = (await events(wid)).filter(e => e.event_type === "agent_turn_queued");
    assert.equal(turns.length, 1, "One message must start one director turn");
    assert.ok(["ready", "needs_input"].includes(result.state), result.summary);
    if (result.state === "needs_input") {
      assert.ok(result.pending?.id && result.pending.prompt && result.pending.how_to_answer);
      assert.ok(Array.isArray(result.pending.actions));
      const turn = await read("/workflows/" + wid + "/chat/turns/" + turns[0].turn_id);
      assert.ok(JSON.stringify([timeline, turn]).includes(result.pending.id), "Question not found in AdCraft");
    } else {
      assert.ok(result.reply?.trim(), "Missing director reply");
      assert.ok(JSON.stringify(timeline.items.slice(1)).includes(JSON.stringify(result.reply)), "Reply differs from timeline");
    }
  });
}

test("Real host journeys", { ...integration, concurrency: 2 }, t => Promise.all(
  ["MCP", "CLI"].map(protocol => t.test(protocol, child => journey(child, protocol))),
));
