import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { AdcraftError } from "./errors.mjs";

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const CONNECTION_RETRY_DELAYS_MS = [150, 500];
const STATUS_WITHOUT_BODY = new Set([204, 205, 304]);

/**
 * Validate a service address and return its origin. AdCraft has no login, and this client uploads local
 * files to it, so anything that is not loopback is refused unless the user opted in explicitly.
 */
export function assertAllowedOrigin(value, { allowRemote = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AdcraftError("invalid_url", `Not a valid AdCraft address: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AdcraftError("invalid_url", `AdCraft addresses must use http or https: ${value}`);
  }
  if (url.username || url.password) {
    throw new AdcraftError("invalid_url", "AdCraft addresses must not contain credentials.");
  }
  if (!allowRemote && !isLoopbackHost(url.hostname)) {
    throw new AdcraftError("remote_not_allowed", `Refusing to talk to a non-local AdCraft address: ${url.origin}`, {
      hint: "Set ADCRAFT_ALLOW_REMOTE=1 only if you trust that server with your files.",
    });
  }
  return url.origin;
}

export function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** One key per logical action: reuse it when repeating the same action, never for a different one. */
export function newIdempotencyKey(action) {
  return `skill-${action}-${randomUUID()}`;
}

/**
 * fetch() on top of node:http. Node's own fetch ends the whole process with an uncatchable assertion when a server
 * closes the connection while a large body is still being read, and AdCraft's web server closes after every response.
 * Every request opens its own connection, so an edit never fails on one that the server has already dropped.
 */
async function httpFetch(url, { method, headers, body, signal }) {
  const form = body instanceof FormData ? new Response(body) : null;
  const incoming = await new Promise((resolve, reject) => {
    const outgoing = (url.protocol === "https:" ? https : http).request(url, {
      method,
      headers: form ? { ...headers, "content-type": form.headers.get("content-type") } : headers,
      signal,
      agent: false,
    });
    outgoing.on("response", resolve);
    outgoing.on("error", reject);
    if (form) pipeline(Readable.fromWeb(form.body), outgoing).catch(reject);
    else outgoing.end(body);
  });
  const init = { status: incoming.statusCode, headers: incoming.headers };
  if (STATUS_WITHOUT_BODY.has(init.status)) {
    incoming.resume();
    return new Response(null, init);
  }
  return new Response(Readable.toWeb(incoming), init);
}

export class ApiClient {
  #origin;
  #fetch;
  #signal;
  #timeoutMs;

  constructor({ origin, fetchImpl = httpFetch, signal = null, timeoutMs = 30_000, allowRemote = false }) {
    this.#origin = assertAllowedOrigin(origin, { allowRemote });
    this.#fetch = fetchImpl;
    this.#signal = signal;
    this.#timeoutMs = timeoutMs;
  }

  get origin() {
    return this.#origin;
  }

  /**
   * @param {string} method
   * @param {string} path absolute path such as "/api/v2/projects"
   * @param {object} [options]
   * @param {Record<string, string|number|boolean|null|undefined>} [options.query] null and undefined are dropped
   * @param {unknown} [options.json]
   * @param {FormData} [options.form]
   * @param {string|null} [options.ifMatch] ETag exactly as the server returned it
   * @param {string|null} [options.idempotencyKey]
   * @param {Record<string, string>} [options.headers]
   * @param {number} [options.timeoutMs]
   * @param {AbortSignal|null} [options.signal]
   * @param {"json"|"bytes"|"response"} [options.as] "response" hands over the raw, unread Response
   * @returns {Promise<{status: number, data: any, etag: string|null, headers: Headers}>}
   */
  async request(method, path, options = {}) {
    const url = this.#url(path, options.query);
    const headers = { accept: "application/json", ...options.headers };
    let body;
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.form) {
      body = options.form;
    }
    if (options.ifMatch) headers["if-match"] = options.ifMatch;
    if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;

    // Repeating a request is only safe when it cannot apply twice.
    const repeatable = method === "GET" || Boolean(options.idempotencyKey);
    const callerSignals = [this.#signal, options.signal].filter(Boolean);
    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs);
      const signal = AbortSignal.any([...callerSignals, timeout]);
      try {
        // A redirect could carry uploaded files to another host.
        const response = await this.#fetch(url, { method, headers, body, signal, redirect: "error" });
        if (!response.ok) throw await errorFromResponse(response, method, path);
        const data = await readBody(response, options.as, method, path);
        return { status: response.status, data, etag: response.headers.get("etag"), headers: response.headers };
      } catch (error) {
        if (error instanceof AdcraftError) throw error;
        if (callerSignals.some((item) => item.aborted)) {
          throw new AdcraftError("cancelled", "The operation was cancelled.", { cause: error });
        }
        const refused = (error.code ?? error.cause?.code) === "ECONNREFUSED";
        if (!timeout.aborted && (repeatable || refused) && attempt < CONNECTION_RETRY_DELAYS_MS.length) {
          await sleep(CONNECTION_RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw this.#connectionError(error, { request: `${method} ${url.pathname}`, repeatable, refused, timeout });
      }
    }
  }

  get(path, options) {
    return this.request("GET", path, options);
  }

  post(path, options) {
    return this.request("POST", path, options);
  }

  patch(path, options) {
    return this.request("PATCH", path, options);
  }

  #url(path, query) {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new AdcraftError("internal_error", `API paths must start with a single slash: ${path}`);
    }
    const url = new URL(path, this.#origin);
    if (url.origin !== this.#origin) throw new AdcraftError("internal_error", `API path left the origin: ${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  #connectionError(cause, { request, repeatable, refused, timeout }) {
    const code = timeout.aborted ? "timeout" : "adcraft_unreachable";
    if (!repeatable && !refused) {
      const message = `The connection failed during ${request}. The change may or may not have been applied.`;
      return new AdcraftError(code, message, { hint: "Check adcraft_canvas before repeating the change.", cause });
    }
    if (timeout.aborted) {
      return new AdcraftError(code, `AdCraft did not answer ${request} in time.`, { retryable: true, cause });
    }
    return new AdcraftError(code, `Could not reach AdCraft at ${this.#origin}.`, {
      hint: "Start AdCraft with adcraft_start, then try again.",
      retryable: true,
      cause,
    });
  }
}

async function readBody(response, as, method, path) {
  if (as === "response") return response;
  if (as === "bytes") return Buffer.from(await response.arrayBuffer());
  return readJson(response, method, path);
}
async function readJson(response, method, path) {
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new AdcraftError("unexpected_response", `${method} ${path} did not return JSON.`, {
      status: response.status,
      hint: "Another program may be using this port. Check adcraft_status.",
      cause,
    });
  }
}

/** AdCraft answers {"detail": {code, message, details}}; FastAPI validation answers {"detail": [{loc, msg}]}. */
async function errorFromResponse(response, method, path) {
  const { status } = response;
  const text = await response.text().catch(() => "");
  let detail = null;
  try {
    detail = JSON.parse(text)?.detail ?? null;
  } catch {
    // Not JSON: fall through to the generic message.
  }
  if (Array.isArray(detail)) {
    const problems = detail.map((item) => `${(item.loc ?? []).slice(1).join(".") || "request"}: ${item.msg}`);
    return new AdcraftError("invalid_request", problems.join("; "), { status });
  }
  if (detail && typeof detail === "object") {
    return new AdcraftError(detail.code ?? `http_${status}`, detail.message ?? `${method} ${path} failed.`, {
      status,
      retryable: RETRYABLE_STATUS.has(status) || status === 412,
      details: detail.details ?? null,
    });
  }
  return new AdcraftError(`http_${status}`, typeof detail === "string" ? detail : `${method} ${path} failed (${status}).`, {
    status,
    retryable: RETRYABLE_STATUS.has(status),
  });
}
