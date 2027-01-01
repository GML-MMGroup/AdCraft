// A single isolated project. Model the wire-level state transitions, not codecs or rendering.
import { createHash } from "node:crypto";
import { example } from "./codex-schema.mjs";

export const media = {
  image: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFUlEQVR4nGNg+P+fNDSqYVTD8NUAACHE/hB8pgd4AAAAAElFTkSuQmCC", "base64"),
  video: Buffer.from("\0\0\0\x18ftypisom" + "0".repeat(100)),
  audio: Buffer.from("RIFF....WAVE" + "0".repeat(100)),
};
export const mime = { image: "image/png", video: "video/mp4", audio: "audio/wav" };
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export const now = () => new Date().toISOString();
export const isOpen = task => ["waiting", "claimed", "publishing"].includes(task.status);

const kinds = {
  script: ["script", "script"], note: ["text", "general_text"],
  product_main: ["image", "product"], product_view: ["image", "product"],
  keyframe: ["image", "general_image"], picture: ["image", "general_image"],
  music: ["audio", "bgm"], voice: ["audio", "general_audio"],
  clip: ["video", "general_video"], film: ["editing", "editing"],
};
const roles = { image: "image_reference", video: "video_reference", audio: "audio_reference" };
const nodeId = key => "node_" + key.replaceAll("-", "_");
const upload = example("claim").task.brief.inputs[0];
const finalFilm = example("film.final");

export class Canvas {
  brief = example("brief");
  tasks = [];
  queued = [];
  requests = [];
  sessions = new Map();
  choices = new Map();
  claims = new Map();
  submissions = [];
  receipts = new Map();
  versions = new Map();
  items = new Map();
  /** Inputs a user connected on the canvas, by node. A plan never removes them. */
  drawn = new Map();
  linked = new Map();
  // Runs that ended before they had a task.
  early = new Map();
  bytes = new Map([[upload.version_id, media.image]]);
  execution = 0;

  constructor({ executor = "codex", mode = "mock" } = {}) {
    this.mode = mode;
    this.brief.nodes = this.brief.nodes.slice(0, 1);
    this.brief.plan = { exists: false, item_count: 0, shot_count: 0, planned_seconds: 0 };
    this.executor = executor;
  }

  get executor() { return this.brief.generation_executor; }
  set executor(choice) {
    this.brief.generation_executor = choice;
    for (const node of this.brief.nodes) node.executor = this.choices.get(node.node_id) ?? choice;
  }

  node(id) { return this.brief.nodes.find(n => n.node_id === id); }
  latest(id) { return this.tasks.findLast(t => t.node_id === id); }
  get state() {
    const { project_id, workflow_id, project_name, generation_executor } = this.brief;
    const session = [...this.sessions.values()].findLast(s => s.connected) ?? null;
    const counts = {};
    const nodes = this.brief.nodes.map(({ node_id, executor }) => {
      // A run that waits for its input or lost it has no task. An older one is history.
      const queued = this.queued.find(q => q.node_id === node_id) ?? null;
      const early = this.early.get(node_id);
      const task = queued || early ? null : this.latest(node_id);
      const status = early?.status === "skipped_dependency" ? "blocked" : (early ?? task)?.status;
      if (status) counts[status] = (counts[status] ?? 0) + 1;
      return {
        node_id, executor, executor_source: this.choices.has(node_id) ? "node" : "project",
        task: task ? { ...task, brief: null } : null, queued, rewritten: false,
      };
    });
    return {
      project_id, workflow_id, project_name, generation_executor, nodes, counts, updated_at: now(),
      provider_node_ids: generation_executor === "codex"
        ? nodes.filter(n => n.executor === "provider").map(n => n.node_id) : [],
      connection: { connected: Boolean(session), session }, queued_count: this.queued.length,
    };
  }

  get workflow() {
    const { workflow_id, project_id, workflow_revision, nodes } = this.brief;
    return {
      workflow_id, project_id, revision: workflow_revision, assets: [],
      bindings: nodes.flatMap(n => n.input_node_ids.map(id => ({
        binding_id: "bind_" + n.node_id + "_" + id, source: { kind: "node_output", source_node_id: id },
        target_node_id: n.node_id, enabled: true, input_role: roles[this.node(id)?.node_type] ?? "text_context",
      }))),
      nodes: nodes.map(n => ({
        ...n, position: { x: 0, y: 0 }, revision: 1, generation_prompt: n.excerpt,
        parameters: n.node_type === "editing" && this.editor ? { cutia_editor_v1: this.editor } : {},
        output_asset_id: n.asset_id, output_asset_version_id: n.version_id,
        latest_attempt: this.attempt(n.node_id),
        execution_mode: n.node_id === "node_upload" || this.items.get(n.node_id)?.text ? "source_only" : "generative",
        structured_content: n.node_type === "editing" ? this.editing : { content: this.items.get(n.node_id)?.text },
      })),
    };
  }

  attempt(id) {
    if (this.early.has(id)) return this.early.get(id);
    const task = this.latest(id);
    if (!task || isOpen(task) || this.queued.some(q => q.node_id === id)) return null;
    return { execution_id: task.execution_id, status: task.status === "blocked" ? "failed" : task.status, error: task.error };
  }

  plan({ items, replace_finished }) {
    const results = items.map(item => {
      const { item_key, purpose, shot, title, text, prompt, inputs = [] } = item;
      const node_id = item.use_node_id ?? nodeId(item_key);
      const [node_type, creative_role] = kinds[purpose];
      const current = this.node(node_id);
      const result = { item_key, node_id };
      if (JSON.stringify(item) === JSON.stringify(this.items.get(node_id))) return { ...result, action: "unchanged" };
      if (current?.has_result && !replace_finished) return { ...result, action: "kept_finished" };
      const node = {
        node_id, item_key, node_type, creative_role, title, status: text ? "ready" : "draft", executor: this.executor,
        shot_number: shot?.number ?? null, shot_seconds: shot?.seconds ?? null, has_result: Boolean(text),
        asset_id: null, version_id: null, origin: null,
        input_asset_ids: [...this.linked.get(node_id) ?? [], ...inputs.filter(i => i.asset_id).map(i => i.asset_id)],
        input_node_ids: [...this.drawn.get(node_id) ?? [],
          ...inputs.filter(i => i.node_id || i.item_key).map(i => i.node_id ?? nodeId(i.item_key))],
        excerpt: (text ?? prompt ?? "").slice(0, 1200),
      };
      if (current?.has_result) {
        current.excerpt = node.excerpt;
        current.input_node_ids = node.input_node_ids;
      } else if (current) Object.assign(current, node);
      else this.brief.nodes.push(node);
      this.items.set(node_id, item);
      return { ...result, action: current ? "updated" : "created" };
    });
    if (results.some(r => r.action !== "unchanged")) this.brief.workflow_revision++;
    const clips = this.brief.nodes.filter(n => n.node_type === "video");
    const planned_seconds = clips.reduce((sum, n) => sum + n.shot_seconds, 0);
    const shot_count = clips.length;
    this.brief.plan = { exists: true, item_count: this.items.size, shot_count, planned_seconds };
    const { workflow_id, workflow_revision, target_seconds } = this.brief;
    return { workflow_id, workflow_revision, replayed: false, items: results, shot_count, planned_seconds, target_seconds };
  }

  run({ scope, node_ids }) {
    this.execution++;
    const selected = this.brief.nodes.filter(n => n.node_type !== "editing" &&
      (scope === "all_drafts" ? n.status === "draft" : node_ids.includes(n.node_id)));
    const providers = [];
    for (const node of selected) {
      node.status = "working";
      const { node_id, title, shot_number, node_type } = node;
      this.early.delete(node_id);
      if (node.executor === "provider") {
        providers.push(node_id);
        continue;
      }
      const kind = node_type === "script" ? "text" : node_type;
      this.queued.push({ node_id, title, shot_number, kind, waiting_for_node_ids: node.input_node_ids });
    }
    const accepted_node_ids = [...providers, ...this.releaseReady()];
    return {
      execution_id: "exec_" + this.execution, accepted_node_ids, joined_node_ids: [], skipped: [],
      waiting_node_ids: this.queued.map(item => item.node_id),
    };
  }

  /** An attempt ended without a result. Queued nodes that needed it are skipped in the same run. */
  end(task, status, error = null) {
    Object.assign(task, { status, error, finished_at: now() });
    const node = this.node(task.node_id);
    node.status = node.has_result ? "ready" : status === "cancelled" ? "draft" : "failed";
    const ended = new Set(node.has_result ? [] : [task.node_id]);
    for (const id of ended) {
      for (const { node_id } of this.queued.filter(q => q.waiting_for_node_ids.includes(id))) {
        this.queued = this.queued.filter(q => q.node_id !== node_id);
        this.early.set(node_id, { execution_id: "exec_" + this.execution, status: "skipped_dependency",
          error: { code: "skipped_dependency", message: "A required input ended without a usable result." } });
        this.node(node_id).status = "draft";
        ended.add(node_id);
      }
    }
  }

  releaseReady() {
    const released = [];
    this.queued = this.queued.filter(q => {
      q.waiting_for_node_ids = q.waiting_for_node_ids.filter(id => !this.node(id).has_result);
      if (q.waiting_for_node_ids.length) return true;
      const { node_id, title, shot_number, kind } = q;
      const { project_id, workflow_id, project_name } = this.brief;
      const { node_type, creative_role, input_node_ids, excerpt, shot_seconds, has_result } = this.node(node_id);
      const inputs = input_node_ids.map((id, index) => {
        const { asset_id, version_id, node_type: media_type, origin, title } = this.node(id);
        const bytes = this.bytes.get(version_id);
        return {
          ...upload, source_node_id: id, asset_id, version_id, origin, title, media_type, mime_type: mime[media_type],
          content_url: "/api/v2/assets/" + asset_id + "/content?v=" + version_id,
          sha256: sha(bytes), size_bytes: bytes.length, instruction: this.items.get(node_id)?.inputs[index]?.instruction,
        };
      });
      const brief = {
        language: "zh", project_name, request: excerpt, full_prompt: excerpt, world_setting: this.brief.facts[2].value,
        shot: shot_number ? { number: shot_number, seconds: shot_seconds } : null, inputs,
        scope: { allowed_version_ids: inputs.map(i => i.version_id), outside_providers_allowed: false,
          extra_payment_allowed: false, replaces_current_result: has_result },
        output: { media_type: kind, mime_types: mime[kind] ? [mime[kind]] : [], maximum_bytes: 40_000_000,
          duration_seconds: kind === "video" ? shot_seconds : this.items.get(node_id)?.seconds ?? null },
      };
      this.tasks.push({
        task_id: "cxt_" + (this.tasks.length + 1), project_id, workflow_id, execution_id: "exec_" + this.execution,
        node_id, title, shot_number, kind, node_type, creative_role, attempt_no: (this.latest(node_id)?.attempt_no ?? 0) + 1,
        status: "waiting", stage: null, claim: null, brief, input_version: sha(JSON.stringify(brief)),
        revision: 1, created_at: now(), updated_at: now(), finished_at: null, result: null, error: null,
      });
      released.push(node_id);
      return false;
    });
    return released;
  }

  store(node_id, version, bytes) {
    const versions = this.versions.get(node_id) ?? [];
    const version_no = versions.length + 1;
    const version_id = "version_" + node_id.slice(5) + "_" + version_no;
    const asset_id = bytes ? "asset_" + node_id.slice(5) : null;
    const entry = { ...version, version_no, version_id, is_current: true, asset_id, origin: version.origin ?? "codex", created_at: now() };
    if (bytes) {
      this.bytes.set(version_id, bytes);
      entry.content_url = "/api/v2/assets/" + asset_id + "/content?v=" + version_id;
      entry.preview_url = "/api/v2/assets/" + asset_id + "/preview?v=" + version_id;
    }
    if (versions.length) versions[0].is_current = false;
    this.versions.set(node_id, [entry, ...versions]);
    Object.assign(this.node(node_id), { asset_id, version_id, origin: "codex", status: "ready", has_result: true });
    if (bytes) {
      this.brief.materials = this.brief.materials.filter(m => m.node_id !== node_id);
      this.brief.materials.push({ node_id, asset_id, version_id, version_no, title: this.node(node_id).title,
        media_type: version.kind, origin: entry.origin, content_url: entry.content_url });
    }
    return entry;
  }

  publish(task, body, bytes) {
    const { task_id, kind, node_id, brief } = task;
    const { execution, review_note, text, contains_version_ids = [] } = body;
    const facts = bytes && { mime_type: mime[kind], size_bytes: bytes.length, sha256: sha(bytes) };
    const { asset_id, version_id, version_no } = this.store(node_id, {
      task_id, kind, execution, review_note, text, media: facts, provider: "codex", model_id: execution.model ?? execution.tool,
      inputs: brief.inputs.map(({ asset_id, version_id, title }) => ({ asset_id, version_id, title })),
      contains_version_ids, origin: execution.method === "user_file" ? "user_upload" : "codex",
    }, bytes);
    task.result = {
      execution, review_note, asset_id, version_no, media: facts, contains_version_ids, submitted_at: now(),
      ...(bytes ? { version_id } : { text_version_id: version_id }),
    };
    Object.assign(task, { status: "succeeded", stage: null, error: null, finished_at: now() });
    const receipt = { replayed: false, task, released_node_ids: this.releaseReady() };
    this.receipts.set(task_id, receipt);
    return receipt;
  }

  get film() {
    const film = structuredClone(finalFilm);
    film.shots = this.brief.nodes.filter(n => n.node_type === "video" && n.shot_number)
      .sort((a, b) => a.shot_number - b.shot_number)
      .map(n => ({
        number: n.shot_number, title: n.title, planned_seconds: n.shot_seconds,
        clip_node_id: n.node_id, keyframe_node_id: n.input_node_ids[0] ?? null,
      }));
    film.planned_seconds = this.brief.plan.planned_seconds;
    film.target_seconds = this.brief.target_seconds;
    const music = Boolean(this.node("node_music")?.has_result);
    const audible = Boolean(this.editing && music);
    film.sound = { ...film.sound, music_ready: music, music_on_timeline: audible, silent: !audible };
    film.timeline_seconds = 0;
    for (const shot of film.shots) {
      const { number, clip_node_id, keyframe_node_id } = shot;
      const version = this.versions.get(clip_node_id)?.[0];
      shot.keyframe_version_id = this.node(keyframe_node_id)?.version_id ?? null;
      if (!version) {
        const status = this.latest(clip_node_id)?.status;
        shot.clip_state = status === "claimed" ? "working" : status ?? "missing";
        shot.clip_version_id = null;
        film.missing_shot_numbers.push(number);
        film.problems.push({ code: "clip_missing", severity: "blocking", shot_number: number, message: "Missing shot " + number });
      } else {
        shot.clip_state = "ready";
        shot.clip_origin = version.origin;
        shot.clip_seconds = shot.planned_seconds;
        shot.clip_has_audio = false;
        shot.clip_version_id = version.version_id;
        shot.clip_method = version.execution.method;
        if (shot.clip_method === "local_composition") {
          film.problems.push({ code: "clip_is_local_composition", severity: "blocking", shot_number: number, message: "Preview only." });
        }
      }
      shot.timeline_seconds = this.editing && version ? shot.planned_seconds : null;
      shot.timeline_start_seconds = shot.timeline_seconds ? film.timeline_seconds : null;
      film.timeline_seconds += shot.timeline_seconds ?? 0;
    }
    if (!music) film.problems.push({ code: "music_missing", severity: "blocking", message: "The music is missing." });
    film.exporting = ["queued", "exporting"].includes(this.editing?.active_export?.status);
    if (this.editor && this.editor.automatic !== true) {
      const export_asset_id = this.editor.export?.assetId ?? null;
      film.hand_cut = { export_asset_id, export_is_current: Boolean(export_asset_id && this.editorCurrent) };
      film.problems.push({ code: "timeline_edited_by_hand", severity: "blocking", message: "The cut was edited by hand." });
    }
    if (this.editing && Math.abs(film.target_seconds - film.timeline_seconds) > 1 / 24) {
      film.problems.push({ code: "timeline_length_wrong", severity: "blocking", message: "Check the timeline length." });
    }
    if (!this.editing?.last_successful_export) {
      film.export = null;
      film.state = !this.editing || film.problems.length ? "incomplete" : "ready_to_export";
    } else {
      film.export.seconds = film.timeline_seconds;
      if (film.problems.length) film.state = "preview";
    }
    return film;
  }

  assemble() {
    const video_entries = this.film.shots.filter(shot => shot.clip_version_id)
      .map(shot => ({ asset_id: this.node(shot.clip_node_id).asset_id }));
    this.editing = {
      manifest: { manifest_revision: 1, video_entries },
      preview: { clips: video_entries.map(({ asset_id }) => ({ reference_id: asset_id, availability: "available" })) },
    };
    return { changed: true, film: this.film };
  }

  export() {
    const { export_id, asset_id, version_id } = finalFilm.export;
    this.bytes.set(version_id, this.exportBytes ?? media.video);
    Object.assign(this.node("node_film"), { status: "ready", version_id, asset_id });
    this.editing.last_successful_export = { status: "completed", export_id, output_asset_id: asset_id, skipped_inputs: [] };
    return this.editing.last_successful_export;
  }
}
