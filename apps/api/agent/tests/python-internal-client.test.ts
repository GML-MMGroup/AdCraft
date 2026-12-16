import { describe, expect, it, vi } from "vitest";

import {
  PythonInternalClient,
  PythonInternalUnavailableError,
} from "../src/python-internal-client.js";
import type { AgentModelTraceRequestIdentityV1 } from "../src/generated/agent-runtime.js";

describe("PythonInternalClient", () => {
  // Production (2026-10-23): a run started while the Python API was stopping
  // for a restart; the refused connection must surface as a retryable outage.
  it.each([
    ["refused connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["request timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    [
      "service unavailable",
      () => Promise.resolve(new Response("upstream down", { status: 503 })),
    ],
  ])("reports an unreachable Python API as unavailable (%s)", async (_label, failure) => {
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl: vi.fn<typeof fetch>().mockImplementation(failure),
    });

    await expect(
      client.runtimeSource(
        "llm-default",
        "arun_unreachable",
        "video_agent",
        "decide_turn_intent",
        "video_agent.decide_turn_intent.v1",
        "siliconflow:zai-org/GLM-5.2",
      ),
    ).rejects.toMatchObject({ beforeModelSubmission: true });
  });

  it.each([
    ["network error", new TypeError("terminated")],
    ["abort", new DOMException("aborted", "AbortError")],
    ["timeout", new DOMException("timed out", "TimeoutError")],
  ])("reports a runtime-config body read failure as unavailable (%s)", async (_label, error) => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"protocol_version":'));
      },
      pull(controller) {
        controller.error(error);
      },
    }));
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response),
    });

    const failure = await client.runtimeSource(
      "llm-default",
      "arun_body_failure",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "siliconflow:zai-org/GLM-5.2",
    ).catch((caught: unknown) => caught);

    expect(failure).toBeInstanceOf(PythonInternalUnavailableError);
    expect(failure).toMatchObject({ beforeModelSubmission: true });
  });

  it.each([
    ["oversized", JSON.stringify({ padding: "x".repeat(65_536) }), Error],
    ["invalid JSON", '{"protocol_version":', SyntaxError],
    ["invalid body shape", "[]", Error],
    ["invalid config shape", "{}", Error],
  ])("preserves runtime-config validation errors (%s)", async (_label, body, errorType) => {
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response(body)),
    });

    const failure = await client.runtimeSource(
      "llm-default",
      "arun_invalid_config",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "siliconflow:zai-org/GLM-5.2",
    ).catch((caught: unknown) => caught);

    expect(failure).toBeInstanceOf(errorType);
    expect(failure).not.toBeInstanceOf(PythonInternalUnavailableError);
    if (errorType !== SyntaxError) {
      expect(failure).toMatchObject({ message: "agent_protocol_mismatch" });
    }
  });

  it("accepts replay runtime config without provider credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...credentialPayload("non_streaming_json_object"),
          source_kind: "acceptance_replay",
          trace_session_id: "trace-replay",
          expected_bundle_digest: `sha256:${"b".repeat(64)}`,
          trace_mode: undefined,
          base_url: undefined,
          api_key: undefined,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    const source = await client.runtimeSource(
      "llm-default",
      "arun_replay",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "siliconflow:zai-org/GLM-5.2",
    );

    expect(source.source_kind).toBe("acceptance_replay");
    expect("api_key" in source).toBe(false);
    expect("base_url" in source).toBe(false);
  });

  it("records and claims model trace attempts through bounded internal routes", async () => {
    const identity = traceRequestIdentity();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            protocol_version: "1",
            session_id: "trace-live",
            attempt_id: "attempt-1",
            sequence_no: 1,
            entry_digest: `sha256:${"c".repeat(64)}`,
            replayed: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            protocol_version: "1",
            session_id: "trace-replay",
            attempt_id: "attempt-1",
            sequence_no: 1,
            entry_digest: `sha256:${"c".repeat(64)}`,
            response: {
              response_kind: "non_streaming",
              content: '{"intent":"workflow_creation"}',
              finish_reason: "stop",
              tool_calls: [],
            },
            replayed: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    const recorded = await client.recordModelTraceAttempt({
      protocol_version: "1",
      session_id: "trace-live",
      attempt_id: "attempt-1",
      recorded_agent_run_id: "arun-one",
      request_identity: identity,
      response: {
        response_kind: "non_streaming",
        content: '{"intent":"workflow_creation"}',
        finish_reason: "stop",
      },
    });
    const claimed = await client.claimModelTraceAttempt({
      protocol_version: "1",
      session_id: "trace-replay",
      attempt_id: "attempt-1",
      request_identity: identity,
    });

    expect(recorded.sequence_no).toBe(1);
    expect(claimed.response.response_kind).toBe("non_streaming");
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "http://backend:8000/internal/v1/agent-model-traces/trace-live/record",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer internal-token",
          "cache-control": "no-store",
          "content-type": "application/json",
        }),
      }),
    );
  });

  it("accepts one frozen LiteLLM transport identity", async () => {
    const payload = {
      ...credentialPayload("non_streaming_json_object"),
      adapter_id: "litellm-chat-v1",
      transport_kind: "litellm_chat",
      capability_revision: "gateway-text-v1",
      adapter_revision: "litellm-chat-v1",
      gateway_id: "adcraft-litellm-local",
      model_alias: "adcraft-gateway-text",
      projection_digest: `sha256:${"a".repeat(64)}`,
      base_url: "http://127.0.0.1:4000",
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(payload), { status: 200 }),
    );

    const snapshot = await new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    }).credential(
      "llm-default",
      "arun_litellm",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "siliconflow:zai-org/GLM-5.2",
    );

    expect(snapshot.transport_kind).toBe("litellm_chat");
    expect(snapshot.model_alias).toBe("adcraft-gateway-text");
    expect(snapshot.projection_digest).toBe(`sha256:${"a".repeat(64)}`);
  });

  it("rejects an incomplete LiteLLM transport identity", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...credentialPayload("non_streaming_json_object"),
          adapter_id: "litellm-chat-v1",
          transport_kind: "litellm_chat",
          capability_revision: "gateway-text-v1",
          adapter_revision: "litellm-chat-v1",
        }),
        { status: 200 },
      ),
    );

    await expect(
      new PythonInternalClient({
        baseUrl: "http://backend:8000",
        internalToken: "internal-token",
        fetchImpl,
      }).credential(
        "llm-default",
        "arun_litellm_invalid",
        "video_agent",
        "decide_turn_intent",
        "video_agent.decide_turn_intent.v1",
        "siliconflow:zai-org/GLM-5.2",
      ),
    ).rejects.toThrow("agent_protocol_mismatch");
  });

  it.each([true, false])("accepts Ark thinking controls without a numeric budget: %s", async (enabled) => {
    const base = credentialPayload("non_streaming_json_object");
    const modelRef = "volcengine_ark:glm-5-2-260617";
    const payload = {
      ...base, provider: "volcengine_ark", model_ref: modelRef, model_id: "glm-5-2-260617",
      base_url: "https://ark.cn-beijing.volces.com/api/v3",
      execution_policy: {
        ...base.execution_policy, model_ref: modelRef, thinking_format: "none",
        reasoning_control: "ark_thinking", reasoning_mode: enabled ? "deep" : "low",
        enable_thinking: enabled, thinking_budget_tokens: null,
      },
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    const snapshot = await new PythonInternalClient({
      baseUrl: "http://backend:8000", internalToken: "internal-token", fetchImpl,
    }).credential("llm-default", "arun_ark", "video_agent", "decide_turn_intent",
      "video_agent.decide_turn_intent.v1", modelRef);
    expect(snapshot.execution_policy).toMatchObject({
      reasoning_control: "ark_thinking", enable_thinking: enabled, thinking_budget_tokens: null,
    });
  });

  it("accepts the canonical streaming JSON Object transport", async () => {
    const payload = credentialPayload("streaming_json_object");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const snapshot = await new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    }).credential(
      "llm-default",
      "arun_streaming_json",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "siliconflow:zai-org/GLM-5.2",
    );

    expect(snapshot.execution_policy.structured_transport).toBe(
      "streaming_json_object",
    );
  });

  it.each(["minimal", "low", "medium", "high"])("accepts enabled Ark prop thinking with %s effort", async (effort) => {
    const payload = arkPropCredentialPayload();
    payload.execution_policy.reasoning_effort = effort;
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000", internalToken: "internal-token",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(payload))),
    });

    const source = await client.runtimeSource("llm-default", "arun_ark_prop", "video_agent",
      "propose_prop_options", payload.model_policy_id, payload.model_ref);

    expect(source.execution_policy).toMatchObject({
      reasoning_control: "ark_thinking", enable_thinking: true,
      reasoning_effort: effort, thinking_budget_tokens: null,
    });
  });

  it.each([
    { enable_thinking: false, reasoning_mode: "low" },
    { reasoning_effort: "extreme" },
    { thinking_budget_tokens: 2048 },
    { reasoning_control: "none", enable_thinking: false, reasoning_mode: "low" },
    { reasoning_control: "provider_default", enable_thinking: false, reasoning_mode: "low" },
    { reasoning_control: "enable_thinking", thinking_budget_tokens: 2048 },
  ])("rejects incompatible thinking and effort controls: %j", async (override) => {
    const base = arkPropCredentialPayload();
    const payload = { ...base, execution_policy: { ...base.execution_policy, ...override } };
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000", internalToken: "internal-token",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(payload))),
    });

    await expect(client.runtimeSource("llm-default", "arun_ark_prop", "video_agent",
      "propose_prop_options", payload.model_policy_id, payload.model_ref))
      .rejects.toThrow("agent_protocol_mismatch");
  });
  it("accepts the canonical non-streaming JSON Object transport", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          protocol_version: "1",
          source_kind: "provider",
          provider: "siliconflow",
          model_ref: "siliconflow:zai-org/GLM-5.2",
          model_id: "zai-org/GLM-5.2",
          model_policy_id: "video_agent.decide_turn_intent.v1",
          base_url: "https://api.siliconflow.cn/v1",
          api_key: "private-key",
          trace_mode: "disabled",
          trace_session_id: null,
          supports_tool_calls: true,
          supports_strict_structured_output: true,
          supports_streaming: true,
          supports_streamed_tool_calls: false,
          supports_reasoning_controls: true,
          execution_policy: {
            model_ref: "siliconflow:zai-org/GLM-5.2",
            operation: "decide_turn_intent",
            operation_class: "routing",
            thinking_format: "zai",
            reasoning_control: "enable_thinking",
            reasoning_mode: "low",
            enable_thinking: false,
            thinking_budget_tokens: null,
            structured_transport: "non_streaming_json_object",
            supports_tool_calls: true,
            supports_streamed_tool_calls: false,
            deadline_seconds: 180,
            primary_timeout_seconds: 110,
            recovery_timeout_seconds: 50,
            persistence_reserve_seconds: 20,
            max_model_submissions: 2,
            recovery_mode: "transport_retry_or_structured_repair",
            max_output_tokens: 1024,
            transport_retry_limit: 1,
            structured_repair_limit: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    const snapshot = await client.credential(
      "llm-default",
      "arun_json",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "siliconflow:zai-org/GLM-5.2",
    );

    expect(snapshot.execution_policy.structured_transport).toBe(
      "non_streaming_json_object",
    );
  });

  it("accepts one frozen OpenRouter routing snapshot", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(openRouterCredentialPayload()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const snapshot = await new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    }).credential(
      "llm-default",
      "arun_openrouter",
      "video_agent",
      "decide_turn_intent",
      "video_agent.decide_turn_intent.v1",
      "openrouter:openai/gpt-5.6-sol",
    );

    expect(snapshot.openrouter_routing).toEqual({
      routing_policy_id: "openrouter-openai-only-v1",
      routing_policy_digest: `sha256:${"a".repeat(64)}`,
      provider_only: ["openai"],
      require_parameters: true,
      allow_fallbacks: false,
    });
  });

  it.each([
    ["missing", undefined],
    [
      "fallback-enabled",
      {
        routing_policy_id: "openrouter-openai-only-v1",
        routing_policy_digest: `sha256:${"a".repeat(64)}`,
        provider_only: ["openai"],
        require_parameters: true,
        allow_fallbacks: true,
      },
    ],
  ])("rejects %s OpenRouter routing before dispatch", async (_label, routing) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...openRouterCredentialPayload(),
          openrouter_routing: routing,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(
      new PythonInternalClient({
        baseUrl: "http://backend:8000",
        internalToken: "internal-token",
        fetchImpl,
      }).credential(
        "llm-default",
        "arun_openrouter_invalid",
        "video_agent",
        "decide_turn_intent",
        "video_agent.decide_turn_intent.v1",
        "openrouter:openai/gpt-5.6-sol",
      ),
    ).rejects.toThrow("agent_protocol_mismatch");
  });

  it("rejects an OpenRouter routing snapshot on another provider", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...credentialPayload("non_streaming_json_object"),
          openrouter_routing: openRouterCredentialPayload().openrouter_routing,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(
      new PythonInternalClient({
        baseUrl: "http://backend:8000",
        internalToken: "internal-token",
        fetchImpl,
      }).credential(
        "llm-default",
        "arun_wrong_provider",
        "video_agent",
        "decide_turn_intent",
        "video_agent.decide_turn_intent.v1",
        "siliconflow:zai-org/GLM-5.2",
      ),
    ).rejects.toThrow("agent_protocol_mismatch");
  });

  it("accepts the canonical materialization execution-policy class", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          protocol_version: "1",
          source_kind: "provider",
          provider: "OpenAI Compatible",
          model_ref: "volcengine_ark:configured-model",
          model_id: "configured-model",
          model_policy_id: "video_agent.materialize_quick_media.v1",
          base_url: "https://llm.example/v1",
          api_key: "private-key",
          trace_mode: "disabled",
          trace_session_id: null,
          supports_tool_calls: true,
          supports_strict_structured_output: true,
          supports_streaming: true,
          supports_streamed_tool_calls: false,
          supports_reasoning_controls: true,
          execution_policy: {
            model_ref: "volcengine_ark:configured-model",
            operation: "materialize_quick_media",
            operation_class: "materialization",
            thinking_format: "none",
            reasoning_control: "enable_thinking",
            reasoning_mode: "deep",
            enable_thinking: true,
            thinking_budget_tokens: 3072,
            structured_transport: "non_streaming_tool_call",
            supports_tool_calls: true,
            supports_streamed_tool_calls: false,
            deadline_seconds: 480,
            primary_timeout_seconds: 270,
            recovery_timeout_seconds: 180,
            persistence_reserve_seconds: 30,
            max_model_submissions: 2,
            recovery_mode: "transport_retry_or_structured_repair",
            max_output_tokens: 4096,
            transport_retry_limit: 1,
            structured_repair_limit: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    const snapshot = await client.credential(
      "llm-default",
      "arun_materialize",
      "video_agent",
      "materialize_quick_media",
      "video_agent.materialize_quick_media.v1",
      "volcengine_ark:configured-model",
    );

    expect(snapshot.execution_policy.operation_class).toBe("materialization");
  });
  it("uses internal auth and no-store config retrieval", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          protocol_version: "1",
          source_kind: "provider",
          provider: "OpenAI Compatible",
          model_ref: "volcengine_ark:configured-model",
          model_id: "configured-model",
          model_policy_id: "video_agent.character_expert_brief.v1",
          base_url: "https://llm.example/v1",
          api_key: "private-key",
          trace_mode: "disabled",
          trace_session_id: null,
          supports_tool_calls: true,
          supports_strict_structured_output: true,
          supports_streaming: true,
          supports_streamed_tool_calls: false,
          supports_reasoning_controls: true,
          execution_policy: {
            model_ref: "volcengine_ark:configured-model",
            operation: "character_expert_brief",
            operation_class: "proposal",
            thinking_format: "zai",
            reasoning_control: "enable_thinking",
            reasoning_mode: "deep",
            enable_thinking: true,
            thinking_budget_tokens: 2048,
            structured_transport: "non_streaming_tool_call",
            supports_tool_calls: true,
            supports_streamed_tool_calls: false,
            deadline_seconds: 360,
            primary_timeout_seconds: 190,
            recovery_timeout_seconds: 140,
            persistence_reserve_seconds: 30,
            max_model_submissions: 2,
            recovery_mode: "transport_retry_or_structured_repair",
            max_output_tokens: 3072,
            transport_retry_limit: 1,
            structured_repair_limit: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    const snapshot = await client.credential(
      "llm-default",
      "arun_character",
      "video_agent",
      "character_expert_brief",
      "video_agent.character_expert_brief.v1",
      "volcengine_ark:configured-model",
    );

    expect(snapshot.model_id).toBe("configured-model");
    expect(snapshot.model_policy_id).toBe(
      "video_agent.character_expert_brief.v1",
    );
    expect(snapshot.supports_streamed_tool_calls).toBe(false);
    expect(snapshot.execution_policy.structured_transport).toBe(
      "non_streaming_tool_call",
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://backend:8000/internal/v1/agent-runtime-config/llm-default?run_id=arun_character&agent_name=video_agent&operation=character_expert_brief&model_policy_id=video_agent.character_expert_brief.v1&model_ref=volcengine_ark%3Aconfigured-model",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer internal-token",
          "cache-control": "no-store",
        }),
      }),
    );
  });

  it.each([
    ["missing", undefined],
    [
      "unknown enum",
      {
        model_ref: "volcengine_ark:configured-model",
        operation: "workflow_conversation",
        operation_class: "routing",
        thinking_format: "other",
        reasoning_control: "none",
        structured_transport: "non_streaming_tool_call",
        supports_tool_calls: true,
        supports_streamed_tool_calls: false,
        deadline_seconds: 120,
        max_output_tokens: 1024,
        transport_retry_limit: 1,
        structured_repair_limit: 1,
      },
    ],
    [
      "contradictory transport",
      {
        model_ref: "volcengine_ark:configured-model",
        operation: "workflow_conversation",
        operation_class: "routing",
        thinking_format: "none",
        reasoning_control: "none",
        structured_transport: "streamed_tool_call",
        supports_tool_calls: true,
        supports_streamed_tool_calls: false,
        deadline_seconds: 120,
        max_output_tokens: 1024,
        transport_retry_limit: 1,
        structured_repair_limit: 1,
      },
    ],
  ])("rejects %s execution policy before dispatch", async (_label, executionPolicy) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          protocol_version: "1",
          source_kind: "provider",
          provider: "OpenAI Compatible",
          model_ref: "volcengine_ark:configured-model",
          model_id: "configured-model",
          model_policy_id: "video_agent.workflow_conversation.v1",
          base_url: "https://llm.example/v1",
          api_key: "private-key",
          trace_mode: "disabled",
          trace_session_id: null,
          supports_tool_calls: true,
          supports_strict_structured_output: true,
          supports_streaming: true,
          supports_streamed_tool_calls: false,
          supports_reasoning_controls: false,
          ...(executionPolicy === undefined
            ? {}
            : { execution_policy: executionPolicy }),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    await expect(
      client.credential(
        "llm-default",
        "arun_director",
        "video_agent",
        "workflow_conversation",
        "video_agent.workflow_conversation.v1",
        "volcengine_ark:configured-model",
      ),
    ).rejects.toThrow("agent_protocol_mismatch");
  });

  it("forwards only canonical tool calls", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          protocol_version: "1",
          run_id: "arun_one",
          tool_call_id: "call_one",
          status: "completed",
          result: { accepted: true },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl,
    });

    const result = await client.executeTool({
      protocol_version: "1",
      run_id: "arun_one",
      tool_call_id: "call_one",
      idempotency_key: "idem_one",
      tool_name: "submit_structured_result",
      arguments: {},
    });

    expect(result.status).toBe("completed");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("preserves a structured broker failure instead of collapsing it", async () => {
    const client = new PythonInternalClient({
      baseUrl: "http://backend:8000",
      internalToken: "internal-token",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            detail: {
              code: "provider_credentials_missing",
              message: "The selected provider text credential is not configured.",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      ),
    });

    await expect(
      client.credential(
        "llm-default",
        "arun_director",
        "video_agent",
        "workflow_conversation",
        "video_agent.workflow_conversation.v1",
        "volcengine_ark:doubao-seed-2-0-mini-260428",
      ),
    ).rejects.toThrow("provider_credentials_missing");
  });
});

function credentialPayload(structuredTransport: string) {
  return {
    protocol_version: "1",
    source_kind: "provider",
    provider: "siliconflow",
    model_ref: "siliconflow:zai-org/GLM-5.2",
    model_id: "zai-org/GLM-5.2",
    model_policy_id: "video_agent.decide_turn_intent.v1",
    base_url: "https://api.siliconflow.cn/v1",
    api_key: "private-key",
    trace_mode: "disabled",
    trace_session_id: null,
    supports_tool_calls: false,
    supports_strict_structured_output: true,
    supports_streaming: true,
    supports_streamed_tool_calls: false,
    supports_reasoning_controls: true,
    execution_policy: {
      model_ref: "siliconflow:zai-org/GLM-5.2",
      operation: "decide_turn_intent",
      operation_class: "routing",
      thinking_format: "zai",
      reasoning_control: "enable_thinking",
      reasoning_mode: "low",
      enable_thinking: false,
      thinking_budget_tokens: null,
      structured_transport: structuredTransport,
      supports_tool_calls: false,
      supports_streamed_tool_calls: false,
      deadline_seconds: 180,
      primary_timeout_seconds: 110,
      recovery_timeout_seconds: 50,
      persistence_reserve_seconds: 20,
      max_model_submissions: 2,
      recovery_mode: "transport_retry_or_structured_repair",
      max_output_tokens: 1024,
      transport_retry_limit: 1,
      structured_repair_limit: 1,
    },
  };
}

function arkPropCredentialPayload() {
  const base = credentialPayload("non_streaming_json_object");
  const modelRef = "volcengine_ark:glm-5-3-flash-260828";
  return {
    ...base, provider: "volcengine_ark", model_ref: modelRef,
    model_id: "glm-5-3-flash-260828", model_policy_id: "agent.prop_recommendation.v3",
    execution_policy: {
      ...base.execution_policy, model_ref: modelRef,
      operation: "propose_prop_options", operation_class: "proposal", thinking_format: "none",
      reasoning_control: "ark_thinking", reasoning_mode: "deep", enable_thinking: true,
      thinking_budget_tokens: null, reasoning_effort: "high",
      deadline_seconds: 360, primary_timeout_seconds: 190,
      recovery_timeout_seconds: 140, persistence_reserve_seconds: 30, max_output_tokens: 3072,
    },
  };
}

function traceRequestIdentity(): AgentModelTraceRequestIdentityV1 {
  return {
    logical_invocation_key: "decide_turn_intent:turn-1",
    operation: "decide_turn_intent",
    attempt_stage: "initial" as const,
    attempt_ordinal: 1,
    provider: "siliconflow",
    model_ref: "siliconflow:zai-org/GLM-5.2",
    model_id: "zai-org/GLM-5.2",
    structured_transport: "non_streaming_json_object" as const,
    operation_policy_id: "video_agent.decide_turn_intent.v1",
    request_digest: `sha256:${"a".repeat(64)}`,
    contract_digest: `sha256:${"a".repeat(64)}`,
    runtime_digest: `sha256:${"a".repeat(64)}`,
    prompt_digest: `sha256:${"a".repeat(64)}`,
    schema_digest: `sha256:${"a".repeat(64)}`,
    skill_digest: `sha256:${"a".repeat(64)}`,
    policy_digest: `sha256:${"a".repeat(64)}`,
    supports_tool_calls: false,
    supports_strict_structured_output: true,
    supports_streaming: true,
    supports_streamed_tool_calls: false,
    supports_reasoning_controls: true,
    adapter_id: "pi-openai-compatible-v1",
    transport_kind: "pi_native_openai_compatible" as const,
    capability_revision: "catalog-1",
    adapter_revision: "pi-openai-compatible-v1",
    gateway_id: null,
    model_alias: null,
    projection_digest: null,
    openrouter_routing: null,
    execution_policy: credentialPayload("non_streaming_json_object")
      .execution_policy as AgentModelTraceRequestIdentityV1["execution_policy"],
  };
}

function openRouterCredentialPayload() {
  return {
    ...credentialPayload("non_streaming_json_schema"),
    provider: "OpenRouter",
    model_ref: "openrouter:openai/gpt-5.6-sol",
    model_id: "openai/gpt-5.6-sol",
    adapter_id: "openrouter-pi-agent-v1",
    transport_kind: "pi_native_openai_compatible",
    capability_revision: "openrouter-openai-gpt-5-6-sol-agent-v1",
    adapter_revision: "openrouter-pi-agent-v1",
    openrouter_routing: {
      routing_policy_id: "openrouter-openai-only-v1",
      routing_policy_digest: `sha256:${"a".repeat(64)}`,
      provider_only: ["openai"],
      require_parameters: true,
      allow_fallbacks: false,
    },
    execution_policy: {
      ...credentialPayload("non_streaming_json_schema").execution_policy,
      model_ref: "openrouter:openai/gpt-5.6-sol",
      thinking_format: "openai",
      reasoning_control: "reasoning_effort",
      reasoning_effort: "medium",
      enable_thinking: false,
      thinking_budget_tokens: null,
    },
  };
}
