import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { clip, music, picture } from "./media.mjs";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const tool = "Scripted acceptance fixture (FFmpeg)";
export const noVideo = "No video generation tool in this session.";
const abilities = ["text", "reference_input", "image", "video", "audio", "file_return"];
const types = { image: ["image/png", "png"], video: ["video/mp4", "mp4"], audio: ["audio/wav", "wav"] };
const id = encodeURIComponent;

function multipart(field, value, bytes, kind) {
  const form = new FormData();
  form.set(field, JSON.stringify(value));
  if (bytes) {
    const [type, extension] = types[kind];
    form.set("file", new Blob([bytes], { type }), "fixture." + extension);
  }
  return form;
}

export async function until(label, read, timeout = 10_000) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + label);
}

export async function refused(promise, code, status = 409) {
  try {
    await promise;
  } catch (error) {
    if (error.status !== status || error.detail?.code !== code) throw error;
    assert.ok(error.detail.message?.trim(), "Missing explanation for " + code);
    return error.detail.details;
  }
  assert.fail("Expected HTTP " + status + " " + code);
}

export class Client {
  constructor(api) {
    const url = new URL(api);
    assert.equal(api, url.origin);
    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.ok(url.port && !["8000", "8765", "5189"].includes(url.port));
    this.api = api;
  }

  async request(path, method = "GET", body, headers = {}) {
    const form = body instanceof FormData;
    const response = await fetch(this.api + "/api/v2" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: {
        ...(method === "POST" && { "Idempotency-Key": randomUUID() }),
        ...(body && !form && { "Content-Type": "application/json" }),
        ...headers,
      },
      body: form ? body : JSON.stringify(body),
    });
    if (!response.ok) {
      const { detail } = await response.json().catch(() => ({}));
      const message = [method, path, response.status, detail?.code, detail?.message].filter(Boolean).join(" ");
      throw Object.assign(new Error(message), { status: response.status, detail });
    }
    return response;
  }

  async json(...args) {
    const response = await this.request(...args);
    return response.status === 204 ? null : response.json();
  }

  wf(suffix = "", ...args) {
    return this.json(this.path + suffix, ...args);
  }

  async open(projectId) {
    if (!projectId) {
      const created = await this.json("/projects", "POST", { name: "Codex acceptance " + randomUUID(), mode: "creation" });
      projectId = created.project_id;
    }
    assert.ok(projectId && ![".", ".."].includes(projectId));
    const project = await this.json("/projects/" + id(projectId));
    assert.equal(project.project_id, projectId);
    assert.ok(project.workflow_id);
    this.path = "/workflows/" + id(project.workflow_id);
    const canvas = await this.wf();
    assert.equal(canvas.workflow_id, project.workflow_id);
    assert.equal(canvas.project_id, projectId);
    return canvas;
  }

  async executor(generation_executor) {
    const settings = await this.wf("/agent-settings");
    return this.wf("/agent-settings", "PATCH", { generation_executor }, { "If-Match": '"' + settings.revision + '"' });
  }

  async connect(overrides = {}) {
    const session_id = "cxs_" + randomUUID();
    const report = {
      session_id, workflow_id: decodeURIComponent(this.path.split("/").at(-1)), label: "Scripted acceptance supervisor",
      abilities: Object.fromEntries(abilities.map(name => [name, overrides[name] ?? {
        state: "available", tool: types[name] ? tool : "acceptance harness",
        runs_in: name === "file_return" ? "main" : "both",
      }])),
    };
    const session = await this.json("/codex/sessions", "POST", report);
    assert.equal(session.connected, true);
    assert.equal(session.session_id, session_id);
    for (const name of abilities) assert.equal(session.abilities[name].state, report.abilities[name].state);
    this.session = session_id;
    return session;
  }

  async disconnect() {
    const response = await this.request("/codex/sessions/" + this.session, "DELETE");
    assert.equal(response.status, 204);
    this.session = null;
  }

  brief() {
    return this.wf("/codex/brief");
  }

  async upload(bytes) {
    const metadata = { title: "Three product photos", media_type: "image", metadata: {} };
    const { asset } = await this.wf("/assets/upload", "POST", multipart("metadata", metadata, bytes, "image"));
    assert.equal(asset.checksum, sha256(bytes));
    assert.equal(asset.status, "ready");
    return asset;
  }

  plan(request) {
    return this.wf("/codex/plan", "POST", request);
  }

  async run(...node_ids) {
    const canvas = await this.request(this.path);
    await canvas.arrayBuffer();
    const match = canvas.headers.get("etag");
    assert.ok(match, "Missing workflow ETag");
    const run = await this.wf("/runs", "POST", {
      scope: "selected_nodes", node_ids, source_action: "canvas_run", retry_failed: false, require_executor: "codex",
    }, { "If-Match": match });
    assert.deepEqual(run.skipped, []);
    assert.deepEqual(new Set([...run.accepted_node_ids, ...run.joined_node_ids, ...run.waiting_node_ids]), new Set(node_ids));
    return run;
  }

  tasks() {
    return this.wf("/codex/tasks?status=open");
  }

  waiting(...nodes) {
    return until("open tasks for " + nodes.join(", "), async () => {
      const { tasks, queued } = await this.tasks();
      const found = nodes.map(node => tasks.find(task => task.node_id === node));
      if (!found.every(Boolean)) return;
      for (const task of found) {
        assert.equal(task.status, "waiting", "Run must leave tasks unclaimed");
        assert.ok(task.brief);
      }
      return { tasks: found, queued };
    });
  }

  task(task, suffix = "", body) {
    const path = "/codex/tasks/" + id(task.task_id);
    return suffix ? this.wf(path + "/" + suffix, "POST", body) : this.wf(path);
  }

  async claim(task, take_over = false) {
    const role = task.kind === "text" ? "storyboard" : task.kind;
    const agent = { role, label: "Scripted " + role + " subagent" };
    const claim = await this.task(task, "claim", { session_id: this.session, agent, take_over });
    assert.ok(claim.claim_id);
    assert.equal(claim.task.status, "claimed");
    assert.equal(claim.task.node_id, task.node_id);
    assert.equal(claim.task.claim.session_id, this.session);
    assert.equal(claim.task.claim.agent.role, role);
    assert.match(claim.task.input_version, /^[a-f0-9]{64}$/);
    return claim;
  }

  async content({ asset_id, version_id, content_url, sha256: digest }) {
    assert.ok(asset_id && version_id, "Unpinned media input");
    const path = "/assets/" + id(asset_id) + "/content";
    if (content_url != null) {
      const url = new URL(content_url, this.api);
      assert.equal(url.origin, this.api, "Off-origin input");
      assert.equal(url.pathname, "/api/v2" + path);
      assert.deepEqual(url.searchParams.getAll("v"), [version_id], "Wrong input version URL");
    }
    const response = await this.request(path + "?v=" + id(version_id));
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(bytes), digest, "Wrong content SHA-256 for version " + version_id);
    return bytes;
  }

  async prepare({ task, claim_id }, options = {}) {
    const { scope, inputs, output, shot } = task.brief;
    assert.equal(scope.outside_providers_allowed, false);
    assert.equal(scope.extra_payment_allowed, false);
    assert.equal(output.media_type, task.kind);
    for (const input of inputs) {
      if (input.media_type === "text") {
        assert.ok(input.text?.trim());
        continue;
      }
      assert.ok(scope.allowed_version_ids.includes(input.version_id), "Input outside assignment");
      assert.ok(input.content_url && input.sha256, "Missing URL or SHA-256");
      await this.content(input);
    }
    await this.task(task, "progress", { claim_id, stage: "generating" });
    const submission = {
      claim_id, input_version: task.input_version,
      execution: { agent: task.claim.agent, method: "native_tool", tool },
      review_note: "Scripted fixture. Checked assignment and input hashes.",
    };
    let bytes;
    if (task.kind === "text") {
      submission.text = options.text;
      submission.structured_content = options.structured_content;
      submission.execution = { agent: task.claim.agent, method: "model_text", model: "scripted fixture" };
    } else {
      bytes = await ({ image: picture, video: clip, audio: music })[task.kind]({
        shot: task.shot_number ?? 1, seconds: shot?.seconds ?? output.duration_seconds,
        audio: output.needs_audio, ...options,
      });
      submission.file_sha256 = sha256(bytes);
    }
    return { task, submission, bytes };
  }

  submit({ task, submission, bytes }) {
    return this.task(task, "submit", multipart("submission", submission, bytes, task.kind));
  }

  async exportFilm(node, revision) {
    const path = "/nodes/" + id(node);
    const job = await this.wf(path + "/export", "POST", {
      expected_manifest_revision: revision, availability_policy: "use_ready_inputs",
    });
    assert.deepEqual(job.skipped_inputs, []);
    return until("editing export " + job.export_id, async () => {
      const { structured_content, status } = await this.wf(path);
      const last = structured_content.last_successful_export;
      if (last?.export_id === job.export_id) {
        assert.equal(last.status, "completed");
        assert.deepEqual(last.skipped_inputs, []);
        return last;
      }
      assert.notEqual(status, "failed", "Editing export failed");
      assert.equal(structured_content.active_export?.export_id, job.export_id, "Editing export stopped");
    }, 60_000);
  }
}
