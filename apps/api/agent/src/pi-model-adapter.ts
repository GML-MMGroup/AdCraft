import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  Type,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { ModelAdmission, piClient } from "./model-client.js";

import type {
  AgentRunRequest,
  AgentRuntimeEvent,
  AgentPresentationDeltaV1,
} from "./generated/agent-runtime.js";
import type { RunBudget } from "./run-budget.js";
import type { AgentModelAdapter, EventSink } from "./runtime.js";
import { event } from "./runtime.js";
import {
  recordedAssistantMessageStream,
  replayedAssistantMessageStream,
  type AgentModelTraceContext,
} from "./model-trace.js";
import {
  isAcceptanceReplaySource,
  PythonInternalClient,
  type AgentCredentialSnapshot,
  type AgentRuntimeTransportSource,
} from "./python-internal-client.js";
import {
  AgentOperationFailure,
  runWithOneTransportRetry,
} from "./operation-recovery.js";
import {
  PiStructuredTransportRouter,
  presentationAnswerKeyForOperation,
  type PresentationSegment,
} from "./pi-structured-transport.js";
import { workflowModelCallCapture, observeWorkflowAssistantStream } from "./workflow-model-calls.js";
import { getPromptDescriptor } from "./prompts/registry.js";
import {
  toolsForOperation,
  type AgentToolName,
} from "./registry.js";
import type { LoadedSkill } from "./skills.js";
import { buildWorkflowModelCallSkillContext } from "./workflow-model-calls.js";
import {
  contractSchemaForRequest,
  prepareStructuredModelInput,
  promptInputForRequest,
  validateCredentialExecutionPolicy,
} from "./structured-model-input.js";

export {
  promptInputForRequest,
  validateCredentialExecutionPolicy,
} from "./structured-model-input.js";

const structuredValueSchema = Type.Record(Type.String(), Type.Unknown());

export class PiModelAdapter implements AgentModelAdapter {
  constructor(
    private readonly python: PythonInternalClient,
    private readonly structuredTransport = new PiStructuredTransportRouter(),
  ) {}

  async run(
    request: AgentRunRequest,
    signal: AbortSignal,
    emit: EventSink,
    budget?: RunBudget,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    budget?.consumeTurn();
    const prepared = await prepareStructuredModelInput(request, this.python);
    const admission = new ModelAdmission(this.python, request.run_id);
    signal.throwIfAborted();
    const {
      credential,
      loadedSkills: skills,
      schema,
      systemPrompt,
      userPrompt,
    } = prepared;
    let acceptedResult: Record<string, unknown> | undefined;
    let attempts = 0;
    let modelSubmissions = 0;
    const maximumModelSubmissions = credential.execution_policy.max_model_submissions;
    const maximumStructuredAttempts = 1 + credential.execution_policy.structured_repair_limit;
    const onPresentation = presentationSinkForRequest(request, credential, emit);
    const submitStructured = async (
      params: Readonly<Record<string, unknown>>,
      attempt: number,
      toolCallId: string,
    ) => {
      budget?.consumeToolCall();
      attempts = Math.max(attempts, attempt);
      if (attempt > maximumStructuredAttempts) {
        throw new Error("agent_structured_output_invalid");
      }
      const result = await this.python.executeTool({
        protocol_version: "1",
        run_id: request.run_id,
        tool_call_id: toolCallId,
        idempotency_key: `${request.run_id}:structured:${attempt}`,
        tool_name: "submit_structured_result",
        arguments: {
          protocol_version: "1",
          run_id: request.run_id,
          submission_id: `${request.run_id}:submission:${attempt}`,
          contract_name: request.contract_name ?? "SpecialistDraft",
          value: params,
          attempt,
        },
      });
      await emit(
        event(request, 0, "tool_result", {
          tool_call_id: toolCallId,
          status: result.status,
          error_code: result.error_code,
        }),
      );
      return result;
    };
    if (
      isStructuredTransport(
        credential.execution_policy.structured_transport,
      )
    ) {
      const result = await this.structuredTransport.run({
        admission,
        credential,
        request,
        systemPrompt,
        userPrompt,
        schema,
        loadedSkills: skills,
        traceClient: this.python,
        signal,
        ...(onPresentation ? { onPresentation } : {}),
        ...(onPresentation
          ? { presentationAnswerKey: presentationAnswerKeyForOperation(request.operation) }
          : {}),
        submit: submitStructured,
      });
      return {
        ...result.value,
        agent_runtime_audit: {
          ...agentRuntimeAuditForRequest(request, credential, skills, attempts),
          ...result.audit,
        },
      };
    }
    if (
      credential.execution_policy.structured_transport !== "streamed_tool_call" ||
      !credential.execution_policy.supports_streamed_tool_calls
    ) {
      throw new Error("agent_model_capability_mismatch");
    }
    const replay = isAcceptanceReplaySource(credential);
    const thinkingFormat = replay ? undefined : thinkingFormatForCredential(credential);
    const model: Model<"openai-completions"> = {
      id: replay ? credential.model_id : modelIdForCredential(credential),
      name: replay ? credential.model_id : modelIdForCredential(credential),
      api: "openai-completions",
      provider: replay ? credential.provider : providerForCredential(credential),
      baseUrl: replay ? "about:blank" : credential.base_url,
      reasoning: credential.execution_policy.thinking_format !== "none",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: credential.execution_policy.max_output_tokens,
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsUsageInStreaming: true,
        supportsStrictMode: true,
        maxTokensField: "max_tokens",
        ...(thinkingFormat ? { thinkingFormat } : {}),
      },
    };
    const structuredTool: AgentTool<typeof structuredValueSchema> = {
      name: "submit_structured_result",
      label: "Submit structured result",
      description: "Submit the final validated result for this operation.",
      parameters: structuredToolParameters(request),
      execute: async (toolCallId, params) => {
        attempts += 1;
        const result = await submitStructured(params, attempts, toolCallId);
        if (result.status === "completed") {
          acceptedResult = acceptedStructuredValue(result.result);
        } else if (
          result.error_code === "agent_structured_output_invalid" &&
          (attempts >= maximumStructuredAttempts ||
            result.result?.repair_allowed !== true)
        ) {
          throw new Error("agent_structured_output_invalid");
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result.result) }],
          details: result.result,
          terminate: result.status === "completed",
        };
      },
    };
    const tools: Array<AgentTool<typeof structuredValueSchema>> = [structuredTool];
    const toolChoice = toolChoiceForRequest(request);
    let transportAttempt = 0;
    const runAttempt = async (): Promise<void> => {
      signal.throwIfAborted();
      transportAttempt += 1;
      const agent = new Agent({
        initialState: {
          systemPrompt,
          model,
          tools,
        },
        streamFn: (selectedModel, context, options) => {
          modelSubmissions += 1;
          if (modelSubmissions > maximumModelSubmissions) {
            throw new AgentOperationFailure(
              "agent_structured_output_invalid",
              "Agent operation exhausted its model submission budget.",
              false,
              "structured_repair",
            );
          }
          const streamOptions: SimpleStreamOptions = {
            ...options,
            ...(!replay ? { apiKey: credential.api_key } : {}),
            ...(toolChoice ? { toolChoice } : {}),
          };
          const stage = attempts > 0
            ? "structured_repair"
            : transportAttempt > 1
              ? "transport_retry"
              : "initial";
          const traceContext: AgentModelTraceContext = {
            credential,
            request,
            systemPrompt,
            userPrompt,
            schema,
            loadedSkills: skills,
            traceClient: this.python,
          };
          const traceRequest = streamedToolCallTraceRequest(
            selectedModel as Model<"openai-completions">,
            context,
            credential.execution_policy.max_output_tokens,
          );
          if (replay) {
            return replayedAssistantMessageStream(traceContext, traceRequest, stage);
          }
          const capture = workflowModelCallCapture(
            this.python,
            credential,
            request,
            stage,
            "pi_assistant_events",
            skills,
          );
          const source = observeWorkflowAssistantStream(modelStreamForCredential(
            selectedModel as Model<"openai-completions">,
            context,
            {
              ...streamOptions,
              onPayload: async (payload, payloadModel) => {
                const replacement = await streamOptions.onPayload?.(payload, payloadModel);
                capture?.begin({
                  agent_request: request, system_prompt: systemPrompt, user_prompt: userPrompt,
                  output_schema: schema, loaded_skills: skills,
                  skill_context: buildWorkflowModelCallSkillContext(request, skills),
                  provider_request: replacement ?? payload,
                  provider: credential.provider, model_ref: credential.model_ref,
                  base_url: credential.base_url, execution_policy: credential.execution_policy,
                  stream_options: { ...streamOptions, apiKey: undefined, signal: undefined },
                });
                return replacement;
              },
            },
            credential,
            admission,
          ), capture);
          return credential.trace_mode === "live_record"
            ? recordedAssistantMessageStream(traceContext, traceRequest, stage, source)
            : source;
        },
      });
      const eventProjection = new AgentEventProjection(() => agent.abort());
      const unsubscribe = agent.subscribe((agentEvent) => {
        eventProjection.add(projectOutputDelta(request, agentEvent, emit));
      });
      const abort = () => agent.abort();
      signal.addEventListener("abort", abort, { once: true });
      try {
        let promptError: unknown;
        try {
          await agent.prompt(userPrompt);
        } catch (error) {
          promptError = error;
        }
        await eventProjection.settle();
        admission.throwIfRefused();
        if (promptError) throw promptError;
      } finally {
        signal.removeEventListener("abort", abort);
        unsubscribe();
      }
    };
    try {
      await runWithOneTransportRetry(runAttempt, {
        deadlineEpochMs: Date.parse(request.deadline_at),
        canRetry: () => modelSubmissions < maximumModelSubmissions,
      });
    } catch (error) {
      // Cancellation retains the caller's reason instead of becoming a retry failure.
      signal.throwIfAborted();
      throw error;
    }
    if (!acceptedResult) throw new Error("agent_structured_output_invalid");
    return {
      ...acceptedResult,
      agent_runtime_audit: agentRuntimeAuditForRequest(
        request,
        credential,
        skills,
        attempts,
      ),
    };
  }

}

function streamedToolCallTraceRequest(
  model: Model<"openai-completions">,
  context: Context,
  maxTokens: number,
): Readonly<Record<string, unknown>> {
  return {
    model: model.id,
    messages: context.messages,
    system_prompt: context.systemPrompt ?? null,
    tools: context.tools?.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })) ?? [],
    max_tokens: maxTokens,
    stream: true,
  };
}

export function modelIdForCredential(credential: AgentCredentialSnapshot): string {
  if (credential.transport_kind === "litellm_chat") {
    if (!credential.model_alias) throw new Error("agent_protocol_mismatch");
    return credential.model_alias;
  }
  return credential.model_id;
}

export function providerForCredential(credential: AgentCredentialSnapshot): string {
  return credential.transport_kind === "litellm_chat" ? "litellm" : credential.provider;
}

export function isStructuredTransport(
  transport: AgentCredentialSnapshot["execution_policy"]["structured_transport"],
): boolean {
  return (
    transport === "non_streaming_tool_call" ||
    transport === "non_streaming_json_object" ||
    transport === "non_streaming_json_schema" ||
    transport === "streaming_json_object"
  );
}

export function thinkingFormatForCredential(
  credential: AgentCredentialSnapshot,
): "qwen" | "zai" | undefined {
  const format = credential.execution_policy.thinking_format;
  return format === "qwen" || format === "zai" ? format : undefined;
}

export function modelStreamForCredential(
  model: Model<"openai-completions">,
  context: Context,
  options: SimpleStreamOptions,
  credential: AgentCredentialSnapshot,
  admission: ModelAdmission,
): AssistantMessageEventStream {
  if (
    credential.execution_policy.structured_transport !== "streamed_tool_call" ||
    !credential.execution_policy.supports_streamed_tool_calls
  ) {
    throw new Error("agent_model_capability_mismatch");
  }
  return piClient(admission, credential.api_key, credential.base_url)
    .streamSimple(model, context, options);
}

export function toolsForRequest(
  request: AgentRunRequest,
): ReadonlyArray<AgentToolName> {
  return toolsForOperation(request.operation);
}

export function toolChoiceForRequest(
  request: AgentRunRequest,
):
  | {
      readonly type: "function";
      readonly function: { readonly name: "submit_structured_result" };
    }
  | undefined {
  return {
    type: "function",
    function: { name: "submit_structured_result" },
  };
}

export class AgentEventProjection {
  readonly #tasks = new Set<Promise<void>>();
  #failure: unknown;

  constructor(private readonly abort: () => void) {}

  add(task: Promise<void>): void {
    let tracked: Promise<void>;
    tracked = task
      .catch((error: unknown) => {
        if (this.#failure === undefined) this.#failure = error;
        this.abort();
      })
      .finally(() => {
        this.#tasks.delete(tracked);
      });
    this.#tasks.add(tracked);
  }

  async settle(): Promise<void> {
    await Promise.all(this.#tasks);
    if (this.#failure !== undefined) throw this.#failure;
  }
}

export function promptAuditForRequest(
  request: AgentRunRequest,
): Readonly<Record<string, string>> {
  const descriptor = getPromptDescriptor(
    request.operation,
    request.contract_name ?? "",
    request.context as Readonly<Record<string, unknown>>,
  );
  return {
    prompt_id: descriptor.prompt_id,
    prompt_version: descriptor.prompt_version,
    prompt_digest: descriptor.prompt_digest,
  };
}

export function agentRuntimeAuditForRequest(
  request: AgentRunRequest,
  credential: AgentRuntimeTransportSource,
  skills: ReadonlyArray<LoadedSkill> = [],
  structuredAttempts = 0,
): Readonly<Record<string, unknown>> {
  return {
    ...promptAuditForRequest(request),
    provider: credential.provider,
    model_id: credential.model_id,
    model_policy_id: credential.model_policy_id,
    structured_attempts: structuredAttempts,
    repair_stage: structuredAttempts > 1 ? "repair" : "initial",
    skills: skills.map((skill) => ({
      skill_id: skill.skill_id,
      version: skill.version,
      sha256: skill.sha256,
    })),
  };
}

export function acceptedStructuredValue(
  result: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!result || result.accepted !== true) {
    throw new Error("agent_structured_output_invalid");
  }
  const value = result.value ?? result.normalized_value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("agent_structured_output_invalid");
  }
  return { ...value } as Record<string, unknown>;
}

function presentationSinkForRequest(
  request: AgentRunRequest,
  credential: AgentRuntimeTransportSource,
  emit: EventSink,
): ((segment: PresentationSegment, text: string, attempt: number) => void) | undefined {
  if (
    credential.execution_policy.structured_transport !== "streaming_json_object" ||
    !request.presentation_stream_id ||
    !request.presentation_channel
  ) {
    return undefined;
  }
  const streamId = request.presentation_stream_id;
  const channel = request.presentation_channel;
  const context = request.context as unknown as Readonly<Record<string, unknown>>;
  const auditMetadata = request.audit_metadata;
  const workflowId =
    (typeof context.workflow_id === "string" ? context.workflow_id : undefined) ??
    (typeof auditMetadata?.workflow_id === "string" ? auditMetadata.workflow_id : undefined) ??
    request.run_id;
  return (segment, text, attempt) => {
    const payload: AgentPresentationDeltaV1 = {
      channel,
      workflow_id: workflowId,
      generation_id: request.run_id,
      stream_id: streamId,
      segment,
      text,
      attempt,
    };
    try {
      void emit(event(request, 0, "presentation_delta", payload)).catch(() => undefined);
    } catch {
      // Presentation delivery is best effort and must not affect the run.
    }
  };
}

export function structuredToolParameters(
  request: AgentRunRequest,
): typeof structuredValueSchema {
  const schema = contractSchemaForRequest(request);
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return structuredValueSchema;
  }
  return Type.Unsafe<Record<string, unknown>>(
    schema,
  ) as unknown as typeof structuredValueSchema;
}

async function projectOutputDelta(
  request: AgentRunRequest,
  agentEvent: AgentEvent,
  emit: EventSink,
): Promise<void> {
  if (
    agentEvent.type === "message_update" &&
    agentEvent.assistantMessageEvent.type === "text_delta" &&
    agentEvent.assistantMessageEvent.delta
  ) {
    const runtimeEvent: AgentRuntimeEvent = event(request, 0, "output_delta", {
      text: agentEvent.assistantMessageEvent.delta,
    });
    await emit(runtimeEvent);
  }
}
