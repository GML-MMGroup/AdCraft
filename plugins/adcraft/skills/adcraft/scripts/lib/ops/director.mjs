import { setTimeout as sleep } from "node:timers/promises";

import { AdcraftError, toAdcraftError } from "../errors.mjs";
import { newIdempotencyKey } from "../http.mjs";
import { answerAction, answerRequest, storyboardResume } from "../interactions.mjs";
import { answerCost } from "../interactions/cost.mjs";
import { brandRequest } from "../interactions/brand.mjs";
import { safeCode } from "../interactions/failures.mjs";
import { directorSnapshot, workflowPath } from "../interactions/timeline.mjs";
import { agreed } from "../models.mjs";
import { titleFrom } from "../title.mjs";
import { DEFAULT_WAIT_SECONDS } from "../tools.mjs";
import { loadWorkflow, mutateWorkflow } from "../workflow.mjs";
import { admission, finishRun, missingReferences } from "./draw.mjs";
import { supervisor } from "./codex-work.mjs";
import { resolveProject, showCanvas } from "./projects.mjs";
import { isId, localMedia, resolveReferences } from "./references.mjs";

function checkCancelled(ctx) {
  if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
}

export async function readDirector(ctx, project, { turnId } = {}) {
  checkCancelled(ctx);
  return (await directorSnapshot(ctx, project, { turnId })).view;
}

async function rememberResults(ctx, project, lastNodeIds, api) {
  ctx.session.lastNodeIds = lastNodeIds;
  try {
    api ??= await ctx.getApi();
    await ctx.state.remember(api.origin, { project, lastNodeIds });
    return [];
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return ["Could not update generation history. Choose a node explicitly for any redraw."];
  }
}

// An accepted message or answer supersedes the latest results, even if we never see what came of it.
function noteAccepted(ctx, project, api) {
  ctx.session.accepted++;
  return rememberResults(ctx, project, [], api);
}

async function send(ctx, project, path, options) {
  const api = await ctx.getApi();
  checkCancelled(ctx);
  try {
    return await api.post(path, { ...options, signal: ctx.signal });
  } catch (error) {
    // Unless AdCraft refused the request, the director may have acted. The web server answers 500 for a lost reply.
    const refused = error.status >= 300 && error.status < 500;
    // After a cancellation getApi() would refuse a fresh lookup.
    if (!refused) await noteAccepted(ctx, project, api).catch(() => {});
    throw error;
  }
}

function result(project, view, summary, openCanvas = false) {
  const data = { project, ...view };
  if (!data.turn_id) delete data.turn_id;
  if (data.state === "working") {
    const args = { project_id: project.id };
    if (data.turn_id) args.turn_id = data.turn_id;
    data.next = [{ tool: "adcraft_wait", arguments: args, why: "Wait for the director to finish." }];
  } else if (openCanvas || (!data.next && data.pending?.actions[0]?.name === "open_canvas")) {
    data.next = [{ tool: "adcraft_open", arguments: { project_id: project.id, page: "canvas" },
      why: "Inspect the current step on the canvas." }];
  }
  const messages = {
    working: "The director is still working. Continue with adcraft_wait.",
    needs_input: data.pending?.kind === "stuck" ? data.reply : "The director needs a decision from the user.",
    failed: data.reply,
    ready: data.next?.[0].tool === "adcraft_canvas" ? "Check the canvas for drafts to generate before exporting the film."
      : data.next?.[0].tool === "adcraft_chat" ? data.reply
      : data.reply ? "The director replied." : "The director finished this step.",
  };
  return { summary: summary ?? messages[view.state], data };
}

function withWarnings(response, warnings) {
  if (warnings.length) response.data.warnings = [...new Set([...(response.data.warnings ?? []), ...warnings])];
  return response;
}

function confirmation(project, input, pending, { cost, costId, estimate }) {
  const changed = input.cost_id !== undefined && input.cost_id !== costId;
  return {
    summary: changed ? "The plan changed since the user agreed. Ask for approval again before generating media."
      : "This answer can start media generation. Ask for the user’s approval before continuing.",
    data: {
      state: "needs_confirmation", project, pending, cost,
      ...(estimate && { warnings: ["AdCraft has not finished planning the media. The final number and length of clips may change."] }),
      next: [{ tool: "adcraft_answer",
        arguments: { ...input, project_id: project.id, pending_id: pending.id, confirm_cost: true, cost_id: costId },
        why: cost.billed_by.length ? "Repeat this answer only after the user approves generation and any provider charges."
          : "Confirm with the user that a free placeholder test is wanted." }],
    },
  };
}

async function follow(ctx, project, accepted, deadline, { after, background = false, chatInput, submitted } = {}) {
  const turnId = accepted.turn_id;
  const continuationId = accepted.continuation_id;
  let view = { state: "working", pending: null, reply: "", turn_id: turnId };
  let failure;
  let first = true;
  for (;;) {
    checkCancelled(ctx);
    try {
      const snapshot = await directorSnapshot(ctx, project, {
        turnId, continuationId, after, chatInput, deadline: deadline + 2000,
      });
      view = snapshot.view;
      failure = snapshot.failure;
      if (submitted && view.pending?.id === submitted.id && !failure?.retry && (failure || view.error_code)) {
        return refused(project, view, submitted);
      }
      if (snapshot.runIds?.length) {
        const partial = view.error_code === "run_queue_failed";
        return withWarnings({
          summary: partial ? view.reply : "The plan was applied. Check the generation results with adcraft_wait.",
          data: { project, ...view, state: partial ? "partial" : "working" },
        }, await rememberResults(ctx, project, snapshot.runIds));
      }
      // Brand publication and media acceptance run after the receipt, outside the continuation queue.
      if (first && background && view.state === "ready" && !view.reply) view.state = "working";
    } catch (error) {
      if (error.code === "cancelled" || ctx.signal?.aborted) throw toAdcraftError(error);
      if (!["timeout", "adcraft_unreachable"].includes(error.code) && !error.retryable) throw error;
      const summary = "AdCraft accepted the request, but progress is unavailable. Check with adcraft_wait before resubmitting.";
      return result(project, view, summary);
    }
    first = false;
    const remaining = deadline - Date.now();
    if (view.state !== "working" || remaining <= 0) break;
    ctx.progress("Waiting for the AdCraft director.");
    try {
      await sleep(Math.min(1100, remaining), undefined, { signal: ctx.signal ?? undefined });
    } catch (error) {
      throw toAdcraftError(error);
    }
  }
  const response = result(project, view, failure?.reason);
  if (accepted.created_node_ids?.length) response.data.created_node_ids = accepted.created_node_ids;
  return response;
}

async function checkStoryboardResume(ctx, project, input) {
  const api = await ctx.getApi();
  const { data: { guidance_session: session } } = await api.get(`${workflowPath(project)}/chat/timeline`, {
    query: { limit: 1 }, signal: ctx.signal, timeoutMs: 15_000,
  });
  const canvasOnly = Boolean(input.mention_node_ids?.length || input.references?.length || input.message.length > 8000);
  const pending = storyboardResume(session, canvasOnly);
  if (!pending) return null;
  const { workflow } = await loadWorkflow(api, project.workflow_id);
  const view = { state: "needs_input", pending, reply: "" };
  const cost = await answerCost(ctx, project, { session, view }, workflow, "message");
  if (!cost?.needsConfirmation) return null;
  if (canvasOnly) return result(project, view, "The message was not sent. Review this step on the project canvas.");
  return confirmation(project, {
    pending_id: pending.id, action: "message", text: input.message, wait_seconds: input.wait_seconds ?? DEFAULT_WAIT_SECONDS,
  }, pending, cost);
}

// An unusable file must not leave an empty project behind.
async function checkImages(ctx, files = []) {
  for (const file of files) {
    if (isId(file)) continue;
    const { media } = await localMedia(ctx, file, { imagesOnly: true });
    if (media.mediaType !== "image") throw new AdcraftError("unsupported_reference", "Use an image file for this reference.");
  }
}

export async function chat(ctx, input) {
  checkCancelled(ctx);
  const deadline = Date.now() + (input.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
  if (!input.message.trim()) throw new AdcraftError("empty_message", "Write a message for the director.");
  const mentions = new Set(input.mention_node_ids);
  const images = new Set();
  if (mentions.size > 16) throw new AdcraftError("too_many_mentions", "Mention at most 16 nodes in one message.");
  let project;
  if (input.project_id || ctx.session.project) {
    try {
      project = await resolveProject(ctx, input.project_id);
    } catch (error) {
      if (error.code !== "no_project") throw error;
    }
  }
  if (project) {
    const local = await supervisor(ctx, project);
    if (local) return local;
    const decision = await checkStoryboardResume(ctx, project, input);
    if (decision) return decision;
  }
  await checkImages(ctx, input.references);
  project ??= await resolveProject(ctx, undefined, { create: { name: titleFrom(input.message) } });
  const references = await resolveReferences(ctx, project, input.references);
  for (const ref of references) {
    if (ref.node_id) mentions.add(ref.node_id);
    else if (ref.media_type === "image") images.add(ref.asset_id);
    else throw new AdcraftError("unsupported_reference", "Chat accepts image files and canvas nodes. Mention a video or audio node by ID.");
  }
  if (mentions.size > 16) throw new AdcraftError("too_many_mentions", "Mention at most 16 nodes in one message.");
  // As in the composer, a running turn doesn't block another message. Follow the newly accepted ID.
  const { data } = await send(ctx, project, `${workflowPath(project)}/chat/messages`, {
    json: { text: input.message, mentioned_node_ids: [...mentions], mentioned_image_asset_ids: [...images] },
    idempotencyKey: newIdempotencyKey("chat"), timeoutMs: Math.max(2000, deadline - Date.now()),
  });
  const warnings = await noteAccepted(ctx, project);
  // Open the canvas before waiting, so the user can watch the director work.
  if (input.open !== false) warnings.push(...await showCanvas(ctx, project));
  return withWarnings(await follow(ctx, project, data, deadline, { chatInput: input }), warnings);
}

function changed(project, view) {
  return result(project, view, "The question changed or was already answered. Here is the current director state.");
}

function refused(project, view, pending, error) {
  const retry = pending?.kind === "brand_retry" && view.pending?.kind === "brand_retry";
  if (!retry && view.pending?.id !== pending?.id) return changed(project, view);
  const reply = retry ? "AdCraft could not load the next brand question. Your choices are saved. Check the project canvas."
    : "AdCraft did not accept this answer. Review the question on the project canvas.";
  const error_code = view.error_code ?? safeCode(error?.code);
  return result(project, { state: "failed", pending: null, reply, ...(error_code && { error_code }) }, reply, true);
}

function isStale({ status, code }) {
  // Several server conflict codes currently fall through to HTTP 503.
  return status === 412 || /_stale$|_revision_conflict$|_already_(applied|resolved|retried)$/.test(code)
    || ["guided_interaction_submission_conflict", "guided_action_no_effect", "guided_action_superseded",
      "guided_reference_source_kind_invalid", "guided_reference_source_target_invalid", "brand_stage_action_mismatch",
      "guided_product_input_already_committed", "guided_product_stage_invalid", "decision_bundle_closed",
      "proposal_not_pending", "proposal_materialization_conflict", "chat_turn_not_failed", "chat_turn_not_retryable",
      "chat_turn_superseded", "chat_turn_retry_in_progress", "guidance_advance_not_available",
      "guidance_advance_blocked_by_failed_turn", "active_continuation_conflict", "journey_action_in_progress",
      "agent_command_confirmation_invalidated"].includes(code)
    || (status === 404 && /interaction|proposal|bundle|plan|guided_action|chat_turn/.test(code));
}

function checkPlanInputs(project, { workflow, runs }, repeat) {
  // Only run the missing sources. The targets belong to the unconfirmed plan.
  const missing = missingReferences(workflow, project, runs, repeat);
  if (!missing) return null;
  if (missing.data.nodes.some(n => n.id.startsWith("draft:"))) {
    const reply = "This plan creates a reference but never generates it. Review the plan on the canvas and ask the director to generate the reference first.";
    return result(project, { state: "needs_input", pending: null, reply }, reply, true);
  }
  const reply = "The plan is still open. Confirm it once the missing references are ready.";
  return { summary: missing.summary + " " + reply, data: { ...missing.data, reply } };
}

async function finishWaiting(ctx, project, input, outcome, start, pending) {
  const response = await finishRun(ctx, project, input, outcome, start);
  if (response.data.state === "ready") {
    let view;
    try {
      view = await readDirector(ctx, project);
    } catch (error) {
      if (error.code === "cancelled" || ctx.signal?.aborted) throw error;
      (response.data.next ??= []).push({ tool: "adcraft_wait", arguments: { project_id: project.id },
        why: "Check the director’s next step." });
      return withWarnings(response, ["The result is ready, but AdCraft could not read the director’s next step."]);
    }
    if (view.pending?.id !== pending.id) {
      const updated = result(project, view);
      return { ...updated, images: response.images, data: { ...response.data, ...updated.data } };
    }
  }
  return response;
}

export async function answer(ctx, input) {
  checkCancelled(ctx);
  const start = Date.now();
  const deadline = start + (input.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
  const project = await resolveProject(ctx, input.project_id);
  const local = await supervisor(ctx, project);
  if (local) return local;
  const api = await ctx.getApi();
  const key = newIdempotencyKey("answer");
  const runInput = { project_id: project.id, wait_seconds: input.wait_seconds, confirm_cost: input.confirm_cost };
  const repeat = { tool: "adcraft_answer", arguments: input };
  const admit = input.action === "run" && admission(ctx, project, runInput, null, repeat);
  let references;
  let retryTurnId;
  let submitted;
  const submit = async ({ workflow, etag }) => {
    submitted = null;
    checkCancelled(ctx);
    const state = await directorSnapshot(ctx, project, { workflow });
    const { view } = state;
    const resume = storyboardResume(state.session, input.action === "open_canvas");
    if (resume?.id === input.pending_id) Object.assign(view, { state: "needs_input", pending: resume });
    const { pending } = view;
    const revised = pending?.id !== input.pending_id;
    // A browser edit can change both the card and price between admission attempts. Only re-quote it.
    if (revised && !(runInput.node_ids && pending?.actions[0]?.name === "run")) return { response: changed(project, view) };
    const action = answerAction(state, pending, input);
    if (action === "open_canvas") {
      const response = result(project, view, "Review this decision on the project canvas.", true);
      return { response: withWarnings(response, await showCanvas(ctx, project, { again: true })) };
    }
    const plan = pending.kind === "command_plan" && action === "confirm" ? state.preview : null;
    if (plan) {
      const response = checkPlanInputs(project, plan, repeat);
      if (response) return { response };
    }
    const cost = await answerCost(ctx, project, state, plan?.workflow ?? workflow, action);
    if (cost && (cost.needsConfirmation || input.cost_id !== undefined) && !agreed(input, cost)) {
      return { response: confirmation(project, input, pending, cost) };
    }
    if (revised) return { response: changed(project, view) };
    if (action === "run") {
      submitted = pending;
      // The director's quote can include follow-up videos outside admission's selection.
      runInput.node_ids = pending.node_ids;
      runInput.retry_failed = state.retryFailed;
      runInput.cost_id = input.cost_id;
      const outcome = await admit({ workflow, etag, cost });
      const data = outcome.response?.data;
      if (data?.state === "needs_confirmation") {
        return { response: confirmation(project, input, pending, { cost: data.cost, costId: data.next[0].arguments.cost_id }) };
      }
      return outcome;
    }
    if (input.files?.length && !references) {
      await checkImages(ctx, input.files);
      references = await resolveReferences(ctx, project, input.files);
      // An upload may advance the workflow or replace a card. Re-read before using the pinned versions.
      return { uploaded: true };
    }
    const request = state.brand?.pending ? brandRequest(state.brand, project)
      : answerRequest(state, pending, { ...input, action }, references ?? [], workflow);
    if (pending.kind === "failed_turn") retryTurnId = state.turn.turn_id;
    submitted = pending;
    const { data: accepted } = await send(ctx, project, request.path ?? `${workflowPath(project)}/chat/${request.route}`, {
      json: request.json,
      ...(!state.brand?.pending && { idempotencyKey: request.idempotencyKey ?? key }),
      timeoutMs: Math.max(2000, deadline - Date.now()),
      ...(pending.kind === "command_plan" && { ifMatch: etag }),
    });
    const background = Boolean(state.brand) || (pending.kind === "media_review" && action !== "exclude");
    return { accepted: accepted ?? {}, after: state.cursor, background, submitted };
  };
  let outcome;
  try {
    outcome = await mutateWorkflow(api, project.workflow_id, submit);
    if (outcome.uploaded) outcome = await mutateWorkflow(api, project.workflow_id, submit);
  } catch (error) {
    if (retryTurnId && ["chat_turn_not_retryable", "chat_turn_retry_stale"].includes(error.code)) {
      const { view, failure } = await directorSnapshot(ctx, project, { refusedTurnId: retryTurnId });
      return result(project, view, failure?.reason);
    }
    if (error.code === "guidance_post_ready_pending") {
      return result(project, { state: "working", reply: "", pending: null },
        "AdCraft is still processing the last result. Use adcraft_wait and check the next question before advancing.");
    }
    const rejected = runInput.node_ids ? ["node_already_working", "node_not_found"].includes(error.code)
      : [400, 409, 422, 503].includes(error.status);
    if (!submitted || (!isStale(error) && !rejected)) throw error;
    return refused(project, await readDirector(ctx, project), submitted, error);
  }
  if (outcome.response) return outcome.response;
  if (outcome.ids) return finishWaiting(ctx, project, runInput, outcome, start, submitted);
  const warnings = await noteAccepted(ctx, project);
  return withWarnings(await follow(ctx, project, outcome.accepted, deadline, outcome), warnings);
}
