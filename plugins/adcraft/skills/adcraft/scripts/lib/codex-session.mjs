import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { publicField } from "./context.mjs";
import { AdcraftError } from "./errors.mjs";
import { ApiClient } from "./http.mjs";
import { readSettings, writeSettings } from "./state.mjs";

const sessions = "/api/v2/codex/sessions";
export const sessionId = "cxs_" + randomUUID();
const endpoint = sessions + "/" + sessionId;
const connected = new Map();

export async function liveSessions({ api, signal }) {
  const { data } = await api.get(sessions, { signal });
  return new Set(data.sessions.filter(s => s.connected).map(s => s.session_id));
}

function heartbeat(origin, checked) {
  if (connected.has(origin)) {
    connected.get(origin).checked = checked;
    return;
  }
  // A tool call's abort signal expires with the call. The process owns this connection.
  const client = new ApiClient({ origin, timeoutMs: 3500 });
  const timer = setInterval(() => client.post(endpoint + "/heartbeat").catch(() => {}), 60_000);
  timer.unref();
  connected.set(origin, { timer, client, checked });
}

export async function endSessions() {
  const requests = [];
  for (const { timer, client } of connected.values()) {
    clearInterval(timer);
    requests.push(client.request("DELETE", endpoint, { timeoutMs: 900 }).catch(() => {}));
  }
  connected.clear();
  await Promise.all(requests);
}

// People write "GPT 6.3 Astra" where the host lists "gpt-6.3-astra".
const modelName = name => name?.trim().toLowerCase().replace(/[\s_-]+/g, "-");
export const sameModel = (one, other) => modelName(one) === modelName(other);

export async function register({ api, signal, root, mcp }, report) {
  const { abilities, agent_model, label, client_version } = report;
  if (abilities.video.state === "available" && /video[_.-]understanding/i.test(abilities.video.tool ?? "")) {
    throw new AdcraftError("invalid_arguments", "Video understanding only inspects footage. Check for a tool that generates video.");
  }
  for (const [kind, ability] of Object.entries(abilities)) {
    if (ability.state === "unavailable" && !ability.reason?.trim()) {
      throw new AdcraftError("invalid_arguments", `Explain why ${kind} is unavailable in this session.`);
    }
  }
  if (agent_model.requested && !sameModel(agent_model.used, agent_model.requested) && !agent_model.reason?.trim()) {
    throw new AdcraftError("invalid_arguments", "Explain the model difference. Ask before using another model.");
  }
  const checked = JSON.parse(JSON.stringify({ abilities, agent_model }, publicField));
  const { data } = await api.post(sessions, { json: { ...checked, session_id: sessionId, label, client_version }, signal });
  heartbeat(api.origin, checked);
  // CLI calls are separate processes. An MCP conversation must always inspect its own tools.
  if (!mcp) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeSettings(join(root, "cli.json"), checked);
  }
  return data;
}

export async function checkedSession(work) {
  if (connected.has(work.api.origin)) return connected.get(work.api.origin).checked;
  if (!work.mcp) {
    const checked = await readSettings(join(work.root, "cli.json"), "report", null, v => v?.abilities && v.agent_model);
    if (checked) return register(work, checked);
  }
  throw new AdcraftError("codex_ability_unchecked", "Inspect the tools in this session and call adcraft_takeover first. 请先检查本次会话的能力。");
}
