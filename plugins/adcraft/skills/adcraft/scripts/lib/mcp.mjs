import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { createSession, emptySession, failure, success, VERSION } from "./context.mjs";
import { createIdentity, endIdentity, endSessions } from "./codex-session.mjs";
import { findTool, invokeTool, TOOLS } from "./tools.mjs";
import { validate } from "./validate.mjs";

const MAX_THREADS = 128;
const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERSIONS = [MODERN, ...LEGACY];
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER = { name: "adcraft", version: VERSION };
const CAPABILITIES = { tools: {} };
const PUBLIC_CACHE = { ttlMs: 300_000, cacheScope: "public" };
// Codex lists the plugin with only the first 250 characters or so of this text.
const INSTRUCTIONS = [
  "Provider uses adcraft_draw or adcraft_chat. Only AdCraft makes media. Ask before paying, never substitute.",
  "Codex main alone uses adcraft_takeover after checking tools, adcraft_plan, adcraft_claim, delegate, review, adcraft_submit.",
  "Keep the project's executor unless the user requests a switch. Ask once for a new project if unspecified.",
  "For Codex, read references/codex.md. Preserve settled facts, pass full subagent prompts and block only missing abilities. No outside calls.",
  "When a tool reports that AdCraft is not running, call adcraft_start, then repeat the call.",
  "Use project.id as project_id on follow-ups. Use adcraft_tasks for Codex work. Never wait for yourself.",
  "For provider work call adcraft_wait while working. Relay questions in the user's language and send choices with adcraft_answer.",
  "Ask before installing or paying for generation. Set confirm_cost only with the user's explicit agreement.",
  "Show a picture as a Markdown image from its saved_to path, never as image data. Add saved file paths and the canvas link.",
  "Providers need keys. Codex can make content without provider keys when the tools are available.",
].join(" ");
const LIST = TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
  name, title, description, inputSchema, annotations,
}));

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value) => typeof value === "string" || Number.isSafeInteger(value);

// Did a call move the conversation on, to accepted work, to another project or to other results? One that
// failed or was cancelled does not switch the project if it only looked something up there.
function moved(before, after, finished) {
  if (after.accepted !== before.accepted) return true;
  const switched = after.project?.id !== before.project?.id;
  if (switched && !after.lastNodeIds.length) return finished;
  return switched || !isDeepStrictEqual(after.lastNodeIds, before.lastNodeIds);
}

// Overlapping calls each work on the conversation as it was on arrival. Only the save choices are shared,
// because every call adds its own nodes to them.
function copyOf({ saveChoices, ...rest }) {
  return { ...structuredClone(rest), saveChoices };
}

function workspace(roots) {
  for (const root of Array.isArray(roots) ? roots : []) {
    if (typeof root?.uri !== "string" || !/^file:\/\//i.test(root.uri)) continue;
    try {
      const path = fileURLToPath(root.uri);
      if (isAbsolute(path) && !path.includes("\0")) return path;
    } catch {
      // A root may be malformed or belong to a different operating system.
    }
  }
  const dir = process.env.CLAUDE_PROJECT_DIR;
  return dir && isAbsolute(dir) ? dir : null;
}

function toolResult(body, images = []) {
  const content = [{ type: "text", text: JSON.stringify(body) }];
  for (const { mimeType, data } of images.slice(0, 4)) {
    if (Buffer.isBuffer(data) && data.length <= 1_000_000 && /^image\/(png|jpeg|gif|webp)$/.test(mimeType)) {
      content.push({ type: "image", mimeType, data: data.toString("base64") });
    }
  }
  return body.ok ? { content } : { content, isError: true };
}

function progressReporter(token, send) {
  let previous = -1;
  return (message, fraction) => {
    if (!identifier(token)) return;
    const known = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 && fraction > previous;
    previous = known ? fraction : previous + 1;
    const params = { progressToken: token, progress: previous, ...(known && { total: 1 }), message };
    send({ method: "notifications/progress", params });
  };
}

export function serve(write) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const active = new Map();
  let closed = false;
  let legacy = null;
  let session;
  let directory;
  const threads = new Map();
  const connectionIdentity = createIdentity();
  let arrivals = 0;
  let nextRootId = 0;
  let pendingRoots;
  let roots;

  function send(message) {
    if (!closed) write(JSON.stringify(Array.isArray(message) ? message : { jsonrpc: "2.0", ...message }) + "\n");
  }

  // Legacy roots/list is a reverse request. Keep reading while the client answers.
  function legacyRoots() {
    if (!legacy.initialized || !legacy.roots) return null;
    if (roots) return roots;
    roots = new Promise((resolve) => {
      const id = `adcraft-roots-${++nextRootId}`;
      const timer = setTimeout(() => {
        send({ method: "notifications/cancelled", params: { requestId: id } });
        pendingRoots.finish();
      }, 1500);
      pendingRoots = {
        id,
        finish(list) {
          clearTimeout(timer);
          pendingRoots = null;
          resolve(list);
        },
      };
      send({ id, method: "roots/list" });
    });
    return roots;
  }

  function threadFor(id) {
    // Without a usable id the host cannot identify a conversation. Keep the
    // old isolated memory behaviour while sharing one connection identity.
    if (typeof id !== "string" || !id || id.length > 256 || /[\\\s\p{Cc}]/u.test(id)) {
      return { memory: emptySession(), codexIdentity: connectionIdentity };
    }
    const thread = threads.get(id) ?? { memory: emptySession(), codexIdentity: createIdentity(id) };
    // A map keeps insertion order, so the first key is the conversation that was quiet for longest.
    threads.delete(id);
    threads.set(id, thread);
    if (threads.size > MAX_THREADS) {
      const oldest = threads.keys().next().value;
      const evicted = threads.get(oldest);
      threads.delete(oldest);
      endIdentity(evicted.codexIdentity).catch(() => {});
    }
    return thread;
  }

  function notify(method, params) {
    if (method === "notifications/cancelled") {
      active.get(params.requestId)?.abort();
    } else if (legacy && method === "notifications/initialized") {
      legacy.initialized = true;
    } else if (legacy?.watchRoots && method === "notifications/roots/list_changed") {
      pendingRoots?.finish();
      roots = null;
    }
  }

  async function call(id, tool, params, modern, respond, error) {
    const controller = new AbortController();
    const { signal } = controller;
    active.set(id, controller);
    const progress = progressReporter(params._meta?.progressToken, (event) => {
      if (!signal.aborted && active.get(id) === controller) send(event);
    });
    const arrival = ++arrivals;
    let finished = false;
    let thread, before, memory;
    try {
      const args = validate(tool.inputSchema, params.arguments === undefined ? {} : params.arguments);
      let list;
      if (modern && object(params._meta[CAPABILITIES_KEY].roots)) {
        const response = params.inputResponses?.roots;
        if (!response) return respond({ resultType: "input_required", inputRequests: { roots: { method: "roots/list" } } });
        if (!Array.isArray(response.roots)) return error(id, -32602, "Invalid roots response.");
        list = response.roots;
      }
      const threadId = params._meta?.threadId;
      thread = modern || threadId != null ? threadFor(threadId) : legacy;
      before = thread.memory;
      memory = copyOf(before);
      progress(tool.title);
      if (!modern) list = await legacyRoots();
      signal.throwIfAborted();
      const cwd = workspace(list);
      if (!session || cwd !== directory) {
        directory = cwd;
        const current = createSession({ cwd, mcp: true });
        session = current;
        current.catch(() => {
          if (session === current) session = null;
        });
      }
      const result = await invokeTool(tool, args, (await session).context, {
        signal, progress, memory, isolated: args.project_id !== "last", codexIdentity: thread.codexIdentity,
      });
      finished = !signal.aborted;
      if (finished) respond(toolResult(success(result), result.images));
    } catch (cause) {
      if (!signal.aborted) respond(toolResult(failure(cause)));
    } finally {
      // Among overlapping calls the last arrival wins, but a status check must not undo a drawing.
      if (thread && !(thread.changedBy > arrival) && moved(before, memory, finished)) {
        thread.memory = memory;
        thread.changedBy = arrival;
      }
      active.delete(id);
    }
  }

  function dispatch(request, reply = send) {
    function error(id, code, message, data) {
      reply({ id, error: { code, message, data } });
    }
    if (!object(request) || request.jsonrpc !== "2.0") return error(null, -32600, "Invalid request.");
    const { id, method, params = {} } = request;
    if (method === undefined && ("result" in request || "error" in request)) {
      if (pendingRoots && id === pendingRoots.id) pendingRoots.finish(request.result?.roots);
      return;
    }
    if (typeof method !== "string" || (id !== undefined && !identifier(id))) {
      return error(identifier(id) ? id : null, -32600, "Invalid request.");
    }
    if (id === undefined) {
      if (object(params)) notify(method, params);
      return;
    }
    if (active.has(id)) return error(id, -32600, "Request ID is already in use.");
    if (!object(params) || (params._meta !== undefined && !object(params._meta))) {
      return error(id, -32602, "Expected an object for params and _meta.");
    }
    const meta = params._meta ?? {};
    if (method === "initialize") {
      const { protocolVersion, capabilities = {} } = params;
      if (typeof protocolVersion !== "string" || !object(capabilities)) {
        return error(id, -32602, "Expected a protocolVersion and capabilities.");
      }
      if (legacy) return error(id, -32600, "Already initialized.");
      const version = LEGACY.includes(protocolVersion) ? protocolVersion : LEGACY[0];
      legacy = {
        version, memory: emptySession(), codexIdentity: connectionIdentity,
        roots: object(capabilities.roots), watchRoots: capabilities.roots?.listChanged === true,
      };
      const result = { protocolVersion: version, capabilities: CAPABILITIES, serverInfo: SERVER, instructions: INSTRUCTIONS };
      return reply({ id, result });
    }
    const modern = VERSION_KEY in meta || CAPABILITIES_KEY in meta || method === "server/discover";
    if (modern) {
      const requested = meta[VERSION_KEY];
      if (typeof requested !== "string" || !object(meta[CAPABILITIES_KEY])) {
        return error(id, -32602, "Include the protocol version and client capabilities in _meta.");
      }
      if (requested !== MODERN) {
        return error(id, -32022, "Unsupported protocol version", { requested, supported: VERSIONS });
      }
    }
    function respond(body) {
      const result = modern ? { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": SERVER }, ...body } : body;
      reply({ id, result });
    }
    if (!modern && method === "ping") return respond({});
    if (method === "server/discover") {
      return respond({ ...PUBLIC_CACHE, supportedVersions: VERSIONS, capabilities: CAPABILITIES, instructions: INSTRUCTIONS });
    }
    if (method !== "tools/list" && method !== "tools/call") return error(id, -32601, "Method not found.");
    if (!modern && !legacy) return error(id, -32602, "Initialize first or include protocol metadata in _meta.");
    if (method === "tools/list") return respond({ ...(modern && PUBLIC_CACHE), tools: LIST });
    const tool = findTool(params.name);
    if (!tool) return error(id, -32602, "Unknown tool. Use tools/list to see available names.");
    if (params.arguments !== undefined && !object(params.arguments)) return error(id, -32602, "Expected an arguments object.");
    if ("progressToken" in meta && !identifier(meta.progressToken)) return error(id, -32602, "Invalid progress token.");
    return call(id, tool, params, modern, respond, error).catch(() => error(id, -32603, "Could not return the tool result."));
  }

  input.on("line", (line) => {
    let request;
    try {
      // Windows PowerShell can prefix a UTF-8 pipeline with a byte order mark.
      request = JSON.parse(line.replace(/^\uFEFF/, ""));
    } catch {
      return send({ id: null, error: { code: -32700, message: "Parse error." } });
    }
    // Only the March 2025 revision requires receiving batches.
    if (legacy?.version === "2025-03-26" && Array.isArray(request) && request.length) {
      const replies = [];
      const collect = (message) => replies.push({ jsonrpc: "2.0", ...message });
      Promise.all(request.map((part) => dispatch(part, collect))).then(() => {
        if (replies.length) send(replies);
      });
    } else {
      dispatch(request);
    }
  });

  function shutdown() {
    if (closed) return;
    closed = true;
    for (const controller of active.values()) controller.abort();
    pendingRoots?.finish();
    input.close();
    // Give pending writes and abort handlers a chance to finish, even if an operation ignores its signal.
    endSessions().catch(() => {});
    setTimeout(() => process.exit(0), 1200).unref();
  }
  input.on("close", shutdown);
  input.on("error", shutdown);
  process.stdout.on("error", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
