import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { publicField } from "./context.mjs";
import { AdcraftError } from "./errors.mjs";
import { ApiClient } from "./http.mjs";
import { readSettings, writeSettings } from "./state.mjs";

const sessions = "/api/v2/codex/sessions";
const identities = new Set();

export function createIdentity(thread) {
  const identity = { sessionId: "cxs_" + randomUUID(), thread, connections: new Map(), active: true };
  identities.add(identity);
  return identity;
}

const processIdentity = createIdentity();
export function sessionIdFor(work) {
  return identityFor(work).sessionId;
}

function identityFor(work) {
  return work.codexIdentity ?? processIdentity;
}

export async function liveSessions({ api, signal }) {
  const { data } = await api.get(sessions, { signal });
  return new Set(data.sessions.filter(s => s.connected).map(s => s.session_id));
}

function heartbeat(identity, origin, checked, workflowId) {
  const current = identity.connections.get(origin);
  if (current) {
    current.reports.set(workflowId ?? "", checked);
    return;
  }
  // A tool call's abort signal expires with the call. The conversation owns this connection.
  const client = new ApiClient({ origin, timeoutMs: 3500 });
  const endpoint = sessions + "/" + identity.sessionId;
  const timer = setInterval(() => client.post(endpoint + "/heartbeat").catch(() => {}), 60_000);
  timer.unref();
  identity.connections.set(origin, { timer, client, reports: new Map([[workflowId ?? "", checked]]) });
}

export async function endIdentity(identity) {
  if (!identity.active) return;
  identity.active = false;
  const requests = [];
  for (const { timer, client } of identity.connections.values()) {
    clearInterval(timer);
    requests.push(client.request("DELETE", sessions + "/" + identity.sessionId, { timeoutMs: 900 }).catch(() => {}));
  }
  identity.connections.clear();
  identities.delete(identity);
  await Promise.all(requests);
}

export async function endSessions() {
  await Promise.all([...identities].map(endIdentity));
}

// People write "GPT 6.3 Astra" where the host lists "gpt-6.3-astra".
const modelName = name => name?.trim().toLowerCase().replace(/[\s_-]+/g, "-");
export const sameModel = (one, other) => modelName(one) === modelName(other);
// It can call a generator but is none itself. gpt-image-1 would be.
export const isLanguageModel = name => /^(?:(?:chat)?gpt-?(?:\d|oss)|o\d|codex-)(?!.*(?:image|audio|tts|video))/.test(modelName(name));

export function workerChoice(previous, reported) {
  const { requested, used, reason, available } = reported;
  const listed = model => available?.find(name => sameModel(name, model));
  if (previous && !requested?.trim() && !used?.trim()) {
    // The agreed model can leave the list later. Then only the user can choose another one.
    if (previous.used && available && !listed(previous.used)) {
      return { selection: { requested: previous.used, available, reason: previous.used + " is no longer listed." } };
    }
    return { selection: { ...previous, available: available ?? previous.available } };
  }
  const invalid = message => new AdcraftError("invalid_arguments", message);
  const missing = model => invalid(`${model} is not listed in available. List this session's subagent models there. ` +
    "If it is missing, leave used out, give the reason and ask the user which model to use.");
  if (requested?.trim() && !used?.trim()) {
    const name = listed(requested);
    if (name && !reason?.trim()) return workerChoice(previous, { ...reported, used: name });
    if (name) throw invalid(`${requested} is listed as available. Report it as used, or take it off the list and give the reason.`);
    if (!reason?.trim()) throw missing(requested);
  }
  if (used?.trim() && available && !listed(used)) throw missing(used);
  if (requested && used?.trim() && !sameModel(used, requested) && !reason?.trim()) {
    throw invalid("Explain why used differs from the requested model. Ask before using another model.");
  }
  const before = previous?.used || previous?.requested || (used && requested);
  const after = used || requested;
  return { selection: reported, change: before && !sameModel(before, after) ? before : null };
}

export async function register({ api, signal, root, mcp, codexIdentity }, report) {
  const identity = codexIdentity ?? processIdentity;
  const { abilities, agent_model, label, client_version, workflow_id } = report;
  if (abilities.video.state === "available" && /video[_.-]understanding/i.test(abilities.video.tool ?? "")) {
    throw new AdcraftError("invalid_arguments", "Video understanding only inspects footage. Check for a tool that generates video.");
  }
  for (const [kind, ability] of Object.entries(abilities)) {
    if (ability.runs_in === "none") delete ability.runs_in;
    if (ability.state === "unavailable" && !ability.reason?.trim()) {
      throw new AdcraftError("invalid_arguments", `Explain why ${kind} is unavailable in this session.`);
    }
  }
  for (const kind of ["image", "video", "audio"]) {
    if (abilities[kind].state === "available" && !/^\S+$/.test(abilities[kind].tool?.trim() ?? "")) {
      throw new AdcraftError("invalid_arguments",
        `Report the exact name of the ${kind} tool from this session's tool list. If no tool generates it, report unavailable with a reason.`);
    }
  }
  const checked = JSON.parse(JSON.stringify({ abilities, agent_model }, publicField));
  const { data } = await api.post(sessions, {
    json: { ...checked, session_id: identity.sessionId, workflow_id, label, client_version }, signal,
  });
  if (!identity.active) {
    await api.request("DELETE", sessions + "/" + identity.sessionId, { timeoutMs: 900 }).catch(() => {});
    throw new AdcraftError("codex_session_not_found", "This Codex conversation has ended. Start a new takeover.");
  }
  checked.language = report.language;
  if (report.confirm_model_change && agent_model.used) checked.confirm_model_change = true;
  heartbeat(identity, api.origin, checked, workflow_id);
  // CLI calls are separate processes. An MCP conversation must always inspect its own tools.
  if (!mcp) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeSettings(join(root, "cli.json"), checked);
  }
  return { ...data, language: report.language };
}

export function sessionReport(work) {
  const identity = identityFor(work);
  if (!identity.active) return null;
  const connection = identity.connections.get(work.api.origin);
  if (!connection) return null;
  const key = work.workflow_id ?? work.project?.workflow_id ?? "";
  return connection.reports.get(key) ?? connection.reports.get("") ?? null;
}

export function cliReport(root) {
  return readSettings(join(root, "cli.json"), "report", null, v => v?.abilities && v.agent_model);
}

export async function checkedSession(work) {
  const report = sessionReport(work);
  if (report) return report;
  if (!work.mcp) {
    const checked = await cliReport(work.root);
    if (checked) {
      await register(work, { ...checked, workflow_id: work.workflow_id ?? work.project?.workflow_id });
      return sessionReport(work);
    }
  }
  throw new AdcraftError("codex_ability_unchecked", "Inspect the tools in this session and call adcraft_takeover first. 请先检查本次会话的能力。");
}
