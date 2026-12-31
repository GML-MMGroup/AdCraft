import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export function decisionHash(value) {
  const json = JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash("sha256").update(json).digest("hex");
}

// Before nodes exist there is no run key. Share only overlapping calls, never a later deliberate edit.
export function oneEdit(edit, scope) {
  const pending = new Map();
  return async (ctx, input) => {
    const project = input.project_id ?? ctx.codexIdentity?.sessionId ?? ctx.session.project?.id;
    const key = decisionHash([ctx.config?.url, ctx.cwd, project, scope?.(ctx, input), input]);
    if (pending.has(key)) return pending.get(key);
    const result = edit(ctx, input);
    pending.set(key, result);
    try {
      return await result;
    } finally {
      pending.delete(key);
    }
  };
}

// The canvas moved on after it was read, or the run that has just delivered a result is still being closed.
// The server has changed nothing when it answers with one of these.
const TRY_AGAIN = ["workflow_revision_conflict", "workflow_state_conflict", "run_intent_stale", "node_already_ran_in_execution"];

export async function loadWorkflow(api, workflowId) {
  const { data, etag } = await api.get(`/api/v2/workflows/${encodeURIComponent(workflowId)}`);
  return { workflow: data, etag };
}

/**
 * Run one semantic change against the current workflow revision. The user may be editing the same canvas in the
 * browser, so if it has changed the workflow is reloaded and `change` runs again. `change` must therefore issue
 * at most one mutating request and derive everything it sends from its argument.
 *
 * @template T
 * @param {import("./http.mjs").ApiClient} api
 * @param {string} workflowId
 * @param {(current: {workflow: any, etag: string}) => Promise<T>} change
 * @returns {Promise<T>}
 */
export async function mutateWorkflow(api, workflowId, change, { attempts = 5 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const current = await loadWorkflow(api, workflowId);
    try {
      return await change(current);
    } catch (error) {
      if (!TRY_AGAIN.includes(error?.code) || attempt >= attempts) throw error;
      await sleep(40 * 2 ** attempt);
    }
  }
}
