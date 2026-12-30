import type { AgentRunRequest } from "../src/generated/agent-runtime.js";
import type { AgentCredentialSnapshot } from "../src/python-internal-client.js";

export function adapterRoutingRequest(
  modelRef = "volcengine_ark:doubao-seed-2-1-pro-260628",
): AgentRunRequest {
  return {
    protocol_version: "1",
    run_id: "arun_streaming_json_dispatch",
    request_id: "req_streaming_json_dispatch",
    contract_digest: "a".repeat(64),
    context_snapshot_id: "context_streaming_json_dispatch",
    agent_name: "video_agent",
    operation: "decide_turn_intent",
    deadline_at: "2099-08-25T12:10:00Z",
    model_policy_id: "video_agent.decide_turn_intent.v3",
    model_ref: modelRef,
    contract_name: "CompactTurnIntentDecisionV3",
    contract_schema: {
      type: "object",
      properties: { intent: { type: "string" } },
      required: ["intent"],
      additionalProperties: false,
    },
    policy: {
      operation_policy_id: "video_agent.decide_turn_intent.v3",
      operation_class: "routing",
      timeout_seconds: 300,
      primary_timeout_seconds: 240,
      recovery_timeout_seconds: 55,
      persistence_reserve_seconds: 5,
      max_model_submissions: 2,
      recovery_mode: "structured_repair_only",
      max_output_tokens: 2048,
      transport_retry_limit: 0,
      structured_repair_limit: 1,
    },
    context: {
      workflow_id: "adwf_v2_streaming_json_dispatch",
      workflow_revision: 1,
      conversation_id: "conversation_streaming_json_dispatch",
      user_input: "Create an ad.",
      session_exists: false,
      mentioned_node_ids: [],
      mentioned_image_asset_ids: [],
      requirement_revision_id: "reqrev_streaming_json_dispatch",
      requirement_revision_no: 1,
      requirement_digest: "b".repeat(64),
    },
  } satisfies AgentRunRequest;
}

export function adapterCredential(
  structuredTransport:
    | AgentCredentialSnapshot["execution_policy"]["structured_transport"]
    | string,
): AgentCredentialSnapshot {
  const supportsToolCalls =
    structuredTransport === "non_streaming_tool_call" ||
    structuredTransport === "streamed_tool_call";
  const supportsStreamedToolCalls = structuredTransport === "streamed_tool_call";
  const modelRef = "volcengine_ark:doubao-seed-2-1-pro-260628";
  return {
    protocol_version: "1",
    provider: "volcengine_ark",
    model_ref: modelRef,
    model_id: "doubao-seed-2-1-pro-260628",
    model_policy_id: "video_agent.decide_turn_intent.v3",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    api_key: "private-key",
    supports_tool_calls: supportsToolCalls,
    supports_strict_structured_output: true,
    supports_streaming: true,
    supports_streamed_tool_calls: supportsStreamedToolCalls,
    supports_reasoning_controls: true,
    execution_policy: {
      model_ref: modelRef,
      operation: "decide_turn_intent",
      operation_class: "routing",
      thinking_format: "none",
      reasoning_control: "reasoning_effort",
      reasoning_mode: "low",
      enable_thinking: false,
      thinking_budget_tokens: null,
      reasoning_effort: "low",
      structured_transport:
        structuredTransport as AgentCredentialSnapshot["execution_policy"]["structured_transport"],
      supports_tool_calls: supportsToolCalls,
      supports_streamed_tool_calls: supportsStreamedToolCalls,
      deadline_seconds: 300,
      primary_timeout_seconds: 240,
      recovery_timeout_seconds: 55,
      persistence_reserve_seconds: 5,
      max_model_submissions: 2,
      recovery_mode: "structured_repair_only",
      max_output_tokens: 2048,
      transport_retry_limit: 0,
      structured_repair_limit: 1,
    },
  };
}

export function arkToolCallResponse(
  submission: Readonly<Record<string, unknown>>,
): Response {
  const chunks = [
    {
      id: "chatcmpl_ark_fragmented",
      model: "ark-compatible-test-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_ark_fragmented",
                type: "function",
                function: { name: "submit_structured_" },
              },
            ],
          },
        },
      ],
    },
    {
      id: "chatcmpl_ark_fragmented",
      model: "ark-compatible-test-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: {
                  name: "result",
                  arguments: JSON.stringify(submission).slice(0, 67),
                },
              },
            ],
          },
        },
      ],
    },
    {
      id: "chatcmpl_ark_fragmented",
      model: "ark-compatible-test-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: {
                  arguments: JSON.stringify(submission).slice(67),
                },
              },
            ],
          },
        },
      ],
    },
    {
      id: "chatcmpl_ark_fragmented",
      model: "ark-compatible-test-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
  ];
  const body = [
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
