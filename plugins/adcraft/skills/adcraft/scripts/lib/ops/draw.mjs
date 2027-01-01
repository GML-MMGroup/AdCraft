import { failure } from "../context.mjs";
import { projectWork, readReport } from "../codex-folder.mjs";
import { AdcraftError } from "../errors.mjs";
import { saveMedia } from "../media.mjs";
import { agreed, assessCost, checkParameters, imageReferenceLimit, loadModels, quoteStep, resolveModel } from "../models.mjs";
import { sanitizeTitle, taskTitles, titleFrom } from "../title.mjs";
import { DEFAULT_WAIT_SECONDS } from "../tools.mjs";
import { decisionHash, loadWorkflow, mutateWorkflow, oneEdit } from "../workflow.mjs";
import {
  generationResult, hasResult, heldBack, modelGuidance, outputAsset, rememberSaveChoice, restartQuestion, summarizeNodes,
  waitForNodes, wasCancelled,
} from "./canvas.mjs";
import { shotNode } from "./codex-work.mjs";
import { executorFor, projectState } from "./executor.mjs";
import { newProject, resolveProject, showCanvas } from "./projects.mjs";
import { isId, localMedia, resolveReferences } from "./references.mjs";

const MEDIA = ["image", "video", "audio"];
const workflowPath = (project) => `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}`;
const nodeIds = (nodes) => nodes.map((node) => node.node_id);

function requiredNode(workflow, id) {
  const node = workflow.nodes.find((item) => item.node_id === id);
  if (!node) {
    throw new AdcraftError("node_not_found", `Node ${id} is missing from this project.`, {
      hint: "Check the current node ids with adcraft_canvas.",
    });
  }
  return node;
}

// A host repeats a call whose answer it lost. A node with the same prompt shows that the approval was used.
function sameRequest(workflow, media, prompt) {
  return workflow.nodes.filter((node) => node.node_type === media && node.execution_mode !== "source_only" &&
    node.generation_prompt?.trim() === prompt);
}

function confirm(tool, input, assessment, project, { note, selectionChanged, first, override = false, same = [] } = {}) {
  const { needsConfirmation, cost, costId } = assessment;
  const exact = override || same.length > 0;
  const approved = exact ? input.confirm_cost === true && input.cost_id === costId : agreed(input, assessment);
  const changed = approved ? selectionChanged : input.cost_id !== undefined && input.cost_id !== costId;
  const sources = first?.data.next[0].arguments;
  if (!override && sources && !sources.retry_failed && !changed && approved && input.cost_id && cost.billed_by.length) {
    const ids = assessment.split(sources.node_ids);
    first.data.next = first.data.next.map((step, i) => ({
      ...quoteStep(step.tool, step.arguments, ids[i], cost),
      why: step.why + " Add confirm_cost only for the work the user agreed to.",
    }));
    first.summary += " The user's approval covers both steps.";
  }
  if (!changed && ((!needsConfirmation && !override) || approved)) return null;
  // With only test models, ask about the video once its references are ready.
  if (first && !changed && !cost.billed_by.length && !override) return null;
  const reason = same.length ? `This prompt was already used for ${named(same)}. Approve again only if the user wants another one.`
    : changed ? "The plan changed since the user agreed. Ask for approval again." : "Generation needs the user's approval.";
  const next = [quoteStep(tool, { ...input, ...(project && { project_id: project.id }) }, costId, cost)];
  if (same.length) next.push(showRequest(project.id, same));
  return {
    summary: `${reason} Nothing was created or started.${note ? " " + note : ""}`,
    data: { state: "needs_confirmation", ...(project && { project }), cost, next },
  };
}

function showRequest(project_id, nodes) {
  return { tool: "adcraft_canvas", arguments: { project_id, node_ids: nodeIds(nodes).slice(0, 32) }, why: "Check the earlier request." };
}

function providerBillingConfirmation(project, workflow, nodes, items, { wait_seconds, retry_failed }, zh) {
  const message = zh
    ? "项目的计费设置已更改，未启动任何任务。请逐项确认模型服务费用。"
    : "Project billing settings changed. Nothing started. Confirm the provider cost for each node before trying again.";
  const next = nodes.map((node, i) => {
    const { costId, cost } = assessCost([items[i]], runInputs(workflow, [node], true));
    return quoteStep("adcraft_run", {
      project_id: project.id, node_ids: [node.node_id], wait_seconds, retry_failed,
    }, costId, cost);
  });
  return {
    summary: message,
    data: {
      state: "needs_confirmation", code: "provider_billing_confirmation_required", project,
      cost: assessCost(items).cost, pending: null, warnings: [], next,
    },
  };
}

function incoming(workflow, id) {
  return workflow.bindings.filter((binding) => binding.target_node_id === id && binding.enabled !== false);
}

// Bindings and the versions they deliver can change without advancing the target revision.
function runInputs(workflow, nodes, override, delivered = []) {
  const byId = new Map(workflow.nodes.map(n => [n.node_id, n]));
  for (const id of delivered) byId.delete(id);
  return nodes.map(({ node_id, revision, output_asset_version_id, latest_attempt }) => {
    const inputs = incoming(workflow, node_id).map(({ binding_id, input_role, order, source, metadata }) => {
      const from = byId.get(source.source_node_id);
      return [binding_id, input_role, order, source, metadata, from?.revision, from?.output_asset_version_id];
    });
    const entry = [node_id, revision, output_asset_version_id, inputs.sort()];
    // A cancellation or failed retry can leave the revision and output unchanged.
    if (latest_attempt) entry.push(latest_attempt.execution_id, latest_attempt.member_id);
    if (override) entry.push("codex", workflow.workflow_id);
    return entry;
  });
}

function boundMedia(bindings) {
  return bindings.filter((binding) => binding.input_role !== "text_context")
    .map((binding) => ({ media_type: binding.input_role.replace(/_reference$/, "") }));
}

async function inheritedImages(ctx, project, workflow, bindings) {
  const edges = bindings.filter((b) => b.input_role === "image_reference").sort((a, b) => a.order - b.order);
  if (!edges.length) return [];
  // A direct binding can point to an older version absent from the canvas snapshot.
  const api = await ctx.getApi();
  const { data } = await api.get(`${workflowPath(project)}/assets`, { signal: ctx.signal });
  const assets = [...data.assets, ...workflow.assets];
  const images = [];
  for (const { source } of edges) {
    const node = workflow.nodes.find((n) => n.node_id === source.source_node_id);
    if (source.source_node_id && node?.status !== "ready") continue;
    const id = node?.output_asset_id ?? source.source_asset_id;
    const version = node?.output_asset_version_id ?? source.source_asset_version_id;
    const asset = assets.findLast((a) => a.asset_id === id && (!version || a.version_id === version));
    if (asset?.status !== "ready" || asset.media_type !== "image" || !asset.version_id) continue;
    images.push({ node_id: node?.node_id, asset_id: id, asset_version_id: asset.version_id, media_type: "image" });
  }
  return images;
}

function combineImages(inherited, requested, limit) {
  const seen = new Set(requested.map((ref) => ref.asset_id));
  const kept = [];
  for (const ref of inherited) {
    if (kept.length + requested.length >= limit) break;
    if (seen.has(ref.asset_id)) continue;
    seen.add(ref.asset_id);
    kept.push(ref);
  }
  return [...kept, ...requested];
}

function nextVariantTitle(nodes, title) {
  const stem = (name) => name.replace(/\s+\d+$/u, "");
  const prefix = stem(title);
  const titles = new Set(nodes.map((node) => node.title));
  const numbered = nodes.some((node) => node.title !== title && stem(node.title) === prefix);
  const base = titles.has(prefix) || numbered ? prefix : title;
  for (let number = 2; ; number++) {
    const candidate = `${base} ${number}`;
    if (!titles.has(candidate)) return candidate;
  }
}

function checked(model, input, references) {
  if (references.some((ref) => ref.media_type === "video" || ref.media_type === "audio")) {
    throw new AdcraftError("unsupported_reference",
      "AdCraft cannot send video or audio references from this computer. Use a still image or describe the clip in the prompt.");
  }
  return checkParameters(model, { ...input, references });
}

async function localReference(ctx, ref) {
  // resolveReferences uploads identical content only once, even under different file names.
  const { path, media, checksum } = await localMedia(ctx, ref, { imagesOnly: true });
  return { media_type: media.mediaType, path, checksum };
}

// Resolve existing ids separately so an invalid later reference cannot trigger an earlier upload.
async function inspect(ctx, project, refs) {
  const ids = refs.filter(isId);
  const existing = ids.length ? await resolveReferences(ctx, project, ids) : [];
  const typed = [];
  for (const ref of refs) typed.push(isId(ref) ? existing.shift() : await localReference(ctx, ref));
  return typed;
}

function checkNewBindings(refs, bindings, targetId) {
  const seen = new Map();
  const downstream = new Set([targetId]);
  if (targetId) {
    for (const id of downstream) {
      for (const edge of bindings) {
        if (edge.source.source_node_id === id) downstream.add(edge.target_node_id);
      }
    }
    for (const edge of bindings.filter((item) => item.target_node_id === targetId)) {
      seen.set(edge.source.source_node_id ?? edge.source.source_asset_id, edge.enabled);
    }
  }
  for (const ref of refs) {
    if (ref.node_id && downstream.has(ref.node_id)) {
      throw new AdcraftError("binding_cycle_detected", "Use a reference independent of the node being replaced.");
    }
    const id = ref.node_id ?? ref.asset_id ?? ref.checksum;
    if (id && seen.get(id) === false) {
      throw new AdcraftError("duplicate_reference", `Reference ${id} is switched off. Open the canvas and switch it back on.`);
    }
    if (id && seen.has(id)) throw new AdcraftError("duplicate_reference", `Reference ${ref.path ?? id} is already included.`);
    if (id) seen.set(id, true);
  }
}

async function modelForNode(ctx, node, params, catalog) {
  if (node.node_type === "editing") {
    throw new AdcraftError("node_not_runnable", "Use adcraft_export to render an editing node.");
  }
  if (node.model_selection_mode === "explicit" && !node.model_ref) {
    throw new AdcraftError("model_selection_invalid", "Select a model for this node on the canvas.");
  }
  return resolveModel(ctx, {
    media: node.node_type,
    model: node.model_selection_mode === "explicit" ? node.model_ref : undefined,
    duration_seconds: params.duration_seconds,
  }, catalog);
}

async function variantModel(ctx, node, workflow, parameters) {
  const output = outputAsset(workflow, node);
  if (node.model_selection_mode === "explicit" || !output?.provider || !output.model_id) {
    return modelForNode(ctx, node, parameters);
  }
  // A default may have changed since this result was generated. Assets use provider-native ids.
  const catalog = await loadModels(ctx);
  const original = catalog.items.find((item) => item.provider === output.provider &&
    item.provider_model_id === output.model_id && item.output_type === node.node_type);
  return resolveModel(ctx, {
    media: node.node_type, model: original?.model_id ?? `${output.provider}:${output.model_id}`,
  }, catalog);
}

export function nodeParameters(node, bindings) {
  if (node.creative_role === "bgm") {
    return { duration_seconds: node.structured_content?.duration_seconds, ...node.parameters };
  }
  if (node.node_type === "video") {
    const typed = Object.assign({}, ...bindings.map((binding) => binding.metadata?.typed_parameters));
    return { ...typed, ...node.parameters };
  }
  return node.parameters ?? {};
}

function inProgress(node) {
  return node.status === "working" || ["queued", "waiting", "running"].includes(node.latest_attempt?.status);
}

async function unchanged(node, workflow, history) {
  if (node.status !== "ready" || node.latest_attempt?.status === "failed") return false;
  const provenance = outputAsset(workflow, node)?.generation_provenance;
  const used = provenance?.source_asset_version_ids;
  const finished = node.latest_attempt?.updated_at;
  // Missing timestamps cannot prove an edit. The API uses UTC with microsecond precision.
  const newer = (time) => finished && time?.replace(/Z$/, "") > finished.replace(/Z$/, "");
  const made = provenance?.node_revision;
  // A run can fill in the parameters of a video itself. That adds one revision without an edit by the user.
  const filled = Object.values(node.parameter_provenance ?? {}).some(({ origin }) => origin !== "manual");
  if (made == null || (filled && node.revision === made + 1) ? newer(node.updated_at) : node.revision > made) return false;
  for (const edge of workflow.bindings) {
    if (edge.target_node_id !== node.node_id) continue;
    if (newer(edge.updated_at ?? edge.created_at)) return false;
    if (edge.enabled === false || !edge.source.source_node_id) continue;
    const source = requiredNode(workflow, edge.source.source_node_id);
    if (inProgress(source)) return false;
    const attempt = source.latest_attempt;
    const published = attempt?.status === "succeeded" ? attempt.updated_at : outputAsset(workflow, source)?.created_at;
    if (newer(published)) return false;
    if (used?.length && source.output_asset_version_id && !used.includes(source.output_asset_version_id)) {
      // The server lists versions oldest first. Extra views and omitted inputs alone prove nothing.
      const versions = await history();
      const current = versions.findIndex((a) => a.version_id === source.output_asset_version_id);
      if (versions.some((a, i) => i < current && a.asset_id === source.output_asset_id && used.includes(a.version_id))) return false;
    }
  }
  return true;
}

async function changedSelection(ctx, workflow, candidates, again) {
  const selected = new Set(nodeIds(candidates));
  const changed = new Set();
  const api = await ctx.getApi();
  let versions;
  const history = async () => versions ??= (await api.get(`${workflowPath(workflow)}/assets`, { signal: ctx.signal })).data.assets;
  for (const node of candidates) if (again(node) || !await unchanged(node, workflow, history)) changed.add(node.node_id);
  // A new version of a source also changes the nodes that use it. The loop visits ids it adds itself.
  for (const id of changed) {
    for (const edge of workflow.bindings) {
      if (edge.enabled !== false && edge.source.source_node_id === id && selected.has(edge.target_node_id)) {
        changed.add(edge.target_node_id);
      }
    }
  }
  return changed;
}

const failedBefore = (node) => node.status === "failed" || node.latest_attempt?.status === "failed";
const named = (nodes) => nodes.map((node) => `“${sanitizeTitle(node.title)}” (${node.node_id})`).join(", ");

// The second step names the whole request, because a new reference is then the latest result of the conversation.
function referencesFirst(workflow, project, sources, problem, repeat) {
  const active = sources.filter(inProgress);
  const failed = active.length ? [] : sources.filter(failedBefore);
  const args = { project_id: project.id, node_ids: nodeIds(active.length ? active : sources).slice(0, 32) };
  const again = "repeat the request with the arguments in the second step of next.";
  let step = { tool: "adcraft_run", arguments: args, why: "Generate the references." };
  let summary = `${problem} Generate the references first, then ${again}`;
  if (active.length) {
    step = { tool: "adcraft_wait", arguments: args, why: "Wait for the references." };
    summary = `Generation is still running for ${named(active)}. Wait, then ${again}`;
  } else if (failed.length) {
    // Following the steps in a loop must not pay for the same failure again and again.
    step = { tool: "adcraft_run", arguments: { ...args, retry_failed: true }, why: "Only if the user wants to try the failed references again." };
    summary = `${problem} The last attempt failed for ${named(failed)}. Ask the user whether to retry. Once the references are ready, ${again}`;
  }
  // Never copy a combined approval directly to either step.
  const { tool, arguments: { cost_id, confirm_cost, ...request } } = repeat;
  return {
    summary,
    data: {
      state: "needs_input", project, nodes: summarizeNodes(workflow, null, { nodeIds: nodeIds(sources) }),
      next: [step, { tool, arguments: { ...request, project_id: project.id }, why: "Repeat the request when the references are ready." }],
    },
  };
}

// A Codex node needs every enabled input, including text. One that is being redone is not there yet either.
function codexInputs(workflow, nodes) {
  const selected = new Set(nodeIds(nodes));
  const missing = new Set();
  for (const { target_node_id, source, enabled } of workflow.bindings) {
    const id = source.source_node_id;
    if (!selected.has(target_node_id) || enabled === false || !id || selected.has(id)) continue;
    const node = requiredNode(workflow, id);
    if (inProgress(node) || !hasResult(node)) missing.add(node);
  }
  return [...missing];
}

const titles = (nodes, zh) => taskTitles(nodes.map(({ title }) => ({ title })), zh);

// Nobody bills this work, so the conversation may retry it as soon as it has dealt with the reason.
function codexInputsFirst(workflow, project, state, sources, repeat, zh) {
  const active = sources.filter(inProgress);
  const failed = sources.filter(failedBefore);
  const cancelled = sources.filter(wasCancelled);
  const project_id = project.id;
  let step;
  let summary;
  let pending;
  if (active.length) {
    step = { tool: "adcraft_tasks", arguments: { project_id }, why: zh ? "先完成正在处理的输入。" : "Finish the inputs in progress." };
    summary = zh ? `${titles(active, zh)}仍在处理，完成后再运行依赖它的节点。`
      : `Still in progress: ${titles(active)}. Run the nodes that depend on it afterwards.`;
  } else {
    step = { tool: "adcraft_run", arguments: { project_id, node_ids: nodeIds(sources).slice(0, 32) },
      why: zh ? "先完成这些输入。" : "Finish these inputs first." };
    summary = zh ? `${titles(sources, zh)}还没有结果，请先完成，再运行依赖它的节点。`
      : `No result yet: ${titles(sources)}. Finish it, then run the nodes that depend on it.`;
    if (failed.length) {
      step.arguments.retry_failed = true;
      step.why = zh ? "处理失败原因后重试。" : "Retry after dealing with the reason.";
      summary = zh ? `${titles(failed, zh)}上次没有成功，请先重试，再运行依赖它的节点。`
        : `No result after the last attempt: ${titles(failed)}. Retry it, then run the nodes that depend on it.`;
    }
    if (cancelled.length) {
      pending = { question: restartQuestion(cancelled, zh) };
      step.why = zh ? "仅在用户同意后重新开始。" : "Only after the user agrees to start it again.";
      summary = (failed.length ? summary + (zh ? "" : " ") : "") + pending.question;
    }
  }
  const { tool, arguments: { cost_id, confirm_cost, ...request } } = repeat;
  return {
    summary,
    data: {
      state: "needs_input", project, nodes: summarizeNodes(workflow, null, { nodeIds: nodeIds(sources), state, zh }), ...(pending && { pending }),
      next: [step, { tool, arguments: { ...request, project_id }, why: zh ? "输入完成后再运行一次。" : "Run this again when the inputs are there." }],
    },
  };
}

// A provider node can need a picture that the user cancelled in Codex. Its cost question would not mention that.
function cancelledFirst(workflow, project, state, nodes, repeat, zh) {
  const sources = codexInputs(workflow, nodes).filter(node => wasCancelled(node) && executorFor(state, node.node_id) === "codex");
  return sources.length ? codexInputsFirst(workflow, project, state, sources, repeat, zh) : null;
}

function missingSources(workflow, nodes) {
  const selected = new Set(nodeIds(nodes));
  const missing = new Set();
  for (const { target_node_id, source, enabled, input_role } of workflow.bindings) {
    const id = source.source_node_id;
    if (!selected.has(target_node_id) || enabled === false || !id || selected.has(id)) continue;
    if (!["image_reference", "video_reference", "audio_reference"].includes(input_role)) continue;
    const node = requiredNode(workflow, id);
    if (!node.output_asset_id || !node.output_asset_version_id || inProgress(node)) missing.add(node);
  }
  return [...missing];
}

export function missingReferences(workflow, project, nodes, repeat) {
  const missing = missingSources(workflow, nodes);
  if (!missing.length) return null;
  return referencesFirst(workflow, project, missing, `No result is available for ${named(missing)}.`, repeat);
}

export async function runCost(ctx, workflow, nodes, items, catalog, replacement, state) {
  // Include a shared source just once, even if it has missing references of its own.
  const targets = new Map(nodes.map((node, i) => [node, items[i]]).filter(([, item]) => item));
  for (const node of targets.keys()) {
    if (!node.node_id) continue;
    for (const source of missingSources(workflow, [node])) {
      if (targets.has(source) || inProgress(source) || executorFor(state, source.node_id) === "codex") continue;
      catalog ??= await loadModels(ctx);
      const parameters = nodeParameters(source, incoming(workflow, source.node_id));
      targets.set(source, { model: await modelForNode(ctx, source, parameters, catalog), parameters });
    }
  }
  const all = [...targets.keys()];
  function quote(batch, delivered) {
    const inputs = runInputs(workflow, batch.filter(n => n.node_id), state?.generation_executor === "codex", delivered);
    if (replacement && batch.includes(nodes[0])) inputs.push(replacement);
    return assessCost(batch.map(n => targets.get(n)), inputs);
  }
  // Only the sources in the first step may deliver new versions. Keep all other inputs pinned.
  const after = (ids, batch = all) => [quote(batch, ids).costId, ...ids].join(":");
  function split(ids) {
    const sources = new Set(ids.map(id => requiredNode(workflow, id)).filter((node) => targets.has(node)));
    for (const node of sources) {
      for (const source of missingSources(workflow, [node])) if (targets.has(source)) sources.add(source);
    }
    const batch = [...sources];
    return [quote(batch).costId, after(nodeIds(batch), all.filter(n => !sources.has(n)))];
  }
  const matchesRepeat = id => id.includes(":") && id === after(id.split(":").slice(1));
  return { ...quote(all), split, matchesRepeat };
}

// The server passes on the version a source had when the run started, even if the same run replaces it.
// So a source that gets a new version has to finish before the nodes that use it.
function outdatedReferences(workflow, project, nodes, repeat) {
  const selected = new Map(nodes.map((node) => [node.node_id, node]));
  const edges = workflow.bindings.filter(({ target_node_id, source, enabled, input_role }) => enabled !== false &&
    input_role !== "text_context" && selected.has(target_node_id) && selected.has(source.source_node_id));
  const outdated = new Set(edges.map((edge) => edge.source.source_node_id)
    .filter((id) => selected.get(id).output_asset_version_id));
  const first = new Set();
  const names = [];
  for (const id of outdated) {
    // The loop visits ids it adds itself. A source without a result can run together with the nodes that use it.
    const chain = new Set([id]);
    for (const item of chain) {
      for (const edge of edges) if (edge.target_node_id === item) chain.add(edge.source.source_node_id);
    }
    if ([...chain].some((item) => item !== id && outdated.has(item))) continue;
    names.push(selected.get(id));
    for (const item of chain) first.add(selected.get(item));
  }
  if (!first.size) return null;
  return referencesFirst(workflow, project, [...first], `This run would still use the previous version of ${named(names)}.`, repeat);
}

function skipReason(node, input, codex) {
  if (node.execution_mode === "source_only") return "source_only_node_not_runnable";
  if (node.node_type === "editing") return "node_not_runnable";
  if (inProgress(node)) return "node_already_working";
  if (node.status === "ready" && !(input.retry_failed && failedBefore(node))) return "node_already_ready";
  if (node.status === "failed" && !input.retry_failed) return "failed_node_retry_required";
  if (codex) return null;
  const status = node.prompt_preparation?.status;
  if (status === "waiting_user" && !node.generation_prompt?.trim()) return null;
  if (status && status !== "ready") return "node_prompt_preparation_incomplete";
  return null;
}

function checkPrepared(prepared, model, bindings) {
  if (!prepared.codex && model.model_id !== prepared.model.model_id) {
    throw new AdcraftError("model_changed", "The selected model changed. Check API Space before running.", {
      details: { next: [{ tool: "adcraft_open", arguments: { page: "models" }, why: "Check the selected model." }] },
    });
  }
  for (const ref of prepared.refs) {
    const stillBound = bindings.some(({ source }) => ref.node_id
      ? source.source_node_id === ref.node_id
      : source.source_asset_id === ref.asset_id && source.source_asset_version_id === ref.asset_version_id);
    if (!stillBound) throw new AdcraftError("reference_changed", "A reference was disconnected. Review the canvas.");
  }
}

async function runSelection(ctx, workflow, input, prepared, state, excluded) {
  let all = !prepared && input.all_drafts && !excluded.length;
  let candidates;
  if (prepared) {
    requireSources(workflow, prepared.refs);
    candidates = prepared.nodes.map((node) => checkRevision(workflow, node));
  } else {
    candidates = input.all_drafts ? workflow.nodes.filter(n => !excluded.includes(n.node_id))
      : input.node_ids.map((id) => requiredNode(workflow, id));
  }
  // Nobody bills this redo. The user only has to agree that it starts again.
  const again = ({ node_id, latest_attempt }) => input.retry_failed && latest_attempt?.status === "cancelled" &&
    executorFor(state, node_id) === "codex";
  const changed = !prepared && !input.all_drafts ? await changedSelection(ctx, workflow, candidates, again) : null;
  let catalog;
  const nodes = [];
  const items = [];
  const skipped = excluded.map(node_id => ({ node_id, reason: "provider_override" }));
  for (const node of candidates) {
    const codex = executorFor(state, node.node_id) === "codex";
    const bindings = incoming(workflow, node.node_id);
    const references = boundMedia(bindings);
    const reason = input.all_drafts && (skipReason(node, input, codex) ?? (codex && wasCancelled(node) ? "node_cancelled" : null));
    if (reason) {
      skipped.push({ node_id: node.node_id, reason });
      // A cancellation can turn a working video into a draft without advancing the authoring ETag.
      if (node.execution_mode !== "source_only" && node.node_type !== "editing") all = false;
      continue;
    }
    if (node.execution_mode === "source_only") {
      throw new AdcraftError("node_not_runnable", "Source nodes are references. Choose a generated node.");
    }
    if (inProgress(node)) {
      throw new AdcraftError("node_already_working", "Generation is already running. Use adcraft_wait.");
    }
    if (changed && !changed.has(node.node_id)) {
      skipped.push({ node_id: node.node_id, reason: "node_already_ready" });
      continue;
    }
    if (failedBefore(node) && !input.retry_failed && !prepared) {
      throw new AdcraftError("failed_node_retry_required", "Set retry_failed to true to retry failed nodes.");
    }
    if (codex) {
      if (node.node_type === "editing") throw new AdcraftError("node_not_runnable", "Use adcraft_film for the timeline.");
      if (prepared) checkPrepared(prepared, null, bindings);
      nodes.push(node);
      items.push(null);
      // Never let a provider draft added concurrently enter a Codex-only selection.
      all = false;
      continue;
    }
    catalog ??= await loadModels(ctx);
    const blank = node.prompt_preparation?.status === "waiting_user" && !node.generation_prompt?.trim();
    const parameters = nodeParameters(node, bindings);
    const model = blank && !references.length ? null : await modelForNode(ctx, node, parameters, catalog);
    if (blank && !model?.supports_reference_only_generation) {
      if (!input.all_drafts) throw new AdcraftError("node_prompt_empty", "Add a generation prompt to this node.");
      if (references.length) all = false;
      skipped.push({ node_id: node.node_id, reason: "node_prompt_empty" });
      continue;
    }
    if (prepared) {
      checkPrepared(prepared, model, bindings);
      checked(model, parameters, references);
    } else if (MEDIA.includes(node.node_type)) {
      checkParameters(model, { ...parameters, references });
    }
    nodes.push(node);
    items.push({ model, parameters });
    // Global Run can skip an ineligible source or a failed replacement with an older result.
    if (node.status === "ready" || bindings.some((b) => b.source.source_node_id && b.input_role !== "text_context")) all = false;
  }
  if (input.all_drafts) {
    // Visiting newly skipped nodes also catches chains of unusable references.
    for (const { node_id } of skipped) {
      const source = requiredNode(workflow, node_id);
      if (inProgress(source) || failedBefore(source) || (source.output_asset_id && source.output_asset_version_id)) continue;
      for (let i = nodes.length - 1; i >= 0; i--) {
        const links = incoming(workflow, nodes[i].node_id);
        if (!links.some((b) => b.input_role !== "text_context" && b.source.source_node_id === node_id)) continue;
        skipped.push({ node_id: nodes[i].node_id, reason: "reference_unavailable" });
        nodes.splice(i, 1);
        items.splice(i, 1);
      }
    }
  }
  return { nodes, all, skipped, items, catalog };
}

function stoppedRun(project, state, selected, zh, conflict) {
  const nodes = selected.map(n => ({ id: n.node_id, title: sanitizeTitle(n.title), executor: executorFor(state, n.node_id) }));
  const message = conflict
    ? (zh ? "执行方式已更改，未启动任何任务。请查看当前选择。" : "The executor changed. Nothing started. Review the current choices.")
    : (zh ? "请把模型服务节点单独运行，每次先确认费用。未启动任何任务。"
      : "Run provider nodes separately and confirm the cost each time. Nothing started.");
  return {
    summary: message,
    data: {
      state: "needs_input", project, nodes, executor: state?.generation_executor,
      code: conflict ? "node_executor_changed" : "separate_runs_required", pending: null, warnings: [],
      provider_node_ids: nodes.filter(n => n.executor === "provider").map(n => n.id),
      next: [{ tool: "adcraft_canvas", arguments: { project_id: project.id }, why: message }],
    },
  };
}

function checkRevision(workflow, expected) {
  const current = requiredNode(workflow, expected.node_id);
  if (inProgress(current)) {
    throw new AdcraftError("node_already_working", "Generation has already started. Use adcraft_wait for this node.");
  }
  if (current.revision !== expected.revision) {
    throw new AdcraftError("node_revision_conflict", `Node ${expected.node_id} changed while preparing generation.`, {
      hint: "Check adcraft_canvas before trying again.",
    });
  }
  return current;
}

/**
 * Prepare a run for mutateWorkflow. Each attempt checks and starts the selection on the same reading of the
 * canvas, and the server refuses it if the canvas has changed since. An attempt returns `response` if the
 * user has to decide something first, otherwise the `ids` that were started and the `skipped` nodes.
 * `repeat` is the call that leads here again.
 */
export function admission(ctx, project, input, prepared, repeat = { tool: "adcraft_run", arguments: input }) {
  let quoted;
  let required;
  return async ({ workflow, etag, cost }) => {
    const api = await ctx.getApi();
    const state = await projectState(ctx, project);
    const zh = state && (await readReport(projectWork(ctx, api, project)))?.language === "zh";
    const local = state?.generation_executor === "codex";
    const selected = input.all_drafts ? workflow.nodes.filter(n => !skipReason(n, input, true))
      : input.node_ids.map(id => requiredNode(workflow, id));
    const providers = selected.filter(n => executorFor(state, n.node_id) === "provider");
    const excluded = local && input.all_drafts ? nodeIds(providers) : [];
    if (!excluded.length && providers.length && (providers.length !== selected.length || (local && providers.length > 1))) {
      return { response: stoppedRun(project, state, selected, zh, false) };
    }
    const executor = providers.length && !excluded.length ? "provider" : "codex";
    // Retrying an ETag conflict must not turn the previous offer into a provider request.
    required ??= executor;
    if (selected.length && (required !== executor || (prepared && Boolean(prepared.codex) !== (executor === "codex")))) {
      return { response: stoppedRun(project, state, selected, zh, true) };
    }
    const { nodes, all, skipped, items, catalog } = await runSelection(ctx, workflow, input, prepared, state, excluded);
    const names = excluded.length && providers.map(node => `“${sanitizeTitle(node.title)}”`).join(", ");
    const warning = excluded.length && (zh
      ? `已跳过使用模型服务的节点${names}。请逐个指定并确认费用后单独运行。`
      : `Skipped provider nodes ${names}. Name each one separately and confirm its cost before running it.`);
    const outcome = { excluded, warning, executor, notes: [] };
    const override = local && executor === "provider";
    const cancelled = skipped.filter(item => item.reason === "node_cancelled").map(item => requiredNode(workflow, item.node_id));
    if (!nodes.length && cancelled.length) {
      return { ...outcome, response: codexInputsFirst(workflow, project, state, cancelled, repeat, zh) };
    }
    if (!nodes.length) return { ...outcome, skipped, ids: [], workflow };
    if (cancelled.length) outcome.notes.push(restartQuestion(cancelled, zh));
    let first;
    if (executor === "codex") {
      const sources = codexInputs(workflow, nodes);
      const held = input.all_drafts ? heldBack(workflow, nodes, sources) : nodes;
      if (sources.length && held.length === nodes.length) first = codexInputsFirst(workflow, project, state, sources, repeat, zh);
      else if (sources.length) {
        outcome.notes.push(zh ? `暂未启动${titles(held, zh)}，请先完成${titles(sources, zh)}。`
          : `Not started yet: ${titles(held)}. Finish ${titles(sources)} first.`);
        for (const node of held) {
          skipped.push({ node_id: node.node_id, reason: "reference_unavailable" });
          items.splice(nodes.indexOf(node), 1);
          nodes.splice(nodes.indexOf(node), 1);
        }
      }
    } else first = missingReferences(workflow, project, nodes, repeat) ?? outdatedReferences(workflow, project, nodes, repeat);
    if (executor === "provider") {
      const response = cancelledFirst(workflow, project, state, nodes, repeat, zh);
      if (response) return { response };
      if (first?.data.next[0].tool === "adcraft_wait") return { response: first };
      if (override && repeat.tool === "adcraft_answer") {
        return { response: providerBillingConfirmation(project, workflow, nodes, items, input, zh) };
      }
      const assessment = cost ?? await runCost(ctx, workflow, nodes, items, catalog, null, state);
      if (prepared) input.cost_id ??= assessCost([prepared], runInputs(workflow, nodes, prepared.override)).costId;
      const selectionChanged = quoted !== undefined && quoted !== assessment.costId;
      quoted = assessment.costId;
      // Repeating the whole selection notices a finished source that somebody edits before the user agrees.
      const confirmation = confirm("adcraft_run", input, assessment, project, { selectionChanged, first, override });
      if (confirmation) {
        if (!input.all_drafts && skipped.length) {
          confirmation.data.nodes = summarizeNodes(workflow, null, {
            nodeIds: nodeIds(skipped), endpoints: await ctx.getEndpoints(), state,
          });
          await modelGuidance(ctx, confirmation.data, workflow);
        }
        return { response: confirmation };
      }
    }
    if (first) return { ...outcome, response: first };
    const json = {
      // Servers without a choice of executor refuse fields they do not know.
      ...(state && { require_executor: required }),
      ...(override && { confirm_provider_billing: true }),
      scope: all ? "all_drafts" : "selected_nodes",
      // Servers fingerprint array order. Keep a newly drawn row in creation order, and normalize existing selections.
      node_ids: all ? [] : prepared ? nodeIds(nodes) : nodeIds(nodes).sort(),
      // A flag that changes nothing must not turn one decision into two.
      retry_failed: prepared ? nodes.some((node) => node.status === "failed") : input.retry_failed === true && nodes.some(failedBefore),
      source_action: "canvas_run",
      // Supplying node revisions disables the server's workflow-level check, including binding changes.
      expected_node_revisions: {},
    };
    const inputs = runInputs(workflow, nodes);
    const settings = Object.fromEntries(nodes.map((node, i) => {
      const { model, parameters } = items[i] ?? {};
      return [node.node_id, {
        inputs: inputs[i], provider: model?.provider, model: model?.model_id ?? node.model_ref, native: model?.provider_model_id,
        parameters: { ...model?.default_parameters, ...(parameters ?? nodeParameters(node, incoming(workflow, node.node_id))) },
      }];
    }));
    const { scope, node_ids, ...terms } = json;
    const idempotencyKey = "skill-run-" + decisionHash([project.id, project.workflow_id, required, terms, settings]);
    let data;
    try {
      ({ data } = await api.post(`${workflowPath(project)}/runs`, {
        json, idempotencyKey, ifMatch: etag, signal: ctx.signal,
      }));
    } catch (error) {
      if (error.code === "provider_billing_confirmation_required" && executor === "provider") {
        const retry = { wait_seconds: input.wait_seconds, retry_failed: json.retry_failed };
        return { response: providerBillingConfirmation(project, workflow, nodes, items, retry, zh) };
      }
      // The same decision was already admitted with its nodes named another way.
      if (error.code === "idempotency_conflict") return { ...outcome, skipped, ids: [] };
      if (error.code !== "node_executor_changed") throw error;
      return { response: stoppedRun(project, await projectState(ctx, project), selected, zh, true) };
    }
    const accepted = new Set([...data.accepted_node_ids, ...data.joined_node_ids, ...(data.waiting_node_ids ?? [])]);
    return {
      ...outcome, ids: nodeIds(nodes).filter((id) => accepted.has(id)),
      skipped: all ? data.skipped ?? [] : [...skipped, ...(data.skipped ?? [])],
    };
  };
}

async function admit(ctx, project, input, prepared) {
  return mutateWorkflow(await ctx.getApi(), project.workflow_id, admission(ctx, project, input, prepared));
}

async function remember(ctx, project, ids, warnings) {
  ctx.session.lastNodeIds = ids;
  try {
    const api = await ctx.getApi();
    await ctx.state.remember(api.origin, { project, lastNodeIds: ids });
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    warnings.push("Could not save generation history. Keep these node ids for later.");
  }
}

function remaining(start, input) {
  return Math.max(0, (input.wait_seconds ?? DEFAULT_WAIT_SECONDS) - (Date.now() - start) / 1000);
}

async function nothingStarted(ctx, project, input, workflow) {
  // Admission may have skipped everything after a concurrent edit.
  workflow ??= (await loadWorkflow(await ctx.getApi(), project.workflow_id)).workflow;
  let runtime;
  if (workflow.nodes.some((node) => inProgress(node) && (input.all_drafts || input.node_ids.includes(node.node_id)))) {
    const current = await waitForNodes(ctx, project, input.node_ids, { waitSeconds: 0 });
    if (current.work) return current.work;
    ({ workflow, runtime } = current);
  }
  const selected = input.all_drafts ? workflow.nodes.filter((node) => node.execution_mode !== "source_only" &&
    node.node_type !== "editing").map((node) => node.node_id) : input.node_ids;
  const state = await projectState(ctx, project);
  const nodes = summarizeNodes(workflow, runtime, { nodeIds: selected, endpoints: await ctx.getEndpoints(), state });
  const active = nodes.filter((node) => ["working", "queued"].includes(node.status));
  const data = { state: "ready", project, nodes: [] };
  if (active.length) {
    const args = { project_id: project.id };
    if (active.length <= 32) args.node_ids = active.map((node) => node.id);
    data.state = "working";
    data.nodes = active;
    data.next = [{ tool: "adcraft_wait", arguments: args, why: "Check the generation already in progress." }];
    return { summary: "Generation is already running.", data };
  }
  const drafts = nodes.filter((node) => !["ready", "working", "queued"].includes(node.status));
  if (drafts.length) {
    data.state = "needs_input";
    data.nodes = drafts;
    data.next = [{ tool: "adcraft_canvas", arguments: { project_id: project.id }, why: "Review the unfinished drafts." }];
    return { summary: drafts[0].error || "Check the unfinished drafts and their prompts on the canvas.", data };
  }
  if (!nodes.length) return { summary: "There are no drafts to generate.", data };
  if (input.all_drafts) return { summary: "All results are already ready.", data };
  data.nodes = nodes;
  await modelGuidance(ctx, data, workflow, runtime);
  return {
    summary: 'Nothing was generated because the requested results are ready. Use adcraft_redraw with mode "replace" for a new version.',
    data,
  };
}

export async function run(ctx, input) {
  const start = Date.now();
  const requested = input.node_ids ?? [];
  if (Boolean(input.all_drafts) === Boolean(requested.length) || new Set(requested).size !== requested.length) {
    throw new AdcraftError("invalid_run_scope", "Provide distinct node_ids or set all_drafts to true, using one option.");
  }
  const project = await resolveProject(ctx, input.project_id);
  return finishRun(ctx, project, input, await admit(ctx, project, input), start);
}

/** Wait for what an admission started and describe it. */
export async function finishRun(ctx, project, input, { response, ids, skipped, workflow, excluded, warning, notes = [], executor }, start) {
  if (response && !warning) return response;
  const warnings = [];
  let result;
  if (response) result = response;
  else if (!ids.length && warning) {
    result = { summary: warning, data: { state: "ready", project, nodes: [], next: [], pending: null } };
  } else if (!ids.length) {
    result = await nothingStarted(ctx, project, input, workflow);
  } else {
    await remember(ctx, project, ids, warnings);
    try {
      result = await generationResult(ctx, project, input.all_drafts ? ids : input.node_ids, { waitSeconds: remaining(start, input) });
    } catch (error) {
      if (ctx.signal?.aborted || error.code === "cancelled") throw error;
      const args = { project_id: project.id };
      if (ids.length <= 32) args.node_ids = ids;
      result = {
        summary: "The run was accepted but its progress could not be checked. Use adcraft_wait before retrying.",
        data: {
          state: "partial", project, accepted_node_ids: ids,
          next: [{ tool: "adcraft_wait", arguments: args, why: "Check these results." }],
        },
      };
    }
  }
  if (warning) {
    result.data.provider_node_ids = excluded;
    warnings.push(warning);
  }
  if (!response) warnings.push(...notes);
  if (executor && result.data.executor) result.data.executor = executor;
  if (skipped?.length) result.data.skipped = skipped;
  if (warnings.length) result.data.warnings = [...(result.data.warnings ?? []), ...warnings];
  return result;
}

// The web canvas caps image width/height at 360 and script height at 500, with a 68px gap.
function nextPosition(nodes, previous) {
  if (!nodes.length) return { x: 180, y: 160 };
  const bottom = (node) => node.position.y + (node.node_type === "script" ? 500 : 360);
  if (!previous) {
    return {
      x: Math.min(...nodes.map((node) => node.position.x)),
      y: Math.max(...nodes.map(bottom)) + 68,
    };
  }
  const { x, y } = previous.position;
  let next = x + 428;
  for (const node of nodes) {
    if (node.position.y < y + 428 && bottom(node) + 68 > y) next = Math.max(next, node.position.x + 428);
  }
  return { x: next, y };
}

function requireSources(workflow, refs) {
  for (const ref of refs) {
    if (!ref.node_id) continue;
    const source = requiredNode(workflow, ref.node_id);
    if (inProgress(source)) {
      const args = { project_id: workflow.project_id, node_ids: [ref.node_id] };
      throw new AdcraftError("node_output_not_ready", `Reference “${sanitizeTitle(source.title)}” is being generated. Wait, then repeat the request.`, {
        details: { next: [{ tool: "adcraft_wait", arguments: args, why: "Wait for the new reference." }] },
      });
    }
    if (source.status !== "ready" || source.output_asset_id !== ref.asset_id ||
        (source.output_asset_version_id && source.output_asset_version_id !== ref.asset_version_id)) {
      throw new AdcraftError("reference_changed", `Reference ${ref.node_id} changed. Review the canvas and try again.`);
    }
  }
}

async function author(ctx, project, plan, previous, attempt) {
  const api = await ctx.getApi();
  const { replace, prompt, model, parameters, title, count, refs } = plan;
  const path = `${workflowPath(project)}/nodes`;
  return mutateWorkflow(api, project.workflow_id, async ({ workflow, etag }) => {
    requireSources(workflow, refs);
    if (replace) {
      const node = checkRevision(workflow, replace);
      checkNewBindings(refs, workflow.bindings, node.node_id);
      if (!plan.codex) checked(model, parameters, [...boundMedia(incoming(workflow, node.node_id)), ...refs]);
      attempt.target = node.node_id;
      const { data } = await api.patch(`${path}/${encodeURIComponent(node.node_id)}`, {
        json: { generation_prompt: prompt, parameters, ...(title && { title }) },
        ifMatch: etag, signal: ctx.signal,
      });
      return data.node;
    }
    // Another process can have used the same approval in the meantime.
    const known = plan.same && new Set([...plan.same, ...nodeIds(previous)]);
    const started = known ? sameRequest(workflow, model.output_type, prompt).filter((node) => !known.has(node.node_id)) : [];
    if (started.length) {
      throw new AdcraftError("request_already_started", `This prompt was already used for ${named(started)}. Nothing else was started.`, {
        details: { next: [showRequest(project.id, started)] },
      });
    }
    const json = {
      node_type: plan.media ?? model.output_type,
      creative_role: `general_${plan.media ?? model.output_type}`,
      title: count > 1 ? `${title} ${previous.length + 1}` : title || nextVariantTitle(workflow.nodes, plan.originalTitle),
      generation_prompt: prompt,
      structured_content: {},
      ...(plan.codex ? { model_selection_mode: "default" } : { model_selection_mode: "explicit", model_ref: model.model_id }),
      parameters,
      position: nextPosition(workflow.nodes, previous.at(-1)),
    };
    attempt.existing = new Set(nodeIds(workflow.nodes));
    const { data } = await api.post(path, { json, ifMatch: etag, signal: ctx.signal });
    return data.node;
  });
}

async function connect(ctx, project, node, ref) {
  const api = await ctx.getApi();
  const source = ref.node_id
    ? { kind: "node_output", source_node_id: ref.node_id }
    : { kind: "image_asset", source_asset_id: ref.asset_id, source_asset_version_id: ref.asset_version_id };
  const json = { source, target_node_id: node.node_id, input_role: `${ref.media_type}_reference` };
  return mutateWorkflow(api, project.workflow_id, async ({ workflow, etag }) => {
    checkRevision(workflow, node);
    requireSources(workflow, [ref]);
    checkNewBindings([ref], workflow.bindings, node.node_id);
    const { data } = await api.post(`${workflowPath(project)}/bindings`, {
      json, ifMatch: etag, signal: ctx.signal,
    });
    return requiredNode(data.workflow, node.node_id);
  });
}

async function saveResults(ctx, result, input, warnings, start) {
  const { nodes, project } = result.data;
  if (result.data.state === "working") {
    const pending = nodes.filter((node) => ["working", "queued", "waiting"].includes(node.status));
    if (pending.length) {
      const args = { project_id: project.id, node_ids: pending.map((node) => node.id) };
      result.data.next[0].arguments.node_ids = args.node_ids;
      if (input.output_dir) args.output_dir = input.output_dir;
      result.data.next.splice(1, 0, {
        tool: "adcraft_save", arguments: args, why: "Save the remaining files once they are ready.",
      });
    }
  }
  const timeout = AbortSignal.timeout(Math.ceil(remaining(start, input) * 1000) + 3000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  for (const node of nodes) {
    if (node.status !== "ready" || !node.asset_id) continue;
    try {
      const saved = await saveMedia({ ...ctx, signal }, {
        assetId: node.asset_id, versionId: node.asset_version_id, mediaType: node.type,
        project, title: node.title, outputDir: input.output_dir, overwrite: false,
      });
      node.saved_to = saved.path;
    } catch (error) {
      if (ctx.signal?.aborted || (error.code === "cancelled" && !timeout.aborted)) throw error;
      const reason = timeout.aborted ? "The download ran out of time." : failure(error).error.message;
        warnings.push(`Could not save ${sanitizeTitle(node.title)}. ${reason}`);
      if (result.data.state === "ready") result.data.state = "partial";
      const args = { project_id: project.id, node_ids: [node.id] };
      if (input.output_dir) args.output_dir = input.output_dir;
      (result.data.next ??= []).push({ tool: "adcraft_save", arguments: args, why: "Retry saving this result." });
    }
  }
}

async function partial(ctx, project, nodes, admitted, error, uncertain) {
  const ids = nodeIds(nodes);
  const workflow = await ctx.getApi().then((api) => loadWorkflow(api, project.workflow_id))
    .then((current) => current.workflow).catch(() => null);
  const endpoints = await ctx.getEndpoints().catch(() => null);
  const summary = summarizeNodes(workflow ?? { nodes }, null, { nodeIds: ids, endpoints, includePrompts: true });
  const problem = failure(error).error;
  const warnings = [problem.message];
  if (workflow) {
    for (const node of summary) {
      node.references = incoming(workflow, node.id).filter((edge) => edge.input_role !== "text_context")
        .map(({ source }) => source.source_node_id ?? source.source_asset_id);
    }
  } else warnings.push("Showing the last acknowledged edits. Check the canvas for newer changes.");
  // A dropped response is different from a rejected edit. List new nodes separately as a
  // concurrent editor may also have added nodes after our last successful read.
  const extra = {};
  if (uncertain) {
    warnings.push("An edit was sent without a reliable response. Check the canvas before retrying.");
    if (workflow) {
      const candidates = workflow.nodes.filter((node) => uncertain.target
        ? node.node_id === uncertain.target : !uncertain.existing.has(node.node_id));
      extra.unconfirmed_nodes = summarizeNodes({ nodes: candidates }, null, { endpoints });
    }
  }
  const tool = admitted ? "adcraft_wait" : "adcraft_canvas";
  const args = { project_id: project.id };
  if (!uncertain) args.node_ids = ids;
  return {
    summary: admitted
      ? "Generation started, but the results could not be checked. Use adcraft_wait before trying again."
      : `AdCraft confirmed ${nodes.length} node ${nodes.length === 1 ? "edit" : "edits"} but did not confirm generation. Review these nodes on the canvas.`,
    data: {
      state: "partial", project, nodes: summary, warnings, ...extra,
      next: [...(problem.details?.next ?? []), { tool, arguments: args, why: "Check these nodes before retrying." }],
    },
  };
}

/** Undo the edit of a refused replacement. False if the node has changed again or cannot be restored. */
async function takeBack(ctx, project, { replace, refs }, edited) {
  const { generation_prompt, parameters, title } = replace;
  const path = workflowPath(project);
  try {
    const api = await ctx.getApi();
    await mutateWorkflow(api, project.workflow_id, async ({ workflow, etag }) => {
      checkRevision(workflow, edited);
      await api.patch(`${path}/nodes/${encodeURIComponent(edited.node_id)}`, {
        json: { generation_prompt, parameters, title }, ifMatch: etag, signal: ctx.signal,
      });
    });
    for (const ref of refs) {
      await mutateWorkflow(api, project.workflow_id, async ({ workflow, etag }) => {
        const added = incoming(workflow, edited.node_id).find(({ source }) =>
          (source.source_node_id ?? source.source_asset_id) === (ref.node_id ?? ref.asset_id));
        if (added) await api.request("DELETE", `${path}/bindings/${encodeURIComponent(added.binding_id)}`, { ifMatch: etag, signal: ctx.signal });
      });
    }
    return true;
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return false;
  }
}

async function generate(ctx, input, project, plan, start) {
  const nodes = [];
  const warnings = plan.warnings;
  let admitted = false;
  let attempt;
  let result;
  try {
    for (let i = 0; i < plan.count; i++) {
      ctx.progress(`Preparing ${plan.media ?? plan.model.output_type} ${i + 1} of ${plan.count}.`);
      attempt = {};
      nodes.push(await author(ctx, project, plan, nodes, attempt));
      attempt = null;
      for (const ref of plan.refs) nodes[i] = await connect(ctx, project, nodes[i], ref);
    }
    const request = {
      node_ids: nodeIds(nodes), wait_seconds: input.wait_seconds, confirm_cost: input.confirm_cost,
    };
    const { ids, response, executor } = await admit(ctx, project, request, { ...plan, nodes });
    admitted = Boolean(ids?.length);
    const code = response?.data.code;
    if (code === "node_executor_changed" || code === "provider_billing_confirmation_required") {
      result = response;
      const api = await ctx.getApi();
      const zh = (await readReport(projectWork(ctx, api, project)))?.language === "zh";
      let note = plan.replace ? (zh ? "节点已改用新的提示词。" : " The node already has the new prompt.")
        : zh ? "新草稿保留在画布上。" : " The new draft stays on the canvas.";
      // The question about costs goes on with the edited node. After a change of executor the user decides anew.
      if (code === "node_executor_changed" && plan.replace) {
        const [edited] = nodes;
        const restored = await takeBack(ctx, project, plan, edited);
        const node = await loadWorkflow(api, project.workflow_id)
          .then(({ workflow }) => requiredNode(workflow, edited.node_id)).catch(() => null);
        if (node) {
          const now = { title: sanitizeTitle(node.title), prompt: node.generation_prompt };
          result.data.nodes = result.data.nodes.map(item => item.id === node.node_id ? { ...item, ...now } : item);
        }
        if (restored) note = "";
        else if (node?.generation_prompt !== edited.generation_prompt) {
          note = zh ? "节点同时被改动过，请先核对它现在的提示词。" : " The node was edited meanwhile. Check its current prompt first.";
        }
      }
      result.summary += note;
    } else if (response?.data.cost) {
      result = response;
      const edits = plan.replace ? "The node was updated" : "AdCraft created the drafts";
      result.summary = `The plan changed since the user agreed. ${edits}, but generation has not started.`;
      result.data.nodes = summarizeNodes({ nodes }, null, { endpoints: await ctx.getEndpoints() });
    } else {
      if (response || ids.length !== nodes.length) {
        throw new AdcraftError("run_changed", "The generation request changed. Check the nodes before running them.", {
          details: { next: response?.data.next },
        });
      }
      rememberSaveChoice(ctx, ids, input);
      await remember(ctx, project, ids, warnings);
      if (input.open !== false) warnings.push(...await showCanvas(ctx, project));
      result = await generationResult(ctx, project, ids, { waitSeconds: remaining(start, input) });
      if (result.data.executor) result.data.executor = executor;
      if (input.save !== false) await saveResults(ctx, result, input, warnings, start);
    }
  } catch (error) {
    if (ctx.signal?.aborted || error.code === "cancelled") throw error;
    const lost = ["timeout", "unexpected_response", "adcraft_unreachable"].includes(error.code) || error.status >= 500;
    const uncertain = lost && (attempt?.existing || attempt?.target) ? attempt : null;
    if (!nodes.length && !uncertain) throw error;
    result = await partial(ctx, project, nodes, admitted, error, uncertain);
  }
  if (warnings.length) result.data.warnings = [...(result.data.warnings ?? []), ...warnings];
  if (plan.replace?.output_asset_id) {
    result.data.previous = {
      asset_id: plan.replace.output_asset_id, asset_version_id: plan.replace.output_asset_version_id,
    };
  }
  return result;
}

function generationInput(input) {
  const prompt = (input.instruction ?? input.prompt).trim();
  if (!prompt) throw new AdcraftError("invalid_prompt", "Enter a non-empty generation prompt.");
  const paths = input.references ?? [];
  if (paths.some((ref) => !ref.trim())) throw new AdcraftError("invalid_reference", "Provide a file, asset id or node id.");
  return { prompt, paths };
}

async function generateCodex(ctx, project, input, { prompt, paths, title, start, workflow, replace }) {
  if (input.model) {
    throw new AdcraftError("codex_executor_active", "Choose the actual Codex tool and model when claiming and submitting this task.");
  }
  const connected = replace ? incoming(workflow, replace.node_id)
    .map(({ source }) => source.source_node_id ?? source.source_asset_id) : [];
  const refs = (await resolveReferences(ctx, project, paths))
    .filter((ref) => !connected.includes(ref.node_id ?? ref.asset_id));
  checkNewBindings(refs, workflow?.bindings ?? [], replace?.node_id);
  const parameters = { ...replace?.parameters };
  for (const key of ["aspect_ratio", "duration_seconds", "resolution"]) {
    if (input[key] !== undefined) parameters[key] = input[key];
  }
  if (input.with_sound !== undefined) parameters.generate_audio = input.with_sound;
  return generate(ctx, input, project, {
    codex: true, media: replace?.node_type ?? input.media ?? "image", prompt, title, count: input.count ?? 1,
    parameters, refs, replace, warnings: [],
  }, start);
}

export const draw = oneEdit(async (ctx, input) => {
  const start = Date.now();
  const { prompt, paths } = generationInput(input);
  const title = input.title?.trim() || titleFrom(prompt);
  const count = input.count ?? 1;
  const projectId = input.project_id ?? ctx.session.project?.id;
  let project = projectId != null || paths.some(isId) ? await resolveProject(ctx, projectId) : null;
  if (project && (await projectState(ctx, project))?.generation_executor === "codex") {
    return generateCodex(ctx, project, input, { prompt, paths, title, start });
  }
  const model = await resolveModel(ctx, { ...input, media: input.media ?? "image" });
  const typed = await inspect(ctx, project, paths);
  const { parameters, warnings } = checked(model, input, typed);
  checkNewBindings(typed, []);
  const workflow = project && (await loadWorkflow(await ctx.getApi(), project.workflow_id)).workflow;
  const { assessment, same } = newRequest(workflow, { model, count, parameters }, prompt);
  const confirmation = confirm("adcraft_draw", input, assessment, project, { same });
  if (confirmation) return confirmation;
  const { thread } = ctx.codexIdentity ?? {};
  // One conversation gets the same new project again if it repeats an approved call.
  const request_key = same && thread ? "skill-draw-" + decisionHash([thread, title, prompt, model.model_id, count, parameters]) : undefined;
  project ??= (await newProject(ctx, { name: title, open: false, request_key })).data.project;
  const refs = paths.every(isId) ? typed : await resolveReferences(ctx, project, paths);
  checked(model, parameters, refs);
  checkNewBindings(refs, []);
  return generate(ctx, input, project, { prompt, title, model, count, parameters, refs, same: same && nodeIds(same), warnings }, start);
});

/** The cost of new nodes and, if the user has to approve it, the nodes that already have this request. */
function newRequest(workflow, item, prompt) {
  const assessment = assessCost([item]);
  if (!assessment.needsConfirmation) return { assessment };
  const same = workflow ? sameRequest(workflow, item.model.output_type, prompt) : [];
  return { same, assessment: same.length ? assessCost([item], nodeIds(same)) : assessment };
}

export const redraw = oneEdit(async (ctx, input) => {
  const start = Date.now();
  const { prompt, paths } = generationInput(input);
  const { project: current, lastNodeIds = [] } = ctx.session;
  const project = await resolveProject(ctx, input.project_id ?? current?.id);
  const api = await ctx.getApi();
  const targetId = input.shot_number ? await shotNode(ctx, project, input) : input.node_id;
  const { workflow } = await loadWorkflow(api, project.workflow_id);
  const state = await projectState(ctx, project);
  let ids = targetId ? [targetId] : current?.id === project.id ? lastNodeIds : [];
  if (!ids.length && input.project_id === "last") ids = await ctx.state.lastNodeIds(api.origin);
  if (ids.length !== 1) {
    const candidates = ids.length ? ids : nodeIds(workflow.nodes.filter((node) =>
      node.status === "ready" && MEDIA.includes(node.node_type)));
    const nodes = summarizeNodes(workflow, null, { nodeIds: candidates, endpoints: await ctx.getEndpoints(), state });
    const data = { state: "needs_input", project, nodes };
    await modelGuidance(ctx, data, workflow);
    return { summary: "Choose one result and pass its node_id to adcraft_redraw.", data };
  }
  const node = requiredNode(workflow, ids[0]);
  const codex = executorFor(state, node.node_id) === "codex";
  const override = !codex && state?.generation_executor === "codex";
  if (override && (!input.node_id || input.mode !== "replace")) {
    throw new AdcraftError("provider_override", "For this provider node, name its node_id and choose replace. Confirm costs before running.");
  }
  const replace = codex || input.mode === "replace" ? node : null;
  if (node.execution_mode === "source_only" && ["video", "audio"].includes(node.node_type)) {
    throw new AdcraftError("node_prompt_empty", "Uploaded clips have no prompt to reuse. Describe the clip in adcraft_draw.");
  }
  if (!MEDIA.includes(node.node_type) || (replace && node.execution_mode === "source_only")) {
    throw new AdcraftError("node_not_runnable", "Choose a generated result or make a variant of an uploaded image.");
  }
  if (!replace && (!node.output_asset_id || node.status !== "ready")) {
    throw new AdcraftError("node_output_not_ready", "Wait for the original result before making a variant.");
  }
  if (replace) checkRevision(workflow, node);
  if (codex) {
    const previous = node.generation_prompt?.trim();
    return generateCodex(ctx, project, input, {
      prompt: previous ? `${previous}\n\n${prompt}` : prompt,
      paths, title: input.title?.trim(), start, workflow, replace,
    });
  }
  const request = { ...input, node_id: node.node_id };
  const repeat = { tool: "adcraft_redraw", arguments: request };
  const zh = state && (await readReport(projectWork(ctx, api, project)))?.language === "zh";
  const cancelled = replace && cancelledFirst(workflow, project, state, [node], repeat, zh);
  if (cancelled) return cancelled;
  const first = replace && missingReferences(workflow, project, [node], repeat);
  if (first?.data.next[0].tool === "adcraft_wait") return first;
  const bindings = incoming(workflow, node.node_id);
  const original = nodeParameters(node, bindings);
  const overrides = { ...original, ...input };
  const model = replace ? await modelForNode(ctx, node, overrides) : await variantModel(ctx, node, workflow, overrides);
  const limit = imageReferenceLimit(model);
  const newTake = !replace && (node.node_type !== "image" || paths.length >= limit);
  const previousPrompt = node.generation_prompt?.trim();
  if (newTake && !previousPrompt) {
    throw new AdcraftError("node_prompt_empty",
      "This result has no original prompt to reuse. Describe the new result in adcraft_draw.");
  }

  // A replacement keeps its references, so naming one of them again adds nothing.
  const connected = replace ? bindings.filter((b) => b.input_role !== "text_context")
    .map(({ source }) => source.source_node_id ?? source.source_asset_id) : [];
  const additional = (refs) => refs.filter((ref) => !connected.includes(ref.node_id ?? ref.asset_id));
  const requested = additional(await inspect(ctx, project, paths));
  const existing = replace ? boundMedia(bindings) : [];
  const base = replace || newTake ? [] : [{
    node_id: node.node_id, media_type: "image",
    asset_id: node.output_asset_id, asset_version_id: node.output_asset_version_id,
  }];
  const typed = [...base, ...requested];
  const checkedInput = checked(model, overrides, [...existing, ...typed]);
  checkNewBindings(typed, workflow.bindings, replace?.node_id);
  requireSources(workflow, typed);
  const parameters = { ...original, ...checkedInput.parameters };
  const inherited = newTake && limit > requested.length ? await inheritedImages(ctx, project, workflow, bindings) : [];
  const source = { video: "footage", audio: "audio", image: "image" }[node.node_type];
  const note = newTake
    ? `This is a new take from the same prompt without editing the original ${source}, so details can differ.`
    : "";
  const wording = newTake ? `${previousPrompt}\n\n${prompt}` : prompt;
  const { assessment, same } = replace
    ? { assessment: await runCost(ctx, workflow, [node], [{ model, parameters }], null, [prompt, parameters, requested], state) }
    : newRequest(workflow, { model, parameters }, wording);
  const confirmation = confirm("adcraft_redraw", request, assessment, project, { note, first, override, same });
  if (confirmation) return confirmation;
  if (first) return first;

  const resolved = paths.every(isId) ? requested : additional(await resolveReferences(ctx, project, paths));
  const refs = newTake ? combineImages(inherited, resolved, limit) : [...base, ...resolved];
  checked(model, parameters, [...existing, ...refs]);
  checkNewBindings(refs, workflow.bindings, replace?.node_id);
  const result = await generate(ctx, input, project, {
    prompt: wording, same: same && nodeIds(same),
    title: input.title?.trim(), originalTitle: node.title, model, count: 1, parameters, refs, replace, override,
    warnings: checkedInput.warnings,
  }, start);
  if (note) result.summary += " " + note;
  return result;
}, (ctx, input) => input.node_id || input.shot_number ? null : ctx.session.lastNodeIds);
