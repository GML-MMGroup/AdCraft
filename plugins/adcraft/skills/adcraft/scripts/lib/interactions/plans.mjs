import { summarizeNodes, waitForNodes } from "../ops/canvas.mjs";

// Timeline cards are snapshots. A later receipt or replacement closes the older card.
export function planState(items) {
  const closed = new Set();
  let expiredPlan = null;
  let newerMessage = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const { speaker, action_receipt, command_plan: plan } = items[i];
    if (speaker === "user") newerMessage = true;
    if (action_receipt?.plan_id) closed.add(action_receipt.plan_id);
    if (!plan) continue;
    if (plan.supersedes_plan_id) closed.add(plan.supersedes_plan_id);
    if (closed.has(plan.plan_id)) continue;
    closed.add(plan.plan_id);
    if (!plan.confirmation_required || plan.status !== "pending_confirmation") continue;
    if (Date.parse(plan.expires_at) > Date.now()) return { plan, expiredPlan: null };
    if (!newerMessage) expiredPlan ??= plan;
  }
  return { plan: null, expiredPlan };
}

// Only new drafts can be edited by a chat-confirmable plan. Runs use the final canvas after all edits.
export function previewPlan(plan, workflow) {
  const ids = [...new Set(plan.operations.flatMap(op => [op.node?.node_id, op.target?.node_id, op.source?.node_id]).filter(Boolean))];
  const nodes = new Map(workflow.nodes.map(n => [n.node_id, n]));
  const bindings = [...workflow.bindings];
  const targets = ids.map(id => nodes.get(id));
  const unsafe = plan.risk === "destructive_authoring" || plan.operations.some(op =>
    op.operation_type.startsWith("delete_") || op.operation_type === "patch_binding"
    || (op.operation_type === "patch_editable_node" && op.node.kind === "node_id"));
  const idOf = ref => ref.node_id ?? `draft:${ref.operation_id}`;
  const lookup = ref => nodes.get(idOf(ref));
  const runs = new Set();
  for (const op of plan.operations) {
    if (op.operation_type === "create_draft_node") {
      nodes.set(idOf(op), { ...op, node_id: idOf(op), status: "draft" });
    } else if (!unsafe && op.operation_type === "patch_editable_node") {
      const draft = lookup(op.node);
      for (const field of ["title", "summary_prompt", "generation_prompt", "structured_content",
        "model_selection_mode", "model_ref", "parameters"]) {
        if (op[field] != null) draft[field] = op[field];
      }
    } else if (op.operation_type === "create_binding") {
      const source = op.source.kind === "image_asset"
        ? { source_asset_id: op.source.asset_id, source_asset_version_id: op.source.version_id }
        : { source_node_id: idOf(op.source) };
      bindings.push({ source, target_node_id: idOf(op.target), enabled: true,
        input_role: op.binding_kind.endsWith("_context") ? "text_context" : op.binding_kind });
    } else if (op.operation_type === "request_node_run") {
      runs.add(lookup(op.node));
    }
  }
  return { ids, targets, unsafe, lookup, runs: [...runs], workflow: { ...workflow, nodes: [...nodes.values()], bindings } };
}

export function planSummary(text) {
  // The compiler joins operation IDs with commas instead of giving a human summary.
  return text?.replace(/\b(?:create_draft_node|patch_editable_node|delete_node|request_node_run|(?:create|patch|delete)_binding):[\w-]+(?:,\s*)?/g, "");
}

function restart(project_id, node) {
  if (node?.status === "ready" && node.output_asset_id) {
    return { tool: "adcraft_redraw", arguments: { project_id, node_id: node.node_id, mode: "variant",
      instruction: "Make another version." }, why: `Keep the existing result and make a new version of “${node.title}”.` };
  }
  if (node && ["draft", "failed"].includes(node.status)) {
    return { tool: "adcraft_run", arguments: { project_id, node_ids: [node.node_id], retry_failed: node.status === "failed" },
      why: `Generate “${node.title}” from the saved draft.` };
  }
  return { tool: "adcraft_open", arguments: { project_id, page: "canvas" }, why: "Review the target on the canvas." };
}

// AdCraft starts these runs itself, without another confirmation.
const STARTS_LATER = ["execution_cancelling", "run_admission_pending"];

export async function checkPlanRuns(ctx, project, planId, items, view) {
  const receipt = items.findLast(item => item.action_receipt?.plan_id === planId)?.action_receipt;
  if (STARTS_LATER.includes(receipt?.error_code)) {
    view.state = "working";
    return [];
  }
  const refused = receipt?.run_queue_errors?.length > 0;
  const runs = receipt?.operation_results?.filter(op => op.node_id && (op.status === "queued" || refused && op.status === "failed")) ?? [];
  if (!runs.length) return [];
  const ids = [...new Set(runs.map(op => op.node_id))];
  const { workflow, runtime, settled } = await waitForNodes(ctx, project, ids, { waitSeconds: 0 });
  // The timeline receipt predates queue admission. Keep UTC microseconds when comparing attempts.
  const created = receipt.created_at.replace(/Z$/, "");
  const started = [];
  const missed = [];
  for (const id of ids) {
    const node = workflow.nodes.find(n => n.node_id === id);
    if (node?.latest_attempt?.created_at?.replace(/Z$/, "") >= created) started.push(id);
    else missed.push(node);
  }
  view.next = [];
  if (started.length) view.next.push({ tool: "adcraft_wait", arguments: { project_id: project.id, node_ids: started },
    why: "Check the nodes this plan started." });
  if (missed.length) {
    view.state = started.length ? "partial" : "failed";
    view.error_code = "run_queue_failed";
    view.reply = started.length ? "Only part of the plan started. Check the remaining drafts before trying again."
      : (receipt.status === "not_applied" ? "No generation started."
        : "AdCraft saved the plan changes, but no generation started. Any existing results are from earlier runs.")
        + (receipt.error_message ? " " + receipt.error_message : "");
    view.next.push(...missed.map(node => restart(project.id, node)));
  } else if (!settled) {
    view.state = "working";
  } else {
    const nodes = summarizeNodes(workflow, runtime, { nodeIds: started });
    const failures = nodes.filter(n => n.status === "failed");
    if (failures.length) {
      view.state = failures.length === nodes.length ? "failed" : "partial";
      view.reply = [view.reply, failures[0].error].filter(Boolean).join("\n\n");
    }
  }
  return started;
}
