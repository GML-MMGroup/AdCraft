import { withClient } from "@earendil-works/pi-ai/api/openai-completions";
import OpenAI from "openai";
import { getGlobalDispatcher } from "undici";

import { AgentOperationFailure } from "./operation-recovery.js";
import type { PythonInternalClient } from "./python-internal-client.js";

export class OutsideCallRefused extends AgentOperationFailure {
  constructor(code: string, readonly modelSubmissions: number) {
    super(code, code, false);
  }
}

/** One operation owns the counter and the refusal, including SDK retries. */
export class ModelAdmission {
  #submissions = 0;
  #failure?: OutsideCallRefused;

  constructor(
    private readonly python: Pick<PythonInternalClient, "admitOutsideCall">,
    private readonly runId: string,
  ) {
    if (typeof runId !== "string" || !runId.trim()) throw new Error("agent_protocol_mismatch");
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const options = { ...init, redirect: "error" as const };
    try {
      this.throwIfRefused();
      await this.python.admitOutsideCall(this.runId);
    } catch (error) {
      this.#failure ??= new OutsideCallRefused(
        error instanceof Error && error.message === "codex_executor_active"
          ? "codex_executor_active" : "agent_runtime_unavailable",
        this.#submissions,
      );
      // SDKs retry thrown fetch errors. This local response stops even a configured retry.
      return new Response(null, { status: 403, headers: { "x-should-retry": "false" } });
    }
    this.#submissions++;
    return fetch(input, options);
  };

  // Pi can turn exceptions into stream events. Keep the trusted failure out of provider data.
  throwIfRefused(): void {
    if (this.#failure) throw this.#failure;
  }
}

export type Admission = ModelAdmission | "conformance";

export function modelClient(options: {
  readonly admission: Admission;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly timeoutMs?: number;
}): OpenAI {
  const { timeoutMs, admission } = options;
  if (admission !== "conformance" && !(admission instanceof ModelAdmission)) {
    // The SDK silently falls back to its own fetch when passed undefined.
    throw new Error("agent_protocol_mismatch");
  }
  // Native fetch otherwise caps the frozen headers timeout at 300 seconds.
  const dispatcher = timeoutMs && getGlobalDispatcher().compose((dispatch) => (request, handler) =>
    dispatch({ ...request, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler),
  );
  return new OpenAI({
    apiKey: options.apiKey,
    baseURL: options.baseUrl,
    maxRetries: 0,
    ...(dispatcher ? { timeout: timeoutMs, fetchOptions: { dispatcher } } : {}),
    fetch: admission === "conformance" ? fetch : admission.fetch,
  });
}

export function piClient(admission: ModelAdmission, apiKey: string, baseUrl: string) {
  return withClient(modelClient({ admission, apiKey, baseUrl }));
}

export type NonStreamingParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
export type StreamingParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
