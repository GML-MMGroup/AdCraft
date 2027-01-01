import { openBrowser as launch } from "./browser.mjs";
import { loadConfig } from "./config.mjs";
import { AdcraftError, toAdcraftError } from "./errors.mjs";
import { ApiClient } from "./http.mjs";
import { findEndpoints as locate, windowsTask } from "./stack.mjs";
import { createStateStore, StateStore } from "./state.mjs";

export const VERSION = "1.1.0";

export function success({ summary, data }) {
  return { ok: data?.state !== "failed", summary, ...data };
}

// Upstream errors may include debug fields. Only pass on the parts suitable for a chat or terminal.
export function publicField(key, value) {
  if (/^(?:stack|traceback|authorization|cookie|.*(?:password|secret|credential|token|api[_-]?key))$/i.test(key)) return undefined;
  if (typeof value !== "string") return value;
  return value
    .replace(/\n\s*at [^\n]+[\s\S]*$/, "")
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi, "[redacted]")
    .replace(/\b(?:api[_-]?key|password|token|secret)\s*[:=]\s*\S+|\b(?:sk|ms)-[\w.-]{8,}/gi, "[redacted]")
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[redacted]@");
}

export function failure(cause) {
  let error = toAdcraftError(cause);
  if (error.code === "internal_error") {
    error = new AdcraftError("internal_error", "AdCraft could not complete the operation.", {
      hint: "Check adcraft_status and try again.",
    });
  }
  return { ok: false, error: JSON.parse(JSON.stringify(error.toJSON(), publicField)) };
}

class SessionApi extends ApiClient {
  constructor(options, invalidate) {
    super(options);
    this.invalidate = invalidate;
  }

  async request(...args) {
    try {
      return await super.request(...args);
    } catch (error) {
      // A rejected edit does not mean the service disappeared.
      if (error.code !== "cancelled" && (!error.status || error.status >= 500 || error.code === "unexpected_response")) {
        this.invalidate();
      }
      throw error;
    }
  }
}

// "accepted" counts the projects, messages and answers that AdCraft has taken over from the conversation.
export function emptySession() {
  return { project: null, lastNodeIds: [], accepted: 0, saveChoices: new Map() };
}

// Without a project, a redraw falls back to the last one saved by any conversation. Keep that from a new one.
class IsolatedState extends StateStore {
  async project() {
    return null;
  }

  async lastNodeIds() {
    return [];
  }
}

const discover = (ctx) => locate(ctx, { includeMode: true });

// A cancelled caller leaves the shared health check running only if another call still needs it.
async function probe(ctx, signal, findEndpoints) {
  const endpoints = await findEndpoints({ ...ctx, signal });
  if (!endpoints?.api) {
    throw new AdcraftError("adcraft_unreachable", "AdCraft is not running.", {
      hint: "Run adcraft_start and try again.", retryable: true,
    });
  }
  return { api: endpoints.api, web: endpoints.web ?? null, mock: endpoints.mock };
}

export async function createSession({
  env = process.env,
  cwd = null,
  mcp = false,
  log = (message) => console.error(message),
  openBrowser = launch,
  findEndpoints = discover,
} = {}) {
  const config = await loadConfig({ env, cwd });
  const state = createStateStore(config);
  const isolatedState = new IsolatedState(config);
  const session = emptySession();
  let connection;

  function context({
    signal = new AbortController().signal, progress = () => {}, isolated = false,
    memory = isolated ? emptySession() : session, codexIdentity = null,
  } = {}) {
    let api;
    let connected;
    let checked = false;
    const ctx = {
      config, env, cwd, state: isolated ? isolatedState : state, signal, log, progress, getApi, getEndpoints,
      session: memory, mcp, codexIdentity,
      // All calls share the connection. Drop it when its address turns out to be closed or taken.
      reconnect() {
        connection = null;
      },
      async openBrowser(url) {
        try {
          return await openBrowser(url, { env, signal, windowsTask: mcp ? windowsTask : null });
        } catch {
          return { opened: false, reason: "Open the link manually in your browser." };
        }
      },
    };

    async function getEndpoints() {
      signal.throwIfAborted();
      if (!connection || (!checked && connection.endpoints?.web === null)) {
        const controller = new AbortController();
        connection = { controller, callers: 0, result: probe(ctx, controller.signal, findEndpoints) };
      }
      checked = true;
      const check = connection;
      if (check.endpoints) return check.endpoints;
      check.callers++;
      let abort;
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        check.endpoints = await Promise.race([check.result, cancelled]);
        return check.endpoints;
      } finally {
        signal.removeEventListener("abort", abort);
        if (--check.callers === 0 && !check.endpoints) {
          check.controller.abort();
          if (connection === check) connection = null;
        }
      }
    }

    async function getApi() {
      const endpoints = await getEndpoints();
      if (connected !== endpoints) {
        connected = endpoints;
        api = new SessionApi({ origin: endpoints.api, signal, allowRemote: config.allowRemote }, () => {
          if (connection?.endpoints === endpoints) connection = null;
        });
        api.mock = endpoints.mock;
      }
      return api;
    }

    return ctx;
  }

  return { context, config, state, session };
}
