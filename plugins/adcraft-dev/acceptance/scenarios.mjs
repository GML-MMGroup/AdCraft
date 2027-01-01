import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { Client, noVideo, refused, sha256, tool, until } from "./client.mjs";
import { compare, current, snapshot, timeline } from "./checks.mjs";
import { picture, verifyFilm, verifyPicture } from "./media.mjs";

const ratio = "16:9";
const lengths = [4, 4, 5, 6, 6, 5];

function item(key, purpose, fields = {}, inputs = []) {
  const visual = ["picture", "product_main", "keyframe", "clip"].includes(purpose);
  return {
    item_key: key, purpose, title: "Acceptance " + key,
    ...(visual && { aspect_ratio: ratio, prompt: "One numbered bottle on a coloured background." }),
    ...fields, inputs: inputs.map(input => typeof input === "string" ? { item_key: input } : input),
  };
}

function shot(number, seconds, inputs = [], needs_audio = false) {
  return item("clip" + number, "clip", { shot: { number, seconds }, needs_audio }, inputs);
}

async function plan({ client, check }, items, target_seconds) {
  return check("Plan creates only requested nodes and replay changes nothing", async () => {
    const before = await snapshot(client);
    const prefix = randomUUID().slice(0, 8) + "-";
    const request = {
      request_key: randomUUID(), target_seconds, aspect_ratio: ratio,
      items: items.map(row => ({
        ...row, item_key: prefix + row.item_key,
        inputs: row.inputs.map(input => input.item_key ? { item_key: prefix + input.item_key } : input),
      })),
    };
    const result = await client.plan(request);
    assert.equal(result.replayed, false);
    const nodes = {};
    for (const row of result.items) {
      assert.equal(row.action, "created");
      assert.ok(row.item_key.startsWith(prefix));
      nodes[row.item_key.slice(prefix.length)] = row.node_id;
    }
    assert.deepEqual(Object.keys(nodes).sort(), items.map(row => row.item_key).sort());
    const added = Object.values(nodes);
    assert.equal(new Set(added).size, items.length);
    const state = await snapshot(client);
    compare(before, state, { added });
    for (const row of items) {
      const node = nodes[row.item_key];
      assert.ok(!before.nodes.has(node));
      if (!row.text) {
        assert.equal(state.versions.get(node).length, 0);
        assert.ok(!state.nodes.get(node).output_asset_id);
      }
    }
    assert.ok((await client.tasks()).tasks.every(task => !added.includes(task.node_id)), "Plan started work");
    const replay = await client.plan(request);
    assert.ok(replay.replayed || replay.items.every(row => row.action === "unchanged"));
    compare(state, await snapshot(client));
    return { ...nodes, before: state };
  });
}

async function accept(client, prepared, receipt) {
  const { submission, task } = prepared;
  receipt ??= await client.submit(prepared);
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.task.task_id, task.task_id);
  assert.equal(receipt.task.node_id, task.node_id);
  assert.equal(receipt.task.input_version, task.input_version);
  assert.equal(receipt.task.status, "succeeded");
  const { result } = receipt.task;
  assert.ok(result.asset_id && result.version_id);
  assert.equal(result.media.sha256, submission.file_sha256);
  assert.equal(result.media.size_bytes, prepared.bytes.length);
  assert.equal(result.execution.tool, tool);
  assert.equal(result.execution.method, submission.execution.method);
  assert.deepEqual(result.execution.agent, task.claim.agent);
  return receipt.task;
}

async function finish(client, task, options) {
  const claim = await client.claim(task);
  return accept(client, await client.prepare(claim, options));
}

function trace(state, node, input) {
  const [version] = state.versions.get(node);
  assert.ok(version.inputs.some(v => v.asset_id === input.asset_id && v.version_id === input.version_id),
    "Missing input version in node history");
}

function pinned(task, asset) {
  const input = task.brief.inputs.find(i => i.asset_id === asset.asset_id);
  assert.equal(input?.version_id, asset.version_id);
  assert.equal(input.sha256, asset.checksum);
}

async function invalid({ client, check }, claim, bad) {
  await check("Reject " + bad + " " + claim.task.kind + " and keep claim", async () => {
    const prepared = await client.prepare(claim, bad === "missing audio" ? { audio: false } : { bad });
    const before = await snapshot(client);
    const { problems } = await refused(client.submit(prepared), "codex_result_invalid", 422);
    assert.ok(problems.length > 0);
    for (const problem of problems) assert.ok(problem.code && "expected" in problem && "actual" in problem);
    const task = await client.task(claim.task);
    assert.equal(task.status, "claimed");
    assert.equal(task.error.code, "codex_result_invalid");
    assert.equal(task.claim.session_id, client.session);
    compare(before, await snapshot(client), { changed: [task.node_id] });
    await client.task(task, "progress", { claim_id: claim.claim_id, stage: "checking" });
    assert.equal((await client.task(task)).error, null);
  });
}

async function A1(ctx) {
  const { client, check } = ctx;
  const { first, second, before } = await plan(ctx, [item("first", "picture"), item("second", "picture")]);
  await check("Project and node refuse provider billing without consent", async () => {
    const code = "provider_billing_confirmation_required";
    await refused(client.executor("provider"), code);
    await refused(client.wf("/nodes/" + encodeURIComponent(first) + "/executor", "PUT", { executor: "provider" }), code);
    const state = await client.wf("/codex");
    assert.equal(state.generation_executor, "codex");
    assert.equal(state.nodes.find(n => n.node_id === first)?.executor, "codex");
    compare(before, await snapshot(client));
  });
  const [claim, late] = await check("Two independent tasks open together and subagents claim them", async () => {
    await client.run(first, second);
    const { tasks } = await client.waiting(first, second);
    const claims = await Promise.all(tasks.map(task => client.claim(task)));
    const replay = await client.claim(tasks[0]);
    assert.ok(replay.replayed);
    assert.equal(replay.claim_id, claims[0].claim_id);
    return claims;
  });
  await check("A cancelled task rejects a late file without any mutation", async () => {
    const prepared = await client.prepare(late, { shot: 2 });
    assert.equal((await client.task(late.task, "cancel")).status, "cancelled");
    const cancelled = await snapshot(client);
    await refused(client.submit(prepared), "codex_task_closed");
    compare(cancelled, await snapshot(client));
    assert.equal((await client.task(late.task)).status, "cancelled");
  });
  await check("Only the live assignment publishes a version", async () => {
    const task = await accept(client, await client.prepare(claim));
    compare(before, await snapshot(client), { published: [task], changed: [second] });
  });
}

async function A2(ctx) {
  const { client, check } = ctx;
  const uploaded = await check("Upload three panels as one pinned product reference", async () => {
    const before = await snapshot(client);
    const image = await picture({ panels: 3 });
    await verifyPicture(image, { panels: 3 });
    const asset = await client.upload(image);
    compare(before, await snapshot(client), { uploads: [asset] });
    const material = (await client.brief()).materials.find(m => m.asset_id === asset.asset_id);
    assert.equal(material?.version_id, asset.version_id);
    return asset;
  });
  const { product, before } = await plan(ctx, [
    item("product", "product_main", { prompt: "Return a single product, no panels or interface." },
      [{ asset_id: uploaded.asset_id, version_id: uploaded.version_id, instruction: "Use only the first bottle." }]),
  ]);
  const claim = await check("Assignment pins the screenshot and protects the input digest", async () => {
    await client.run(product);
    const { tasks } = await client.waiting(product);
    const claim = await client.claim(tasks[0]);
    pinned(claim.task, uploaded);
    const wrong = await client.prepare(claim);
    wrong.submission.input_version = sha256("wrong assignment");
    await refused(client.submit(wrong), "codex_input_version_mismatch");
    return claim;
  });
  for (const bad of ["text", "truncated", "ratio", "flat"]) await invalid(ctx, claim, bad);
  await check("Single decoded picture has a traceable input and exactly one new version", async () => {
    const task = await accept(client, await client.prepare(claim));
    const state = await snapshot(client);
    compare(before, state, { published: [task] });
    trace(state, product, uploaded);
    const [version] = state.versions.get(product);
    assert.notEqual(version.media.sha256, uploaded.checksum);
    await verifyPicture(await client.content({ ...version, sha256: version.media.sha256 }));
  });
}

const keyframe = () => item("frame", "keyframe", { shot: { number: 1, seconds: 5 } });
const assembly = (client, editor) => client.wf("/film/assemble", "POST", { editing_node_id: editor });
const film = (client, editor) => client.wf("/film?editing_node_id=" + encodeURIComponent(editor));

async function A3(ctx) {
  const { client, check } = ctx;
  const { frame, clip1, editor, before } = await plan(ctx, [
    keyframe(), shot(1, 5, ["frame"], true), item("editor", "film", {}, ["clip1"]),
  ], 5);
  const claim = await check("Clip is queued until the keyframe publishes and releases it", async () => {
    await client.run(frame, clip1);
    const { tasks, queued } = await client.waiting(frame);
    assert.deepEqual(queued.find(q => q.node_id === clip1)?.waiting_for_node_ids, [frame]);
    assert.ok(!(await client.tasks()).tasks.some(task => task.node_id === clip1));
    const image = await client.prepare(await client.claim(tasks[0]));
    const receipt = await client.submit(image);
    const task = await accept(client, image, receipt);
    assert.ok(receipt.released_node_ids.includes(clip1));
    const released = (await client.tasks()).tasks.find(t => t.node_id === clip1);
    assert.equal(released?.status, "waiting");
    const claim = await client.claim(released);
    assert.equal(claim.task.brief.output.needs_audio, true);
    const state = await snapshot(client);
    compare(before, state, { published: [task], changed: [clip1, editor] });
    pinned(claim.task, current(state, frame));
    return claim;
  });
  const initial = await snapshot(client);
  for (const bad of ["truncated", "still", "flat", "short", "silent", "missing audio"]) await invalid(ctx, claim, bad);
  await check("A playable 5 s clip agrees on canvas, in assets and on the timeline", async () => {
    const task = await accept(client, await client.prepare(claim, { seconds: 5, audio: true }));
    await assembly(client, editor);
    const state = await snapshot(client);
    compare(initial, state, { published: [task], changed: [editor] });
    trace(state, clip1, current(state, frame));
    const report = await film(client, editor);
    timeline(state, report, { editor, clips: [clip1], seconds: [5] });
    assert.equal(report.shots[0].keyframe_version_id, current(state, frame).version_id);
    const [v] = state.versions.get(clip1);
    return verifyFilm(await client.content({ ...v, sha256: v.media.sha256 }), { seconds: [5], shots: [1], audio: true });
  });
}

async function A4(ctx) {
  const { client, check } = ctx;
  const { board, frame, clip1, other, before } = await plan(ctx, [
    item("board", "script", { text: "Shot 1 (5s): the bottle moves into view." }),
    keyframe(), shot(1, 5, ["frame"]), item("other", "picture"),
  ], 5);
  const baseline = await check("Storyboard and keyframe are saved before the video attempt", async () => {
    await client.run(frame);
    const task = await finish(client, (await client.waiting(frame)).tasks[0]);
    const state = await snapshot(client);
    compare(before, state, { published: [task] });
    assert.match(JSON.stringify(state.nodes.get(board).structured_content), /bottle/);
    return state;
  });
  const independent = await check("Unavailable video blocks the task with the session's reason", async () => {
    await client.run(clip1, other);
    const { tasks: [video, independent] } = await client.waiting(clip1, other);
    const details = await refused(client.claim(video), "codex_ability_missing");
    assert.equal(details.ability, "video");
    assert.equal(details.task_id, video.task_id);
    assert.equal(details.reason, noVideo);
    const task = await client.task(video);
    assert.equal(task.status, "blocked");
    assert.equal(task.error.code, "codex_ability_missing");
    assert.ok(task.error.message.includes(noVideo));
    assert.equal(task.result, null);
    return independent;
  });
  await check("Independent work succeeds while the storyboard and picture stay intact", async () => {
    const otherTask = await finish(client, independent, { shot: 2 });
    const after = await snapshot(client);
    compare(baseline, after, { changed: [clip1], published: [otherTask] });
    assert.ok(["failed", "draft"].includes(after.nodes.get(clip1).status));
    assert.equal((await client.brief()).nodes.find(n => n.node_id === clip1)?.has_result, false);
    const { tasks, queued } = await client.tasks();
    assert.ok(![...tasks, ...queued].some(t => [clip1, other].includes(t.node_id)));
    await until("blocked run to close", async () => !(await client.wf("/runtime")).active_execution_id);
    const first = current(after, frame);
    await verifyPicture(await client.content({ ...first, sha256: first.checksum }));
  });
}

async function A5(ctx) {
  const { client, check } = ctx;
  // Keep the other assignment connected. Deleting a session releases all its claims.
  const peer = new Client(client.api);
  peer.path = client.path;
  const { clip1, clip2, clip3, before } = await plan(ctx, [shot(1, 4), shot(2, 4), shot(3, 5)], 13);
  const { active, baseline, third } = await check("Finish shots 1 and 3 while shot 2 stays claimed", async () => {
    await client.run(clip1, clip2, clip3);
    const { tasks: [first, second, third] } = await client.waiting(clip1, clip2, clip3);
    await peer.connect();
    const active = await peer.claim(second);
    const published = await Promise.all([finish(client, first), finish(client, third)]);
    const baseline = await snapshot(client);
    compare(before, baseline, { changed: [clip2], published });
    return { active, baseline, third };
  });
  const redo = await check("Rerun only shot 3 during the active run", async () => {
    await client.run(clip3);
    const { tasks: [task] } = await client.waiting(clip3);
    assert.notEqual(task.task_id, third.task_id);
    assert.ok(task.attempt_no > third.attempt_no, "Attempt number did not advance");
    const redo = await client.claim(task);
    assert.equal(redo.task.brief.previous_result?.version_id, current(baseline, clip3).version_id);
    assert.equal(redo.task.brief.scope.replaces_current_result, true);
    const other = await client.task(active.task);
    assert.equal(other.status, "claimed");
    assert.equal(other.claim.session_id, peer.session);
    assert.equal(other.revision, active.task.revision);
    compare(baseline, await snapshot(client), { changed: [clip3] });
    return redo;
  });
  const { claim, file } = await check("Disconnect, reconnect with a new session and reject the lost claim", async () => {
    const lost = await client.prepare(redo, { variant: 1 });
    const oldSession = client.session;
    await client.disconnect();
    const waiting = await client.tasks();
    assert.equal(waiting.tasks.find(t => t.task_id === redo.task.task_id)?.status, "waiting");
    await client.connect();
    assert.notEqual(oldSession, client.session);
    const claim = await client.claim(redo.task);
    assert.notEqual(redo.claim_id, claim.claim_id);
    assert.equal(redo.task.input_version, claim.task.input_version);
    const checkpoint = await snapshot(client);
    await refused(client.submit(lost), "codex_claim_lost");
    compare(checkpoint, await snapshot(client));
    const file = await client.prepare(claim, { variant: 2 });
    assert.notEqual(file.submission.file_sha256, current(baseline, clip3).checksum);
    return { claim, file };
  });
  await check("Parallel submissions publish once, earlier media still plays, other shots unchanged", async () => {
    const receipts = await Promise.all([client.submit(file), client.submit(file)]);
    assert.deepEqual(receipts.map(r => r.replayed).sort(), [false, true]);
    const task = await accept(client, file, receipts.find(r => !r.replayed));
    assert.deepEqual({ ...receipts[0], replayed: true }, { ...receipts[1], replayed: true });
    const other = await peer.task(active.task);
    assert.equal(other.claim.session_id, peer.session);
    assert.equal(other.status, "claimed");
    assert.equal(other.revision, active.task.revision);
    const after = await snapshot(client);
    compare(baseline, after, { published: [task] });
    const [fresh, old] = after.versions.get(clip3);
    assert.equal(old.version_id, current(baseline, clip3).version_id);
    for (const version of [old, fresh]) {
      assert.ok(version.content_url);
      const bytes = await client.content({ ...version, sha256: version.media.sha256 });
      await verifyFilm(bytes, { seconds: [5], shots: [3], audio: false });
    }
    const bytes = await client.content({ ...old, sha256: old.media.sha256 });
    const different = { ...file, bytes, submission: { ...file.submission, file_sha256: sha256(bytes) } };
    await refused(client.submit(different), "codex_task_already_finished");
    assert.equal((await client.task(claim.task)).result.version_id, fresh.version_id);
    compare(after, await snapshot(client));
  });
}

async function A6(ctx) {
  const { client, check, stack } = ctx;
  const shots = lengths.map((seconds, i) => shot(i + 1, seconds));
  const items = [
    ...shots, item("music", "music", { seconds: 30, prompt: "Thirty seconds of instrumental sound." }),
    item("editor", "film", {}, [...shots.map(s => s.item_key), "music"]),
  ];
  const nodes = await plan(ctx, items, 30);
  const { editor, music, before } = nodes;
  const clips = shots.map(row => nodes[row.item_key]);
  const expected = { editor, music, clips, seconds: lengths };
  const pending = await check("Missing clips cannot be assembled or called final", async () => {
    const missing = await refused(assembly(client, editor), "film_shots_missing");
    assert.deepEqual(missing.missing_shot_numbers, [1, 2, 3, 4, 5, 6]);
    assert.equal((await film(client, editor)).state, "incomplete");
    await client.run(...clips, music);
    return (await client.waiting(...clips, music)).tasks;
  });
  const tasks = await check("Six different-rate clips with extra frames are accepted independently", async () => {
    const rates = [24, 25, 30, 20, 15, 12];
    const tasks = await Promise.all(clips.map(async (node, i) => {
      const fps = rates[i];
      assert.equal(pending[i].shot_number, i + 1);
      return finish(client, pending[i], { seconds: lengths[i] + 1 / fps, fps, audio: false });
    }));
    const incomplete = await film(client, editor);
    assert.notEqual(incomplete.state, "final");
    assert.equal(incomplete.sound.music_ready, false);
    assert.ok(incomplete.problems.some(p => p.code === "music_missing" && p.severity === "blocking"));
    return tasks;
  });
  const sound = await client.claim(pending.at(-1));
  await invalid(ctx, sound, "silent");
  const manifest = await check("Music and six exact trims agree across the timeline, nodes and library", async () => {
    tasks.push(await accept(client, await client.prepare(sound, { seconds: 30 })));
    const { film: assembled } = await assembly(client, editor);
    assert.equal(assembled.state, "ready_to_export");
    const state = await snapshot(client);
    compare(before, state, { published: tasks, changed: [editor] });
    return timeline(state, assembled, expected);
  });
  const job = await check("Export completes with no skipped inputs", () => client.exportFilm(editor, manifest.manifest_revision));
  const final = async () => {
    const report = await film(client, editor);
    assert.equal(report.state, "final");
    assert.ok(!report.problems.some(problem => problem.severity === "blocking"));
    assert.equal(report.export.is_current, true);
    assert.equal(report.export.export_id, job.export_id);
    assert.equal(report.export.asset_id, job.output_asset_id);
    if (report.export.node_id) assert.equal(report.export.node_id, editor);
    for (const row of report.shots) {
      assert.equal(row.clip_origin, "codex");
      assert.equal(row.clip_method, "native_tool");
    }
    const state = await snapshot(client);
    timeline(state, report, expected);
    const asset = current(state, editor);
    assert.equal(asset.asset_id, report.export.asset_id);
    assert.equal(asset.version_id, report.export.version_id);
    const bytes = await client.content({ ...asset, sha256: asset.checksum });
    return { state, bytes, fps: report.export.frame_rate, seconds: report.export.seconds };
  };
  const exported = await check("Current export is the only additional asset version", async () => {
    const result = await final();
    compare(before, result.state, { published: tasks, exported: editor });
    return result;
  });
  await check("API restart preserves project, all versions, timeline and exported bytes", async () => {
    const { project_id, workflow_id } = await client.brief();
    await stack.restartApi();
    assert.equal((await client.open(project_id)).workflow_id, workflow_id);
    const reopened = await final();
    compare(exported.state, reopened.state);
    assert.equal(sha256(exported.bytes), sha256(reopened.bytes));
  });
  await check("Decode 30 s, count frames, sample six middles and both sides of cuts, verify sound",
    async () => {
      const result = await verifyFilm(exported.bytes, { seconds: lengths, fps: exported.fps ?? undefined, audio: true });
      if (exported.seconds != null) assert.ok(Math.abs(result.seconds - exported.seconds) <= 1 / result.fps);
      return result;
    });
}

export const cases = { A1, A2, A3, A4, A5, A6 };

export async function scenario(name, stack, project, check, page) {
  const client = new Client(stack.api);
  const { canvas, seed, before } = await check("Open project and record the original nodes, assets and versions", async () => {
    const canvas = await client.open(project);
    if (!project) assert.equal((await client.wf("/agent-settings")).generation_executor, "provider");
    const seed = name === "A1" && !project ? await client.upload(await picture({ shot: 4 })) : null;
    return { canvas, seed, before: await snapshot(client) };
  });
  const sent = project ? (await client.wf("/outside-calls")).sent_count : 0;
  await check("Choose Codex without keys and reopen without changing existing content", async () => {
    assert.equal((await client.executor("codex")).generation_executor, "codex");
    await client.open(canvas.project_id);
    assert.equal((await client.wf("/agent-settings")).generation_executor, "codex");
    compare(before, await snapshot(client));
    if (seed) await client.content({ ...seed, sha256: seed.checksum });
  });
  await check("Read the Codex brief for the same project and workflow", async () => {
    const brief = await client.brief();
    assert.equal(brief.project_id, canvas.project_id);
    assert.equal(brief.workflow_id, canvas.workflow_id);
    assert.equal(brief.generation_executor, "codex");
  });
  await check("Connect a scripted session with six reported abilities", () => client.connect(
    name === "A4" ? { video: { state: "unavailable", reason: noVideo } } : {},
  ));
  await cases[name]({ client, check, stack });
  if (page) await check("The canvas page shows the states and versions of the API", () => page(client));
  await check("No new provider sends and sent_under_codex_count is zero", async () => {
    const after = await client.wf("/outside-calls");
    assert.equal(after.sent_under_codex_count, 0);
    assert.equal(after.sent_count, sent);
    assert.ok(!after.calls.some(call => call.executor === "codex" && call.decision === "sent"));
  });
}
