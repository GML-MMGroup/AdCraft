import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAgentRuntimeServer } from "../src/server.js";
import { PiModelAdapter } from "../src/pi-model-adapter.js";
import { adapterCredential, adapterRoutingRequest } from "./adapter-fixtures.js";
import type { AgentModelAdapter, EventSink } from "../src/runtime.js";
import type { AgentRunRequest } from "../src/generated/agent-runtime.js";
import { loadRuntimeManifest } from "../src/manifest.js";
import { AgentOperationFailure } from "../src/operation-recovery.js";
import { AgentPromptInputProjectionError } from "../src/prompt-input-projection.js";
import {
  PythonInternalClient,
  PythonInternalUnavailableError,
} from "../src/python-internal-client.js";

const servers: Array<ReturnType<typeof createAgentRuntimeServer>> = [];

const request: AgentRunRequest = {
  protocol_version: "1",
  run_id: "arun_test",
  request_id: "req_test",
  contract_digest: loadRuntimeManifest().contract_digest,
  context_snapshot_id: "context_test",
  agent_name: "video_agent",
  operation: "workflow_conversation",
  deadline_at: new Date(Date.now() + 5 * 60_000).toISOString(),
  model_policy_id: "video_agent.workflow_conversation.v1",
  context: {
    context_kind: "workflow_conversation",
    conversation_id: "conversation_test",
    user_input: "Create a product launch workflow.",
    workflow_id: "adwf_v2_test",
  },
  policy: {
    max_turns: 4,
    max_tool_calls: 4,
    max_handoffs: 0,
    timeout_seconds: 2,
    max_input_bytes: 4096,
    max_output_bytes: 4096,
    max_event_bytes: 4096,
  },
  credential_ref: "llm-default",
};

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function start(adapter?: AgentModelAdapter, options: Record<string, unknown> = {}) {
  const server = createAgentRuntimeServer({
    internalToken: "test-token",
    mode: "fake",
    ...(adapter ? { adapter } : {}),
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("agent runtime server", () => {
  it.each(["vision", "script"])("returns a 409 for refused %s remake transport", async kind => {
    const local = fetch;
    const send = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", send);
    const admit = vi.fn(async () => Response.json({ detail: { code: "codex_executor_active" } }, { status: 409 }));
    const python = new PythonInternalClient({ baseUrl: "https://internal.invalid", internalToken: "fixture", fetchImpl: admit });
    const base = await start(undefined, { mode: "real", python });
    const response = await local(base + "/internal/v1/remake-" + kind, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        runId: "remake-1", model: "fixture", baseUrl: "https://fixture.invalid", apiKey: "fixture",
        video: "clip", duration: 1, images: [], observations: [{ label: "reference", jpeg: "b25l" }],
      }),
    });
    expect(send).not.toHaveBeenCalled();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "codex_executor_active" });
    expect(admit).toHaveBeenCalledWith("https://internal.invalid/internal/v1/agent-runs/remake-1/outside-call", expect.anything());
  });

  it.each(["config", "initial", "repair"])("terminates a %s refusal without charging the refused attempt", async stage => {
    const local = fetch;
    const send = vi.fn(async () => Response.json({ choices: [{ message: { content: "invalid" } }] }));
    vi.stubGlobal("fetch", send);
    const python = new PythonInternalClient({
      baseUrl: "https://internal.invalid", internalToken: "fixture", fetchImpl: async url => {
        if (String(url).includes("agent-runtime-config") && stage !== "config") {
          return Response.json({
            ...adapterCredential("non_streaming_json_object"),
            source_kind: "provider", trace_mode: "disabled", base_url: "https://fixture.invalid",
          });
        }
        if (stage === "repair" && !send.mock.calls.length) return Response.json({ allowed: true });
        return Response.json({ detail: { code: "codex_executor_active" } }, { status: 409 });
      },
    });
    vi.spyOn(python, "recordWorkflowModelCall").mockResolvedValue();
    const base = await start(new PiModelAdapter(python), { mode: "real" });
    const response = await local(base + "/internal/v1/agent-runs", {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ ...adapterRoutingRequest(), contract_digest: request.contract_digest, deadline_at: request.deadline_at }),
    });
    const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: {
        code: "codex_executor_active", retryable: false,
        audit: {
          failure_boundary: stage === "repair" ? "provider_admission" : "operation_preparation",
          model_submission_count: stage === "repair" ? 1 : 0,
        },
      },
    });
    expect(send).toHaveBeenCalledTimes(stage === "repair" ? 1 : 0);
  });

  it.each(["vision", "script"])("keeps the %s remake endpoint available alongside the other mode", async kind => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/internal/v1/remake-${kind}`, {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: `remake_${kind}_unavailable` });
  });

  it.each([false, true])("accepts a complete 4 MiB UTF-8 request (explicit budget: %s)", async (explicitBudget) => {
    const inputLimit = 4_194_304;
    const run = vi.fn(async (_request: AgentRunRequest) => ({}));
    const baseUrl = await start({ run });
    const payload = {
      ...request,
      operation: "brand_treatment_step",
      context: { operation: "brand_treatment_step", user_input: "" },
      policy: explicitBudget ? { ...request.policy, max_input_bytes: inputLimit } : undefined,
    };
    const remaining = inputLimit - Buffer.byteLength(JSON.stringify(payload));
    payload.context.user_input = "场".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
    const body = JSON.stringify(payload);
    expect(Buffer.byteLength(body)).toBe(inputLimit);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" }, body,
    });
    const content = await response.text();
    expect(response.status).toBe(200);
    expect(content).toContain('"event_type":"run_completed"');
    expect(run).toHaveBeenCalledOnce();
    expect((run.mock.calls[0]?.[0].context as { user_input: string }).user_input).toBe(payload.context.user_input);
  });

  it("reports an oversized HTTP request before calling the adapter", async () => {
    const run = vi.fn(async () => ({}));
    const baseUrl = await start({ run });
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ ...request, context: { operation: "brand_treatment_step", user_input: "x".repeat(4_194_304) } }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "agent_run_budget_exceeded" });
    expect(run).not.toHaveBeenCalled();
  });

  it("continues to enforce an explicitly smaller per-run input budget", async () => {
    const run = vi.fn(async () => ({}));
    const baseUrl = await start({ run });
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        ...request, operation: "brand_treatment_step",
        context: { operation: "brand_treatment_step", user_input: "x".repeat(4096) },
      }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "agent_run_budget_exceeded" });
    expect(run).not.toHaveBeenCalled();
  });

  it("classifies an expired small request as a deadline failure before model submission", async () => {
    const run = vi.fn(async () => ({}));
    const baseUrl = await start({ run });
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ ...request, deadline_at: "2000-01-01T00:00:00.000Z" }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "agent_deadline_exceeded" });
    expect(run).not.toHaveBeenCalled();
  });

  it("protects health and run endpoints with internal auth", async () => {
    const baseUrl = await start();
    const denied = await fetch(`${baseUrl}/internal/v1/health`);
    const accepted = await fetch(`${baseUrl}/internal/v1/health`, {
      headers: { authorization: "Bearer test-token" },
    });

    expect(denied.status).toBe(401);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      protocol_version: "1",
      status: "ready",
      mode: "fake",
    });
  });

  it("streams ordered events and exactly one terminal event", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/x-ndjson");
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { seq: number; event_type: string });
    expect(events.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(events.filter((item) => item.event_type.startsWith("run_"))).toEqual([
      expect.objectContaining({ event_type: "run_started" }),
      expect.objectContaining({ event_type: "run_completed" }),
    ]);
  });

  it("rejects a request built against a different contract digest", async () => {
    const baseUrl = await start();
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        contract_digest: "0".repeat(64),
      }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "agent_contract_mismatch" });
  });

  it("cancels a running request without emitting two terminal events", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const adapter: AgentModelAdapter = {
      async run(_request: AgentRunRequest, signal: AbortSignal, _emit: EventSink) {
        entered();
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("cancel", "AbortError")));
        });
        return {};
      },
    };
    const baseUrl = await start(adapter);
    const runPromise = fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...request, run_id: "arun_cancel" }),
    });
    await started;
    const cancelled = await fetch(
      `${baseUrl}/internal/v1/agent-runs/arun_cancel/cancel`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "test_cancel" }),
      },
    );
    const repeated = await fetch(
      `${baseUrl}/internal/v1/agent-runs/arun_cancel/cancel`,
      {
        method: "POST",
        headers: { authorization: "Bearer test-token" },
      },
    );
    const response = await runPromise;
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event_type: string });

    expect(cancelled.status).toBe(200);
    expect(repeated.status).toBe(200);
    expect(events.filter((item) => item.event_type === "run_cancelled")).toHaveLength(1);
    expect(events.filter((item) => item.event_type === "run_failed")).toHaveLength(0);
  });

  it("reports deadline exhaustion as failure rather than cancellation", async () => {
    const adapter: AgentModelAdapter = {
      async run(_request, signal) {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("deadline", "AbortError")),
          );
        });
        return {};
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_deadline",
        request_id: "req_deadline",
        // Allow HTTP admission to finish before the in-flight deadline fires.
        deadline_at: new Date(Date.now() + 500).toISOString(),
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event_type: string; payload: { code: string } });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: { code: "agent_deadline_exceeded" },
    });
  });

  it.each([
    "agent_provider_timeout",
    "agent_provider_transport_failed",
    "agent_model_capability_mismatch",
    "agent_prompt_not_found",
    "agent_prompt_contract_mismatch",
    "agent_required_skill_missing",
    "agent_skill_context_budget_exceeded",
    "agent_optional_skill_not_allowed",
    "agent_protocol_mismatch",
    "agent_structured_output_invalid",
    "acceptance_model_trace_invalid",
    "acceptance_model_trace_unsafe",
    "acceptance_model_replay_forbidden",
    "acceptance_model_replay_miss",
    "acceptance_model_replay_mismatch",
    "acceptance_model_replay_unused",
    "agent_contract_validation_failed",
  ])("preserves typed adapter failure %s", async (code) => {
    const adapter: AgentModelAdapter = {
      async run() {
        throw new Error(code);
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: `arun_${code}`,
        request_id: `req_${code}`,
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: { code: string };
      });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: { code },
    });
  });

  it("reports an unreachable Python API as a retryable runtime outage", async () => {
    const adapter: AgentModelAdapter = {
      async run() {
        throw new PythonInternalUnavailableError(true);
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_python_unreachable",
        request_id: "req_python_unreachable",
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: { code: string; retryable: boolean };
      });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: {
        code: "agent_runtime_unavailable",
        retryable: true,
        audit: {
          failure_boundary: "runtime_config_unreachable",
          model_submission_count: 0,
          response_activity_observed: false,
        },
      },
    });
  });

  it.each(["partial", "oversized"])("classifies a %s runtime-config response", async (bodyKind) => {
    let destroyConfigBody: (() => void) | undefined;
    const backend = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      if (bodyKind === "oversized") {
        response.end(JSON.stringify({ padding: "x".repeat(65_536) }));
      } else {
        destroyConfigBody = () => response.destroy();
        response.write('{"protocol_version":');
      }
    });
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    servers.push(backend);
    const address = backend.address() as AddressInfo;
    let configHeadersReceived = false;
    const client = new PythonInternalClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      internalToken: "internal-token",
      fetchImpl: async (input, init) => {
        const response = await fetch(input, init);
        configHeadersReceived = true;
        destroyConfigBody?.();
        return response;
      },
    });
    const adapter: AgentModelAdapter = {
      async run(runRequest) {
        await client.runtimeSource(
          "llm-default",
          runRequest.run_id,
          runRequest.agent_name,
          runRequest.operation,
          runRequest.model_policy_id,
          "siliconflow:zai-org/GLM-5.2",
        );
        throw new Error("Unexpected model submission.");
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: `arun_config_${bodyKind}`,
        request_id: `req_config_${bodyKind}`,
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event_type: string; payload: unknown });

    expect(configHeadersReceived).toBe(true);
    expect(events.filter((event) => event.event_type === "run_failed")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: bodyKind === "oversized" ? {
        code: "agent_protocol_mismatch",
        retryable: false,
      } : {
        code: "agent_runtime_unavailable",
        retryable: true,
        audit: {
          failure_boundary: "runtime_config_unreachable",
          model_submission_count: 0,
          response_activity_observed: false,
        },
      },
    });
  });

  it("sanitizes an untyped context input failure as a generic runtime failure", async () => {
    const adapter: AgentModelAdapter = {
      async run() {
        throw new Error("agent_context_input_missing");
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_untyped_context_input",
        request_id: "req_untyped_context_input",
        context: {
          context_kind: "workflow_conversation",
          conversation_id: "conversation_untyped_context_input",
          workflow_id: "adwf_v2_untyped_context_input",
          user_input: "Continue the current workflow.",
        },
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: { code: string };
      });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: { code: "agent_runtime_unavailable" },
    });
  });

  it("preserves a typed context input failure with bounded diagnostics", async () => {
    const diagnostic = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const adapter: AgentModelAdapter = {
      async run() {
        throw new AgentPromptInputProjectionError(
          "agent_context_input_missing",
          "StoryboardSegmentAuthoringContextV2",
          "storyboard-segment-narrative-goal-v1",
        );
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_typed_context_input",
        request_id: "req_typed_context_input",
        context: {
          context_kind: "workflow_conversation",
          conversation_id: "conversation_typed_context_input",
          workflow_id: "adwf_v2_typed_context_input",
          user_input: "Sensitive prompt content must not enter diagnostics.",
        },
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: {
          code: string;
          retryable: boolean;
          audit: Record<string, unknown>;
        };
      });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: {
        code: "agent_context_input_missing",
        retryable: false,
        audit: {
          attempt_stage: "initial",
          operation: "workflow_conversation",
          context_contract_name: "StoryboardSegmentAuthoringContextV2",
          projection_id: "storyboard-segment-narrative-goal-v1",
        },
      },
    });
    expect(
      events.filter((item) =>
        ["run_failed", "run_cancelled", "run_completed"].includes(
          item.event_type,
        ),
      ),
    ).toHaveLength(1);
    expect(diagnostic).toHaveBeenCalledOnce();
    const serialized = String(diagnostic.mock.calls[0]?.[0]);
    expect(serialized).toContain('"stable_error_code":"agent_context_input_missing"');
    expect(serialized).not.toContain("Sensitive prompt content");
    expect(serialized).not.toContain("stack");
    diagnostic.mockRestore();
  });

  it("enforces a bounded cognitive concurrency pool", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const adapter: AgentModelAdapter = {
      async run(_request: AgentRunRequest, signal: AbortSignal) {
        entered();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("cancel", "AbortError")));
        });
        return {};
      },
    };
    const baseUrl = await start(adapter, { maxConcurrentRuns: 1 });
    const first = fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...request, run_id: "arun_pool_one" }),
    });
    await started;
    const second = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_pool_two",
        request_id: "req_pool_two",
        context: {
          ...request.context,
          conversation_id: "conversation_pool_two",
        },
      }),
    });
    await fetch(`${baseUrl}/internal/v1/agent-runs/arun_pool_one/cancel`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "test_cleanup" }),
    });
    await first;

    expect(second.status).toBe(503);
    expect(await second.json()).toMatchObject({ code: "agent_run_capacity_exceeded" });
  });

  it("allows two conversations by default and rejects a third active run", async () => {
    let entered = 0;
    let bothEntered!: () => void;
    const started = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    const adapter: AgentModelAdapter = {
      async run(_request: AgentRunRequest, signal: AbortSignal) {
        entered += 1;
        if (entered === 2) bothEntered();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("cancel", "AbortError")),
          );
        });
        return {};
      },
    };
    const baseUrl = await start(adapter);
    const active = ["one", "two"].map((suffix) =>
      fetch(`${baseUrl}/internal/v1/agent-runs`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...request,
          run_id: `arun_default_${suffix}`,
          request_id: `req_default_${suffix}`,
          context: {
            ...request.context,
            conversation_id: `conversation_${suffix}`,
          },
        }),
      }),
    );
    await started;
    const third = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_default_three",
        request_id: "req_default_three",
        context: {
          ...request.context,
          conversation_id: "conversation_three",
        },
      }),
    });
    await Promise.all(
      ["one", "two"].map((suffix) =>
        fetch(`${baseUrl}/internal/v1/agent-runs/arun_default_${suffix}/cancel`, {
          method: "POST",
          headers: { authorization: "Bearer test-token" },
        }),
      ),
    );
    await Promise.all(active);

    expect(third.status).toBe(503);
    expect(await third.json()).toMatchObject({
      code: "agent_run_capacity_exceeded",
    });
  });

  it("rejects concurrent runs for the same conversation", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const adapter: AgentModelAdapter = {
      async run(_request: AgentRunRequest, signal: AbortSignal) {
        entered();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("cancel", "AbortError")),
          );
        });
        return {};
      },
    };
    const baseUrl = await start(adapter);
    const first = fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_conversation_one",
        context: { ...request.context, conversation_id: "conversation_one" },
      }),
    });
    await started;
    const second = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_conversation_two",
        request_id: "req_conversation_two",
        context: { ...request.context, conversation_id: "conversation_one" },
      }),
    });
    await fetch(`${baseUrl}/internal/v1/agent-runs/arun_conversation_one/cancel`, {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
    });
    await first;

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: "agent_run_conflict" });
  });

  it("fails with one terminal event when the event byte budget is exceeded", async () => {
    const adapter: AgentModelAdapter = {
      async run(_request: AgentRunRequest, _signal: AbortSignal, emit: EventSink) {
        await emit({
          protocol_version: "1",
          seq: 0,
          run_id: "arun_test",
          agent_name: "video_agent",
          event_type: "output_delta",
          created_at: new Date().toISOString(),
          payload: { text: "x".repeat(1000) },
        });
        return {};
      },
    };
    const baseUrl = await start(adapter, { maxQueueBytes: 256 });
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    const text = await response.text();

    expect(text).toContain("agent_stream_backpressure_exceeded");
    expect(text.match(/run_failed/g)).toHaveLength(1);
  });

  it("keeps serving after the event budget is exhausted", async () => {
    const adapter: AgentModelAdapter = {
      async run(_request: AgentRunRequest, _signal: AbortSignal, emit: EventSink) {
        await emit({
          protocol_version: "1",
          seq: 0,
          run_id: "arun_event_budget",
          agent_name: "video_agent",
          event_type: "output_delta",
          created_at: new Date().toISOString(),
          payload: { text: "x".repeat(1000) },
        });
        return {};
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...request,
        run_id: "arun_event_budget",
        request_id: "req_event_budget",
        policy: {
          ...request.policy,
          max_event_bytes: 512,
        },
      }),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: { code?: string };
      });
    const health = await fetch(`${baseUrl}/internal/v1/health`, {
      headers: { authorization: "Bearer test-token" },
    });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: { code: "agent_run_budget_exceeded" },
    });
    expect(health.status).toBe(200);
  });

  it("preserves allowlisted adapter error codes in the terminal event", async () => {
    const adapter: AgentModelAdapter = {
      async run() {
        throw new Error("agent_structured_output_invalid");
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event_type: string; payload: { code?: string } });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: { code: "agent_structured_output_invalid" },
    });
  });

  it("preserves provider credential failures from the internal broker", async () => {
    const adapter: AgentModelAdapter = {
      async run() {
        throw new Error("provider_credentials_missing");
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: { code?: string; audit?: Record<string, unknown> };
      });

    expect(events.at(-1)).toMatchObject({
      event_type: "run_failed",
      payload: {
        code: "provider_credentials_missing",
        audit: {
          attempt_stage: "initial",
          failure_boundary: "operation_preparation",
          model_submission_count: 0,
          operation: "workflow_conversation",
          response_activity_observed: false,
          retryable: false,
          terminal_code: "provider_credentials_missing",
        },
      },
    });
  });

  it("writes a bounded diagnostic for a structured submission rejection", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const adapter: AgentModelAdapter = {
      async run() {
        throw new Error("agent_structured_output_invalid");
      },
    };
    const baseUrl = await start(adapter);
    try {
      await fetch(`${baseUrl}/internal/v1/agent-runs`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...request,
          run_id: "arun_diagnostic",
          context: {
            ...request.context,
            user_input: "Private prompt that must not reach diagnostics.",
          },
        }),
      });

      const diagnostic = warning.mock.calls
        .map(([entry]) => String(entry))
        .find((entry) => entry.includes("agent_structured_submission_rejected"));
      expect(diagnostic).toContain("arun_diagnostic");
      expect(diagnostic).toContain("video_agent");
      expect(diagnostic).toContain("workflow_conversation");
      expect(diagnostic).toContain("agent_structured_output_invalid");
      expect(diagnostic).toContain("structured_submission");
      expect(diagnostic).not.toContain("Private prompt");
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    ["agent_provider_timeout", "Agent provider request timed out.", 504, "APIConnectionTimeoutError", "ETIMEDOUT"],
    ["agent_provider_insufficient_balance", "The Agent provider has insufficient balance or credits. Please top up your account or switch to another model provider.", 402, "APIError", "insufficient_balance"],
  ] as const)("emits one sanitized terminal provider diagnostic and failure audit for %s", async (code, message, httpStatus, exceptionClass, errorCode) => {
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const adapter: AgentModelAdapter = {
      async run() {
        throw new AgentOperationFailure(
          code,
          "Private prompt /tmp/private Authorization: Bearer private-key",
          false,
          "initial",
          {
            provider: "siliconflow",
            model_ref: "siliconflow:zai-org/GLM-5.2",
            structured_transport: "non_streaming_tool_call",
            thinking_format: "zai",
            reasoning_control: "enable_thinking",
            reasoning_mode: "deep",
            enable_thinking: true,
            thinking_budget_tokens: 2048,
            deadline_seconds: 300,
            max_output_tokens: 3072,
            started_at: "2026-08-10T00:00:00.000Z",
            finished_at: "2026-08-10T00:00:01.000Z",
            duration_ms: 1000,
            transport_retry_count: 0,
            structured_attempt_count: 1,
            operation_policy_id: "agent.proposal.v1",
            operation_class: "proposal",
            effective_timeout_ms: 295000,
            request_bytes: 128,
            schema_bytes: 256,
            response_activity_observed: false,
            attempt_stage: "initial",
            safe_exception_class: exceptionClass,
            safe_error_code: errorCode,
            http_status: httpStatus,
            provider_trace_id: "trace-safe-123",
          },
        );
      },
    };
    const baseUrl = await start(adapter);
    try {
      const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...request, run_id: "arun_provider_diagnostic" }),
      });
      const events = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as {
          event_type: string;
          payload: Record<string, unknown>;
        });
      const failed = events.filter((item) => item.event_type === "run_failed");

      expect(failed).toHaveLength(1);
      expect(failed[0]?.payload).toMatchObject({
        code,
        message,
        retryable: false,
        audit: {
          failure_boundary: "provider",
          model_submission_count: 1,
          operation: "workflow_conversation",
          operation_policy_id: "agent.proposal.v1",
          effective_timeout_ms: 295000,
          response_activity_observed: false,
          retryable: false,
          safe_exception_class: exceptionClass,
          safe_error_code: errorCode,
          terminal_code: code,
        },
      });
      const serializedPayload = JSON.stringify(failed[0]?.payload);
      expect(serializedPayload).not.toContain("private-key");
      expect(serializedPayload).not.toContain("/tmp/private");
      expect(serializedPayload).not.toContain("Authorization");
      const entries = diagnostic.mock.calls
        .map(([entry]) => String(entry))
        .filter((entry) => entry.includes("agent_provider_terminal_failure"));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain("trace-safe-123");
      expect(entries[0]).not.toContain("private-key");
      expect(entries[0]).not.toContain("/tmp/private");
      expect(entries[0]).not.toContain("Authorization");
    } finally {
      diagnostic.mockRestore();
    }
  });

  it("separates bounded runtime audit from the completed business value", async () => {
    const adapter: AgentModelAdapter = {
      async run() {
        return {
          value: "accepted",
          agent_runtime_audit: {
            provider: "OpenAI Compatible",
            model_id: "resolved-model",
            structured_attempts: 1,
          },
        };
      },
    };
    const baseUrl = await start(adapter);
    const response = await fetch(`${baseUrl}/internal/v1/agent-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event_type: string;
        payload: Record<string, unknown>;
      });
    const completed = events.find((item) => item.event_type === "run_completed");

    expect(completed?.payload).toMatchObject({
      value: { value: "accepted" },
      audit: {
        provider: "OpenAI Compatible",
        model_id: "resolved-model",
        structured_attempts: 1,
        duration_ms: expect.any(Number),
      },
    });
  });
});
