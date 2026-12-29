import { setTimeout as sleep } from "node:timers/promises";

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
