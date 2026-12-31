import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { answer, chat, readDirector } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";

const fixtures = JSON.parse(readFileSync(new URL("../fixtures/director/models.json", import.meta.url)));
const python = fileURLToPath(new URL(
  process.platform === "win32" ? "../../../apps/api/.venv/Scripts/python.exe" : "../../../apps/api/.venv/bin/python",
  import.meta.url,
));
const validator = fileURLToPath(new URL("../fixtures/director/models.py", import.meta.url));
const project = { id: "proj_director", workflow_id: "wf_director", name: "Director", canvas_url: null };
const root = "/api/v2/workflows/wf_director";
const ownWords = "  冰咖啡 = café\n  'yes' or ‘no’?\n ";
const assets = ["asset_a", "asset_b"].map((asset_id, i) => ({
  asset_id, version_id: `version_${i}`, media_type: "image", status: "ready",
}));

function mock(kind, opts = {}) {
  const data = structuredClone(fixtures[kind]);
  const ref = kind.startsWith("brand_") || opts.brand ? { ...project, mode: "brand" } : project;
  const workflow = { ...project, nodes: [], assets, bindings: [], revision: 17, ...data.workflow };
  const posts = [];
  const controller = new AbortController();
  const models = ["image", "video", "audio"].map(media => ({
    model_id: `model_${media}`, output_type: media, provider: opts.provider ?? "paid",
    supported_parameters: ["duration_seconds", "resolution"], duration_range_seconds: [1, 10],
    supported_resolutions: ["720p"], available: !opts.unavailable,
  }));
  const api = {
    origin: "http://127.0.0.1:15189",
    async get(path, options) {
      if (path === root + "/codex") throw new AdcraftError("http_404", "Not found", { status: 404 });
      const read = opts.read?.(path, options, data);
      if (read !== undefined) return { data: read };
      if (path === "/api/v2/projects/proj_director") {
        return { data: { ...ref, project_id: project.id, status: "active" } };
      }
      if (path === root) return { data: workflow, etag: `"rev-${workflow.revision}"` };
      if (path === root + "/runtime") return { data: { active_execution_id: null, node_runtime: {} } };
      if (path === "/api/v2/brand/decisions") return { data: { journey: { stage: "brand-memory" } } };
      if (path === root + "/assets") return { data: { assets } };
      if (path === root + "/chat/timeline") return { data: data.timeline };
      if (path.startsWith(root + "/chat/turns/")) return { data: data.turn };
      if (path === root + "/chat/proposals/" + data.proposal?.proposal_id) return { data: data.proposal };
      if (path === root + "/chat/decision-bundles/" + data.bundle?.bundle_id) return { data: data.bundle };
      if (path === root + "/agent-settings") return { data: { media_execution_mode: opts.mode ?? "manual" } };
      if (path === "/api/v1/model-defaults") return { data: { defaults: { image: "model_image", video: "model_video" } } };
      if (path === "/api/v2/provider-models/capabilities") return { data: { items: models } };
      if (path === "/api/v1/models") return { data: { items: models.map(m => ({ model_ref: m.model_id })) } };
      assert.fail(`Unexpected GET ${path}`);
    },
    async post(path, options) {
      if (!path.startsWith("/api/v2/brand/")) assert.ok(options.idempotencyKey);
      assert.equal(options.signal, controller.signal);
      posts.push({ path, ...options });
      opts.post?.(path, options, data, workflow, posts);
      if (path === root + "/runs") return { data: opts.accepted ?? { accepted_node_ids: [], joined_node_ids: [] } };
      data.timeline = { items: [], next_cursor: 0, guidance_session: null };
      data.turn = { ...data.turn, status: "completed", turn_id: "turn_next" };
      return { data: opts.accepted ?? { turn_id: "turn_next" } };
    },
  };
  const ctx = {
    async getApi() { controller.signal.throwIfAborted(); return api; },
    getEndpoints: async () => ({ api: api.origin, web: null }),
    session: { project: ref, accepted: 0 }, state: { remember: async () => {} },
    signal: controller.signal, progress() {}, openBrowser: () => assert.fail("Unexpected browser launch"),
  };
  const read = async turnId => readDirector(ctx, ref, { turnId });
  const respond = (pending, input) => answer(ctx, {
    project_id: project.id, pending_id: pending.id, wait_seconds: 0, ...input,
  }).then(r => r.data);
  return { ctx, data, read, respond, posts, workflow, controller };
}

const cases = [
  ["questionnaire", "answer", { choices: ["Q1=A", "Q2=B"] }],
  ["questionnaire", "answer", { choices: [`Q1=text:${ownWords}`, "Q2=skip"] }],
  ["concept_choice", "select", { choices: ["B"] }],
  ["concept_choice", "custom", { text: ownWords }],
  ["concept_choice", "exclude"], ["concept_choice", "delegate"],
  ["concept_choice", "revise", { text: ownWords }],
  ["media_review", "accept"], ["media_review", "retry", { confirm_cost: true }],
  ["media_review", "replace", { confirm_cost: true, text: ownWords }], ["media_review", "exclude"],
  ["product_source", "generate"], ["product_source", "upload", { files: ["asset_b", "asset_a"] }],
  ["product_main", "upload", { files: ["asset_a"] }],
  ["character_source", "upload", { files: ["asset_a", "asset_b"] }], ["character_source", "generate"],
  ["brand_route", "select", { choices: ["B"] }],
  ["reference_source", "use_reference", { files: ["asset_b"] }], ["reference_source", "skip_reference"],
  ["brand_form", "answer", { choices: ["Q1=A", `Q2=text:${ownWords}`] }],
  ["proposal", "select", { choices: ["C"] }], ["proposal", "delegate"],
  ["proposal", "revise", { text: ownWords }],
  ["decision_bundle", "submit", { choices: ["Q1=A", "Q1=B", "Q2=skip"] }],
  ["decision_bundle", "submit", { choices: [`Q1=text:${ownWords}`, "Q2=B"] }],
  ["decision_bundle", "skip"], ["command_plan", "confirm", { confirm_cost: true }], ["command_plan", "reject"],
  ["guided_action", "select", { choices: ["B"] }], ["resume_guidance", "resume_guidance"],
  ["milestone_idle", "message", { text: ownWords }], ["guidance_advance", "advance"],
  ["failed", "retry"], ["manual_node_run", "run", { confirm_cost: true }],
];

async function capture() {
  const requests = [];
  for (const [name, action, input] of cases) {
    const { read, respond, posts } = mock(name);
    const { state, pending } = await read();
    assert.equal(state, "needs_input", name);
    assert.ok(pending.actions.some(a => a.name === action), `${name} ${action}`);
    assert.ok(pending.how_to_answer.includes(pending.id));
    assert.ok(pending.prompt && pending.title);
    assert.ok(Array.isArray(pending.node_ids));
    for (const q of pending.questions) {
      assert.equal(q.options[0].key, "A");
      for (const o of q.options) assert.equal(typeof o.recommended, "boolean");
    }
    await respond(pending, { action, ...input });
    assert.equal(posts.length, 1, `${name} ${action}`);
    const [{ path, json }] = posts;
    requests.push({ path, json });
  }
  const { ctx, posts } = mock("questionnaire");
  await chat(ctx, { message: ownWords, mention_node_ids: ["node_1", "node_1"], references: ["asset_a"], open: false, wait_seconds: 0 });
  const [{ path, json }] = posts;
  assert.deepEqual(json, { text: ownWords, mentioned_node_ids: ["node_1"], mentioned_image_asset_ids: ["asset_a"] });
  return [...requests, { path, json }];
}

test("each advertised action builds the expected route and payload, preserving user text", async () => {
  const requests = await capture();
  function body(name, action, index = 0) {
    return requests.filter((_, i) => cases[i]?.[0] === name && cases[i][1] === action)[index].json;
  }
  assert.deepEqual(body("questionnaire", "answer").answers.map(a => a.option_id), ["bright", "park"]);
  assert.deepEqual(body("questionnaire", "answer", 1).answers, [
    { question_id: "tone", answer_kind: "custom", value: ownWords }, { question_id: "setting", answer_kind: "skip" },
  ]);
  assert.equal(body("concept_choice", "select").option_id, "market");
  assert.equal(body("concept_choice", "custom").custom_text, ownWords);
  assert.equal(body("concept_choice", "revise").action, "revise_options");
  assert.equal(body("brand_route", "select").option_id, "full-script");
  assert.equal(body("character_source", "upload").action.occurrence_id, "character_one");
  assert.equal(body("character_source", "generate").action.source_role, "character");
  assert.equal(body("media_review", "replace").instruction, ownWords);
  assert.deepEqual(body("product_source", "upload").action.asset_versions, [
    { asset_id: "asset_b", version_id: "version_1" }, { asset_id: "asset_a", version_id: "version_0" },
  ]);
  assert.equal(body("reference_source", "use_reference").asset_version_id, "version_1");
  assert.equal(body("brand_form", "answer").answers[1].custom_text, ownWords);
  assert.equal(body("brand_form", "answer").confirm, true);
  assert.equal(body("proposal", "select").option_id, "rooftop");
  assert.equal(body("proposal", "revise").instruction, ownWords);
  assert.deepEqual(body("resume_guidance", "resume_guidance"), { confirmed: true });
  assert.deepEqual(body("decision_bundle", "submit").answers[0].selected_option_ids, ["bright", "quiet"]);
  assert.equal(body("decision_bundle", "submit", 1).answers[0].custom_answer, ownWords);
  assert.equal(body("guided_action", "select").authority, "director");
  assert.equal(body("milestone_idle", "message").text, ownWords);
  assert.deepEqual(body("guidance_advance", "advance").precondition, fixtures.guidance_advance.timeline.guidance_advance_precondition);
  assert.deepEqual(body("failed", "retry"), { expected_session_revision: 9, expected_workflow_revision: 17 });
  assert.deepEqual(body("manual_node_run", "run").node_ids, ["node_video"]);
});

test("the real FastAPI request types validate every captured POST", {
  skip: !existsSync(python) && "The API virtual environment is missing",
}, async t => {
  const requests = await capture();
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|windir|tmp|temp|tmpdir|adcraft_url|adcraft_no_browser|adcraft_config_dir)$/i.test(name)));
  const check = spawnSync(python, ["-B", "-X", "utf8", validator, "validate"], {
    env, input: JSON.stringify(requests), encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(Number(check.stdout), requests.length);
  t.diagnostic(`${requests.length} director requests accepted by Pydantic`);
});

test("unanswered concepts stay open, and stop guidance alone does not need an answer", async () => {
  for (const kind of ["concept_choice", "proposal"]) {
    const f = mock(kind);
    const { pending } = await f.read();
    assert.ok(!pending.actions.some(a => a.name.startsWith("defer")));
    assert.doesNotMatch(pending.how_to_answer, /defer/);
    await assert.rejects(f.respond(pending, { action: "defer" }), { code: "invalid_answer" });
    assert.equal(f.posts.length, 0);
  }
  const f = mock("resume_guidance");
  f.data.timeline.guidance_session.status = "active";
  f.data.timeline.current_session_actions[0].action = "stop_guidance";
  assert.equal((await f.read()).pending, null);
});

test("a local HEIC or video fails before a new project or an upload, including in a batch", async t => {
  const dir = mkdtempSync(join(tmpdir(), "director-images-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const photo = join(dir, "冰咖啡.jpg");
  const clip = join(dir, "clip.png");
  const broken = join(dir, "broken.png");
  writeFileSync(broken, Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(photo, Buffer.from("000000186674797068656963000000006d69663168656963", "hex"));
  writeFileSync(clip, Buffer.from("000000186674797069736f6d000000006d70343269736f6d", "hex"));
  for (const [file, reason] of [[photo, /JPEG or PNG/], [clip, /image/], [broken, /damaged/]]) {
    const f = mock("questionnaire");
    f.ctx.session.project = null;
    await assert.rejects(chat(f.ctx, { message: ownWords, references: [file], open: false }), reason);
    f.ctx.state.project = async () => null;
    await assert.rejects(chat(f.ctx, { project_id: "last", message: ownWords, references: [file], open: false }), reason);
    assert.equal(f.posts.length, 0);
    const g = mock("product_source");
    await assert.rejects(g.respond((await g.read()).pending, { action: "upload", files: ["asset_a", file] }), reason);
    assert.equal(g.posts.length, 0);
  }
});

test("a rejected answer with no replacement leads to the canvas and cannot repeat itself", async () => {
  for (const [code, status] of [["guided_interaction_stale", 409], ["guided_action_no_effect", 503],
    ["guided_interaction_incomplete", 422]]) {
    const f = mock("concept_choice", {
      post() { throw new AdcraftError(code, "Refused.", { status }); },
    });
    const { pending } = await f.read();
    const { summary, data } = await answer(f.ctx, { project_id: project.id, pending_id: pending.id, choices: ["B"] });
    assert.match(summary, /did not accept/i);
    assert.equal(data.error_code, code);
    assert.notEqual(data.pending?.id, pending.id);
    assert.equal(data.next[0].tool, "adcraft_open");
    assert.deepEqual(data.next[0].arguments, { project_id: project.id, page: "canvas" });
    assert.equal(f.posts.length, 1);
  }
});

test("an accepted answer can still fail in the worker with the same question open", async () => {
  const f = mock("questionnaire", {
    read(path) {
      if (!f.posts.length) return;
      if (path.endsWith("/timeline")) return fixtures.questionnaire.timeline;
      if (path.endsWith("/turns/turn_next")) return { ...fixtures.failed.turn, turn_id: "turn_next",
        error_code: "guided_interaction_stale", retryable: false };
    },
  });
  const { pending } = await f.read();
  const view = await f.respond(pending, { choices: ["Q1=A", "Q2=B"] });
  assert.equal(view.state, "failed");
  assert.equal(view.pending, null);
  assert.match(view.reply, /did not accept/i);
  assert.deepEqual(view.next[0].arguments, { project_id: project.id, page: "canvas" });
});

test("a confirmed plan reports a refused run and waits for one that starts later", async () => {
  const plan = fixtures.command_plan.timeline.items[0].command_plan;
  const created = "2026-12-31T08:00:00.000000";
  const receipt = { plan_id: plan.plan_id, status: "not_applied", created_at: created, summary: "Run not started.",
    operation_results: [{ operation_id: "render", node_id: "node_video", status: "failed" }] };
  const older = { ...receipt, status: "applied", summary: "Updated.", run_queue_errors: [],
    operation_results: [{ operation_id: "render", node_id: "node_video", status: "queued" }] };
  const refused = message => ({ ...receipt, error_code: "node_prompt_empty", error_message: message, run_queue_errors: ["node_prompt_empty"] });
  for (const [item, state, reply, tool] of [
    [refused("Add a prompt and run the node again."), "failed", /^No generation started\. Add a prompt/, "adcraft_run"],
    [older, "failed", /saved the plan changes, but no generation started/, "adcraft_run"],
    [{ ...receipt, error_code: "execution_cancelling", error_message: "Will retry after cancellation finishes.",
      run_queue_errors: ["execution_cancelling"], summary: "Run not started. Will retry after cancellation finishes." },
    "working", /Will retry after cancellation finishes/, "adcraft_wait"],
  ]) {
    const f = mock("command_plan", {
      read(path) {
        if (!f.posts.length) return;
        if (path.endsWith("/timeline")) return { items: [{ entry_type: "action_receipt", speaker: "adcraft_video_agent",
          sequence_no: 9, content: item.summary, action_receipt: item }], next_cursor: 10, guidance_session: null };
        if (path.endsWith("/turns/turn_next")) return { turn_id: "turn_next", status: "completed",
          turn_kind: "command_action", request: { plan_id: plan.plan_id, action: "confirm" } };
      },
    });
    const view = await f.respond((await f.read()).pending, { action: "confirm", confirm_cost: true });
    assert.equal(view.state, state);
    assert.match(view.reply, reply);
    assert.equal(view.next[0].tool, tool);
  }
});
test("a plan expiring in the worker closes confirmation even if the local clock is behind", async () => {
  const plan = fixtures.command_plan.timeline.items[0].command_plan;
  const f = mock("command_plan", {
    read(path) {
      if (path.endsWith("/timeline")) return fixtures.command_plan.timeline;
      if (path.endsWith("/turns/turn_1")) return fixtures.command_plan.turn;
      if (path.endsWith("/turns/turn_next")) return {
        turn_id: "turn_next", status: "failed", error_code: "agent_command_plan_expired",
        turn_kind: "command_action", request: { plan_id: plan.plan_id, action: "confirm" },
      };
    },
  });
  const view = await f.respond((await f.read()).pending, { action: "confirm", confirm_cost: true });
  assert.equal(view.pending, null);
  assert.match(view.reply, /expired/i);
  assert.equal(view.next[0].tool, "adcraft_chat");
  assert.equal(view.next[0].arguments.message, fixtures.command_plan.turn.request.text);
});

test("a stalled journey never suggests replaying a message that cannot resume it", async () => {
  const f = mock("failed");
  Object.assign(f.data, failedMessage("guidance_orphaned_stall", "Guidance stalled."));
  const view = await f.read();
  assert.equal(view.state, "failed");
  assert.equal(view.pending, null);
  assert.deepEqual(view.next.map(n => n.tool), ["adcraft_open"]);
  assert.match(view.reply, /new project/i);
});

test("a rejected brand retry preserves the saved choices and offers the canvas", async () => {
  const f = mock("brand_form", {
    read(path) {
      if (path === "/api/v2/brand/decisions") return {
        journey: { stage: "brand-memory" },
        continuation: { status: "failed", retryable: true, error_code: "structured_generation_unavailable", attempt_count: 1 },
      };
    },
    post() { throw new AdcraftError("structured_generation_unavailable", "Unavailable", { status: 503 }); },
  });
  f.data.timeline.guidance_session.interaction = null;
  f.data.timeline.items.push({ metadata: { retry_path: "brand_next_question" },
    entry_type: "message", speaker: "adcraft_video_agent", content: "Answer the current question." });
  const { pending, reply, error_code } = await f.read();
  assert.equal(pending.kind, "brand_retry");
  assert.equal(error_code, "structured_generation_unavailable");
  assert.match(reply, /could not load/i);
  assert.doesNotMatch(reply, /Answer the current question/);
  const result = await f.respond(pending, { action: "retry" });
  assert.equal(result.state, "failed");
  assert.equal(result.error_code, error_code);
  assert.equal(result.pending, null);
  assert.match(result.reply, /saved/i);
  assert.equal(result.next[0].tool, "adcraft_open");
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].idempotencyKey, undefined);
});

test("a queued brand continuation waits without suggesting an intake advance", async () => {
  const f = mock("guidance_advance", {
    brand: true,
    read(path) {
      if (path === "/api/v2/brand/decisions") return {
        journey: { stage: "treatment" }, continuation: { status: "queued" },
      };
    },
  });
  f.data.timeline.items.push({ metadata: { brand_decision_log_id: "log" } });
  const view = await f.read();
  assert.equal(view.state, "working");
  assert.equal(view.pending, null);
});

test("a creation project mentioning Brand mode never reads the brand decision panel", async () => {
  const f = mock("questionnaire", {
    read(path) { assert.notEqual(path, "/api/v2/brand/decisions"); },
  });
  f.data.timeline.guidance_session.goal.summary = "Brand professional mode guided production";
  assert.equal((await f.read()).pending.kind, "questionnaire");
});

test("do not submit answers to a replaced, closed or reordered question", async () => {
  const f = mock("questionnaire");
  const { pending } = await f.read();
  f.data.timeline.guidance_session.interaction.content.questions[0].options.reverse();
  const updated = await f.respond(pending, { choices: ["Q1=A", "Q2=B"] });
  assert.notEqual(updated.pending.id, pending.id);
  assert.equal(updated.pending.questions[0].options[0].label, "Quiet");
  f.data.timeline = fixtures.decision_bundle.timeline;
  f.data.bundle = { ...fixtures.decision_bundle.bundle };
  const replacement = await f.respond(pending, { choices: ["Q1=A", "Q2=B"] });
  assert.equal(replacement.pending.kind, "decision_bundle");
  f.data.bundle.status = "answered";
  const resolved = await f.respond(replacement.pending, { action: "skip" });
  assert.equal(resolved.state, "ready");
  assert.equal(resolved.pending, null);
  assert.equal(f.posts.length, 0);
});

test("the same card uses new session and resource revisions and exact proposal references", async () => {
  const f = mock("concept_choice");
  const ref = { source_kind: "node", source_id: "node_2", binding_kind: "image_reference",
    input_role: "image_reference", required: true, display_order: 0, display_name: "Cup", media_type: "image" };
  f.data.proposal.proposed_references.push(ref);
  const { pending } = await f.read();
  assert.equal(pending.questions[0].options[1].recommended, true);
  const session = f.data.timeline.guidance_session;
  session.revision = session.interaction.expected_session_revision = 15;
  session.interaction.revision = 6;
  await f.respond(pending, { choices: ["B"] });
  const [post] = f.posts;
  assert.equal(post.json.expected_session_revision, 15);
  assert.equal(post.json.expected_interaction_revision, 6);
  assert.deepEqual(post.json.accepted_references, [ref]);
  assert.equal(post.path, root + "/chat/interactions/interaction_concept_choice/submit");

  const bundle = mock("decision_bundle");
  const original = await bundle.read();
  bundle.data.bundle.revision = 8;
  await bundle.respond(original.pending, { action: "skip" });
  assert.deepEqual(bundle.posts[0].json, { action: "skip_bundle", expected_revision: 8 });
});

test("a browser submission racing the POST returns the replacement card", async () => {
  const f = mock("concept_choice", {
    post(path, options, data) {
      data.timeline = fixtures.questionnaire.timeline;
      throw new AdcraftError("guided_interaction_stale", "Already answered.", { status: 409 });
    },
  });
  const { pending } = await f.read();
  const result = await f.respond(pending, { action: "delegate" });
  assert.equal(result.pending.kind, "questionnaire");
  assert.equal(f.posts.length, 1);
});

test("product, brand, guided action and reference conflicts refresh the question", async () => {
  for (const [kind, action, code] of [
    ["product_main", "generate", "guided_product_input_already_committed"],
    ["brand_route", "select", "brand_stage_action_mismatch"],
    ["guided_action", "select", "guided_action_superseded"],
    ["reference_source", "skip_reference", "guided_reference_source_target_invalid"],
  ]) {
    const f = mock(kind, {
      post(path, options, data) {
        data.timeline = fixtures.questionnaire.timeline;
        throw new AdcraftError(code, "Changed.", { status: 409 });
      },
    });
    const { pending } = await f.read();
    const updated = await f.respond(pending, { action, choices: action === "select" ? ["A"] : [] });
    assert.equal(updated.pending.kind, "questionnaire");
    assert.equal(f.posts.length, 1);
  }
});

test("an edited reference draft stops an upload before looking up even a missing file", async () => {
  const f = mock("reference_source");
  const { pending } = await f.read();
  f.workflow.nodes[0].revision++;
  const result = await f.respond(pending, { action: "use_reference", files: ["missing.png"] });
  assert.deepEqual(result.pending.actions.map(a => a.name), ["open_canvas"]);
  assert.deepEqual(result.pending.node_ids, ["node_scene"]);
  assert.equal(f.posts.length, 0);
});

test("the Brand skill picker and automatic review policy explain the canvas handoff", async () => {
  const f = mock("concept_choice");
  const content = f.data.timeline.guidance_session.interaction.content;
  content.capability_id = "brand_skill-stack";
  delete content.proposal_id;
  content.options[1].option_id = "adjust";
  const { pending } = await f.read();
  assert.match(pending.how_to_answer, /catalog versions/);
  assert.equal(pending.questions[0].options.length, 2);
  assert.ok(pending.actions.some(a => a.name === "open_canvas"));
  const result = await f.respond(pending, { action: "open_canvas" });
  assert.equal(result.next[0].tool, "adcraft_open");
  assert.equal(f.posts.length, 0);

  const g = mock("media_review");
  g.data.timeline.guidance_session.journey.journey_policy_id = "proposal_submit_auto_result_v1";
  const card = (await g.read()).pending;
  assert.match(card.prompt, /automatically/);
  assert.deepEqual(card.actions.map(a => a.name), ["open_canvas"]);
  await assert.rejects(g.respond(card, { action: "accept" }), { code: "invalid_answer" });
  assert.equal(g.posts.length, 0);
});

test("a submitted card and the post-ready barrier both require waiting, without another POST", async () => {
  const f = mock("questionnaire");
  const { pending } = await f.read();
  f.data.timeline.guidance_session.interaction.status = "submitted";
  assert.equal((await f.respond(pending, { choices: ["Q1=A", "Q2=B"] })).state, "working");
  assert.equal(f.posts.length, 0);
  const g = mock("guidance_advance", {
    post() { throw new AdcraftError("guidance_post_ready_pending", "Still processing.", { status: 409 }); },
  });
  const result = await g.respond((await g.read()).pending, { action: "advance" });
  assert.equal(result.state, "working");
  assert.equal(result.next[0].tool, "adcraft_wait");
  assert.equal(g.posts.length, 1);
});

test("command plans re-read the ETag and preserve the idempotency key on a workflow conflict", async () => {
  const f = mock("command_plan", {
    post(path, options, data, workflow, posts) {
      if (posts.length !== 1) return;
      workflow.revision++;
      throw new AdcraftError("workflow_revision_conflict", "Refresh.", { status: 412 });
    },
  });
  const { pending } = await f.read();
  await f.respond(pending, { action: "reject" });
  assert.deepEqual(f.posts.map(p => p.ifMatch), ['"rev-17"', '"rev-18"']);
  assert.equal(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
});

test("invalid choices, ambiguous inputs and invalid uploads do not submit", async () => {
  for (const [kind, input] of [
    ["concept_choice", { action: "select", choices: ["D"] }],
    ["concept_choice", { action: "exclude", text: "no" }],
    ["brand_form", { choices: ["Q1=B"] }],
    ["questionnaire", { choices: ["Q1=skip", "Q2=A"] }],
    ["questionnaire", { choices: ["Q1=A", "Q1=B", "Q2=B"] }],
    ["decision_bundle", { action: "submit", choices: ["Q1=A", "Q1=A", "Q2=B"] }],
    ["media_review", { action: "replace" }],
    ["command_plan", { action: "approve" }],
    ["product_source", { action: "upload", files: ["asset_b"] }],
    ["product_source", { action: "upload", files: ["asset_a", "asset_a"] }],
    ["reference_source", { action: "skip_reference", files: ["asset_a"] }],
  ]) {
    const f = mock(kind);
    const { pending } = await f.read();
    await assert.rejects(f.respond(pending, input), { code: "invalid_answer" }, kind);
    assert.equal(f.posts.length, 0);
  }
});

test("explicit video runs and media review retries require confirmation even in manual mode", async () => {
  for (const [kind, action] of [["command_plan", "confirm"], ["media_review", "retry"], ["media_review", "replace"], ["manual_node_run", "run"]]) {
    const f = mock(kind);
    const { pending } = await f.read();
    const result = await f.respond(pending, { action, ...(action === "replace" && { text: ownWords }) });
    assert.equal(result.state, "needs_confirmation", kind);
    assert.equal(f.posts.length, 0);
    assert.deepEqual(result.cost, {
      billed_by: ["paid"], items: [{ media: "video", count: 1, model: "model_video", duration_seconds: 6, resolution: "720p" }],
    });
    assert.equal(result.next[0].tool, "adcraft_answer");
    assert.notEqual(result.next[0].arguments.confirm_cost, true);
    assert.match(result.next[0].why, /confirm_cost/);
    assert.match(result.next[0].arguments.cost_id, /^[a-f0-9]{12}$/);
    await answer(f.ctx, { ...result.next[0].arguments, confirm_cost: true });
    assert.equal(f.posts.length, 1);
    if (action === "replace") assert.equal(f.posts[0].json.instruction, ownWords);
  }
});

test("a changed video estimate requires fresh agreement, including when run handles the cost", async () => {
  for (const kind of ["media_review", "manual_node_run"]) {
    const f = mock(kind);
    const { pending } = await f.read();
    const approval = await f.respond(pending, { action: kind === "media_review" ? "retry" : "run" });
    const first = approval.next[0].arguments;
    f.workflow.nodes[0].parameters.duration_seconds = 9;
    const { summary, data } = await answer(f.ctx, { ...first, confirm_cost: true });
    assert.equal(data.state, "needs_confirmation");
    assert.match(summary, /changed.*agreed/i);
    assert.equal(data.cost.items[0].duration_seconds, 9);
    const second = data.next[0].arguments;
    assert.notEqual(first.cost_id, second.cost_id);
    assert.equal(f.posts.length, 0);
    await answer(f.ctx, { ...second, confirm_cost: true });
    assert.equal(f.posts.length, 1);
  }
});

test("a billing conflict leaves the director and quotes the named run without repeating it", async () => {
  const f = mock("manual_node_run", {
    post(path, { json }) {
      assert.equal(path, root + "/runs");
      assert.equal(json.confirm_provider_billing, undefined);
      throw new AdcraftError("provider_billing_confirmation_required", "Confirm billing", {
        status: 409, details: { node_ids: json.node_ids },
      });
    },
  });
  const { pending } = await f.read();
  const quote = await f.respond(pending, { action: "run" });
  const { data } = await answer(f.ctx, { ...quote.next[0].arguments, confirm_cost: true });
  assert.equal(data.code, "provider_billing_confirmation_required");
  assert.equal(data.next[0].tool, "adcraft_run");
  assert.equal(data.next[0].arguments.confirm_cost, undefined);
  assert.notEqual(data.next[0].arguments.cost_id, quote.next[0].arguments.cost_id);
  assert.equal(f.posts.length, 1);
});

test("approval for a grid and its follow-up video passes through the smaller run without looping", async () => {
  const f = mock("manual_node_run", { mode: "automatic" });
  Object.assign(f.workflow.nodes[0], { node_type: "image", creative_role: "storyboard_sequence", parameters: {} });
  const approval = await f.respond((await f.read()).pending, { action: "run" });
  const input = approval.next[0].arguments;
  assert.ok(input.cost_id);
  assert.deepEqual(approval.cost.items.map(i => i.media), ["image", "video"]);
  await answer(f.ctx, { ...input, confirm_cost: true });
  assert.deepEqual(f.posts.map(p => p.path), [root + "/runs"]);
});

test("a waiting draft started in the browser during admission leads to a runtime check and wait", async () => {
  let runtimeReads = 0;
  const f = mock("manual_node_run", {
    read(path) { if (path === root + "/runtime") runtimeReads++; },
    post(path, options, data, workflow) { workflow.nodes[0].status = "working"; },
  });
  const { pending } = await f.read();
  const result = await f.respond(pending, { action: "run", confirm_cost: true });
  assert.ok(runtimeReads);
  assert.equal(result.state, "working");
  assert.equal(result.next[0].tool, "adcraft_wait");
  assert.deepEqual(result.next[0].arguments.node_ids, pending.node_ids);
});

test("a failed director read keeps the finished generation unless cancelled", async () => {
  for (const code of ["timeout", "cancelled"]) {
    const f = mock("manual_node_run", {
      accepted: { accepted_node_ids: ["node_video"], joined_node_ids: [] },
      post(path, options, data, workflow) {
        Object.assign(workflow.nodes[0], { status: "ready", output_asset_id: "asset_clip", output_asset_version_id: "v1" });
      },
      read(path) {
        if (f.posts.length && path.endsWith("/chat/timeline")) throw new AdcraftError(code, "Director unavailable.");
      },
    });
    const response = f.respond((await f.read()).pending, { action: "run", confirm_cost: true });
    if (code === "cancelled") await assert.rejects(response, { code });
    else {
      const data = await response;
      assert.equal(data.state, "ready");
      assert.equal(data.nodes[0].asset_id, "asset_clip");
      assert.match(data.warnings.join(" "), /director.*next step/i);
      assert.ok(data.next.some(step => step.tool === "adcraft_wait" && step.arguments.project_id === project.id));
    }
    assert.equal(f.posts.length, 1);
  }
});

test("an unfinished screenplay is visible again after a restart but never substitutes for a new chat reply", async () => {
  const f = mock("product_source");
  const script = "# Coffee day\n\n开场\n\n" + "冰咖啡".repeat(1000);
  f.data.timeline.items = [
    { sequence_no: 1, entry_type: "message", speaker: "adcraft_video_agent", content: script, metadata: { brand_screenplay: true } },
    { sequence_no: 2, entry_type: "planning_progress", content: "Working", metadata: { turn_id: "turn_1" } },
  ];
  f.data.timeline.next_cursor = 2;
  assert.equal((await f.read()).reply, script);
  assert.equal((await f.read("turn_1")).reply, "");
  f.data.timeline.items[0].content = "create_draft_node:create_targeted_draft, " + script;
  assert.equal((await f.read()).reply, script);
  f.data.timeline.items.push({ sequence_no: 3, entry_type: "message", speaker: "user", content: "15 seconds" });
  f.data.timeline.next_cursor++;
  assert.equal((await f.read()).reply, "");
});

test("internal operations and the misleading reference receipt are absent from replies", async () => {
  const f = mock("reference_source", {
    read(path) {
      if (path.endsWith("/timeline") && f.posts.length) return { next_cursor: 4, items: [
        { sequence_no: 2, entry_type: "command_plan", content: "create_draft_node:create_targeted_draft" },
        { sequence_no: 3, entry_type: "message", speaker: "adcraft_video_agent",
          content: "The selected reference is applied and authoring has resumed." },
        { sequence_no: 4, entry_type: "message", speaker: "adcraft_video_agent", content: "The storyboard is next." },
      ] };
    },
  });
  const result = await f.respond((await f.read()).pending, { action: "skip_reference" });
  assert.equal(result.reply, "The storyboard is next.");
});

test("automatic video proposals and concepts need approval, manual drafts and revisions do not", async () => {
  for (const mode of ["manual", "automatic"]) {
    for (const kind of ["proposal", "concept_choice"]) {
      for (const [action, args] of [["select", { choices: ["A"] }], ["custom", { text: ownWords }], ["delegate", {}], ["revise", { text: ownWords }]]) {
        if (kind === "proposal" && action === "custom") continue;
        const f = mock(kind, { mode });
        if (kind === "concept_choice") {
          f.data.proposal.capability_id = "video_direction";
          f.data.proposal.proposal_kind = "video";
          Object.assign(f.data.timeline.guidance_session.interaction.content, { capability_id: "video_direction", stage: "videos" });
        }
        const { pending } = await f.read();
        const result = await f.respond(pending, { action, ...args });
        const gate = mode === "automatic" && action !== "revise";
        assert.equal(result.state === "needs_confirmation", gate);
        assert.equal(f.posts.length, gate ? 0 : 1);
        if (gate) assert.equal(result.cost.items[0].media, "video");
      }
    }
  }
});

test("a command can run new drafts via operation_result and the paid batch limit includes all nodes", async () => {
  for (const [media, count, provider, gate] of [["video", 1, "fake", true], ["image", 5, "paid", true],
    ["image", 4, "paid", false], ["image", 5, "fake", false]]) {
    const f = mock("command_plan", { provider });
    const plan = f.data.timeline.items[0].command_plan;
    plan.operations = [{ operation_id: "new", operation_type: "create_draft_node", node_type: media, title: "Scene" },
      { operation_id: "run", operation_type: "request_node_run", node: { kind: "operation_result", operation_id: "new" } }];
    for (let i = 1; i < count; i++) {
      f.workflow.nodes.push({ node_id: `node_${i}`, node_type: media, status: "draft" });
      plan.operations.push({ operation_id: `run_${i}`, operation_type: "request_node_run", node: { kind: "node_id", node_id: `node_${i}` } });
    }
    const { pending } = await f.read();
    const result = await f.respond(pending, { action: "confirm" });
    assert.equal(result.state === "needs_confirmation", gate);
    assert.equal(f.posts.length, gate ? 0 : 1);
    if (gate) assert.equal(result.cost.items[0].count, count);
  }
});

test("a planned connection requires its source unless the plan also runs it", async () => {
  const f = mock("command_plan");
  const source = { kind: "node_id", node_id: "node_source" };
  f.workflow.nodes.push({ node_id: source.node_id, title: "Cup", node_type: "image", status: "draft" });
  const target = { kind: "operation_result", operation_id: "clip" };
  const plan = f.data.timeline.items[0].command_plan;
  plan.operations = [
    { operation_type: "create_draft_node", operation_id: "clip", node_type: "video", title: "Ad" },
    { operation_type: "create_binding", operation_id: "link", source, target, binding_kind: "image_reference" },
    { operation_type: "patch_editable_node", operation_id: "change", node: target,
      parameters: { duration_seconds: 7 }, generation_prompt: "Pour a drink." },
    { operation_type: "request_node_run", operation_id: "run", node: target },
  ];
  const ask = async () => f.respond((await f.read()).pending, { action: "confirm" });
  const blocked = await ask();
  assert.equal(blocked.state, "needs_input");
  assert.deepEqual(blocked.next[0].arguments.node_ids, ["node_source"]);
  plan.operations.unshift({ operation_type: "request_node_run", operation_id: "source", node: source });
  const quote = await ask();
  assert.equal(quote.state, "needs_confirmation");
  assert.deepEqual(quote.cost.items.map(i => i.media), ["image", "video"]);
  assert.equal(quote.cost.items[1].duration_seconds, 7);
  assert.match(quote.pending.prompt, /Pour a drink/);
  assert.equal(f.workflow.nodes.length, 2);
  assert.deepEqual(f.workflow.bindings, []);
  assert.equal(f.posts.length, 0);
});

test("an ungenerated reference created inside the plan is never offered as a real node", async () => {
  const f = mock("command_plan");
  const plan = f.data.timeline.items[0].command_plan;
  const source = { kind: "operation_result", operation_id: "new_image" };
  const target = plan.operations[0].node;
  plan.operations.unshift(
    { operation_type: "create_draft_node", operation_id: "new_image", node_type: "image", title: "Cup" },
    { operation_type: "create_binding", operation_id: "link", source, target, binding_kind: "image_reference" });
  const blocked = await f.respond((await f.read()).pending, { action: "confirm" });
  assert.equal(blocked.state, "needs_input");
  assert.equal(blocked.next[0].tool, "adcraft_open");
  assert.doesNotMatch(JSON.stringify(blocked), /new_image/);
  assert.equal(f.posts.length, 0);
  plan.operations.splice(2, 0, { operation_type: "request_node_run", operation_id: "run_image", node: source });
  const quote = await f.respond((await f.read()).pending, { action: "confirm" });
  assert.deepEqual(quote.cost.items.map(i => i.media), ["image", "video"]);
});

test("a long draft prompt is identified as an excerpt on the plan", async () => {
  const f = mock("command_plan");
  const plan = f.data.timeline.items[0].command_plan;
  plan.operations = [{ operation_type: "create_draft_node", operation_id: "new", node_type: "image", title: "Cup",
    generation_prompt: "Pour coffee " + "into the cup ".repeat(1200) }];
  const { pending } = await f.read();
  assert.match(pending.prompt, /Pour coffee/);
  assert.match(pending.prompt, /…|truncated/i);
  assert.ok(pending.prompt.length < 3000);
});

test("generation points to the right creation step even when drafts share a title", async () => {
  const f = mock("command_plan");
  const plan = f.data.timeline.items[0].command_plan;
  const drafts = ["Red", "Green"].map(color => ({ operation_type: "create_draft_node", operation_id: color,
    node_type: "video", title: "Product", generation_prompt: color + " sneaker" }));
  for (const [i, draft] of drafts.entries()) {
    plan.operations = [...drafts, { operation_type: "request_node_run", operation_id: "run",
      node: { kind: "operation_result", operation_id: draft.operation_id } }];
    const { pending } = await f.read();
    assert.ok(pending.prompt.includes(`Start generation for “Product” (step ${i + 1})`));
  }
});

test("an uncertain message or answer clears both histories and preserves the original error", async () => {
  for (const [tool, code, status] of [["chat", "timeout"], ["answer", "adcraft_unreachable"], ["answer", "cancelled"],
    ["chat", "unexpected_response", 202], ["answer", "http_500", 500], ["answer", "invalid_request", 403]]) {
    const error = new AdcraftError(code, "POST failed.", { status });
    const f = mock("command_plan", { post() {
      if (code === "cancelled") f.controller.abort();
      throw error;
    } });
    const previous = ["node_older"];
    let stored = previous;
    f.ctx.session.lastNodeIds = previous;
    f.ctx.state.remember = async (_, { lastNodeIds }) => { if (lastNodeIds) stored = lastNodeIds; };
    const send = tool === "chat" ? chat(f.ctx, { message: ownWords, open: false })
      : f.respond((await f.read()).pending, { action: "confirm", confirm_cost: true });
    await assert.rejects(send, e => e === error);
    const refused = status === 403;
    assert.equal(f.ctx.session.accepted, refused ? 0 : 1);
    assert.deepEqual(f.ctx.session.lastNodeIds, refused ? previous : []);
    assert.deepEqual(stored, f.ctx.session.lastNodeIds);
  }
});

test("a stale answer preserves a previous result until the director accepts a new answer", async () => {
  const f = mock("questionnaire");
  const previous = ["node_older"];
  let stored = previous;
  f.ctx.session.lastNodeIds = previous;
  f.ctx.state.remember = async (_, { lastNodeIds }) => { if (lastNodeIds) stored = lastNodeIds; };
  const { pending } = await f.read();
  await f.respond({ id: pending.id + "old" }, { choices: ["Q1=A", "Q2=B"] });
  assert.deepEqual(f.ctx.session.lastNodeIds, previous);
  assert.deepEqual(stored, previous);
  await f.respond(pending, { choices: ["Q1=A", "Q2=B"] });
  assert.deepEqual(f.ctx.session.lastNodeIds, []);
  assert.deepEqual(stored, []);
});

test("unavailable models, changed media and destructive plans cannot start generation", async () => {
  const f = mock("media_review", { unavailable: true });
  const { pending } = await f.read();
  await assert.rejects(f.respond(pending, { action: "retry", confirm_cost: true }), { code: "model_unavailable" });
  f.workflow.nodes[0].revision++;
  const changed = await f.respond(pending, { action: "retry", confirm_cost: true });
  assert.equal(changed.pending.actions[0].name, "open_canvas");
  assert.equal(f.posts.length, 0);

  const plan = mock("command_plan");
  plan.data.timeline.items[0].command_plan.operations[0].operation_type = "delete_node";
  const card = (await plan.read()).pending;
  assert.deepEqual(card.actions.map(a => a.name), ["open_canvas", "reject"]);
  assert.match(card.how_to_answer, /delete/);
  await assert.rejects(plan.respond(card, { action: "confirm" }), { code: "invalid_answer" });
  assert.equal(plan.posts.length, 0);

  const missing = mock("command_plan");
  missing.workflow.nodes.length = 0;
  const current = (await missing.read()).pending;
  assert.deepEqual(current.actions.map(a => a.name), ["open_canvas", "reject"]);
  assert.match(current.how_to_answer, /reject/);
  await assert.rejects(missing.respond(current, { action: "confirm" }), { code: "invalid_answer" });
  await missing.respond(current, { action: "reject" });
  assert.deepEqual(missing.posts.map(p => p.json), [{ action: "reject" }]);
});

test("chat posts while another turn runs, follows the new turn and hands off its id at the deadline", async () => {
  const f = mock("questionnaire", {
    read(path) {
      if (path.endsWith("/turns/turn_next")) return { turn_id: "turn_next", status: "running" };
    },
  });
  f.data.turn.status = "running";
  const { data } = await chat(f.ctx, { message: ownWords, wait_seconds: 0, open: false });
  assert.equal(f.posts[0].json.text, ownWords);
  assert.equal(data.state, "working");
  assert.equal(data.turn_id, "turn_next");
  assert.deepEqual(data.next[0].arguments, { project_id: project.id, turn_id: "turn_next" });
  f.controller.abort();
  await assert.rejects(f.read(), { code: "cancelled" });
});

test("the canvas opens as soon as the message is accepted, before waiting for the reply", async () => {
  const f = mock("questionnaire", {
    read(path) { if (path.endsWith("/turns/turn_next")) return { turn_id: "turn_next", status: "running" }; },
  });
  const steps = [];
  f.ctx.progress = () => steps.push("wait");
  f.ctx.openBrowser = async (url) => {
    steps.push([url, f.posts.length]);
    return { opened: false, reason: "No desktop." };
  };
  f.ctx.getEndpoints = async () => ({ api: "http://127.0.0.1:15189", web: "http://127.0.0.1:15189" });
  f.ctx.state.canvasRecentlyOpened = async () => false;
  const { data } = await chat(f.ctx, { message: "Start", wait_seconds: 1 });
  assert.deepEqual(steps[0], ["http://127.0.0.1:15189/workflow/proj_director", 1]);
  assert.equal(steps[1], "wait");
  assert.deepEqual(data.warnings, ["No desktop."]);
});

test("cancelling a poll interrupts the wait without resending a message", async () => {
  const f = mock("questionnaire", {
    read(path) { if (path.endsWith("/turns/turn_next")) return { turn_id: "turn_next", status: "queued" }; },
  });
  f.ctx.progress = () => f.controller.abort();
  Object.assign(f.ctx.session, { lastNodeIds: ["node_1"], accepted: 0 });
  await assert.rejects(chat(f.ctx, { message: "Start", wait_seconds: 30, open: false }), { code: "cancelled" });
  assert.equal(f.posts.length, 1);
  assert.deepEqual([f.ctx.session.accepted, f.ctx.session.lastNodeIds], [1, []], "the sent message was forgotten");
});

test("paginated replies keep full Markdown and newlines, excluding other turns and planning noise", async () => {
  const calls = [];
  const message = (sequence_no, content, turn_id = "turn_1") => ({
    entry_type: "message", speaker: "adcraft_video_agent", metadata: { turn_id }, sequence_no, content,
  });
  const first = "**Part 1**\n\n" + "广告".repeat(2000);
  const items = Array.from({ length: 199 }, (_, i) => message(i + 1, "unrelated", "turn_old"));
  items.push(message(200, first), message(201, "other", "turn_other"),
    { ...message(202, "planning"), entry_type: "planning_progress" }, message(203, "Part 2\n\nDone."));
  const f = mock("questionnaire", {
    read(path, options) {
      if (!path.endsWith("/timeline")) return;
      const { after_seq, limit } = options.query;
      calls.push(after_seq);
      return { items: items.slice(after_seq, after_seq + limit), next_cursor: Math.min(203, after_seq + limit) };
    },
  });
  const view = await f.read("turn_1");
  assert.equal(view.reply, first + "\n\nPart 2\n\nDone.");
  assert.deepEqual(calls, [0, 200]);
});

test("a completed root can still have an active continuation", async () => {
  const f = mock("questionnaire");
  f.data.timeline.continuations = [{ continuation_id: "c", source_turn_id: "turn_1", continuation_turn_id: "turn_2", status: "retry_wait" }];
  const view = await f.read("turn_1");
  assert.equal(view.state, "working");
  assert.equal(view.turn_id, "turn_2");
  assert.equal(view.pending, null);
});

test("an older reply or materialization cannot take over the newer user turn", async () => {
  const f = mock("proposal", {
    read(path) {
      if (path.endsWith("/turns/new")) return { turn_id: "new", status: "queued" };
    },
  });
  f.data.proposal.materialization = { status: "working", turn_id: "old" };
  const message = (sequence_no, speaker, turn_id, content) => ({
    sequence_no, speaker, entry_type: "message", metadata: { turn_id }, content,
  });
  f.data.timeline.items.push(message(2, "user", "new", "Question"), message(3, "adcraft_video_agent", "old", "Other"));
  assert.equal((await f.read()).turn_id, "new");
  f.data.timeline.items.push(message(4, "adcraft_video_agent", "turn_1", "Reply"));
  const view = await f.read("turn_1");
  assert.equal(view.state, "ready");
  assert.equal(view.reply, "Reply");
});

test("automatic storyboards include planned image and video generations, with explicit counts or the server minimum", async () => {
  for (const [count, expected] of [[undefined, 3], [5, 5]]) {
    const f = mock("concept_choice", { mode: "automatic" });
    const session = f.data.timeline.guidance_session;
    session.goal.explicit_constraints = { duration_seconds: 39, storyboard_sequence_count: count };
    Object.assign(session.interaction.content, { capability_id: "storyboard_design", stage: "storyboard_grids" });
    Object.assign(f.data.proposal, { capability_id: "storyboard_design", proposal_kind: "storyboard" });
    const { pending } = await f.read();
    const result = await f.respond(pending, { choices: ["A"] });
    assert.equal(result.state, "needs_confirmation");
    assert.deepEqual(result.cost.items.map(i => [i.media, i.count]), [["image", expected], ["video", expected]]);
    assert.equal(f.posts.length, 0);
    assert.ok(result.warnings.length);
  }
});

test("an approved automatic storyboard or plan submitted twice concurrently has one receipt", async () => {
  for (const kind of ["concept_choice", "command_plan"]) {
    const f = mock(kind, { mode: "automatic" });
    if (kind === "concept_choice") {
      const session = f.data.timeline.guidance_session;
      Object.assign(session.interaction.content, { capability_id: "storyboard_design", stage: "storyboard_grids" });
      Object.assign(f.data.proposal, { capability_id: "storyboard_design", proposal_kind: "storyboard" });
    }
    const { pending } = await f.read();
    const quote = await f.respond(pending, kind === "concept_choice" ? { choices: ["A"] } : { action: "confirm" });
    assert.equal(quote.state, "needs_confirmation");
    const args = { ...quote.next[0].arguments, confirm_cost: true };
    const [first, second] = await Promise.all([answer(f.ctx, args), answer(f.ctx, { ...args })]);
    assert.equal(f.posts.length, 1, kind);
    assert.deepEqual(first, second);
  }
});

test("a reviewed storyboard can release a video in automatic mode and an advance or retry may resume video production", async () => {
  for (const [name, action] of [["media_review", "accept"], ["guidance_advance", "advance"], ["failed", "retry"]]) {
    const f = mock(name, { mode: "automatic" });
    f.data.timeline.guidance_session.journey.stage = "videos";
    if (name === "media_review") {
      Object.assign(f.workflow.nodes[0], { creative_role: "storyboard_sequence", node_type: "image" });
      f.workflow.nodes.push({ node_id: "node_clip", creative_role: "storyboard_video", node_type: "video", status: "draft" });
    }
    const { pending } = await f.read();
    const result = await f.respond(pending, { action });
    assert.equal(result.state, "needs_confirmation", action);
    assert.equal(result.cost.items[0].media, "video");
    assert.equal(f.posts.length, 0);
  }
});

test("a grid retry, replacement or requested run can unlock video even without a video draft yet", async () => {
  for (const action of ["retry", "replace", "run"]) {
    const f = mock(action === "run" ? "manual_node_run" : "media_review", { mode: "automatic" });
    Object.assign(f.workflow.nodes[0], { node_type: "image", creative_role: "storyboard_sequence", parameters: {} });
    const { pending } = await f.read();
    const result = await f.respond(pending, { action, text: action === "replace" ? ownWords : undefined });
    assert.equal(result.state, "needs_confirmation");
    assert.deepEqual(result.cost.items.map(i => i.media), ["image", "video"]);
    assert.equal(f.posts.length, 0);
  }
});

test("a message resuming stalled automatic storyboards needs consent before posting or uploading", async () => {
  for (const mode of ["manual", "automatic"]) {
    const f = mock("milestone_idle", { mode });
    const session = f.data.timeline.guidance_session;
    session.awaiting = null;
    Object.assign(session.journey, { stage: "storyboard_grids", stage_status: "failed" });
    const input = { message: ownWords, wait_seconds: 0, open: false };
    if (mode === "automatic") {
      const blocked = await chat(f.ctx, { ...input, references: ["missing.png"] });
      assert.equal(blocked.data.pending.actions[0].name, "open_canvas");
    }
    const { data } = await chat(f.ctx, input);
    if (mode === "automatic") {
      assert.equal(data.state, "needs_confirmation");
      assert.equal(f.posts.length, 0);
      assert.equal(data.next[0].tool, "adcraft_answer");
      await answer(f.ctx, { ...data.next[0].arguments, confirm_cost: true });
    }
    assert.equal(f.posts.length, 1);
    assert.equal(f.posts[0].json.text, ownWords);
  }
});

test("manual waits filter out active and ready nodes, and a later receipt closes a command", async () => {
  const f = mock("manual_node_run");
  f.data.timeline.guidance_session.awaiting.node_ids.push("node_done");
  f.workflow.nodes.push({ node_id: "node_done", node_type: "image", status: "ready" });
  assert.deepEqual((await f.read()).pending.node_ids, ["node_video"]);
  f.workflow.nodes[0].status = "working";
  assert.equal((await f.read()).state, "working");

  const g = mock("command_plan");
  g.data.timeline.items.push({ entry_type: "action_receipt", sequence_no: 2, metadata: {},
    action_receipt: { plan_id: "plan_video", status: "rejected", summary: "Declined." } });
  assert.equal((await g.read()).pending, null);
});

test("an edited waiting draft invalidates old generation consent", async () => {
  const f = mock("manual_node_run");
  const { pending } = await f.read();
  const result = await f.respond(pending, { action: "run" });
  f.workflow.nodes[0].revision++;
  const { data } = await answer(f.ctx, { ...result.next[0].arguments, confirm_cost: true });
  assert.notEqual(data.pending.id, pending.id);
  assert.equal(data.state, "needs_input");
  assert.equal(f.posts.length, 0);
});

test("a failed follow-up supersedes a completed root, and only turn-scoped failures allow retry", async () => {
  const f = mock("failed", {
    read(path) {
      if (path.endsWith("/turns/original")) return { turn_id: "original", status: "completed" };
    },
  });
  f.data.timeline.continuations = [{ source_turn_id: "original", continuation_turn_id: "turn_1", status: "failed" }];
  const retry = await f.read("original");
  assert.equal(retry.pending.kind, "failed_turn");
  assert.equal(retry.pending.actions[0].name, "retry");
  f.data.turn.actionable_failure.retry_scope = "execution";
  const review = await f.read("original");
  assert.equal(review.state, "failed");
  assert.equal(review.pending.actions[0].name, "open_canvas");
});

function failedMessage(code, message, retryable = false) {
  const data = structuredClone(fixtures.failed);
  const turn = {
    ...data.turn, turn_kind: "message", error_code: code, error_message: message, retryable,
    request: { text: ownWords, mentioned_node_ids: ["node_1"], mentioned_image_asset_ids: ["asset_a"] },
    actionable_failure: retryable ? data.turn.actionable_failure : { user_action: "none", retryable: false },
  };
  const item = { ...data.timeline.items[0], content: ownWords, speaker: "user", metadata: { turn_id: turn.turn_id } };
  delete item.actionable_failure;
  return { turn, timeline: { items: [item], next_cursor: 1, guidance_session: null } };
}

test("an applied receipt blocks replay even when its only text is an internal operation name", async () => {
  const f = mock("failed");
  Object.assign(f.data, failedMessage("agent_provider_timeout", "Timed out.", true));
  const receipt = {
    sequence_no: 2, entry_type: "action_receipt", content: "create_draft_node:create_targeted_draft",
    action_receipt: { status: "applied", action_id: "turn_1", created_node_ids: ["node_saved"] },
  };
  f.data.timeline.items.push(receipt);
  f.data.timeline.next_cursor = 2;
  const view = await f.read();
  assert.equal(view.pending, null);
  assert.equal(view.next[0].arguments.page, "canvas");
  assert.match(view.reply, /draft|canvas node/i);
  assert.doesNotMatch(view.reply, /create_targeted_draft/);
  receipt.action_receipt.action_id = "unrelated";
  assert.equal((await f.read()).pending.actions[0].name, "retry");
});

test("a failure that saved work keeps only a question the server still accepts", async () => {
  const f = mock("concept_choice");
  const { turn, timeline } = failedMessage("agent_runtime_failed", "Failed.");
  f.data.turn = turn;
  f.data.timeline.items.push({ ...timeline.items[0], sequence_no: 2 }, {
    sequence_no: 3, entry_type: "action_receipt", content: "Saved a cup design.",
    action_receipt: { status: "applied", action_id: turn.turn_id, created_node_ids: ["node_saved"] },
  });
  f.data.timeline.next_cursor = 3;
  const view = await f.read();
  assert.equal(view.pending.kind, "concept_choice");
  assert.match(view.reply, /Saved a cup design/);
  f.data.timeline.guidance_session.revision++;
  const moved = await f.read();
  assert.equal(moved.pending, null);
  assert.equal(moved.state, "failed");
  assert.equal(moved.next[0].arguments.page, "canvas");
});

test("an open question is answerable again as soon as its session revision matches", async () => {
  for (const kind of ["questionnaire", "concept_choice", "media_review", "reference_source", "product_source", "brand_form"]) {
    const f = mock(kind);
    const { pending } = await f.read();
    const session = f.data.timeline.guidance_session;
    session.revision++;
    const blocked = await f.respond(pending, { choices: ["A"] });
    assert.deepEqual(blocked.pending.actions.map(a => a.name), ["open_canvas"], kind);
    assert.match(blocked.reply, /stuck/i);
    assert.equal(f.posts.length, 0);
    session.interaction.expected_session_revision = session.revision;
    if (kind === "product_source") {
      const current = (await f.read()).pending;
      assert.notEqual(current.id, pending.id);
      assert.deepEqual(current.actions.map(a => a.name), ["generate"]);
      assert.match(current.prompt, /requirements.*changed/i);
      await assert.rejects(f.respond(current, { action: "upload", files: ["missing.png"] }), { code: "invalid_answer" });
      assert.equal(f.posts.length, 0);
      session.interaction.content.expected_guidance_revision = session.revision;
    }
    assert.deepEqual((await f.read()).pending, pending);
  }
});

test("a missing default explains Agent setup and offers the exact chat again in the same project", async () => {
  const { turn, timeline } = failedMessage("model_default_not_configured", "No installation default is configured for this node type.");
  const f = mock("failed", {
    accepted: { turn_id: turn.turn_id },
    read(path) {
      if (path.endsWith("/turns/turn_1")) return turn;
      if (path.endsWith("/timeline")) return timeline;
    },
  });
  const input = { message: ownWords, open: false, wait_seconds: 7, mention_node_ids: ["node_1"], references: ["asset_a"] };
  const { summary, data } = await chat(f.ctx, input);
  assert.equal(data.state, "failed");
  assert.equal(data.error_code, turn.error_code);
  assert.match(summary, /text model/i);
  assert.match(data.reply, /API Space/);
  assert.match(data.reply, /provider key/i);
  assert.match(data.reply, /default text model.*Agent/i);
  assert.match(data.reply, /send.*again/i);
  assert.deepEqual(data.next.map(n => n.tool), ["adcraft_open", "adcraft_chat"]);
  assert.deepEqual(data.next[0].arguments, { page: "models" });
  assert.deepEqual(data.next[1].arguments, { ...input, project_id: project.id });
  assert.equal(f.posts.length, 1);
  assert.doesNotMatch(JSON.stringify(data), /turn_1|open_canvas/);
});

test("model and credential failures read later keep only the original chat fields needed for resending", async () => {
  for (const code of ["model_default_not_configured", "model_not_found", "model_selection_invalid", "model_unavailable",
    "model_capability_mismatch", "model_adapter_unavailable", "model_conformance_required", "model_conformance_revoked",
    "agent_model_incompatible", "agent_model_policy_mismatch", "agent_model_unavailable", "agent_model_capability_mismatch",
    "structured_llm_unavailable", "model_automatic_policy_unsupported", "provider_credentials_missing", "provider_credentials_invalid"]) {
    const f = mock("failed");
    Object.assign(f.data, failedMessage(code, "Internal details."));
    f.data.turn.request.video_skill_run_id = "run_private";
    const view = await f.read();
    assert.equal(view.error_code, code);
    assert.equal(view.next[0].arguments.page, "models");
    assert.deepEqual(view.next[1].arguments, {
      project_id: project.id, message: ownWords, mention_node_ids: ["node_1"], references: ["asset_a"],
    });
    if (code.endsWith("_missing")) assert.match(view.reply, /key.*missing|no provider key/i);
    if (code.endsWith("_invalid") && code.startsWith("provider")) assert.match(view.reply, /reject|invalid/i);
    assert.doesNotMatch(JSON.stringify(view), /run_private|Internal details/);
  }
});

test("ordinary failed turns preserve a useful reason and explain how to proceed without retry", async () => {
  const f = mock("failed");
  const reason = "The selected image is too small. Choose an image at least 512 pixels wide.";
  Object.assign(f.data, failedMessage("asset_media_incompatible", reason));
  const view = await f.read();
  assert.equal(view.error_code, "asset_media_incompatible");
  assert.ok(view.reply.includes(reason));
  assert.match(view.reply, /change|edit|adjust/i);
  assert.match(view.reply, /send.*again/i);
  assert.equal(view.next[0].tool, "adcraft_chat");
  assert.equal(view.next[0].arguments.message, ownWords);
  assert.equal(view.next[0].arguments.project_id, project.id);
});

test("raw errors and failed timeline text cannot disclose keys, traces or internal identifiers", async () => {
  for (const detail of ["Traceback (most recent call last):\n  File \"private.py\", line 5",
    "Unauthorized. Bearer hiddenValue", "Failed with sk-privateInput", "Missing node_private",
    "Request failed for 7ce07fe2-8ded-4bcc-b6a7-c7165ac2a568", "API_KEY=privateValue",
    "Provider key: privateValue", "Error at /private/path.py:12", "Trace ID: privateValue"]) {
    const f = mock("failed");
    f.data.turn.error_message = detail;
    f.data.timeline.items[0].content = detail;
    const view = await f.read();
    assert.equal(view.error_code, "gateway_timeout");
    assert.match(view.reply, /time/i);
    assert.equal(view.pending.actions[0].name, "retry");
    assert.doesNotMatch(JSON.stringify(view), /private|hiddenValue|Bearer|7ce07fe2|turn_1|Traceback/i);
  }
});

test("provider balance and human timing advice survive a failed turn without asking for credentials", async () => {
  const f = mock("failed");
  Object.assign(f.data, failedMessage("agent_provider_insufficient_balance", "Insufficient credits."));
  const balance = await f.read();
  assert.match(balance.reply, /credit.*top up/i);
  assert.doesNotMatch(balance.reply, /key/i);
  assert.equal(balance.next[0].arguments.page, "models");
  const timing = "New generation segments must be whole seconds, 4-15 seconds each, and cover the confirmed total.";
  Object.assign(f.data, failedMessage("agent_structured_output_invalid", timing, true));
  const view = await f.read();
  assert.ok(view.pending.prompt.includes(timing));
  assert.equal(view.pending.actions[0].name, "retry");
  assert.equal(view.error_code, "agent_structured_output_invalid");
});

test("a rejected retry cannot revoke a newer turn's retry", async () => {
  const f = mock("failed", {
    post(path, options, data) {
      data.turn.turn_id = "turn_new";
      data.timeline.items[0].metadata.turn_id = "turn_new";
      throw new AdcraftError("chat_turn_not_retryable", "Retry refused", { status: 409 });
    },
  });
  const { pending } = await f.read();
  const result = await f.respond(pending, { action: "retry" });
  assert.notEqual(result.pending.id, pending.id);
  assert.equal(result.pending.actions[0].name, "retry");
  assert.equal(f.posts.length, 1);
});

test("temporary provider failures explain when to resend even if the server disallows retry", async () => {
  for (const [code, reason] of [["structured_llm_rate_limited", /rate limit/i],
    ["structured_llm_provider_overloaded", /busy|overloaded/i], ["structured_llm_timeout", /timed out/i],
    ["agent_provider_timeout", /timed out/i], ["agent_provider_transport_failed", /provider/i],
    ["agent_deadline_exceeded", /time/i], ["agent_runtime_unavailable", /unavailable/i]]) {
    const f = mock("failed");
    Object.assign(f.data, failedMessage(code, code));
    const view = await f.read();
    assert.equal(view.error_code, code);
    assert.match(view.reply, reason);
    assert.match(view.reply, /wait|later/i);
    assert.match(view.reply, /send.*again/i);
    assert.equal(view.next[0].tool, "adcraft_chat");
  }
});

test("a refused turn retry never offers the same retry again, even if the read still says retryable", async () => {
  const f = mock("failed", {
    post() { throw new AdcraftError("chat_turn_not_retryable", "Retry refused", { status: 409 }); },
  });
  Object.assign(f.data, failedMessage("agent_provider_timeout", "Agent provider request timed out.", true));
  const { pending } = await f.read();
  const result = await f.respond(pending, { action: "retry" });
  assert.equal(result.state, "failed");
  assert.equal(result.error_code, "agent_provider_timeout");
  assert.equal(result.next[0].tool, "adcraft_chat");
  assert.match(result.reply, /send.*again/i);
  assert.ok(!result.pending?.actions.some(a => a.name === "retry"));
  assert.equal(f.posts.length, 1);
});

test("the editing handoff checks the canvas for generation and export only while the film is unfinished", async () => {
  const f = mock("failed");
  const { timeline, turn } = f.data;
  turn.status = "completed";
  const session = timeline.guidance_session;
  Object.assign(session.journey, { stage: "editing", stage_status: "ready" });
  Object.assign(session.completion, { authoring: "ready", editing_preparation: "prepared" });
  const reply = "The Editing node is ready with the Ready Videos and BGM.";
  timeline.items[0].content = reply;
  timeline.items[0].metadata.status = "completed";
  const view = await f.read();
  assert.equal(view.state, "ready");
  assert.equal(view.reply, "");
  assert.equal(view.pending, null);
  assert.deepEqual(view.next.map(n => n.tool), ["adcraft_canvas"]);
  assert.deepEqual(view.next[0].arguments, { project_id: project.id });
  assert.match(view.next[0].why, /draft/i);
  assert.match(view.next[0].why, /export/i);
  for (const status of ["queued", "exporting", "completed"]) {
    session.completion.export_status = status;
    assert.equal((await f.read()).next, undefined);
  }
  Object.assign(session.completion, { export_status: "not_started", delivery: "ready" });
  session.status = "completed";
  assert.equal((await f.read()).next, undefined);
  timeline.guidance_session = null;
  assert.equal((await f.read()).next, undefined);
  assert.equal(f.posts.length, 0);
});

test("answering the music question leads to a canvas check, without starting a run", async () => {
  const receipt = "The selected concept is now an editable Draft.";
  const reply = "The Editing node is ready with the Ready Videos and BGM.";
  const f = mock("concept_choice", {
    read(path) {
      if (f.posts.length && path.endsWith("/timeline")) return {
        guidance_session: {
          journey: { stage: "editing", stage_status: "ready" },
          completion: { editing_preparation: "prepared", export_status: "not_started", delivery: "not_ready" },
        },
        items: [
          { entry_type: "action_receipt", content: receipt, sequence_no: 2, action_receipt: { status: "applied" } },
          { entry_type: "message", speaker: "adcraft_video_agent", content: reply,
            metadata: { turn_id: "turn_next" }, sequence_no: 3 },
        ],
        next_cursor: 3,
      };
    },
  });
  f.data.proposal.proposal_kind = "bgm";
  const { pending } = await f.read();
  assert.match(pending.title, /background music/i);
  const data = await f.respond(pending, { action: "select", choices: ["A"] });
  assert.equal(data.state, "ready");
  assert.equal(data.reply, receipt);
  assert.equal(data.next[0].tool, "adcraft_canvas");
  assert.deepEqual(data.next[0].arguments, { project_id: project.id });
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].path, /interactions\/.*\/submit$/);
});
