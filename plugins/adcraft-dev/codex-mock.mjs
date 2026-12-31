// A node:http fixture for testing the MCP process even when the local API predates these routes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Canvas, isOpen, media, mime, now, sha } from "./codex-canvas.mjs";
import { validateWire } from "./codex-schema.mjs";
import { cli, connectMcp } from "./harness.mjs";

export { media };

function reply(res, payload, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json", ETag: '"r12"' });
  res.end(JSON.stringify(payload));
}

const send = (res, type, payload) => reply(res, validateWire(type, JSON.parse(JSON.stringify(payload))));
const reject = (res, code, details = {}, status = 409, message = code) =>
  reply(res, { detail: { code, details, message } }, status);

function release(mock, task) {
  mock.claims.delete(task.task_id);
  Object.assign(task, { claim: null, stage: null, status: "waiting" });
}

function sessions(mock, res, method, id, body) {
  if (method === "GET") return send(res, "CodexSessionList", { sessions: [...mock.sessions.values()].reverse() });
  if (!id) {
    validateWire("CodexSessionReport", body);
    assert.equal(Object.keys(body.abilities).length, 6);
    const session = { ...body, connected: true, created_at: now(), last_seen_at: now() };
    mock.sessions.set(body.session_id, session);
    return send(res, "CodexSession", session);
  }
  const session = mock.sessions.get(id);
  if (!session?.connected) return reject(res, "codex_session_not_found", {}, 404);
  if (method === "DELETE") {
    Object.assign(session, { connected: false, ended_at: now() });
    for (const task of mock.tasks) if (task.claim?.session_id === id && isOpen(task)) release(mock, task);
    return res.writeHead(204).end();
  }
  session.last_seen_at = now();
  send(res, "CodexSession", session);
}

function claim(mock, res, task, body) {
  const { session_id, agent, take_over, own_file } = validateWire("CodexTaskClaimRequest", body);
  const session = mock.sessions.get(session_id);
  if (!session?.connected) return reject(res, "codex_session_not_found", {}, 404);
  const { task_id, kind, brief } = task;
  if (!isOpen(task)) return reject(res, "codex_task_closed", { status: task.status });
  const replayed = task.claim?.session_id === session_id;
  if (!replayed && task.claim && !task.claim.expired && !take_over && mock.sessions.get(task.claim.session_id)?.connected) {
    return reject(res, "codex_task_claimed", { claimed_by: task.claim.session_id, expires_at: task.claim.expires_at });
  }
  const required = own_file ? [] : [kind];
  if (own_file || kind !== "text") required.push("file_return");
  if (!own_file && brief.inputs.some(input => input.media_type !== "text")) required.push("reference_input");
  for (const ability of required) {
    const { state, reason } = session.abilities[ability];
    if (state === "unknown") return reject(res, "codex_ability_unchecked", { task_id, ability });
    if (state === "unavailable") {
      const details = { task_id, ability, reason };
      mock.end(task, "blocked", { code: "codex_ability_missing", message: reason, details });
      return reject(res, task.error.code, details, 409, reason);
    }
  }
  if (!replayed) {
    task.claim = { session_id, agent, own_file: Boolean(own_file), claimed_at: now(), expires_at: new Date(Date.now() + 1800000).toISOString(),
      expired: false, count: (task.claim?.count ?? 0) + 1 };
    mock.claims.set(task_id, "cxc_" + randomUUID());
    task.status = "claimed";
    task.stage = "preparing";
  }
  send(res, "CodexTaskClaimResult", { claim_id: mock.claims.get(task_id), replayed, task });
}

async function submit(mock, task, req, res) {
  const form = await new Response(req, { headers: req.headers }).formData();
  const body = validateWire("CodexTaskSubmission", JSON.parse(form.get("submission")));
  const file = form.get("file");
  const bytes = file && Buffer.from(await file.arrayBuffer());
  mock.submissions.push(body);
  if (mock.claims.get(task.task_id) !== body.claim_id) return reject(res, "codex_claim_lost");
  const receipt = mock.receipts.get(task.task_id);
  if (receipt) {
    if (bytes && sha(bytes) !== receipt.task.result.media.sha256) return reject(res, "codex_task_already_finished");
    return send(res, "CodexSubmissionReceipt", { ...receipt, replayed: true });
  }
  if (!isOpen(task)) return reject(res, "codex_task_closed", { status: task.status });
  if (body.input_version !== task.input_version) return reject(res, "codex_input_version_mismatch");
  if (bytes) assert.equal(sha(bytes), body.file_sha256);
  else assert.ok(body.text?.trim());
  const contains = body.contains_version_ids ?? [];
  const known = new Set([...mock.versions.values()].flat().filter(v => v.kind === "audio").map(v => v.version_id));
  const unknown = contains.filter(version_id => !known.has(version_id));
  if (unknown.length) {
    const problems = unknown.map(version_id => ({ code: "contained_version_unknown", expected: "a ready sound version in this project", actual: version_id }));
    task.error = { code: "codex_result_invalid", message: "Check the sound versions in this mix.", details: { problems }, retryable: true };
    return reject(res, task.error.code, task.error.details, 422, task.error.message);
  }
  if (mock.refuse) {
    const problems = [
      { code: "aspect_ratio_mismatch", expected: "16:9", actual: "1254x1254" },
      { code: "media_type_mismatch", expected: ["image/png"], actual: "image/bmp" },
    ];
    task.error = { code: "codex_result_invalid", message: "Check the returned file.", details: { problems }, retryable: true };
    return reject(res, task.error.code, task.error.details, 422, task.error.message);
  }
  const accepted = mock.publish(task, body, bytes);
  if (mock.dropReceipt) return res.destroy();
  send(res, "CodexSubmissionReceipt", accepted);
}

function taskAction(mock, req, res, id, action, body) {
  const task = mock.tasks.find(t => t.task_id === id);
  if (!task) return reject(res, "codex_task_not_found", {}, 404);
  if (action === "claim") return claim(mock, res, task, body);
  if (action === "submit") return submit(mock, task, req, res);
  if (action && action !== "cancel") {
    const type = { progress: "Progress", release: "Release", fail: "Fail" }[action];
    validateWire("CodexTask" + type + "Request", body);
    if (task.claim && mock.claims.get(id) !== body.claim_id) return reject(res, "codex_claim_lost");
  }
  if (action === "release") release(mock, task);
  if (action === "progress") Object.assign(task, { stage: body.stage, stage_note: body.note, error: null });
  if (action === "fail") {
    mock.end(task, body.outcome, { code: "codex_" + body.problem, message: body.message, retryable: body.retryable });
  }
  if (action === "cancel") mock.end(task, "cancelled");
  send(res, "CodexTask", task);
}

function nodeAction(mock, res, method, path, body) {
  const [, , id, action, version, restore] = path.split("/");
  const { workflow_id } = mock.brief;
  const node = mock.node(id);
  if (action === "executor") {
    const { executor: choice, confirm_provider_billing } = validateWire("NodeExecutorRequest", body);
    if (choice === "provider" && !confirm_provider_billing) return reject(res, "provider_billing_confirmation_required");
    if (choice === "inherit") mock.choices.delete(id);
    else mock.choices.set(id, choice);
    node.executor = mock.choices.get(id) ?? mock.executor;
    return send(res, "NodeExecutor", { workflow_id, node_id: id, choice, executor: node.executor });
  }
  if (action === "versions") {
    const list = () => ({ workflow_id, node_id: id, versions: mock.versions.get(id) ?? [] });
    if (!restore) return send(res, "NodeVersionList", list());
    validateWire("NodeVersionRestoreRequest", body);
    if (node.version_id !== body.expected_current_version_id) return reject(res, "node_version_changed");
    const previous = list().versions.find(item => item.version_id === version);
    if (!previous) return reject(res, "node_version_not_found", {}, 404);
    const changed = node.version_id !== version;
    if (changed) mock.store(id, { ...previous, restored_from_version_id: version }, mock.bytes.get(version));
    return send(res, "NodeVersionRestoreResult", { changed, versions: list() });
  }
  if (action === "export") return reply(res, mock.export());
  if (!id && method === "POST") {
    const { title, node_type, creative_role, generation_prompt } = body;
    const node_id = "node_draw_" + mock.brief.nodes.length;
    mock.brief.nodes.push({ title, node_id, node_type, creative_role, has_result: false, excerpt: generation_prompt,
      input_node_ids: [], status: "draft", executor: mock.executor });
    return reply(res, { node: mock.workflow.nodes.at(-1), workflow: mock.workflow });
  }
  if (method === "PATCH") node.excerpt = body.generation_prompt;
  const current = mock.workflow.nodes.find(n => n.node_id === id);
  reply(res, method === "GET" ? current : { node: current, workflow: mock.workflow });
}

async function route(mock, req, res) {
  const { method } = req;
  const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
  const { project_id, workflow_id, project_name: name } = mock.brief;
  const base = "/api/v2/workflows/" + workflow_id;
  const path = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\/api\/v[12]/, "");
  let body;
  if (req.headers["content-type"]?.includes("application/json")) {
    const parts = [];
    for await (const part of req) parts.push(part);
    if (parts.length) body = JSON.parse(Buffer.concat(parts));
  }
  mock.requests.push({ method, path, body });
  const project = { project_id, workflow_id, name, mode: "creation", status: "active" };
  if (path === "/") return res.end("<title>AdCraft</title>");
  if (path === "/health") return reply(res, { status: "ok", service: "AdCraft", mode: mock.mode });
  if (path === "/projects") return reply(res, { items: [project] });
  if (path === "/projects/" + project_id) return reply(res, project);
  if (path === "/model-defaults") return reply(res, { defaults: { image: "fake:image" } });
  if (path === "/models") return reply(res, { items: [{ model_ref: "fake:image", provider_id: "fake", capability: "image" }] });
  if (path === "/provider-models/capabilities") {
    return reply(res, { items: [{ provider: "fake", model_id: "fake:image", available: true, output_type: "image" }] });
  }
  if (path.startsWith("/assets/")) {
    const bytes = mock.bytes.get(searchParams.get("v") ?? path.split("/")[2]);
    if (!bytes) return reject(res, "asset_missing", {}, 404);
    const content = path.endsWith("/content");
    const video = bytes === mock.exportBytes || bytes.subarray(4, 8).toString() === "ftyp";
    const kind = content && video ? "video" : content && bytes.equals(media.audio) ? "audio" : "image";
    res.setHeader("Content-Type", mime[kind]);
    return res.end(content ? (mock.corruptInput ? Buffer.alloc(bytes.length) : bytes) : media.image);
  }
  if (path === "/agent-settings") {
    if (method === "PATCH") {
      assert.ok(req.headers["if-match"]);
      if (body.generation_executor === "provider" && !body.confirm_provider_billing) {
        return reject(res, "provider_billing_confirmation_required");
      }
      mock.executor = body.generation_executor;
    }
    return reply(res, { workflow_id, revision: 12, media_execution_mode: "manual",
      ...(!mock.legacy && { generation_executor: mock.executor, provider_node_ids: mock.state.provider_node_ids }) });
  }
  if (path === "") return reply(res, mock.workflow);
  if (path === "/chat/timeline") return reply(res, { items: [], next_cursor: 0 });
  if (path === "/runtime") return reply(res, { node_runtime: {}, active_execution_id: mock.execution ? "exec_1" : null });
  if (mock.legacy && !/^\/nodes\/[^/]+(?:\/export)?$/.test(path)) return reply(res, { detail: "Not Found" }, 404);
  if (path === "/codex") return send(res, "CodexProjectState", mock.state);
  if (path.startsWith("/codex/sessions")) return sessions(mock, res, method, path.split("/")[3], body);
  if (path === "/codex/brief") return send(res, "CodexProjectBrief", mock.brief);
  if (path === "/codex/plan") {
    const plan = validateWire("CodexPlanRequest", body);
    const saved = mock.planned.get(plan.request_key);
    if (saved && saved.body !== JSON.stringify(body)) return reject(res, "idempotency_conflict");
    const result = saved?.result ?? mock.plan(plan);
    mock.planned.set(plan.request_key, { body: JSON.stringify(body), result });
    return send(res, "CodexPlanResult", { ...result, replayed: Boolean(saved) });
  }
  if (path === "/runs") {
    const key = req.headers["idempotency-key"];
    assert.ok(key);
    await mock.beforeRun?.();
    const admission = mock.admissions.get(key);
    if (admission) {
      if (JSON.stringify(body) !== JSON.stringify(admission.body)) return reject(res, "idempotency_conflict");
      return reply(res, admission.result);
    }
    if ("confirm_provider_billing" in body) assert.equal(typeof body.confirm_provider_billing, "boolean");
    const required = body.require_executor;
    const candidates = mock.brief.nodes.filter(n => body.scope === "all_drafts"
      ? n.status === "draft" && n.node_type !== "editing" : body.node_ids.includes(n.node_id));
    const changed = candidates.filter(n => required && n.executor !== required);
    if (changed.length) return reject(res, "node_executor_changed", {
      node_ids: changed.map(n => n.node_id), required, executor: changed[0].executor,
    });
    const billed = candidates.filter(n => n.executor === "provider");
    if (mock.executor === "codex" && billed.length && body.confirm_provider_billing !== true) {
      return reject(res, "provider_billing_confirmation_required", { node_ids: billed.map(n => n.node_id) });
    }
    const result = mock.run(body);
    mock.admissions.set(key, { body, result });
    return reply(res, result);
  }
  if (path === "/codex/tasks") {
    const all = searchParams.get("status") === "all";
    const node_id = searchParams.get("node_id");
    const tasks = mock.tasks.filter(t => (all || isOpen(t)) && (!node_id || node_id === t.node_id))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.task_id.localeCompare(b.task_id))
      .slice(0, Number(searchParams.get("limit") ?? 100))
      .map(t => isOpen(t) ? t : { ...t, brief: null });
    return send(res, "CodexTaskList", { workflow_id, tasks, queued: mock.queued.filter(q => !node_id || node_id === q.node_id) });
  }
  if (path.startsWith("/codex/tasks/")) {
    const [, , , id, action] = path.split("/");
    return taskAction(mock, req, res, id, action, body);
  }
  if (path.startsWith("/nodes")) return nodeAction(mock, res, method, path, body);
  if (path === "/film") return send(res, "FilmCheck", mock.film);
  if (path === "/film/assemble") {
    const { allow_incomplete } = validateWire("FilmAssembleRequest", body);
    const { missing_shot_numbers } = mock.film;
    if (missing_shot_numbers.length && !allow_incomplete) return reject(res, "film_shots_missing", { missing_shot_numbers });
    return send(res, "FilmAssembleResult", mock.assemble());
  }
  if (path === "/outside-calls") {
    return send(res, "OutsideCallList", { workflow_id, sent_count: 0, refused_count: 0, sent_under_codex_count: 0, calls: [] });
  }
  if (path === "/workflows/none/codex") return reject(res, "workflow_not_found", {}, 404);
  reject(res, "unexpected_path", { path }, 404);
}

export async function codexMock(t, options) {
  const mock = new Canvas(options);
  mock.admissions = new Map();
  mock.planned = new Map();
  const clients = new Set();
  const cwd = await mkdtemp(join(tmpdir(), "adcraft 任务 "));
  let failure;
  const server = createServer((req, res) => {
    route(mock, req, res).catch(error => {
      failure ??= error;
      reject(res, "invalid_fixture", {}, 500);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = {
    HOME: cwd, USERPROFILE: cwd, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
    ADCRAFT_URL: "http://127.0.0.1:" + server.address().port, ADCRAFT_REPO: cwd,
    ADCRAFT_CONFIG_DIR: join(cwd, "状态"), ADCRAFT_OUTPUT_DIR: join(cwd, "影片"), ADCRAFT_NO_BROWSER: "1",
  };
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  mock.cli = cli({ cwd, env, windowsHide: true });
  mock.stateDir = env.ADCRAFT_CONFIG_DIR;
  mock.origin = env.ADCRAFT_URL;
  mock.connect = async () => {
    const options = { cwd, env, windowsHide: true };
    clients.add(options);
    const call = await connectMcp(options);
    call.close = async () => {
      clients.delete(options);
      await options.close();
    };
    return call;
  };
  t.after(async () => {
    try {
      await Promise.all([...clients].map(options => options.close?.()));
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
    }
    if (failure) throw failure;
  });
  return mock;
}
