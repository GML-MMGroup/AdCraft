import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { newIdempotencyKey } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { answer, chat, readDirector } from "../../adcraft/skills/adcraft/scripts/lib/ops/director.mjs";
import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";

async function recordSelections(ctx) {
  const api = await ctx.getApi();
  const message = "Make an iced soda advert.\nKeep the line “冰凉” unchanged.";
  const { data: intake } = await chat(ctx, { message, open: false, wait_seconds: 5 });
  assert.equal(intake.state, "needs_input");
  assert.match(intake.reply, /Choose the total advertisement duration/);
  assert.equal(intake.pending.kind, "questionnaire");
  assert.match(intake.pending.how_to_answer, /requested duration.*recommended/i);
  assert.equal(intake.pending.questions[0].options.find((o) => o.key === "A").label, "15 seconds");
  const base = `/api/v2/workflows/${intake.project.workflow_id}`;
  const common = { project_id: intake.project.id, wait_seconds: 5 };
  const duration = { ...common, pending_id: intake.pending.id, action: "answer", choices: ["A"] };
  const { data: concept } = await answer(ctx, duration);
  assert.equal(concept.state, "needs_input");
  assert.equal(concept.pending.kind, "concept_choice");
  assert.match(concept.pending.title, /world setting/i);
  assert.equal(concept.pending.questions[0].options.find((o) => o.key === "B").label, "Option 2");

  const { data: session } = await api.get(`${base}/creative-session`);
  assert.equal(session.goal.summary, message);
  assert.equal(session.goal.explicit_constraints.duration_seconds, 15);
  assert.equal((await readDirector(ctx, intake.project)).reply, concept.reply);
  const option = session.interaction.content.options[1];
  const timeline = async () => (await api.get(`${base}/chat/timeline`)).data.items;
  const proposal = (await timeline()).findLast((i) => i.entry_type === "concept_proposal");
  assert.ok(concept.reply.includes(proposal.content), "The director's proposal should appear in the reply");

  // Simulate another host answering an old card after it has already been closed.
  const { data: stale } = await answer(ctx, { ...duration, choices: ["C"] });
  assert.equal(stale.pending.id, concept.pending.id);

  const { data: result } = await answer(ctx, {
    ...common, pending_id: concept.pending.id, action: "select", choices: ["B"],
  });
  assert.equal(result.state, "needs_input");
  assert.equal(result.pending.kind, "product_source");
  assert.doesNotMatch(result.reply, /Run the current Drafts|Choose a main product image/);
  const { data: current } = await api.get(`${base}/creative-session`);
  assert.equal(current.goal.explicit_constraints.duration_seconds, 15);
  assert.equal(current.journey.stage, "product");
  const { data: workflow } = await api.get(base);
  assert.equal(workflow.nodes.length, 1);
  assert.equal(workflow.nodes[0].creative_role, "world_setting");
  assert.equal(workflow.nodes[0].parameters.source_option_id, option.option_id);
  const receipt = (await timeline()).findLast((i) => i.entry_type === "action_receipt");
  assert.equal(receipt.action_receipt.status, "applied");
  assert.equal(receipt.action_receipt.proposal_option_id, option.option_id);
  assert.ok(result.reply.includes(receipt.content), "The applied selection should be reported");

  const { data: design } = await answer(ctx, {
    ...common, pending_id: result.pending.id, action: "generate",
  });
  assert.equal(design.pending.kind, "concept_choice");
  assert.match(design.pending.title, /product/i);
  const { data: props } = await answer(ctx, {
    ...common, pending_id: design.pending.id, action: "select", choices: ["B"],
  });
  assert.equal(props.pending.kind, "concept_choice");
  assert.match(props.pending.title, /prop/i);
  assert.notEqual(props.pending.id, design.pending.id);
  const { data: updated } = await api.get(base);
  const products = updated.nodes.filter((node) => node.creative_role === "product");
  assert.deepEqual(products.map((node) => node.status), ["draft", "draft"]);
  assert.equal((await api.get(`${base}/creative-session`)).data.journey.stage, "props");

  const { data: count } = await answer(ctx, {
    ...common, pending_id: props.pending.id, action: "select", choices: ["A"],
  });
  assert.equal(count.pending.questions[0].options[1].label, "1 character");
  const { data: scene } = await answer(ctx, {
    ...common, pending_id: count.pending.id, action: "answer", choices: ["A"],
  });
  assert.equal(scene.pending.kind, "product_source");
  assert.ok(scene.pending.actions.some(a => a.name === "open_canvas"));
  assert.equal(scene.next, undefined, "An optional library picker should not interrupt chat");
}

async function alternateDirection(ctx, action) {
  const api = await ctx.getApi();
  const { data: intake } = await chat(ctx, { message: "Make a soda advert.", open: false, wait_seconds: 5 });
  const base = `/api/v2/workflows/${intake.project.workflow_id}`;
  const respond = async ({ pending }, action, text) => (await answer(ctx, {
    project_id: intake.project.id, pending_id: pending.id, action, text, wait_seconds: 5,
  })).data;
  const concept = await respond(intake, "custom", "21");
  assert.equal(concept.pending.kind, "concept_choice");
  if (action === "defer") {
    assert.ok(!concept.pending.actions.some(a => a.name === "defer"));
    await assert.rejects(respond(concept, action), { code: "invalid_answer" });
    assert.equal((await readDirector(ctx, intake.project)).pending.id, concept.pending.id);
    return;
  }
  const direction = "Red can.\nKeep this line.";
  const next = await respond(concept, action, ["custom", "revise"].includes(action) ? direction : undefined);
  const { data: session } = await api.get(`${base}/creative-session`);
  assert.equal(session.goal.explicit_constraints.duration_seconds, 21);
  assert.notEqual(next.pending?.id, concept.pending.id);
  if (action === "revise") {
    assert.equal(next.pending.kind, "concept_choice");
  } else if (action === "exclude") {
    assert.equal(next.pending.kind, "milestone_idle");
    assert.equal((await respond(next, "advance")).pending.kind, "product_source");
  } else {
    assert.equal(next.pending.kind, "product_source");
    const { data: workflow } = await api.get(base);
    assert.equal(workflow.nodes[0].creative_role, "world_setting");
    if (action === "custom") assert.equal(workflow.nodes[0].summary_prompt, direction);
  }
}

async function uploadProduct(ctx) {
  const { data: start } = await chat(ctx, { message: "Plan an iced tea ad.", open: false, wait_seconds: 6 });
  const respond = async ({ pending }, input) => (await answer(ctx, {
    project_id: start.project.id, pending_id: pending.id, wait_seconds: 6, ...input,
  })).data;
  const concept = await respond(start, { choices: ["A"] });
  const main = await respond(concept, { choices: ["A"] });
  assert.equal(main.pending.kind, "product_source");
  const views = await respond(main, { action: "upload", files: ctx.files.slice(0, 1) });
  assert.equal(views.pending.kind, "product_source");
  assert.notEqual(views.pending.id, main.pending.id);
  await respond(views, { action: "upload", files: ctx.files.slice(1) });
  const api = await ctx.getApi();
  const { data } = await api.get(`/api/v2/workflows/${start.project.workflow_id}`);
  const node = data.nodes.find(n => n.metadata.source_input_kind === "multiview");
  assert.equal(node.execution_mode, "source_only");
  assert.equal(node.status, "ready");
  const inputs = node.metadata.provenance.ordered_inputs;
  assert.equal(inputs.length, 2);
  assert.notEqual(inputs[0].asset_id, inputs[1].asset_id);
}

async function productQuestion(ctx) {
  const { data: start } = await chat(ctx, { message: "Make an iced soda advert.", open: false, wait_seconds: 5 });
  const respond = async ({ pending }, input) => (await answer(ctx, {
    project_id: start.project.id, pending_id: pending.id, wait_seconds: 5, ...input,
  })).data;
  const concept = await respond(start, { choices: ["A"] });
  const main = await respond(concept, { choices: ["B"] });
  const design = await respond(main, { action: "generate" });
  return { project: start.project, design, respond, api: await ctx.getApi(), base: `/api/v2/workflows/${start.project.workflow_id}` };
}

async function reviseProduct(ctx) {
  const { design, respond, api, base } = await productQuestion(ctx);
  const text = "  A silver can with a red logo.\nKeep the line “冰凉” unchanged.  ";
  assert.equal(design.pending.questions[0].allows_text, false);
  assert.ok(!design.pending.actions.some(a => a.name === "custom"));
  assert.equal(design.pending.actions.filter(a => a.name === "revise").length, 1);
  assert.match(design.pending.how_to_answer, /revise.*exact words/i);
  await assert.rejects(respond(design, { action: "custom", text }), { code: "invalid_answer" });
  const revised = await respond(design, { action: "revise", text });
  assert.equal(revised.pending.kind, "concept_choice");
  assert.match(revised.pending.title, /product/i);
  assert.notEqual(revised.pending.id, design.pending.id);
  const { data: session } = await api.get(`${base}/creative-session`);
  const { data: proposal } = await api.get(`${base}/chat/proposals/${session.interaction.content.proposal_id}`);
  const { data: turn } = await api.get(`${base}/chat/turns/${proposal.turn_id}`);
  assert.equal(turn.request.action.instruction, text);
  const products = async () => (await api.get(base)).data.nodes.filter(n => n.creative_role === "product");
  assert.equal((await products()).length, 0);
  const props = await respond(revised, { action: "select", choices: ["A"] });
  assert.match(props.pending.title, /prop/i);
  assert.equal((await products()).length, 2);
}

async function existingCustomProduct(ctx) {
  const { project, api, base } = await productQuestion(ctx);
  const { data: { interaction } } = await api.get(`${base}/creative-session`);
  const text = "A silver can with a red logo.";
  // Simulate an older client committing the main draft before its follow-up fails.
  await api.post(interaction.submit_path, {
    json: {
      submission_kind: "concept_choice", action: "custom", option_id: null, custom_text: text,
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
    },
    idempotencyKey: newIdempotencyKey("legacy"),
  });
  const { data: workflow } = await api.get(base);
  const drafts = workflow.nodes.filter(n => n.creative_role === "product");
  assert.equal(drafts[0].summary_prompt, text);
  const { data: timeline } = await api.get(`${base}/chat/timeline`);
  const latest = timeline.continuations.at(-1);
  const current = await readDirector(ctx, project);
  if (latest.status === "failed") {
    const { data: turn } = await api.get(`${base}/chat/turns/${latest.continuation_turn_id}`);
    assert.equal(turn.error_code, "proposal_option_not_found");
    assert.equal(current.state, "failed");
    assert.equal(current.error_code, turn.error_code);
    assert.match(current.reply, /draft/i);
    assert.match(current.reply, /canvas/i);
    assert.doesNotMatch(current.reply, /repeat|again|retry/i);
    if (current.pending) assert.deepEqual(current.pending.actions.map(a => a.name), ["open_canvas"]);
    else assert.deepEqual(current.next[0].arguments, { page: "canvas", project_id: project.id });
    assert.ok(!current.next?.some(step => step.tool === "adcraft_chat"));
  } else {
    assert.equal(current.state, "needs_input");
  }
}

test("Director with in-process FastAPI and scripted guided production", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async (t) => {
  const ctx = await testContext(t);
  const api = await ctx.getApi();
  // Share bootstrap and migrations, keeping each conversation in its own project.
  assert.equal((await api.get("/api/v2/health")).data.service, "AdCraft");
  await t.test("a failed intake can be recovered from the server without replaying the message", async () => {
    const input = { message: "Plan an ad without a default model.", open: false, wait_seconds: 5 };
    const { data } = await chat({ ...ctx, session: { project: null } }, input);
    assert.equal(data.error_code, "model_default_not_configured");
    assert.deepEqual(data.next[0].arguments, { page: "models" });
    assert.deepEqual(data.next[1].arguments, { ...input, project_id: data.project.id });
    const current = await readDirector(ctx, data.project);
    assert.equal(current.state, "failed");
    assert.equal(current.next[1].arguments.message, input.message);
    const { data: timeline } = await api.get(`/api/v2/workflows/${data.project.workflow_id}/chat/timeline`);
    assert.equal(timeline.items.filter(item => item.speaker === "user").length, 1);
  });
  await t.test("record duration, world setting and product direction", () => recordSelections(ctx));
  await t.test("upload product main and ordered multiview files", () => uploadProduct({
    ...ctx, session: { project: null, lastNodeIds: [] },
  }));
  await t.test("revise the product direction in the user's own words before choosing an option", () => reviseProduct({
    ...ctx, session: { project: null, lastNodeIds: [] },
  }));
  await t.test("a previously committed custom product draft can be inspected without repeating the choice", () =>
    existingCustomProduct({ ...ctx, session: { project: null, lastNodeIds: [] } }));
});

// Give the independent world-setting cases their own database and Python process lifetime.
test("Director world-setting actions with in-process FastAPI", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async (t) => {
  const ctx = await testContext(t);
  for (const action of ["custom", "defer", "exclude", "delegate", "revise"]) {
    await t.test(`world setting via ${action}`, () => alternateDirection({
      ...ctx, session: { project: null, lastNodeIds: [] },
    }, action));
  }
});
