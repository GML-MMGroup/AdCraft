import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { options } from "../acceptance/acceptance.mjs";
import { Client, sha256 } from "../acceptance/client.mjs";
import { cases } from "../acceptance/scenarios.mjs";
import { runCase } from "../acceptance/worker.mjs";
import { mockEnvironment } from "../mock-stack.mjs";

const run = promisify(execFile);
const project = { project_id: "p", workflow_id: "w" };
const lengths = [4, 4, 5, 6, 6, 5];

function validateRequests(requests) {
  const cwd = fileURLToPath(new URL("../../../apps/api/", import.meta.url));
  const python = join(cwd, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  execFileSync(python, ["-s", "-B", "-c", `
import json, sys
from app.schemas import agent_canvas_codex as wire
for name, body in json.load(sys.stdin):
    getattr(wire, name).model_validate(body)
`], {
    cwd, env: mockEnvironment(tmpdir()), windowsHide: true, input: JSON.stringify(requests), timeout: 15_000,
  });
}

// The stand-in exports the bytes actually received by the multipart endpoint.
async function render(t, inputs) {
  const cwd = await mkdtemp(join(tmpdir(), "cuts-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const args = [], filters = [];
  for (const [i, bytes] of inputs.entries()) {
    const file = String(i) + (i === 6 ? ".wav" : ".mp4");
    await writeFile(join(cwd, file), bytes);
    args.push("-i", file);
    if (i < 6) filters.push("[" + i + ":v]fps=24,trim=duration=" + lengths[i] + "[v" + i + "]");
  }
  filters.push("[v0][v1][v2][v3][v4][v5]concat=n=6:v=1:a=0[v]");
  await run("ffmpeg", ["-v", "error", ...args, "-filter_complex", filters.join(";"), "-map", "[v]", "-map", "6:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-c:a", "aac", "out.mp4"], {
    cwd, windowsHide: true, timeout: 15_000, env: mockEnvironment(cwd),
  });
  return readFile(join(cwd, "out.mp4"));
}

async function payload(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  if (!bytes.length) return;
  if (!req.headers["content-type"].startsWith("multipart/")) return JSON.parse(bytes);
  const form = await new Response(bytes, { headers: req.headers }).formData();
  const file = form.get("file");
  assert.ok(file.size && file.name);
  return { bytes: Buffer.from(await file.arrayBuffer()), submission: JSON.parse(form.get("submission")) };
}

// Only model the transitions exercised by the runner. The media suite independently
// tests every corrupt fixture. Here the rejection responses are scripted by count.
async function standIn(t, name, fault) {
  const plans = new Map(), versions = new Map(), files = new Map(), sessions = new Map();
  const nodes = [], assets = [], tasks = [], requests = [];
  let queued = [], generation_executor = "provider", report, restart = 0, stopped = false;
  const rejections = { A2: { image: 4 }, A3: { video: 6 }, A6: { audio: 1 } }[name] ?? {};
  const node = key => nodes.find(n => n.node_id === key);
  const latest = key => versions.get(key)?.[0];
  function store(key, bytes, kind, task = {}) {
    const history = versions.get(key) ?? [];
    for (const v of history) v.is_current = false;
    const asset_id = "asset-" + key, version_id = "v" + files.size;
    const media = { sha256: sha256(bytes), size_bytes: bytes.length };
    const asset = {
      asset_id, version_id, media_type: kind, status: "ready", checksum: media.sha256,
      provider: "codex", model_id: task.execution?.tool,
    };
    files.set(version_id, bytes);
    assets.push(asset);
    if (node(key)) Object.assign(node(key), { output_asset_id: asset_id, output_asset_version_id: version_id, status: "ready" });
    const content_url = "/api/v2/assets/" + asset_id + "/content?v=" + version_id;
    const row = { ...asset, version_no: history.length + 1, media, origin: "codex", content_url, is_current: true, ...task };
    versions.set(key, [row, ...history]);
    return row;
  }

  function open(key) {
    const row = plans.get(key);
    const inputs = row.inputs.map(source => {
      const asset = source.item_key ? latest(source.item_key) : latest("upload");
      return { ...asset, sha256: asset.checksum };
    });
    const previous_result = latest(key);
    const brief = {
      inputs, shot: row.shot, previous_result,
      output: { media_type: node(key).node_type, duration_seconds: row.seconds, needs_audio: row.needs_audio ?? false },
      scope: {
        allowed_version_ids: inputs.map(i => i.version_id), outside_providers_allowed: false,
        extra_payment_allowed: false, replaces_current_result: !!previous_result,
      },
    };
    tasks.push({
      node_id: key, task_id: "t" + tasks.length, attempt_no: 1 + tasks.filter(t => t.node_id === key).length,
      revision: 1, status: "waiting", claim: null,
      brief, input_version: sha256(JSON.stringify(brief)), kind: node(key).node_type, shot_number: row.shot?.number,
    });
  }

  function assemble() {
    const editor = nodes.find(n => n.node_type === "editing");
    const clips = nodes.filter(n => n.node_type === "video");
    const music = nodes.find(n => n.node_type === "audio");
    const missing_shot_numbers = clips.filter(n => !latest(n.node_id)).map(n => plans.get(n.node_id).shot.number);
    const sound = { music_ready: !!music?.output_asset_id, music_node_id: music?.node_id, music_on_timeline: true, silent: false };
    const problems = music && !sound.music_ready ? [{ code: "music_missing", severity: "blocking" }] : [];
    if (missing_shot_numbers.length || problems.length) return { state: "incomplete", missing_shot_numbers, problems, sound };
    let start = 0;
    const entries = [], views = [];
    const shots = clips.map(({ node_id, output_asset_id }, i) => {
      const { number, seconds } = plans.get(node_id).shot;
      const timeline_start_seconds = start;
      start += seconds;
      entries.push({ asset_id: output_asset_id, enabled: true, timeline_start_seconds, trim_start_seconds: 0, trim_end_seconds: seconds });
      views.push({ reference_id: output_asset_id, availability: "available", asset_id: output_asset_id,
        preview_url: "/api/v2/assets/" + output_asset_id + "/poster?v=" + latest(node_id).version_id });
      return {
        number, timeline_start_seconds, timeline_seconds: seconds, planned_seconds: seconds, clip_state: "ready",
        clip_node_id: node_id, clip_version_id: fault === "timeline" ? "wrong" : latest(node_id).version_id,
        clip_origin: "codex", clip_method: "native_tool", keyframe_version_id: latest(clips[i].node_id).inputs[0]?.version_id,
      };
    });
    editor.structured_content = {
      manifest: {
        manifest_revision: 1, video_entries: entries, timeline_duration_seconds: start,
        bgm: music && { enabled: true, asset_id: music.output_asset_id, volume: 0.2 },
      },
      preview: { clips: views, bgm_asset_id: music?.output_asset_id, bgm_availability: "available" },
    };
    return {
      state: "ready_to_export", editing_node_id: editor.node_id, shots, missing_shot_numbers, problems, sound,
      target_seconds: start, planned_seconds: start, timeline_seconds: start,
    };
  }

  async function respond(req, res) {
    const body = await payload(req);
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/^\/api\/v2(\/workflows\/w)?/, "");
    const schema = {
      sessions: "CodexSessionReportV1", plan: "CodexPlanRequestV1", claim: "CodexTaskClaimRequestV1",
      progress: "CodexTaskProgressRequestV1", submit: "CodexTaskSubmissionV1", executor: "NodeExecutorRequestV1",
      assemble: "FilmAssembleRequestV1",
    }[path.split("/").at(-1)];
    if (schema) requests.push([schema, body.submission ?? body]);
    function reject(code, details, status = 409) {
      res.statusCode = status;
      return { detail: { code, details, message: "Refused " + code } };
    }
    if (path.startsWith("/projects")) return project;
    if (!path) {
      res.setHeader("ETag", '"w1"');
      const current = assets.filter(a => nodes.some(n => n.output_asset_version_id === a.version_id));
      return { ...project, nodes, bindings: [], assets: current };
    }
    if (path === "/agent-settings") {
      if (body) {
        assert.equal(req.headers["if-match"], '"1"');
        if (body.generation_executor === "provider") return reject("provider_billing_confirmation_required");
        generation_executor = body.generation_executor;
      }
      return { generation_executor, revision: 1 };
    }
    if (path.endsWith("/executor")) return reject("provider_billing_confirmation_required");
    if (path === "/outside-calls") return { sent_under_codex_count: fault === "provider" ? 1 : 0, sent_count: 0, calls: [] };
    if (path === "/runtime") return { active_execution_id: null };
    if (path === "/codex/brief") return { ...project, nodes, generation_executor, materials: assets };
    if (path === "/codex") return { generation_executor, nodes: nodes.map(n => ({ ...n, executor: generation_executor })) };
    if (path === "/assets") return { ...project, assets };
    if (path === "/assets/upload") return { asset: store("upload", body.bytes, "image") };
    if (path.endsWith("/content")) return fault === "corrupt" ? Buffer.from("damaged") : files.get(url.searchParams.get("v"));
    if (path === "/codex/sessions") {
      assert.equal(body.workflow_id, project.workflow_id);
      assert.match(body.session_id, /^cxs_[\w-]{8,80}$/);
      assert.equal(Object.keys(body.abilities).length, 6);
      sessions.set(body.session_id, body);
      return { ...body, connected: true };
    }
    if (req.method === "DELETE") {
      const session = path.split("/").at(-1);
      assert.ok(sessions.delete(session));
      for (const task of tasks) {
        if (task.status === "claimed" && task.claim.session_id === session) Object.assign(task, { status: "waiting", claim: null });
      }
      res.statusCode = 204;
      return;
    }
    if (path === "/codex/plan") {
      if (plans.size) return { replayed: true };
      for (const row of body.items) {
        const key = row.item_key;
        const kind = { clip: "video", film: "editing", music: "audio", script: "script" }[row.purpose] ?? "image";
        nodes.push({ node_id: key, node_type: kind, status: "draft", executor: "codex", has_result: false,
          structured_content: { text: row.text } });
        plans.set(key, row);
        versions.set(key, []);
      }
      return { replayed: false, items: nodes.map(n => ({ ...n, item_key: n.node_id, action: "created" })) };
    }
    if (path === "/runs") {
      assert.equal(body.require_executor, "codex");
      assert.equal(req.headers["if-match"], '"w1"');
      assert.ok(req.headers["idempotency-key"]);
      for (const key of body.node_ids) {
        const deps = plans.get(key).inputs.map(i => i.item_key).filter(k => k && !latest(k));
        if (deps.length) queued.push({ node_id: key, waiting_for_node_ids: deps });
        else open(key);
      }
      return { accepted_node_ids: body.node_ids, joined_node_ids: [], waiting_node_ids: [], skipped: [] };
    }
    if (path === "/codex/tasks") return { tasks: tasks.filter(t => ["waiting", "claimed"].includes(t.status)), queued };
    if (path === "/film") return report ?? assemble();
    if (path === "/film/assemble") {
      const film = assemble();
      if (film.missing_shot_numbers.length) return reject("film_shots_missing", film);
      report = film;
      return { film };
    }
    const [, section, key, sub, action] = path.split("/");
    if (section === "nodes") {
      if (sub === "versions") return { ...project, node_id: key, versions: versions.get(key) };
      if (!sub) return node(key);
      assert.equal(sub, "export");
      assert.equal(body.expected_manifest_revision, 1);
      const inputs = plans.get(key).inputs.map(row => files.get(latest(row.item_key).version_id));
      const output = store(key, await render(t, inputs), "video");
      const last = { export_id: "job", output_asset_id: output.asset_id, skipped_inputs: [], status: "completed" };
      node(key).structured_content.last_successful_export = last;
      report.state = "final";
      report.export = { ...output, node_id: key, export_id: "job", is_current: true, frame_rate: 24, seconds: 30 };
      return last;
    }

    const task = tasks.find(t => t.task_id === sub);
    if (!action) return task;
    if (action === "claim") {
      const ability = sessions.get(body.session_id).abilities[task.kind];
      if (ability.state === "unavailable") {
        const code = "codex_ability_missing";
        Object.assign(task, { status: "blocked", result: null, error: { code, message: ability.reason } });
        return reject(code, { task_id: sub, reason: ability.reason, ability: task.kind });
      }
      const replayed = !!task.claim;
      task.claim = body;
      task.status = "claimed";
      return { replayed, task, claim_id: body.session_id + sub };
    }
    if (action === "progress") {
      task.error = null;
      return task;
    }
    if (action === "cancel") {
      task.status = "cancelled";
      return task;
    }
    assert.equal(action, "submit");
    const { submission, bytes } = body;
    assert.equal(submission.file_sha256, sha256(bytes));
    if (submission.claim_id !== task.claim.session_id + sub) return reject("codex_claim_lost");
    if (task.status === "cancelled") return reject("codex_task_closed");
    if (submission.input_version !== task.input_version) return reject("codex_input_version_mismatch");
    const replayed = !!task.result;
    if (replayed && task.result.media.sha256 !== submission.file_sha256) return reject("codex_task_already_finished");
    if (rejections[task.kind] > 0) {
      rejections[task.kind]--;
      task.error = { code: "codex_result_invalid" };
      return reject(task.error.code, { problems: [{ code: "invalid", expected: "media", actual: "damaged" }] }, 422);
    }
    const released_node_ids = queued.map(q => q.node_id);
    if (replayed && fault === "collateral") node(nodes[0].node_id).status = "draft";
    if (replayed && fault === "duplicate") {
      // The replay looks right on the wire but has a second, unreported write.
      task.result = structuredClone(task.result);
      store(task.node_id, bytes, task.kind, { execution: submission.execution, task_id: sub });
    }
    if (!replayed) {
      task.status = "succeeded";
      task.result = store(task.node_id, bytes, task.kind, {
        execution: submission.execution, task_id: sub, inputs: task.brief.inputs,
      });
      for (const key of released_node_ids) open(key);
      queued = [];
    }
    return { task, replayed, released_node_ids };
  }

  let error;
  const server = createServer(async (req, res) => {
    try {
      const result = await respond(req, res);
      res.end(Buffer.isBuffer(result) ? result : JSON.stringify(result));
    } catch (e) {
      error = e;
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const rows = [];
  const passed = await runCase({ name }, row => rows.push(row), async () => ({
    api: "http://127.0.0.1:" + server.address().port,
    restartApi: async () => { restart++; },
    stop: async () => { stopped = true; return fault === "network" ? [{}] : []; },
  }));
  if (error) throw error;
  assert.ok(stopped);
  assert.equal(passed, !fault, JSON.stringify(rows.filter(row => !row.ok)));
  if (passed) validateRequests(requests);
  if (passed && name === "A6") {
    assert.equal(restart, 1);
    assert.equal(rows.find(r => r.measurement)?.measurement.frames, 720);
  }
  return rows;
}

for (const name of Object.keys(cases)) {
  test(name + " runs through scripted loopback HTTP", t => standIn(t, name));
}

for (const [name, fault, pattern] of [
  ["A1", "network", /forbidden connections/], ["A1", "provider", /sent_under_codex_count/],
  ["A2", "corrupt", /SHA-256/], ["A3", "timeline", /Wrong timeline version/],
  ["A5", "duplicate", /Earlier versions changed/], ["A5", "collateral", /Unrelated node changed/],
]) {
  test(name + " detects " + fault, async t => {
    const rows = await standIn(t, name, fault);
    const failed = rows.filter(row => !row.ok);
    assert.equal(failed.length, 1);
    assert.match(failed[0].label + " " + failed[0].error, pattern);
  });
}

test("client refuses an unpinned or cross-origin input before transport", async () => {
  const client = new Client("http://127.0.0.1:17321");
  const asset = { asset_id: "a", version_id: "v" };
  await assert.rejects(client.content({ ...asset, content_url: "/api/v2/assets/a/content?v=other" }), /Wrong input/);
  await assert.rejects(client.content({ ...asset, content_url: "//example.invalid/api/v2/assets/a/content?v=v" }), /Off-origin/);
});

test("CLI filters cases, exits nonzero on startup failure and writes a JSON result", async t => {
  assert.deepEqual(options(["--only", "A5", "--data", ".", "--project", "p"]).names, ["A5"]);
  assert.throws(() => options(["--only", "A7"]));
  const cwd = await mkdtemp(join(tmpdir(), "ac-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 4 }));
  const script = fileURLToPath(new URL("../acceptance/acceptance.mjs", import.meta.url));
  const error = await run(process.execPath, [script, "--only", "A5", "--root", cwd], {
    cwd, env: mockEnvironment(cwd), windowsHide: true, timeout: 15_000,
  }).catch(e => e);
  assert.equal(error.code, 1);
  assert.match(error.stdout, /A5 FAIL/);
  const file = /^Results (.+)$/m.exec(error.stdout)[1];
  const result = JSON.parse(await readFile(file, "utf8"));
  assert.equal(result.ok, false);
  assert.match(result.scope, /scripted FFmpeg/);
  assert.deepEqual(result.names, ["A5"]);
});
