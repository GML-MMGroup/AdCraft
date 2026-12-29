import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageSwitcher } from "../../../components/LanguageSwitcher.tsx";
import { LocaleProvider, useLocale } from "../../../i18n/locale.tsx";

import type {
  AgentCanvasChatViewTimelineV2,
  AgentCanvasWorkflowV2,
  BrandStageV2,
  CanvasRuntimeEventV2,
  ChatMessageV2,
  GuidedSessionStateV2,
  GuidedInteractionV1,
  GuidanceSessionActionV2,
  NodeRuntimePhaseV2,
  ProposalActionDescriptorV2,
} from "../../../types-v2.ts";

const api = vi.hoisted(() => ({
  agentCanvasChatTimeline: vi.fn(),
  agentCanvasEvents: vi.fn(),
  agentCanvasCreativeSession: vi.fn(),
  agentCanvasChatTurn: vi.fn(),
  agentCanvasProposal: vi.fn(),
  agentCanvasDecisionBundle: vi.fn(),
  advanceAgentCanvasGuidance: vi.fn(),
  agentCanvasPostReadyCheckpoint: vi.fn(),
  submitAgentCanvasChatMessage: vi.fn(),
  retryAgentCanvasChatTurn: vi.fn(),
  actOnAgentCanvasProposal: vi.fn(),
  actOnAgentCanvasDecisionBundle: vi.fn(),
  actOnAgentCanvasCommandPlan: vi.fn(),
  applyAgentCanvasGuidedAction: vi.fn(),
  submitAgentCanvasGuidedInteraction: vi.fn(),
  brandNextQuestion: vi.fn(),
  brandDecisions: vi.fn(),
}));

vi.mock("../../../api/v2Client.ts", () => ({
  v2Api: api,
  isV2ApiError: (value: unknown) => Boolean(
    value
    && typeof value === "object"
    && typeof (value as { code?: unknown }).code === "string",
  ),
}));

import { useAgentCanvasChat } from "./useAgentCanvasChat.ts";
import { AgentCanvasChatPanel } from "./AgentCanvasChatPanel.tsx";
import { buildConceptChoiceSubmitRequest } from "./conceptChoiceSubmission.ts";

function workflow(workflowId = "workflow-1"): AgentCanvasWorkflowV2 {
  return {
    workflow_id: workflowId,
    project_id: `project-${workflowId}`,
    workflow_schema_version: 2,
    canvas_model: "agent_canvas_v1",
    revision: 1,
    layout_revision: 1,
    nodes: [],
    bindings: [],
    assets: [],
    active_style_skill: null,
  };
}

function LocaleTestProvider({ children }: { children: ReactNode }) {
  return <LocaleProvider initialLocale="zh-CN"><LanguageSwitcher />{children}</LocaleProvider>;
}

function emptyTimeline(overrides: Partial<AgentCanvasChatViewTimelineV2> = {}): AgentCanvasChatViewTimelineV2 {
  return {
    workflow_id: "workflow-1",
    conversation_id: "conversation-1",
    guidanceSession: null,
    guidanceAdvancePrecondition: null,
    continuations: [],
    current_session_actions: [],
    items: [],
    presentationItems: null,
    next_cursor: 0,
    ...overrides,
  };
}

function guidanceAdvancePrecondition(authorityDigest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
  return {
    schema_version: "1",
    workflow_id: "workflow-1",
    workflow_revision: 9,
    session_id: "guidance-1",
    session_revision: 8,
    session_status: "active",
    journey_stage: "scene",
    journey_stage_status: "working",
    journey_stage_revision: 4,
    source_id: "stage:scene:4",
    requirement_revision_id: "requirement-1",
    requirement_digest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    active_action_digest: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    owner_state_digest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    authority_digest: authorityDigest,
  };
}

function timelineWithGuidanceAdvance(
  authorityDigest?: string,
): AgentCanvasChatViewTimelineV2 {
  return {
    ...emptyTimeline({ guidanceSession: guidedSession() }),
    guidanceAdvancePrecondition: guidanceAdvancePrecondition(authorityDigest),
  };
}

function postReadyCheckpoint(status: "pending" | "completed" | "failed") {
  return {
    checkpoint_id: "checkpoint-1",
    workflow_id: "workflow-1",
    execution_id: "execution-1",
    execution_status: status === "completed" ? "completed" : "waiting",
    status,
    counts: {
      total: 1,
      queued: 0,
      running: status === "pending" ? 1 : 0,
      completed: status === "completed" ? 1 : 0,
      failed: status === "failed" ? 1 : 0,
    },
    effects: [],
    error: status === "failed"
      ? { code: "post_ready_progression_failed", message: "Script persistence failed.", retryable: false }
      : null,
    updated_at: "2026-08-17T10:00:00Z",
  };
}

function guidedSession(stageRevision = 4, revision = 8): GuidedSessionStateV2 {
  return {
    session_id: "guidance-1",
    workflow_id: "workflow-1",
    status: "active",
    response_locale: "und",
    goal: {
      requested_output: "video",
      delivery_scope: "generated_media",
      summary: "Create a product film.",
      explicit_constraints: {},
    },
    creative_authority: null,
    current_checkpoint: null,
    narrative_direction: null,
    element_decisions: [],
    current_topic_id: null,
    topics: [],
    active_proposal_id: null,
    active_style_skill_run_id: null,
    completion: {
      authoring: "not_ready",
      delivery: "not_ready",
      editing_preparation: "not_ready",
      editing_node_id: null,
      matching_node_ids: [],
      matching_asset_ids: [],
    },
    journey: {
      policy_version: "fixed_ad_production_v2",
      stage: "scene",
      stage_status: "waiting_user",
      stage_revision: stageRevision,
      decisions: [],
      active_occurrence_id: null,
      active_action: null,
      suspended_action: null,
      transition_evidence: [],
    },
    revision,
    updated_at: "2026-08-10T00:00:00Z",
  };
}

function guidedQuestionnaireInteraction(): GuidedInteractionV1 {
  return {
    interaction_id: "interaction-duration-1",
    workflow_id: "workflow-1",
    session_id: "guidance-1",
    checkpoint_id: "checkpoint-duration-1",
    kind: "clarification_questionnaire",
    status: "open",
    response_locale: "en-US",
    expected_session_revision: 8,
    revision: 3,
    title: "Set duration",
    context: "Choose a target duration.",
    content: {
      content_kind: "questionnaire",
      questions: [{
        question_id: "production_duration_seconds",
        prompt: "How long should the ad be?",
        input_kind: "single_select",
        options: [{
          option_id: "duration_seconds_30",
          title: "30 seconds",
          summary: "Balanced.",
          difference_tags: [],
          recommended: true,
          reference_preview: [],
        }],
        allow_custom: true,
        allow_skip: false,
        required: true,
      }],
    },
    allowed_actions: ["answer"],
    submit_path: "/api/v2/workflows/workflow-1/chat/interactions/interaction-duration-1/submit",
    created_at: "2026-08-23T10:00:00Z",
    updated_at: "2026-08-23T10:00:00Z",
  };
}

function guidedConceptInteraction(): GuidedInteractionV1 {
  return {
    interaction_id: "interaction-concept-1",
    workflow_id: "workflow-1",
    session_id: "guidance-1",
    checkpoint_id: "checkpoint-concept-1",
    kind: "concept_choice",
    status: "open",
    response_locale: "en-US",
    expected_session_revision: 8,
    revision: 3,
    title: "Choose a scene direction",
    context: "Select one direction to create the Draft.",
    content: {
      content_kind: "concept_choice",
      proposal_id: "proposal-1",
      stage: "scene",
      stage_revision: 4,
      action_id: "action-select-1",
      occurrence_id: "scene-1",
      capability_id: "scene_design",
      options: [{
        option_id: "option-1",
        title: "Morning forest",
        summary: "Soft light through the trees.",
        difference_tags: [],
        recommended: true,
        reference_preview: [],
      }],
      allow_custom: true,
      allow_exclusion: true,
    },
    allowed_actions: ["select", "custom", "defer", "exclude", "delegate"],
    submit_path: "/api/v2/workflows/workflow-1/chat/interactions/interaction-concept-1/submit",
    created_at: "2026-08-24T10:00:00Z",
    updated_at: "2026-08-24T10:00:00Z",
  };
}

function guidedBrandConceptInteraction(): GuidedInteractionV1 {
  const interaction = guidedConceptInteraction();
  return {
    ...interaction,
    interaction_id: "interaction-brand-campaign-1",
    checkpoint_id: "checkpoint-brand-campaign-1",
    title: "Choose the campaign audience",
    content: {
      ...interaction.content,
      proposal_id: null,
      stage: "intake",
      stage_revision: 2,
      action_id: "brand-campaign:2",
      occurrence_id: null,
      capability_id: "brand_campaign",
      options: [
        ...interaction.content.options,
        {
          option_id: "option-2",
          title: "Existing customers",
          summary: "Focus on retention.",
          difference_tags: [],
          recommended: false,
          reference_preview: [],
        },
        {
          option_id: "option-3",
          title: "New category buyers",
          summary: "Focus on acquisition.",
          difference_tags: [],
          recommended: false,
          reference_preview: [],
        },
      ],
      allow_exclusion: false,
    },
    allowed_actions: ["select", "custom"],
  };
}

function guidedBrandFormInteraction(): GuidedInteractionV1 {
  return {
    ...guidedBrandConceptInteraction(),
    kind: "brand_form",
    title: "Brand Memory",
    content: {
      content_kind: "brand_form", form_id: "form-memory", stage: "brand-memory",
      revision: 1, response_locale: "en-US", context_digest: "a".repeat(64),
      title: "Brand Memory", instructions: "Explicitly confirm the draft product.",
      rows: [{
        question_id: "product", slot_id: "product", prompt: "What product?",
        prefill_value: "Skateboard", required: true, custom_option_id: "custom",
        options: [
          { option_id: "one", label: "One", why: "Reason one" },
          { option_id: "two", label: "Two", why: "Reason two" },
          { option_id: "three", label: "Three", why: "Reason three" },
          { option_id: "custom", label: "Other (custom)", why: null },
        ],
      }],
    },
  };
}

function productionMessage(sequence: number, gateReason: string | null = null): ChatMessageV2 {
  return {
    item_type: "message", message_kind: "conversation", message_id: `production-${sequence}`,
    conversation_id: "conversation-1", speaker: "adcraft_video_agent",
    text: gateReason ? "What product, service, or brand is this advertisement for?" : "Let's plan the skateboard advertisement.",
    linked_node_ids: [], script_node_id: null, proposal_id: null, capability_id: null,
    metadata: { turn_id: `production-turn-${sequence}`, intent_mode: "guided_production", production_gate_reason: gateReason },
    sequence, created_at: "2026-10-14T00:00:00Z",
  };
}

function guidedProductInteraction(): GuidedInteractionV1 {
  return {
    interaction_id: "interaction-product-main-1",
    workflow_id: "workflow-1",
    session_id: "guidance-1",
    checkpoint_id: "checkpoint-product-main-1",
    kind: "product_source",
    status: "open",
    response_locale: "en-US",
    expected_session_revision: 8,
    revision: 3,
    title: "Choose a Product source",
    context: "Upload the main Product image or ask the Agent to generate it.",
    content: {
      content_kind: "product_source",
      input_kind: "main",
      question_id: "product_main_source",
      prompt: "Choose the main Product source.",
      expected_guidance_revision: 8,
      min_asset_count: 1,
      max_asset_count: 1,
    },
    allowed_actions: ["select_source"],
    submit_path: "/api/v2/workflows/workflow-1/chat/interactions/interaction-product-main-1/submit",
    created_at: "2026-08-27T10:00:00Z",
    updated_at: "2026-08-27T10:00:00Z",
  };
}

function guidedReferenceInteraction(): GuidedInteractionV1 {
  return {
    ...guidedProductInteraction(),
    interaction_id: "interaction-reference-character-1",
    kind: "reference_source",
    title: "Choose a reference",
    context: "Choose a Character reference.",
    content: {
      content_kind: "reference_source",
      reference_kind: "character_main",
      target_node_id: "character-main-draft-1",
      target_node_revision: 2,
      occurrence_id: "character-occurrence-1",
      question: "Use a reference for Character 1?",
      use_reference_label: "Use reference",
      skip_reference_label: "Skip reference",
      expected_guidance_revision: 8,
    },
    allowed_actions: ["use_reference", "skip_reference"],
  };
}

function descriptor(
  action: ProposalActionDescriptorV2["action"],
  actionId = `action-${action}`,
): ProposalActionDescriptorV2 {
  return {
    action_id: actionId,
    action,
    label: action.replaceAll("_", " "),
    proposal_id: "proposal-1",
    expected_session_revision: 7,
    confirmation_required: false,
    reason: "Continue the guided authoring session.",
    option_id: null,
    enabled: true,
    disabled_reason: null,
  };
}

function turnEvent(
  eventType: "agent_turn_queued" | "agent_turn_waiting" | "agent_turn_started" | "agent_turn_completed" | "agent_turn_failed",
  turnId = "turn-1",
  seq = 1,
): CanvasRuntimeEventV2 {
  return {
    seq,
    workflow_id: "workflow-1",
    event_type: eventType,
    project_id: null,
    execution_id: null,
    node_id: null,
    asset_id: null,
    binding_id: null,
    conversation_id: "conversation-1",
    turn_id: turnId,
    action_id: null,
    trace_id: null,
    span_id: null,
    created_at: "2026-08-04T10:00:00Z",
    payload: null,
  };
}

describe("useAgentCanvasChat", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    api.agentCanvasChatTimeline.mockImplementation(() => new Promise(() => {}));
    api.brandNextQuestion.mockResolvedValue(null);
    api.agentCanvasCreativeSession.mockResolvedValue(null);
    api.agentCanvasDecisionBundle.mockResolvedValue(null);
    api.agentCanvasChatTurn.mockResolvedValue({
      turn_id: "turn-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "queued",
      turn_kind: "proposal_action",
      request: {},
      error_code: null,
      error_message: null,
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      created_at: "2026-08-04T10:00:00Z",
      updated_at: "2026-08-04T10:00:00Z",
    });
    api.actOnAgentCanvasProposal.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: null,
      turn_id: "turn-1",
      status: "queued",
      events_cursor: 1,
    });
    api.advanceAgentCanvasGuidance.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: null,
      turn_id: "turn-guidance-advance",
      status: "queued",
      events_cursor: 2,
      retry_of_turn_id: null,
      retry_attempt_no: 1,
      replayed: false,
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("captures the initial history boundary once and resets it when the workflow changes", async () => {
    const history: ChatMessageV2 = {
      item_type: "message", message_kind: "conversation", message_id: "history",
      conversation_id: "conversation-1", speaker: "adcraft_video_agent", text: "Existing answer",
      linked_node_ids: [], script_node_id: null, proposal_id: null, capability_id: null,
      sequence: 10, created_at: "2026-11-11T00:00:00Z",
    };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ items: [history] }));
    const { result, rerender } = renderHook(({ id }) => useAgentCanvasChat({
      workflow: workflow(id), chatRevision: 0, chatEvents: [],
    }), { initialProps: { id: "workflow-1" } });
    expect(result.current.state.initialTimelineSequence).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.initialTimelineSequence).toBe(10);
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [history, { ...history, message_id: "new", sequence: 11, text: "New reply" }],
    }));
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.initialTimelineSequence).toBe(10);
    expect(result.current.state.items).toHaveLength(2);

    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    rerender({ id: "workflow-2" });
    expect(result.current.state.initialTimelineSequence).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.initialTimelineSequence).toBe(0);
  });

  it("preserves the UI preference and history when an old task language arrives later", async () => {
    localStorage.setItem("adcraft.locale", "en-US");
    let resolveSession!: (session: GuidedSessionStateV2) => void;
    api.agentCanvasCreativeSession.mockImplementation(() => new Promise(resolve => { resolveSession = resolve; }));
    const history: ChatMessageV2 = {
      item_type: "message", message_kind: "conversation", message_id: "message-history",
      conversation_id: "conversation-1", speaker: "adcraft_video_agent", text: "已确认的中文创意方案",
      linked_node_ids: [], script_node_id: null, proposal_id: null, sequence: 1, created_at: "2026-11-10T00:00:00Z",
    };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ items: [history] }));
    const session = { ...guidedSession(), response_locale: "zh-CN" };
    const { result } = renderHook(() => ({
      chat: useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }),
      ui: useLocale(),
    }), { wrapper: LocaleTestProvider });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    await act(async () => { resolveSession(session); });
    expect(result.current.ui.locale).toBe("en-US");
    expect(result.current.chat.state.guidanceSession).toEqual(session);
    expect(result.current.chat.state.items).toEqual([history]);
    const reads = api.agentCanvasChatTimeline.mock.calls.length;
    const sessionReads = api.agentCanvasCreativeSession.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "切换到中文" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch to English" }));
    expect(result.current.ui.locale).toBe("en-US");
    expect(localStorage.getItem("adcraft.locale")).toBe("en-US");
    expect(result.current.chat.state.guidanceSession).toEqual(session);
    expect(result.current.chat.state.items).toEqual([history]);
    expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(reads);
    expect(api.agentCanvasCreativeSession).toHaveBeenCalledTimes(sessionReads);
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
  });

  it("switches the UI during a pending message without changing the task language or restarting the request", async () => {
    const session = { ...guidedSession(), response_locale: "zh-CN" };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    let finish!: () => void;
    api.submitAgentCanvasChatMessage.mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ workflow_id: "workflow-1", conversation_id: "conversation-1",
        message_id: "message-2", turn_id: "turn-2", status: "queued", events_cursor: 2 });
    }));
    const { result } = renderHook(() => ({
      chat: useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }),
      ui: useLocale(),
    }), { wrapper: LocaleTestProvider });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    // The next message must use the task language even after switching the UI.
    fireEvent.click(screen.getByRole("button", { name: "Switch to English" }));
    let submitted!: Promise<boolean>;
    act(() => {
      submitted = result.current.chat.actions.submit({ text: "继续制作广告", mentionedNodeIds: [], mentionedImageAssetIds: [] });
    });
    const pendingItems = result.current.chat.state.items;
    fireEvent.click(screen.getByRole("button", { name: "切换到中文" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch to English" }));
    expect(result.current.ui.locale).toBe("en-US");
    expect(result.current.chat.state.sending).toBe(true);
    expect(result.current.chat.state.items).toEqual(pendingItems);
    expect(result.current.chat.state.guidanceSession).toEqual(session);
    expect(api.submitAgentCanvasChatMessage).toHaveBeenCalledOnce();
    expect(api.submitAgentCanvasChatMessage).toHaveBeenCalledWith("workflow-1", expect.objectContaining({
      text: "继续制作广告", response_locale: "zh-CN",
    }), expect.any(String));
    await act(async () => { finish(); expect(await submitted).toBe(true); });
  });

  it("leaves output language to the backend while task settings are unavailable", async () => {
    api.agentCanvasCreativeSession.mockImplementation(() => new Promise(() => {}));
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    api.submitAgentCanvasChatMessage.mockResolvedValue({ workflow_id: "workflow-1", conversation_id: "conversation-1",
      message_id: "message-2", turn_id: "turn-2", status: "queued", events_cursor: 2 });
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }),
      { wrapper: LocaleTestProvider });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    fireEvent.click(screen.getByRole("button", { name: "Switch to English" }));
    await act(async () => { await result.current.actions.submit({ text: "继续", mentionedNodeIds: [], mentionedImageAssetIds: [] }); });
    expect(api.submitAgentCanvasChatMessage.mock.calls.at(-1)?.[1].response_locale).toBeUndefined();
  });

  it("does not request a brand question for an ordinary conversation on entry", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());

    const { result } = renderHook(
      ({ brandStage }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents: [],
        brandMode: true,
        brandStage,
      }),
      { initialProps: { brandStage: "brand-memory" as const } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });

    expect(api.brandNextQuestion).not.toHaveBeenCalled();
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.agentWaitingForModel).toBe(false);
  });

  it("requests a brand question after a completed guided production turn", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "message",
        message_kind: "conversation",
        message_id: "message-guided-1",
        conversation_id: "conversation-1",
        speaker: "adcraft_video_agent",
        text: "Let's start planning the product advertisement.",
        linked_node_ids: [],
        script_node_id: null,
        proposal_id: null,
        capability_id: null,
        metadata: { turn_id: "turn-guided-1", intent_mode: "guided_production" },
        sequence: 2,
        created_at: "2026-08-04T10:00:01Z",
      }],
    }));

    renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
      brandMode: true,
      brandStage: "brand-memory",
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
    });

    expect(api.brandNextQuestion).toHaveBeenCalledWith("workflow-1");
  });

  it.each(["missing_promoted_subject", "production_not_authorized", "future_gate_reason"])(
    "shows only the Agent question and blocks automatic production for gate %s",
    async (reason) => {
      const question = productionMessage(2, reason);
      api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ items: [question] }));
      const onActionReceipt = vi.fn();
      const { result } = renderHook(() => useAgentCanvasChat({
        workflow: workflow(), chatRevision: 0, chatEvents: [], brandMode: true,
        brandStage: "brand-memory", onActionReceipt,
      }));
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(result.current.state.items).toEqual([question]);
      expect(result.current.state.guidedInteraction).toBeNull();
      expect(result.current.state.agentWaitingForModel).toBe(false);
      await act(async () => { await result.current.actions.retryBrandNextQuestion(); });
      expect(api.brandNextQuestion).not.toHaveBeenCalled();
      expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
      expect(api.submitAgentCanvasGuidedInteraction).not.toHaveBeenCalled();
      expect(onActionReceipt).not.toHaveBeenCalled();
    },
  );

  it("waits for production readiness before requesting or retrying a Brand question", async () => {
    const clarification = {
      ...productionMessage(1),
      text: "Who is the target audience, and what is the advertising goal?",
      metadata: {
        turn_id: "production-turn-1",
        intent_mode: "guided_production",
        production_readiness: "not_ready",
      },
    };
    let timeline = emptyTimeline({ items: [clarification] });
    api.agentCanvasChatTimeline.mockImplementation(async () => timeline);
    api.brandNextQuestion.mockRejectedValue({
      status: 409,
      code: "brand_guided_production_required",
      message: "Brand Professional questions require a guided production request.",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [],
      brandMode: true, brandStage: "brand-memory",
    }));

    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    await act(async () => { await result.current.actions.retryBrandNextQuestion(true); });

    expect(api.brandNextQuestion).not.toHaveBeenCalled();
    expect(result.current.state.hasGuidedProductionIntent).toBe(false);
    expect(result.current.state.brandNextQuestionIssue).toBeNull();
    expect(result.current.state.items).toEqual([clarification]);
    expect(result.current.state.agentWaitingForModel).toBe(false);

    const admitted = productionMessage(2);
    timeline = emptyTimeline({ items: [clarification, {
      ...admitted,
      metadata: { ...admitted.metadata, production_readiness: "ready" },
    }] });
    api.brandNextQuestion.mockResolvedValue(null);
    await act(async () => { await result.current.actions.refresh(); });

    expect(result.current.state.hasGuidedProductionIntent).toBe(true);
    expect(api.brandNextQuestion).toHaveBeenCalledExactlyOnceWith("workflow-1");
    expect(result.current.state.brandNextQuestionIssue).toBeNull();
  });

  it("a newer gate overrides historic production intent and stale forms until the Agent admits the subject", async () => {
    const interaction = guidedBrandFormInteraction();
    let timeline = emptyTimeline({
      items: [productionMessage(1), productionMessage(2, "missing_promoted_subject")],
      guidanceSession: { ...guidedSession(), interaction, awaiting: null },
    });
    api.agentCanvasChatTimeline.mockImplementation(async () => timeline);
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [], brandMode: true, brandStage: "brand-memory",
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.guidedInteraction).toBeNull();
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
    const request = {
      submission_kind: "brand_form" as const, form_id: "form-memory",
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
      confirm: true as const,
      answers: [{ question_id: "product", selected_option_id: "custom", custom_text: "Skateboard" }],
    };
    await act(async () => { expect(await result.current.actions.submitGuidedInteraction(interaction, request)).toBe(false); });
    expect(api.submitAgentCanvasGuidedInteraction).not.toHaveBeenCalled();

    // A plain reply or a user-supplied metadata field does not lift the gate.
    timeline = { ...timeline, items: [
      ...timeline.items,
      { ...productionMessage(3), metadata: {} },
      { ...productionMessage(4), speaker: "user" },
    ] };
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.guidedInteraction).toBeNull();
    expect(api.brandNextQuestion).not.toHaveBeenCalled();

    // The same chat endpoint handles the user's clarification, without an
    // automatic "continue" message or a keyword classifier in the browser.
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1", conversation_id: "conversation-1", message_id: "user-subject",
      turn_id: "subject-turn", status: "queued", events_cursor: 5,
    });
    await act(async () => {
      expect(await result.current.actions.submit({ text: "做滑板广告", mentionedNodeIds: [], mentionedImageAssetIds: [] })).toBe(true);
    });
    expect(api.submitAgentCanvasChatMessage).toHaveBeenCalledOnce();
    expect(api.submitAgentCanvasChatMessage).toHaveBeenCalledWith("workflow-1", expect.objectContaining({ text: "做滑板广告" }), expect.any(String));

    timeline = { ...timeline, items: [...timeline.items, productionMessage(5)] };
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.guidedInteraction?.content).toMatchObject({
      content_kind: "brand_form", rows: [{ prefill_value: "Skateboard" }],
    });
    // The available authoritative form is reused without generating a second.
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
  });

  it("blocks generic journey advancement while a gate is present", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue({
      ...timelineWithGuidanceAdvance(), items: [productionMessage(1, "missing_promoted_subject")],
    });
    renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it("does not request a brand question after the journey reaches production", async () => {
    renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
      brandMode: true,
      brandStage: "production",
    }));

    await act(async () => Promise.resolve());

    expect(api.brandNextQuestion).not.toHaveBeenCalled();
  });

  it("does not auto-advance the generic journey while brand treatment awaits confirmation", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(timelineWithGuidanceAdvance());
    renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [],
      brandMode: true, brandStage: "treatment",
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it("waits for the Brand context before auto-advancing, then resumes after treatment lock", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(timelineWithGuidanceAdvance());
    const { rerender } = renderHook(
      ({ brandContextReady, brandStage }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents: [],
        brandMode: brandStage !== null,
        brandStage,
        brandContextReady,
      }),
      { initialProps: { brandContextReady: false, brandStage: null } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
    });
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();

    rerender({ brandContextReady: true, brandStage: "production" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(1);
  });

  it("refreshes silently when another continuation owns the workflow after treatment lock", async () => {
    const precondition = guidanceAdvancePrecondition();
    api.agentCanvasChatTimeline.mockImplementation(async () => timelineWithGuidanceAdvance());
    api.advanceAgentCanvasGuidance.mockRejectedValueOnce({
      status: 409,
      code: "active_continuation_conflict",
      message: "Another continuation already owns this workflow.",
    });
    const onWorkflowRefresh = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ brandStage, chatRevision }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents: [],
        brandMode: true,
        brandStage,
        onWorkflowRefresh,
      }),
      { initialProps: { brandStage: "treatment" as BrandStageV2, chatRevision: 0 } },
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
    const timelineReadsBeforeLock = api.agentCanvasChatTimeline.mock.calls.length;

    rerender({ brandStage: "production", chatRevision: 0 });
    await act(async () => { await Promise.resolve(); });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledExactlyOnceWith(
      "workflow-1",
      { precondition },
      expect.stringContaining(precondition.authority_digest),
    );
    expect(result.current.state.workflowRecovery).toBeNull();
    expect(result.current.state.notice).toBeNull();
    expect(result.current.state.agentWorking).toBe(false);
    expect(api.agentCanvasChatTimeline.mock.calls.length).toBeGreaterThan(timelineReadsBeforeLock);
    expect(onWorkflowRefresh).toHaveBeenCalledOnce();

    // A new timeline object with the same authority must not resubmit the stale command.
    rerender({ brandStage: "production", chatRevision: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(1);
    expect(result.current.state.workflowRecovery).toBeNull();
    expect(result.current.state.notice).toBeNull();
  });

  it.each([
    "让解说员一本正经地为鸡腿颁奖，最后才揭示奖杯也是鸡腿。",
    "再给我几个更荒诞的方案",
  ])("submits Treatment custom input through the advertised interaction: %s", async (text) => {
    const original = guidedBrandConceptInteraction();
    const interaction = {
      ...original,
      content: { ...original.content, capability_id: "brand_treatment" },
    };
    const session = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockResolvedValue(session);
    api.submitAgentCanvasGuidedInteraction.mockResolvedValueOnce({ replayed: false });
    const onBrandDecisionsRefresh = vi.fn().mockResolvedValue("treatment");
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [],
      brandMode: true, brandStage: "treatment", onBrandDecisionsRefresh,
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const request = buildConceptChoiceSubmitRequest({
      interaction, selectedOptionId: null, customText: text, proposalReferences: null,
    })!;
    let accepted = false;
    await act(async () => {
      accepted = await result.current.actions.submitGuidedInteraction(interaction, request);
    });
    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledExactlyOnceWith(
      "workflow-1", interaction.interaction_id,
      expect.objectContaining({
        action: "custom", custom_text: text, option_id: null,
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
      }),
      expect.any(String),
    );
    expect(accepted).toBe(true);
    expect(result.current.state.guidedInteractionIssue).toBeNull();
    expect(onBrandDecisionsRefresh).toHaveBeenCalled();
    expect(api.brandNextQuestion).toHaveBeenCalled();
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it.each(["option-1", "option-new"])("unlocks a republished Treatment card and submits %s with its new revision", async (optionId) => {
    const original = guidedBrandConceptInteraction();
    const interaction = {
      ...original,
      content: { ...original.content, capability_id: "brand_treatment" },
    };
    let session = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockImplementation(async () => session);
    api.submitAgentCanvasGuidedInteraction.mockResolvedValue({ replayed: false });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [], brandMode: true, brandStage: "treatment",
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const custom = buildConceptChoiceSubmitRequest({
      interaction, selectedOptionId: null, customText: "再给我几个方案", proposalReferences: null,
    })!;
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, custom);
    });
    // An old open snapshot is not evidence that the accepted submission finished.
    expect(result.current.state.actingInteractionId).toBe(interaction.interaction_id);
    const expanded = {
      ...interaction,
      revision: interaction.revision + 1,
      content: {
        ...interaction.content,
        options: [...interaction.content.options, {
          ...interaction.content.options[0], option_id: "option-new", title: "Another direction",
        }],
      },
    };
    session = { ...session, interaction: { ...expanded, status: "submitted" } };
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.actingInteractionId).toBe(interaction.interaction_id);
    session = { ...session, interaction: expanded };
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.guidanceSession?.interaction?.revision).toBe(expanded.revision);
    expect(result.current.state.actingInteractionId).toBeNull();
    expect(result.current.state.brandCardLocked).toBe(false);
    const choice = buildConceptChoiceSubmitRequest({
      interaction: expanded, selectedOptionId: optionId, customText: "", proposalReferences: null,
    })!;
    await act(async () => {
      expect(await result.current.actions.submitGuidedInteraction(expanded, choice)).toBe(true);
    });
    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledTimes(2);
    expect(api.submitAgentCanvasGuidedInteraction.mock.calls[1][2]).toMatchObject({
      action: "select", option_id: optionId, expected_interaction_revision: expanded.revision,
    });
    expect(api.submitAgentCanvasGuidedInteraction.mock.calls[1][3])
      .not.toBe(api.submitAgentCanvasGuidedInteraction.mock.calls[0][3]);
  });

  it("recovers a context-stale Brand card only on explicit refresh, then submits the new authority", async () => {
    const old = guidedBrandConceptInteraction();
    let session = { ...guidedSession(), interaction: old };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockImplementation(async () => session);
    api.submitAgentCanvasGuidedInteraction.mockRejectedValueOnce({ status: 409, code: "brand_context_stale", message: "Brief changed" });
    api.brandDecisions.mockResolvedValue({ workflow_id: "workflow-1", journey: { stage: "campaign" }, open_card: { card_id: "new-card" } });
    const onBrandDecisionsUpdated = vi.fn();
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [], brandMode: true, brandStage: "campaign", onBrandDecisionsUpdated,
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const request = buildConceptChoiceSubmitRequest({ interaction: old, selectedOptionId: "option-1", customText: "", proposalReferences: null })!;
    await act(async () => { await result.current.actions.submitGuidedInteraction(old, request); });
    expect(result.current.state.brandCardRecovery).toMatchObject({ phase: "stale", needsQuestion: true });
    expect(result.current.state.guidedAnswerBubbles).toHaveLength(0);
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
    await act(async () => { await result.current.actions.submitGuidedInteraction(old, request); });
    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledOnce();
    const replacement = { ...old, interaction_id: "brand-new", revision: 5, expected_session_revision: 11 };
    api.brandNextQuestion.mockImplementationOnce(async () => {
      session = { ...session, revision: 11, interaction: replacement };
      return { card_id: "new-card" };
    });
    await act(async () => { await result.current.actions.refreshBrandCard(); });
    expect(api.brandNextQuestion).toHaveBeenCalledOnce();
    expect(onBrandDecisionsUpdated).toHaveBeenCalledOnce();
    expect(result.current.state.brandCardRecovery).toBeNull();
    expect(result.current.state.guidanceSession?.interaction?.interaction_id).toBe("brand-new");
    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledOnce();
    const current = result.current.state.guidanceSession!.interaction!;
    const currentRequest = buildConceptChoiceSubmitRequest({ interaction: current, selectedOptionId: "option-2", customText: "", proposalReferences: null })!;
    api.submitAgentCanvasGuidedInteraction.mockResolvedValueOnce({ replayed: false });
    await act(async () => { await result.current.actions.submitGuidedInteraction(current, currentRequest); });
    expect(api.submitAgentCanvasGuidedInteraction.mock.calls[1]).toEqual([
      "workflow-1", "brand-new", expect.objectContaining({ expected_interaction_revision: 5, expected_session_revision: 11, option_id: "option-2" }), expect.any(String),
    ]);
    expect(api.submitAgentCanvasGuidedInteraction.mock.calls[0][3]).not.toBe(api.submitAgentCanvasGuidedInteraction.mock.calls[1][3]);
  });

  it("ignores the old Skill card after the Brand journey has advanced without showing a stale notice", async () => {
    const original = guidedBrandConceptInteraction();
    const interaction = {
      ...original,
      content: { ...original.content, capability_id: "brand_skill-stack" },
    } as GuidedInteractionV1;
    const session = { ...guidedSession(), interaction };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockResolvedValue(session);
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 409, code: "guided_interaction_stale", message: "The Skill selection was already confirmed",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [], brandMode: true, brandStage: "treatment",
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const request = buildConceptChoiceSubmitRequest({
      interaction, selectedOptionId: "option-1", customText: "", proposalReferences: null,
    })!;
    await act(async () => { await result.current.actions.submitGuidedInteraction(interaction, request); });

    expect(api.submitAgentCanvasGuidedInteraction).not.toHaveBeenCalled();
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
    expect(result.current.state.guidedAnswerBubbles).toHaveLength(0);
    expect(result.current.state.guidedInteractionIssue).toBeNull();
    expect(result.current.state.brandCardRecovery).toBeNull();
  });

  it.each(["guided_interaction_stale", "brand_context_stale"])(
    "clears an obsolete Brand warning when the next question arrives after %s",
    async (code) => {
      const old = guidedBrandConceptInteraction();
      let session = { ...guidedSession(), interaction: old };
      api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
      api.agentCanvasCreativeSession.mockImplementation(async () => session);
      api.submitAgentCanvasGuidedInteraction.mockRejectedValueOnce({ status: 409, code, message: "Stale card" });
      const { result } = renderHook(() => useAgentCanvasChat({
        workflow: workflow(), chatRevision: 0, chatEvents: [], brandMode: true, brandStage: "campaign",
      }));
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      const request = buildConceptChoiceSubmitRequest({
        interaction: old, selectedOptionId: "option-1", customText: "", proposalReferences: null,
      })!;
      await act(async () => { await result.current.actions.submitGuidedInteraction(old, request); });
      expect(result.current.state.brandCardRecovery?.phase).toBe("stale");

      session = { ...session, interaction: { ...old, interaction_id: "brand-current-question" } };
      await act(async () => { await result.current.actions.refresh(); });

      expect(result.current.state.guidanceSession?.interaction?.interaction_id).toBe("brand-current-question");
      expect(result.current.state.brandCardRecovery).toBeNull();
      expect(result.current.state.brandCardLocked).toBe(false);
      expect(result.current.state.guidedInteractionIssue).toBeNull();
      expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledOnce();
      expect(api.brandNextQuestion).not.toHaveBeenCalled();
    },
  );

  it("refreshes brand decisions before and after the next question so Skill selection has a current card", async () => {
    const interaction = guidedBrandConceptInteraction();
    let session = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({
      guidanceSession: session,
    }));
    api.agentCanvasCreativeSession.mockImplementation(async () => session);
    api.submitAgentCanvasGuidedInteraction.mockResolvedValue({
      workflow_id: "workflow-1",
      interaction_id: interaction.interaction_id,
      submission_id: "submission-brand-1",
      receipt_id: "receipt-brand-1",
      created_node_ids: [],
      created_binding_ids: [],
      document_revisions: {},
      continuation_id: null,
      automatic_run_command_ids: [],
      resulting_session_revision: 9,
      events_cursor: 21,
      replayed: false,
    });
    const onBrandDecisionsRefresh = vi.fn().mockResolvedValue("campaign");

    const { result, rerender } = renderHook(
      ({ brandMode }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents: [],
        brandMode,
        brandStage: "brand-memory",
        onBrandDecisionsRefresh,
      }),
      { initialProps: { brandMode: false } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    api.agentCanvasChatTimeline.mockClear();
    api.brandNextQuestion.mockClear();
    rerender({ brandMode: true });
    await act(async () => Promise.resolve());
    expect(api.brandNextQuestion).not.toHaveBeenCalled();

    session = {
      ...session,
      revision: 9,
      interaction: { ...interaction, status: "closed" },
    };
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "concept_choice",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        action: "select",
        option_id: "option-1",
        custom_text: null,
      });
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTimeline).toHaveBeenCalled();
    expect(onBrandDecisionsRefresh).toHaveBeenCalledTimes(2);
    expect(api.brandNextQuestion).toHaveBeenCalledTimes(1);
    expect(api.agentCanvasChatTimeline.mock.invocationCallOrder[0]).toBeLessThan(
      onBrandDecisionsRefresh.mock.invocationCallOrder[0],
    );
    expect(onBrandDecisionsRefresh.mock.invocationCallOrder[0]).toBeLessThan(
      api.brandNextQuestion.mock.invocationCallOrder[0],
    );
    expect(onBrandDecisionsRefresh.mock.invocationCallOrder[1]).toBeGreaterThan(
      api.brandNextQuestion.mock.invocationCallOrder[0],
    );
  });

  it.each(["closed", "absent"] as const)("keeps the accepted brand form visible when refresh reports it %s, until the next interaction arrives", async (state) => {
    const interaction = guidedBrandFormInteraction();
    let session: GuidedSessionStateV2 = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockImplementation(async () => session);
    api.submitAgentCanvasGuidedInteraction.mockImplementation(async () => {
      session = { ...session, revision: session.revision + 1,
        interaction: state === "closed" ? { ...interaction, status: "closed" } : null };
      return { replayed: false };
    });
    let publish!: () => void;
    api.brandNextQuestion.mockImplementation(() => new Promise(resolve => {
      publish = () => {
        session = { ...session, revision: session.revision + 1,
          interaction: { ...interaction, interaction_id: "campaign-form", revision: 2 } };
        resolve(null);
      };
    }));
    const { result, rerender } = renderHook(({ activeWorkflow }) => useAgentCanvasChat({
      workflow: activeWorkflow, chatRevision: 0, chatEvents: [], brandMode: true,
      brandStage: "brand-memory", onBrandDecisionsRefresh: async () => "campaign",
    }), { initialProps: { activeWorkflow: workflow() } });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    await act(async () => {
      expect(await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "brand_form", form_id: "form-memory",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        confirm: true, answers: [{ question_id: "product", selected_option_id: "custom", custom_text: "Skateboard" }],
      })).toBe(true);
    });
    expect(result.current.state.guidedInteraction).toMatchObject({ interaction_id: interaction.interaction_id, status: "submitted" });
    expect(result.current.state.agentWaitingForModel).toBe(true);
    await act(async () => { publish(); await Promise.resolve(); });
    expect(result.current.state.guidedInteraction).toMatchObject({ interaction_id: "campaign-form", status: "open" });
    expect(result.current.state.agentWaitingForModel).toBe(false);
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline());
    api.agentCanvasCreativeSession.mockResolvedValue(null);
    rerender({ activeWorkflow: workflow("workflow-new") });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.guidedInteraction).toBeNull();
    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledOnce();
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
  });

  it("ignores a previous project's timeline response after the workflow changes", async () => {
    let finishOldRequest!: (value: AgentCanvasChatViewTimelineV2) => void;
    api.agentCanvasChatTimeline.mockImplementation((workflowId: string) => {
      if (workflowId === "workflow-old") {
        return new Promise((resolve) => {
          finishOldRequest = resolve;
        });
      }
      return new Promise(() => {});
    });
    const { result, rerender } = renderHook(
      ({ activeWorkflow }) => useAgentCanvasChat({
        workflow: activeWorkflow,
        chatRevision: 0,
        chatEvents: [],
      }),
      { initialProps: { activeWorkflow: workflow("workflow-old") } },
    );

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });
    rerender({ activeWorkflow: workflow("workflow-new") });
    await act(async () => {
      finishOldRequest(emptyTimeline({
        workflow_id: "workflow-old",
        items: [{
          item_type: "message",
          message_id: "message-old",
          conversation_id: "conversation-old",
          speaker: "adcraft_video_agent",
          text: "Old project response",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          sequence: 1,
          created_at: "2026-08-04T10:00:00Z",
        }],
      }));
      await Promise.resolve();
    });

    expect(result.current.state.items).toEqual([]);
    expect(result.current.state.guidanceSession).toBeNull();
  });

  it("routes timeline refresh failures to the Timeline recovery owner", async () => {
    api.agentCanvasChatTimeline.mockRejectedValue(new Error(
      "Invalid chatTimeline.presentation_items[0]",
    ));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(result.current.state.timelineRecovery).toMatchObject({
      scope: "timeline",
      title: "Conversation could not be refreshed",
      technicalDetail: "Invalid chatTimeline.presentation_items[0]",
      action: "refresh",
    });
    expect(result.current.state.composerRecovery).toBeNull();
    expect(result.current.state.workflowRecovery).toBeNull();
  });

  it("does not report post-Timeline projection failures as Timeline refresh failures", async () => {
    const receiptTimeline = emptyTimeline({
      items: [{
        item_type: "action_receipt",
        action_receipt: {
          receipt_id: "receipt-1",
          workflow_id: "workflow-1",
          plan_id: null,
          action_id: "turn-1",
          proposal_id: null,
          proposal_option_id: null,
          proposal_action: null,
          actor_kind: "agent",
          occurrence_id: null,
          character_phase: null,
          idempotency_key: "receipt-key-1",
          status: "applied",
          summary: "Canvas updated.",
          created_node_ids: [],
          updated_node_ids: [],
          deleted_node_ids: [],
          created_binding_ids: [],
          deleted_binding_ids: [],
          queued_execution_ids: [],
          run_queue_errors: [],
          operation_results: [],
          workflow_revision: 2,
          before_workflow_revision: 1,
          placement_hints: [],
          continuation_turn_id: null,
          superseded_by: null,
          error_code: null,
          error_message: null,
          created_at: "2026-09-03T10:00:00Z",
        },
        sequence: 1,
        created_at: "2026-09-03T10:00:00Z",
      }],
    });
    api.agentCanvasChatTimeline
      .mockRejectedValueOnce(new Error("Timeline unavailable"))
      .mockResolvedValue(receiptTimeline);
    const event: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_completed"),
      event_type: "action_receipt_created",
      payload: { receipt_id: "receipt-1" },
    };
    const onActionReceipt = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("Canvas projection failed");
      });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [event],
      onActionReceipt,
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });
    expect(result.current.state.timelineRecovery).not.toBeNull();

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
    });
    expect(result.current.state.timelineRecovery).toBeNull();
    expect(onActionReceipt).toHaveBeenCalledOnce();

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
    });
    expect(onActionReceipt).toHaveBeenCalledTimes(2);
  });

  it("keeps the newer persisted journey when the timeline response is stale", async () => {
    const direct = guidedSession(6, 12);
    const staleTimelineSession = guidedSession(5, 11);
    api.agentCanvasCreativeSession.mockResolvedValue(direct);
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: staleTimelineSession,
    }));

    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.guidanceSession).toBe(direct);
  });

  it("advances only with the complete authority snapshot supplied by Timeline", async () => {
    const precondition = guidanceAdvancePrecondition();
    api.agentCanvasChatTimeline.mockResolvedValue(timelineWithGuidanceAdvance());

    renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledWith(
      "workflow-1",
      { precondition },
      expect.stringContaining(precondition.authority_digest),
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    expect(api.retryAgentCanvasChatTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for explicit advance after deferral (older manual wait: %s)", async (olderWait) => {
    const precondition = { ...guidanceAdvancePrecondition(), journey_stage_status: "waiting_user" };
    const session: GuidedSessionStateV2 = {
      ...guidedSession(), interaction: null, current_topic_id: "scene-1",
      awaiting: olderWait ? {
        awaiting_id: "wait", workflow_id: "workflow-1", session_id: "guidance-1", checkpoint_id: "checkpoint",
        kind: "manual_node_run", resume_policy: "node_terminal", requires_user_action: true,
        interaction_id: null, node_ids: ["node-1"], stage: "product", stage_revision: 2,
        created_at: "2026-08-10T00:00:00Z",
      } : null,
      topics: [{
        topic_id: "scene-1", topic_kind: "scene", title: "Scene", status: "deferred",
        capability_id: "scene_design", capability_display_name: "Scene Designer",
        related_node_ids: [], source_proposal_id: "old-proposal", revision: 2,
      }],
    };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: session, guidanceAdvancePrecondition: precondition,
    }));
    const props = { workflow: workflow(), chatEvents: [], onFocusNode: vi.fn() };
    const { rerender } = render(<AgentCanvasChatPanel {...props} chatRevision={0} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    rerender(<AgentCanvasChatPanel {...props} chatRevision={1} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();

    const button = screen.getByRole("button", { name: "Continue production" });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledExactlyOnceWith(
      "workflow-1", { precondition }, expect.stringContaining(precondition.authority_digest),
    );
    expect(screen.queryByRole("button", { name: "Continue production" })).toBeNull();
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
  });

  it("does not synthesize a Guidance Advance when Timeline reports no authority snapshot", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: guidedSession(),
      guidanceAdvancePrecondition: null,
    }));

    renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    expect(api.retryAgentCanvasChatTurn).not.toHaveBeenCalled();
  });

  it.each(["media_review", "manual_node_run"] as const)(
    "does not Advance while typed awaiting is %s",
    async (kind) => {
      api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
        guidanceSession: {
          ...guidedSession(),
          interaction: null,
          awaiting: {
            awaiting_id: `awaiting-${kind}`,
            workflow_id: "workflow-1",
            session_id: "guidance-1",
            checkpoint_id: "checkpoint-1",
            kind,
            requires_user_action: kind === "media_review",
            resume_policy: kind === "media_review" ? "submit_interaction" : "node_terminal",
            interaction_id: kind === "media_review" ? "interaction-1" : null,
            node_ids: ["node-1"],
            stage: "videos",
            stage_revision: 6,
            created_at: "2026-08-20T00:00:00Z",
          },
        },
        guidanceAdvancePrecondition: guidanceAdvancePrecondition(),
      }));

      renderHook(() => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents: [],
      }));

      await act(async () => {
        vi.advanceTimersByTime(80);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
    },
  );

  it("does not Advance while a Product source interaction is awaiting submission", async () => {
    const interaction = guidedProductInteraction();
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: {
        ...guidedSession(),
        interaction,
        awaiting: {
          awaiting_id: "awaiting-product-source-1",
          workflow_id: "workflow-1",
          session_id: "guidance-1",
          checkpoint_id: interaction.checkpoint_id,
          kind: "product_source",
          requires_user_action: true,
          resume_policy: "submit_interaction",
          interaction_id: interaction.interaction_id,
          node_ids: [],
          stage: "product",
          stage_revision: 8,
          created_at: "2026-08-27T10:00:00Z",
        },
      },
      guidanceAdvancePrecondition: guidanceAdvancePrecondition(),
    }));

    renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it("waits for post-ready completion then retries the exact same guidance command once", async () => {
    const precondition = guidanceAdvancePrecondition();
    api.agentCanvasChatTimeline.mockResolvedValue(timelineWithGuidanceAdvance());
    api.advanceAgentCanvasGuidance
      .mockRejectedValueOnce({
        code: "guidance_post_ready_pending",
        message: "Document persistence is still running.",
        status: 409,
        details: {
          checkpoint_id: "checkpoint-1",
          execution_id: "execution-1",
          retry_after_seconds: 1,
        },
      })
      .mockResolvedValueOnce({
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        message_id: null,
        turn_id: "turn-guidance-accepted",
        status: "queued",
        events_cursor: 3,
        retry_of_turn_id: null,
        retry_attempt_no: 1,
        replayed: false,
      });
    api.agentCanvasPostReadyCheckpoint
      .mockResolvedValueOnce(postReadyCheckpoint("pending"))
      .mockResolvedValueOnce(postReadyCheckpoint("completed"));

    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(1);
    expect(api.agentCanvasPostReadyCheckpoint).toHaveBeenCalledWith("workflow-1", "execution-1");
    expect(result.current.state.agentWorking).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.agentCanvasPostReadyCheckpoint).toHaveBeenCalledTimes(2);
    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(2);
    expect(api.advanceAgentCanvasGuidance).toHaveBeenNthCalledWith(
      1,
      "workflow-1",
      { precondition },
      expect.any(String),
    );
    expect(api.advanceAgentCanvasGuidance).toHaveBeenNthCalledWith(
      2,
      "workflow-1",
      { precondition },
      api.advanceAgentCanvasGuidance.mock.calls[0]?.[2],
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
  });

  it("does not replay a completed post-ready Advance after typed media review becomes authoritative", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(timelineWithGuidanceAdvance());
    api.advanceAgentCanvasGuidance.mockRejectedValueOnce({
      code: "guidance_post_ready_pending",
      message: "Document persistence is still running.",
      status: 409,
      details: {
        checkpoint_id: "checkpoint-1",
        execution_id: "execution-1",
        retry_after_seconds: 1,
      },
    });
    api.agentCanvasPostReadyCheckpoint
      .mockResolvedValueOnce(postReadyCheckpoint("pending"))
      .mockResolvedValueOnce(postReadyCheckpoint("completed"));

    const { rerender } = renderHook(
      ({ chatRevision }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents: [],
      }),
      { initialProps: { chatRevision: 0 } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(1);

    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: {
        ...guidedSession(),
        awaiting: {
          awaiting_id: "awaiting-media-review",
          workflow_id: "workflow-1",
          session_id: "guidance-1",
          checkpoint_id: "checkpoint-media-review",
          kind: "media_review",
          requires_user_action: true,
          resume_policy: "submit_interaction",
          interaction_id: "interaction-media-review",
          node_ids: ["node-video-1"],
          stage: "videos",
          stage_revision: 6,
          created_at: "2026-08-20T00:00:00Z",
        },
      },
      guidanceAdvancePrecondition: null,
    }));
    rerender({ chatRevision: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.agentCanvasPostReadyCheckpoint).toHaveBeenCalledTimes(2);
    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(1);
  });

  it("keeps the guidance checkpoint visible and does not retry when post-ready work fails", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(timelineWithGuidanceAdvance());
    api.advanceAgentCanvasGuidance.mockRejectedValueOnce({
      code: "guidance_post_ready_pending",
      message: "Document persistence is still running.",
      status: 409,
      details: { checkpoint_id: "checkpoint-1", execution_id: "execution-1", retry_after_seconds: 1 },
    });
    api.agentCanvasPostReadyCheckpoint.mockResolvedValueOnce(postReadyCheckpoint("failed"));

    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(1);
    expect(result.current.state.workflowRecovery).toMatchObject({
      scope: "workflow",
      technicalDetail: "post_ready_progression_failed: Script persistence failed.",
      action: "refresh",
    });
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("refreshes one stale snapshot and submits only one changed replacement", async () => {
    const first = guidanceAdvancePrecondition(
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    const replacement = guidanceAdvancePrecondition(
      "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    );
    api.agentCanvasChatTimeline
      .mockResolvedValueOnce(timelineWithGuidanceAdvance(first.authority_digest))
      .mockResolvedValue(timelineWithGuidanceAdvance(replacement.authority_digest));
    api.advanceAgentCanvasGuidance
      .mockRejectedValueOnce({
        code: "guidance_advance_stale",
        message: "The authoritative guidance state changed.",
        status: 409,
        details: { refresh_required: true, stale_components: ["workflow"] },
      })
      .mockResolvedValueOnce({
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        message_id: null,
        turn_id: "turn-guidance-rebased",
        status: "queued",
        events_cursor: 3,
        retry_of_turn_id: null,
        retry_attempt_no: 1,
        replayed: false,
      });

    renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(2);
    expect(api.advanceAgentCanvasGuidance).toHaveBeenNthCalledWith(
      1,
      "workflow-1",
      { precondition: first },
      expect.stringContaining(first.authority_digest),
    );
    expect(api.advanceAgentCanvasGuidance).toHaveBeenNthCalledWith(
      2,
      "workflow-1",
      { precondition: replacement },
      expect.stringContaining(replacement.authority_digest),
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    expect(api.retryAgentCanvasChatTurn).not.toHaveBeenCalled();
  });

  it("stops after a second stale snapshot without a third advance request", async () => {
    const first = guidanceAdvancePrecondition(
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    const replacement = guidanceAdvancePrecondition(
      "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    );
    api.agentCanvasChatTimeline
      .mockResolvedValueOnce(timelineWithGuidanceAdvance(first.authority_digest))
      .mockResolvedValue(timelineWithGuidanceAdvance(replacement.authority_digest));
    api.advanceAgentCanvasGuidance
      .mockRejectedValueOnce({ code: "guidance_advance_stale", message: "stale", status: 409, details: {} })
      .mockRejectedValueOnce({ code: "guidance_advance_stale", message: "still stale", status: 409, details: {} });

    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.advanceAgentCanvasGuidance).toHaveBeenCalledTimes(2);
    expect(result.current.state.workflowRecovery).toMatchObject({
      title: "Conversation state changed",
      action: "review",
    });
    expect(result.current.state.workflowRecovery?.technicalDetail).toContain("guidance_advance_stale");
    expect(result.current.state.workflowRecovery?.technicalDetail).toContain("still stale");
  });

  it("refreshes media availability without a new message sequence or presentation revision", async () => {
    const references = [
      { node_id: "photo", asset_id: "a", version_id: "v1", media_type: "image", label: "Photo" },
      { node_id: "music", asset_id: "b", version_id: "v2", media_type: "audio", label: "Music" },
    ] as const;
    function history(unavailable?: string[], revision = 2) {
      const item: ChatMessageV2 = {
        item_type: "message", message_kind: "conversation", message_id: "m", conversation_id: "conversation-1",
        speaker: "user", text: "Use these", linked_node_ids: ["photo", "music"], script_node_id: null,
        proposal_id: null, capability_id: null, sequence: 1, created_at: "2026-08-13T10:10:00Z",
        metadata: {
          media_references: [...references],
          ...(unavailable ? { unavailable_media_version_ids: unavailable } : {}),
        },
      };
      return emptyTimeline({ items: [item], presentationItems: [{
        presentation_key: "entry:m", presentation_revision: revision, source_entry_ids: ["m"],
        message_key: null, message_args: {}, response_locale: "und", item,
      }] });
    }
    api.agentCanvasChatTimeline.mockResolvedValue(history());
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const metadata = () => (result.current.state.items[0] as ChatMessageV2).metadata;
    expect(metadata()?.media_references).toEqual(references);
    expect(metadata()?.unavailable_media_version_ids).toBeUndefined();

    api.agentCanvasChatTimeline.mockResolvedValue(history(["v2"]));
    await act(async () => { await result.current.actions.refresh(); });
    expect(metadata()?.unavailable_media_version_ids).toEqual(["v2"]);
    api.agentCanvasChatTimeline.mockResolvedValue(history(["v1"], 1));
    await act(async () => { await result.current.actions.refresh(); });
    expect(metadata()?.unavailable_media_version_ids).toEqual(["v2"]);
    api.agentCanvasChatTimeline.mockResolvedValue(history());
    await act(async () => { await result.current.actions.refresh(); });
    expect(metadata()?.unavailable_media_version_ids).toBeUndefined();
    expect(metadata()?.media_references).toEqual(references);
    expect(result.current.state.items).toHaveLength(1);
  });

  it("uses the latest localized presentation item instead of raw or stale timeline rows", async () => {
    api.agentCanvasChatTimeline
      .mockResolvedValueOnce(emptyTimeline({
        items: [{
          item_type: "message",
          message_id: "entry-1",
          conversation_id: "conversation-1",
          speaker: "adcraft_video_agent",
          text: "Raw fallback content",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          sequence: 7,
          created_at: "2026-08-13T10:10:00Z",
        }],
        presentationItems: [{
          presentation_key: "planning:next-action-1",
          presentation_revision: 2,
          source_entry_ids: ["entry-1"],
          message_key: "planning_progress.next_action",
          message_args: {},
          response_locale: "zh-CN",
          item: {
            item_type: "message",
            message_id: "entry-1",
            conversation_id: "conversation-1",
            speaker: "adcraft_video_agent",
            text: "Planning the next creative action.",
            linked_node_ids: [],
            script_node_id: null,
            proposal_id: null,
            sequence: 7,
            created_at: "2026-08-13T10:10:00Z",
          },
        }],
      }))
      .mockResolvedValueOnce(emptyTimeline({
        items: [{
          item_type: "message",
          message_id: "entry-1",
          conversation_id: "conversation-1",
          speaker: "adcraft_video_agent",
          text: "Stale raw content",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          sequence: 7,
          created_at: "2026-08-13T10:10:00Z",
        }],
        presentationItems: [{
          presentation_key: "planning:next-action-1",
          presentation_revision: 1,
          source_entry_ids: ["entry-1"],
          message_key: "planning_progress.next_action",
          message_args: {},
          response_locale: "zh-CN",
          item: {
            item_type: "message",
            message_id: "entry-1",
            conversation_id: "conversation-1",
            speaker: "adcraft_video_agent",
            text: "Stale presentation content",
            linked_node_ids: [],
            script_node_id: null,
            proposal_id: null,
            sequence: 7,
            created_at: "2026-08-13T10:10:00Z",
          },
        }],
      }));

    const { result, rerender } = renderHook(
      ({ chatRevision }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents: [],
      }),
      { initialProps: { chatRevision: 0 } },
    );

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.state.items).toMatchObject([{
      item_type: "message",
      text: "正在规划下一项创作操作。",
    }]);

    rerender({ chatRevision: 1 });
    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.state.items).toMatchObject([{
      item_type: "message",
      text: "正在规划下一项创作操作。",
    }]);
  });

  it("renders one acknowledgement when raw receipt and Agent message share a key across cursor pages", async () => {
    const fillerItems = Array.from({ length: 199 }, (_, index) => ({
      item_type: "message" as const,
      message_kind: "conversation" as const,
      message_id: `raw-filler-${index}`,
      conversation_id: "conversation-1",
      speaker: "adcraft_video_agent" as const,
      text: `Raw audit ${index}`,
      linked_node_ids: [],
      script_node_id: null,
      proposal_id: null,
      capability_id: null,
      sequence: index + 1,
      created_at: "2026-09-03T10:00:00Z",
    }));
    const rawReceipt = {
      item_type: "action_receipt" as const,
      action_receipt: {
        receipt_id: "receipt-guided-1",
        workflow_id: "workflow-1",
        plan_id: null,
        action_id: "turn-guided-1",
        proposal_id: null,
        proposal_option_id: null,
        proposal_action: null,
        actor_kind: "user" as const,
        occurrence_id: null,
        character_phase: null,
        idempotency_key: "guided-action-1",
        status: "applied" as const,
        summary: "Canvas updated.",
        created_node_ids: [],
        updated_node_ids: [],
        deleted_node_ids: [],
        created_binding_ids: [],
        deleted_binding_ids: [],
        queued_execution_ids: [],
        run_queue_errors: [],
        operation_results: [],
        workflow_revision: 2,
        before_workflow_revision: 1,
        placement_hints: [],
        continuation_turn_id: null,
        superseded_by: null,
        error_code: null,
        error_message: null,
        created_at: "2026-09-03T10:00:01Z",
      },
      sequence: 200,
      created_at: "2026-09-03T10:00:01Z",
    };
    const agentAcknowledgement = {
      item_type: "message" as const,
      message_kind: "conversation" as const,
      message_id: "agent-acknowledgement-1",
      conversation_id: "conversation-1",
      speaker: "adcraft_video_agent" as const,
      text: "I applied your selection.",
      linked_node_ids: [],
      script_node_id: null,
      proposal_id: null,
      capability_id: null,
      metadata: { turn_id: "turn-guided-1" },
      sequence: 201,
      created_at: "2026-09-03T10:00:02Z",
    };
    api.agentCanvasChatTimeline.mockImplementation((_workflowId: string, cursor: number) => (
      cursor === 0
        ? Promise.resolve(emptyTimeline({
            items: [...fillerItems, rawReceipt],
            presentationItems: [{
              presentation_key: "acknowledgement:turn-guided-1",
              presentation_revision: 1,
              source_entry_ids: ["receipt-entry-1"],
              message_key: null,
              message_args: {},
              response_locale: "en-US",
              item: rawReceipt,
            }],
            next_cursor: 200,
          }))
        : Promise.resolve(emptyTimeline({
            items: [agentAcknowledgement],
            presentationItems: [{
              presentation_key: "acknowledgement:turn-guided-1",
              presentation_revision: 1,
              source_entry_ids: ["agent-message-entry-1"],
              message_key: null,
              message_args: {},
              response_locale: "en-US",
              item: agentAcknowledgement,
            }],
            next_cursor: 201,
          }))
    ));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(api.agentCanvasChatTimeline).toHaveBeenNthCalledWith(
      2,
      "workflow-1",
      200,
      200,
      expect.any(Object),
    );
    expect(result.current.state.items).toEqual([agentAcknowledgement]);
  });

  it("shows Timeline before proposal hydration and loads Creative Session in parallel", async () => {
    let resolveProposal!: (value: ConceptProposalV2) => void;
    let resolveSession!: (value: GuidedSessionStateV2) => void;
    api.agentCanvasProposal.mockImplementation(() => new Promise((resolve) => {
      resolveProposal = resolve;
    }));
    api.agentCanvasCreativeSession.mockImplementation(() => new Promise((resolve) => {
      resolveSession = resolve;
    }));
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [
        {
          item_type: "message",
          message_id: "message-first-paint",
          conversation_id: "conversation-1",
          speaker: "adcraft_video_agent",
          text: "The creative plan is being prepared.",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          sequence: 1,
          created_at: "2026-08-27T10:00:00Z",
        },
        {
          item_type: "proposal_pointer",
          proposal_id: "proposal-late-hydration",
          sequence: 2,
          created_at: "2026-08-27T10:00:01Z",
        },
      ],
      next_cursor: 2,
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(api.agentCanvasCreativeSession).toHaveBeenCalledOnce();
    expect(result.current.state.loading).toBe(false);
    expect(result.current.state.items).toMatchObject([
      { item_type: "message", message_id: "message-first-paint" },
      { item_type: "proposal_pointer", proposal_id: "proposal-late-hydration" },
    ]);

    resolveProposal({ proposal_id: "proposal-late-hydration" } as ConceptProposalV2);
    resolveSession(guidedSession(5, 9));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.items).toMatchObject([
      { item_type: "message", message_id: "message-first-paint" },
      { item_type: "proposal", proposal: { proposal_id: "proposal-late-hydration" } },
    ]);
    expect(result.current.state.guidanceSession).toMatchObject({ revision: 9 });
  });

  it("does not classify proposal detail hydration failure as a Timeline refresh failure", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "proposal_pointer",
        proposal_id: "proposal-unavailable",
        sequence: 1,
        created_at: "2026-09-03T10:00:00Z",
      }],
      next_cursor: 1,
    }));
    api.agentCanvasProposal.mockRejectedValue(new Error("proposal detail unavailable"));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.items).toMatchObject([{
      item_type: "proposal_pointer",
      proposal_id: "proposal-unavailable",
    }]);
    expect(result.current.state.timelineRecovery).toBeNull();
  });

  it("coalesces chat revision bursts into one trailing refresh", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    const { rerender } = renderHook(
      ({ chatRevision }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents: [],
      }),
      { initialProps: { chatRevision: 0 } },
    );

    rerender({ chatRevision: 1 });
    rerender({ chatRevision: 2 });
    rerender({ chatRevision: 3 });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTimeline).toHaveBeenCalledOnce();
  });

  it("refreshes Timeline, Session, Graph, and Runtime in order after a typed submit", async () => {
    const order: string[] = [];
    api.agentCanvasChatTimeline.mockImplementation(async () => {
      order.push("timeline");
      return emptyTimeline();
    });
    api.agentCanvasCreativeSession.mockImplementation(async () => {
      order.push("session");
      return null;
    });
    api.submitAgentCanvasGuidedInteraction.mockImplementation(async () => {
      order.push("submit");
      return {
        workflow_id: "workflow-1",
        interaction_id: "interaction-review-1",
        submission_id: "submission-review-1",
        receipt_id: "receipt-review-1",
        created_node_ids: ["node-video-1"],
        created_binding_ids: [],
        document_revisions: {},
        continuation_id: "continuation-review-1",
        automatic_run_command_ids: [],
        resulting_session_revision: 9,
        events_cursor: 21,
        replayed: false,
      };
    });
    const onWorkflowRefresh = vi.fn(async () => { order.push("graph"); });
    const onRuntimeRefresh = vi.fn(async () => { order.push("runtime"); });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
      onWorkflowRefresh,
      onRuntimeRefresh,
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    order.length = 0;
    api.agentCanvasChatTimeline.mockClear();
    api.agentCanvasCreativeSession.mockClear();

    await act(async () => {
      await result.current.actions.submitGuidedInteraction({
        interaction_id: "interaction-review-1",
        workflow_id: "workflow-1",
        session_id: "guidance-1",
        checkpoint_id: "checkpoint-review-1",
        kind: "media_review",
        status: "open",
        response_locale: "en-US",
        expected_session_revision: 8,
        revision: 3,
        title: "Review Storyboard Grid 1",
        context: "Choose how to continue.",
        content: {
          content_kind: "media_review",
          node_id: "node-storyboard-1",
          node_revision: 4,
          asset_id: "asset-grid-1",
          asset_version_id: "version-grid-1",
          summary: "Review the generated grid.",
        },
        allowed_actions: ["accept", "retry", "replace"],
        submit_path: "/api/v2/workflows/workflow-1/chat/interactions/interaction-review-1/submit",
        created_at: "2026-08-20T10:00:00Z",
        updated_at: "2026-08-20T10:00:00Z",
      }, {
        submission_kind: "media_review",
        expected_interaction_revision: 3,
        expected_session_revision: 8,
        action: "accept",
        instruction: null,
      });
    });

    expect(order[0]).toBe("submit");
    expect(new Set(order.slice(1, 3))).toEqual(new Set(["timeline", "session"]));
    expect(order.slice(3)).toEqual(["graph", "runtime"]);
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it.each([
    "intake", "world_view", "product", "props", "character", "scene", "narrative_direction",
    "style_lock", "storyboard_plan", "storyboard_grids", "videos", "bgm", "editing", "completed",
  ] as const)("restores the current %s stage, including the handoff to the user", async stage => {
    const base = guidedSession();
    let session: GuidedSessionStateV2 = { ...base, journey: { ...base.journey, stage, stage_status: "ready",
      active_action: { stage, action_id: "next", action_kind: "generate", stage_revision: 4, status: "reserved",
        turn_id: null, occurrence_id: null, character_phase: null } } };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(stage !== "completed");
    session = { ...session, journey: { ...session.journey, stage_status: "working", active_action: null } };
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.agentWorking).toBe(stage !== "completed");
    session = { ...session, interaction: guidedQuestionnaireInteraction(),
      journey: { ...session.journey, stage_status: "waiting_user" } };
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("tracks only the nodes that can resume the current manual checkpoint", async () => {
    const base = guidedSession();
    const session = { ...base, awaiting: {
      awaiting_id: "wait", workflow_id: "workflow-1", session_id: base.session_id, checkpoint_id: "checkpoint",
      kind: "manual_node_run" as const, resume_policy: "node_terminal" as const, requires_user_action: true,
      interaction_id: null, node_ids: ["awaited-node"], stage: "scene" as const, stage_revision: 4, created_at: base.updated_at,
    } };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    const { result, rerender } = renderHook(({ id, phase }: { id: string; phase: NodeRuntimePhaseV2 }) => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: [], runtime: {
        workflow_id: "workflow-1", active_execution_id: "execution", execution_status: "running",
        queued_node_ids: [], working_node_ids: [id], waiting_node_ids: [], ready_node_ids: [], failed_node_ids: [],
        events_cursor: 1, updated_at: base.updated_at, node_runtime: { [id]: { node_id: id, phase,
          visible_status: "working", execution_id: "execution", provider_task_id: null, run_intent_snapshot_id: null,
          parameter_compilation_snapshot_id: null, effective_parameters: {}, normalizations: [], omitted_optional_inputs: [],
          waiting_for_node_ids: [], blocked_by_node_ids: [], attempt_no: 1, updated_at: base.updated_at, error: null } },
      },
    }), { initialProps: { id: "independent-node", phase: "running" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(false);
    for (const phase of ["queued", "running", "waiting_provider", "publishing"] as const) {
      rerender({ id: "awaited-node", phase });
      expect(result.current.state.agentWorking).toBe(true);
    }
    rerender({ id: "awaited-node", phase: "waiting_for_input" });
    expect(result.current.state.agentWorking).toBe(false);
  });

  it.each(["paused", "completed", "failed", "blocked_external"] as const)("releases working at %s even with an old reserved action", async status => {
    const base = guidedSession();
    const session: GuidedSessionStateV2 = { ...base, status: status === "paused" || status === "completed" ? status : "active",
      journey: { ...base.journey, stage_status: status === "paused" ? "working" : status,
        active_action: { action_id: "old", action_kind: "generate", status: "reserved", stage: "scene", stage_revision: 4,
          turn_id: null, occurrence_id: null, character_phase: null } } };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("restores the active editing node while the conversation still reports export not started", async () => {
    const base = guidedSession();
    const session = { ...base, journey: { ...base.journey, stage: "editing" as const, stage_status: "ready" as const },
      completion: { ...base.completion, editing_node_id: "editor", editing_preparation: "prepared" as const, export_status: "not_started" as const } };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    const node = { node_id: "editor", node_type: "editing", workflow_id: base.workflow_id,
      status: "working", structured_content: { active_export: { status: "queued" } }, metadata: {} } as AgentCanvasWorkflowV2["nodes"][number];
    const { result, rerender } = renderHook(({ nodeId }) => useAgentCanvasChat({
      workflow: { ...workflow(), nodes: [{ ...node, node_id: nodeId }] }, chatRevision: 0, chatEvents: [],
    }), { initialProps: { nodeId: "other-editor" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(false);
    rerender({ nodeId: node.node_id });
    expect(result.current.state.agentWorking).toBe(true);
  });

  it.each(["failed", "cancelled"] as const)("recovers a %s export from the editing node after reload", async outcome => {
    const base = guidedSession();
    const session = { ...base, journey: { ...base.journey, stage: "editing" as const, stage_status: "ready" as const },
      completion: { ...base.completion, editing_node_id: "editor", editing_preparation: "prepared" as const, export_status: "not_started" as const } };
    const node = { node_id: "editor", node_type: "editing", workflow_id: base.workflow_id,
      status: outcome === "cancelled" ? "draft" : "failed", error: { code: "editing_export_" + outcome },
      metadata: { automatic_default_export: true } } as AgentCanvasWorkflowV2["nodes"][number];
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: { ...workflow(), nodes: [node] }, chatRevision: 0, chatEvents: [],
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.exportState).toBe(outcome);
    expect(result.current.state.agentWorking).toBe(false);
  });

  it.each(["before reload", "after losing the stream"])("recovers a receipt that failed %s and clears it after delivery", async timing => {
    const base = guidedSession();
    let session: GuidedSessionStateV2 = { ...base, journey: { ...base.journey, stage: "editing", stage_status: "working" },
      completion: { ...base.completion, editing_node_id: "editor", editing_preparation: "prepared" } };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
    const publication = { ...turnEvent("agent_turn_completed"), node_id: "editor", execution_id: "current-export", event_type: "editing_export_completed", seq: 12 };
    const failure = { ...publication, event_type: "guided_completion_failed", seq: timing === "before reload" ? 13 : 201 };
    const unrelated = { ...failure, execution_id: "previous-export", seq: 190 };
    const log = [publication, failure, unrelated].sort((a, b) => a.seq - b.seq);
    api.agentCanvasEvents.mockRejectedValueOnce(new Error("offline")).mockImplementation(async (_id, after, limit) => {
      const events = log.filter(event => event.seq > after && event.seq <= after + limit);
      return { events, next_cursor: events.at(-1)?.seq ?? after };
    });
    const node = { node_id: "editor", node_type: "editing", status: "ready", updated_at: publication.created_at,
      output_asset_id: "exported", structured_content: { dirty: false, last_successful_export: { export_id: "current-export" } } } as AgentCanvasWorkflowV2["nodes"][number];
    const runtime = { workflow_id: base.workflow_id, events_cursor: 200 } as NonNullable<Parameters<typeof useAgentCanvasChat>[0]["runtime"]>;
    const { result, rerender } = renderHook(({ revision }) => useAgentCanvasChat({
      workflow: { ...workflow(), nodes: [node] }, runtime, chatRevision: revision, chatEvents: [],
    }), { initialProps: { revision: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.exportState).toBe("published");
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    if (timing === "after losing the stream") {
      expect(result.current.state.exportState).toBe("published");
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    }
    expect(result.current.state.exportState).toBe("delivery_failed");
    expect(api.agentCanvasEvents).toHaveBeenCalledWith(base.workflow_id, 0, 100, expect.any(AbortSignal));
    expect(result.current.state.agentWorking).toBe(false);
    session = { ...session, status: "completed", revision: session.revision + 1,
      journey: { ...session.journey, stage: "completed", stage_status: "completed" },
      completion: { ...session.completion, final_asset_id: "exported", delivery: "ready" } };
    rerender({ revision: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.exportState).toBeNull();
    expect(result.current.state.guidanceSession?.completion.final_asset_id).toBe("exported");
  });

  it("follows a queued final export through publishing and completion without another turn", async () => {
    const base = guidedSession();
    let session: GuidedSessionStateV2 = { ...base, journey: { ...base.journey, stage: "editing", stage_status: "ready" },
      completion: { ...base.completion, export_status: "queued" } };
    api.agentCanvasChatTimeline.mockImplementation(async () => emptyTimeline({ guidanceSession: session }));
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(true);
    session = { ...session, completion: { ...session.completion, export_status: "exporting" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(result.current.state.agentWorking).toBe(true);
    session = { ...session, status: "completed", completion: { ...session.completion, export_status: "completed" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("keeps a command queued during an older GET active until a subsequent timeline read", async () => {
    const { result, rerender } = renderHook(({ events }) => useAgentCanvasChat({
      workflow: workflow(), chatRevision: events.length, chatEvents: events,
    }), { initialProps: { events: [] as CanvasRuntimeEventV2[] } });
    let finishOldRead!: (value: AgentCanvasChatViewTimelineV2) => void;
    api.agentCanvasChatTimeline.mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }));
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const command = { ...turnEvent("agent_turn_started"), event_type: "agent_command_queued", turn_id: null };
    rerender({ events: [command] });
    expect(result.current.state.agentWorking).toBe(true);
    // The runtime retains only its latest 100 chat events.
    rerender({ events: Array.from({ length: 100 }, (_, i) => ({
      ...command, seq: i + 2, event_type: "agent_document_updated",
    })) });
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => { finishOldRead(emptyTimeline()); });
    expect(result.current.state.agentWorking).toBe(true);
    api.agentCanvasChatTimeline.mockRejectedValueOnce(new Error("temporarily offline"));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(true);
    expect(result.current.state.timelineRecovery).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.timelineRecovery).toBeNull();
  });

  it("follows both materializations and the next expert after reload when all turn events are lost", async () => {
    const session = guidedSession();
    session.journey.stage = "product";
    session.journey.stage_status = "ready";
    const timeline = emptyTimeline({ guidanceSession: session });
    const main = {
      continuation_id: "main", continuation_turn_id: "main-turn", source_turn_id: "product-turn",
      operation: "capability_materialization", delivery_status: "queued" as const,
      attempt_count: 0, max_attempts: 5, next_attempt_at: null, occurrence_id: null,
      character_phase: null, action_owner: null, last_error_code: null, last_error_message: null,
    };
    timeline.continuations = [main];
    api.agentCanvasChatTimeline.mockResolvedValue(timeline);
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(true);
    for (const [id, operation] of [["main", "capability_materialization"], ["multiview", "capability_materialization"],
      ["planner", "next_action"], ["prop-designer", "capability_command"]]) {
      for (const status of ["queued", "leased", "retry_wait"] as const) {
        timeline.continuations = [{ ...main, continuation_id: id, operation, delivery_status: status,
          last_error_code: status === "retry_wait" ? "prompt_preparation_pending" : null }];
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(result.current.state.agentWorking).toBe(true);
        expect(result.current.state.continuations[0]?.continuation_id).toBe(id);
      }
    }
    const choice = guidedConceptInteraction();
    if (choice.content.content_kind === "concept_choice") choice.content.proposal_id = null;
    timeline.guidanceSession = { ...session, interaction: choice,
      journey: { ...session.journey, stage: "props", stage_status: "waiting_user" } };
    timeline.continuations = [{ ...main, delivery_status: "completed" }];
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(result.current.state.guidedInteraction?.status).toBe("open");
    expect(result.current.state.agentWorking).toBe(false);
    const reads = api.agentCanvasChatTimeline.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(reads);
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it("releases a new choice when delivered even if the previous submission's canvas refresh is delayed", async () => {
    const interaction = guidedConceptInteraction();
    const base = guidedSession();
    const next = guidedQuestionnaireInteraction();
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: { ...base, interaction } }));
    api.submitAgentCanvasGuidedInteraction.mockResolvedValue({ replayed: false, resulting_session_revision: 9 });
    let releaseAssets!: () => void;
    const onAssetsRefresh = vi.fn(() => new Promise<void>(resolve => { releaseAssets = resolve; }));
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [], onAssetsRefresh }));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: { ...base, revision: 9, interaction: next } }));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "concept_choice", expected_interaction_revision: interaction.revision,
        expected_session_revision: base.revision, action: "select", option_id: "option-1",
      });
    });
    expect(onAssetsRefresh).toHaveBeenCalledOnce();
    expect(result.current.state.guidedInteraction?.interaction_id).toBe(next.interaction_id);
    expect(result.current.state.agentWorking).toBe(false);
    await act(async () => { releaseAssets(); expect(await sent).toBe(true); });
  });

  it.each(["closed", "replaced"] as const)("keeps Working through guided submission until the interaction is %s", async (ending) => {
    const interaction = guidedConceptInteraction();
    const openSession = {
      ...guidedSession(),
      interaction,
      awaiting: null,
    };
    const submittedSession = {
      ...guidedSession(4, 9),
      interaction: { ...interaction, status: "submitted" as const },
      awaiting: null,
    };
    const closedSession = {
      ...guidedSession(5, 9),
      interaction: ending === "closed" ? null : guidedQuestionnaireInteraction(),
      awaiting: null,
    };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: openSession,
    }));
    api.agentCanvasCreativeSession.mockResolvedValue(openSession);
    const accepted = {
      workflow_id: "workflow-1",
      interaction_id: interaction.interaction_id,
      submission_id: "submission-concept-1",
      receipt_id: "receipt-concept-1",
      created_node_ids: [],
      created_binding_ids: [],
      document_revisions: {},
      continuation_id: "continuation-concept-1",
      automatic_run_command_ids: [],
      resulting_session_revision: 9,
      events_cursor: 21,
      replayed: false,
    };
    let acceptSubmission!: () => void;
    api.submitAgentCanvasGuidedInteraction.mockImplementation(() => new Promise((resolve) => {
      acceptSubmission = () => resolve(accepted);
    }));
    const { result, rerender } = renderHook(
      ({ chatRevision, chatEvents }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents,
      }),
      { initialProps: { chatRevision: 0, chatEvents: [] as CanvasRuntimeEventV2[] } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    expect(result.current.state.agentWorking).toBe(false);
    let submission!: Promise<boolean>;
    await act(async () => {
      submission = result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "concept_choice",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        action: "select",
        option_id: "option-1",
        custom_text: null,
        accepted_references: [],
      });
    });

    // The POST is still pending: hiding the choice card must not leave an idle gap.
    expect(result.current.state.agentWorking).toBe(true);
    expect(result.current.state.sending).toBe(false);
    await act(async () => {
      acceptSubmission();
      await submission;
    });
    // An accepted response followed by an old open snapshot is still working.
    expect(result.current.state.actingInteractionId).toBe(interaction.interaction_id);
    expect(result.current.state.agentWorking).toBe(true);

    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: submittedSession,
    }));
    api.agentCanvasCreativeSession.mockResolvedValue(submittedSession);
    rerender({ chatRevision: 1, chatEvents: [] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
    });

    expect(result.current.state.guidedInteraction?.status).toBe("submitted");
    expect(result.current.state.actingInteractionId).toBe(interaction.interaction_id);
    expect(result.current.state.agentWorking).toBe(true);

    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: closedSession,
    }));
    api.agentCanvasCreativeSession.mockResolvedValue(closedSession);
    api.agentCanvasChatTurn.mockResolvedValue({
      turn_id: "turn-materialization-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "completed",
      turn_kind: "proposal_action",
      request: {},
      error_code: null,
      error_message: null,
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      created_at: "2026-08-04T10:00:00Z",
      updated_at: "2026-08-04T10:00:00Z",
    });
    const completedEvent: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_completed", "turn-materialization-1", 22),
      event_type: "proposal_materialization_completed",
      action_id: interaction.interaction_id,
      payload: {
        proposal_id: "proposal-1",
        materialization_id: "materialization-1",
        option_id: "option-1",
        turn_id: "turn-materialization-1",
        node_ids: ["node-scene-1"],
        binding_ids: [],
      },
    };
    rerender({ chatRevision: 2, chatEvents: [completedEvent] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
    });

    expect(result.current.state.guidedInteraction).toEqual(closedSession.interaction);
    expect(result.current.state.actingInteractionId).toBeNull();
    expect(result.current.state.agentWorking).toBe(false);
  });

  it.each(["request failure", "workflow switch"] as const)("clears guided Working after %s, including a late response", async (ending) => {
    const interaction = guidedConceptInteraction();
    const session = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockResolvedValue(session);
    let rejectSubmission!: (error: Error) => void;
    api.submitAgentCanvasGuidedInteraction.mockImplementation(() => new Promise((_resolve, reject) => {
      rejectSubmission = reject;
    }));
    const { result, rerender } = renderHook(
      ({ workflowId }) => useAgentCanvasChat({ workflow: workflow(workflowId), chatRevision: 0, chatEvents: [] }),
      { initialProps: { workflowId: "workflow-1" } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    let submission!: Promise<boolean>;
    await act(async () => {
      submission = result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "concept_choice",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        action: "select",
        option_id: "option-1",
        custom_text: null,
        accepted_references: [],
      });
    });
    expect(result.current.state.agentWorking).toBe(true);
    if (ending === "workflow switch") {
      api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ workflow_id: "workflow-2" }));
      api.agentCanvasCreativeSession.mockResolvedValue(null);
      rerender({ workflowId: "workflow-2" });
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(result.current.state.agentWorking).toBe(false);
    }
    await act(async () => {
      rejectSubmission(new Error("Submission failed"));
      expect(await submission).toBe(false);
    });
    expect(result.current.state.actingInteractionId).toBeNull();
    expect(result.current.state.agentWorking).toBe(false);
    if (ending === "workflow switch") expect(result.current.state.guidedInteractionIssue).toBeNull();
    else expect(result.current.state.guidedInteractionIssue).not.toBeNull();
  });

  it("adds structured questionnaire answers as local bubbles before later timeline content", async () => {
    const interaction = guidedQuestionnaireInteraction();
    const openSession = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: openSession,
      items: [{
        item_type: "message",
        message_id: "message-follow-up",
        conversation_id: "conversation-1",
        speaker: "adcraft_video_agent",
        text: "The next production step is ready.",
        linked_node_ids: [],
        script_node_id: null,
        proposal_id: null,
        capability_id: null,
        sequence: 4,
        created_at: "2026-08-29T00:00:04Z",
      }],
    }));
    api.agentCanvasCreativeSession.mockResolvedValue(openSession);
    api.submitAgentCanvasGuidedInteraction.mockResolvedValue({
      workflow_id: "workflow-1",
      interaction_id: interaction.interaction_id,
      submission_id: "submission-duration-1",
      receipt_id: "receipt-duration-1",
      created_node_ids: [],
      created_binding_ids: [],
      document_revisions: {},
      continuation_id: null,
      automatic_run_command_ids: [],
      resulting_session_revision: 9,
      events_cursor: 5,
      replayed: false,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "questionnaire",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        answers: [{
          answer_kind: "option",
          question_id: "production_duration_seconds",
          option_id: "duration_seconds_30",
        }],
      });
    });

    expect(result.current.state.guidedAnswerBubbles).toEqual([{
      bubble_id: "guided-answer:interaction-duration-1:production_duration_seconds",
      interaction_id: "interaction-duration-1",
      question_id: "production_duration_seconds",
      label: "How long should the ad be?",
      value: "30 seconds",
      sequence: 4.01,
    }]);
    expect(result.current.state.items[0]?.sequence).toBe(4);
  });

  it("removes a local guided answer bubble when the structured submission fails", async () => {
    const interaction = guidedQuestionnaireInteraction();
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "message",
        message_id: "message-before-failure",
        conversation_id: "conversation-1",
        speaker: "adcraft_video_agent",
        text: "Choose a duration.",
        linked_node_ids: [],
        script_node_id: null,
        proposal_id: null,
        capability_id: null,
        sequence: 2,
        created_at: "2026-08-29T00:00:02Z",
      }],
    }));
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 409,
      code: "guided_interaction_stale",
      message: "The interaction is no longer current.",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "questionnaire",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        answers: [{
          answer_kind: "custom",
          question_id: "production_duration_seconds",
          value: "45",
        }],
      });
    });

    expect(result.current.state.guidedAnswerBubbles).toEqual([]);
  });

  it("restores accepted guided answer bubbles from the authoritative timeline", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "message",
        message_kind: "conversation",
        message_id: "guided-answer-submission-1",
        conversation_id: "conversation-1",
        speaker: "user",
        text: "ignored display fallback",
        linked_node_ids: [],
        script_node_id: null,
        proposal_id: null,
        capability_id: null,
        sequence: 18,
        created_at: "2026-08-29T00:00:18Z",
        metadata: {
          presentation_kind: "guided_answer",
          schema_version: 1,
          submission_id: "submission-1",
          interaction_id: "interaction-1",
          answers: [{
            question_id: "production_duration_seconds",
            label: "How long should the ad be?",
            value: "30 seconds",
          }],
        },
      }],
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });

    expect(result.current.state.guidedAnswerBubbles).toEqual([{
      bubble_id: "guided-answer:submission-1:production_duration_seconds",
      submission_id: "submission-1",
      interaction_id: "interaction-1",
      question_id: "production_duration_seconds",
      label: "How long should the ad be?",
      value: "30 seconds",
      sequence: 18,
    }]);
    const retained = result.current.state.guidedAnswerBubbles;
    const old = { ...guidedBrandConceptInteraction(), interaction_id: "interaction-1" };
    api.submitAgentCanvasGuidedInteraction.mockRejectedValueOnce({ status: 409, code: "guided_interaction_stale", message: "Already closed" });
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(old, buildConceptChoiceSubmitRequest({
        interaction: old, selectedOptionId: "option-1", customText: "", proposalReferences: null,
      })!);
    });
    expect(result.current.state.guidedAnswerBubbles).toEqual(retained);
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
  });

  it("releases the guided choice lock when its materialization fails", async () => {
    const interaction = guidedConceptInteraction();
    const openSession = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: openSession }));
    api.agentCanvasCreativeSession.mockResolvedValue(openSession);
    api.submitAgentCanvasGuidedInteraction.mockResolvedValue({
      workflow_id: "workflow-1",
      interaction_id: interaction.interaction_id,
      submission_id: "submission-concept-failed-1",
      receipt_id: "receipt-concept-failed-1",
      created_node_ids: [],
      created_binding_ids: [],
      document_revisions: {},
      continuation_id: "continuation-concept-failed-1",
      automatic_run_command_ids: [],
      resulting_session_revision: 9,
      events_cursor: 21,
      replayed: false,
    });
    const { result, rerender } = renderHook(
      ({ chatRevision, chatEvents }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents,
      }),
      { initialProps: { chatRevision: 0, chatEvents: [] as CanvasRuntimeEventV2[] } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "concept_choice",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        action: "select",
        option_id: "option-1",
        custom_text: null,
        accepted_references: [],
      });
    });
    expect(result.current.state.actingInteractionId).toBe(interaction.interaction_id);

    api.agentCanvasChatTurn.mockResolvedValue({
      turn_id: "turn-materialization-failed-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "failed",
      turn_kind: "proposal_action",
      request: {},
      error_code: "capability_materialization_failed",
      error_message: "Materialization failed",
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      created_at: "2026-08-04T10:00:00Z",
      updated_at: "2026-08-04T10:00:00Z",
    });
    const failedEvent: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_failed", "turn-materialization-failed-1", 22),
      event_type: "proposal_materialization_failed",
      action_id: interaction.interaction_id,
      payload: {
        proposal_id: "proposal-1",
        materialization_id: "materialization-failed-1",
        option_id: "option-1",
        turn_id: "turn-materialization-failed-1",
        error_code: "capability_materialization_failed",
        retryable: true,
      },
    };
    expect(result.current.state.agentWorking).toBe(true);
    rerender({ chatRevision: 1, chatEvents: [failedEvent] });
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.state.actingInteractionId).toBeNull();
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("releases a Product source submission after the typed failure event without resending", async () => {
    const interaction = guidedProductInteraction();
    const openSession = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: openSession }));
    api.agentCanvasCreativeSession.mockResolvedValue(openSession);
    api.submitAgentCanvasGuidedInteraction.mockResolvedValue({
      workflow_id: "workflow-1",
      interaction_id: interaction.interaction_id,
      submission_id: "submission-product-failed-1",
      receipt_id: "receipt-product-failed-1",
      created_node_ids: [],
      created_binding_ids: [],
      document_revisions: {},
      continuation_id: null,
      automatic_run_command_ids: [],
      resulting_session_revision: 9,
      events_cursor: 21,
      replayed: false,
    });
    const { result, rerender } = renderHook(
      ({ chatRevision, chatEvents }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents,
      }),
      { initialProps: { chatRevision: 0, chatEvents: [] as CanvasRuntimeEventV2[] } },
    );

    const request = {
      submission_kind: "product_source" as const,
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
      action: {
        input_kind: "main" as const,
        choice: "upload" as const,
        handoff_mode: "apply" as const,
        asset_versions: [{ asset_id: "asset-product", version_id: "version-product" }],
        pending_handoff_id: "handoff-product",
        expected_guidance_revision: 8,
        question_id: "product_main_source",
      },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await result.current.actions.submitGuidedInteraction(interaction, request);
    });
    expect(result.current.state.actingInteractionId).toBe(interaction.interaction_id);
    expect(result.current.state.agentWorking).toBe(true);

    rerender({
      chatRevision: 1,
      chatEvents: [{
        ...turnEvent("agent_turn_failed", "turn-product-failed-1", 22),
        event_type: "guided_product_source_failed",
        action_id: interaction.interaction_id,
        payload: {
          input_kind: "main",
          request_digest: "sha256:product",
          asset_versions: [{ asset_id: "asset-product", version_id: "version-product" }],
          error_code: "guided_product_source_materialization_failed",
        },
      }],
    });
    await act(async () => Promise.resolve());

    expect(result.current.state.actingInteractionId).toBeNull();
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.guidedInteractionIssue?.detail).toContain(
      "guided_product_source_materialization_failed",
    );
    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledTimes(1);

    const firstIdempotencyKey = api.submitAgentCanvasGuidedInteraction.mock.calls[0]?.[3];
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, request);
    });

    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledTimes(2);
    expect(api.submitAgentCanvasGuidedInteraction.mock.calls[1]?.[3]).not.toBe(firstIdempotencyKey);
  });

  it("refreshes authority after a stale guided interaction without resubmitting it", async () => {
    const interaction = guidedQuestionnaireInteraction();
    const session = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockResolvedValue(session);
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 409,
      code: "guided_interaction_stale",
      message: "The interaction is no longer current.",
    });
    const onWorkflowRefresh = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
      onWorkflowRefresh,
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    api.agentCanvasChatTimeline.mockClear();

    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "questionnaire",
        expected_interaction_revision: 3,
        expected_session_revision: 8,
        answers: [{ answer_kind: "custom", question_id: "production_duration_seconds", value: "45" }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledTimes(1);
    expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(1);
    expect(onWorkflowRefresh).toHaveBeenCalledTimes(1);
    expect(result.current.state.guidedInteractionIssue).toMatchObject({
      summary: "The workflow changed before this response was saved. Review the latest options and try again.",
      retryable: true,
    });
    expect(result.current.state.actingInteractionId).toBeNull();
    expect(result.current.state.workflowRecovery).toBeNull();
  });

  it.each([
    "guided_reference_source_revision_conflict",
    "guided_reference_source_kind_invalid",
    "guided_reference_source_target_invalid",
  ])("refreshes authority after %s without resubmitting it", async (errorCode) => {
    const interaction = guidedReferenceInteraction();
    const session = { ...guidedSession(), interaction, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: session }));
    api.agentCanvasCreativeSession.mockResolvedValue(session);
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 409,
      code: errorCode,
      message: "The reference checkpoint is stale.",
    });
    const onWorkflowRefresh = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
      onWorkflowRefresh,
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    api.agentCanvasChatTimeline.mockClear();

    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, {
        submission_kind: "reference_source",
        expected_interaction_revision: interaction.revision,
        expected_session_revision: interaction.expected_session_revision,
        action: "use_reference",
        reference_kind: "character_main",
        source_scope: "project",
        asset_id: "asset-character-1",
        asset_version_id: "version-character-1",
      });
    });

    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledTimes(1);
    expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(1);
    expect(onWorkflowRefresh).toHaveBeenCalledTimes(1);
    expect(result.current.state.guidedInteractionIssue?.summary).toContain("workflow changed");
    expect(result.current.state.actingInteractionId).toBeNull();
  });

  it("reuses one idempotency key when the same guided submission is retried", async () => {
    const interaction = guidedQuestionnaireInteraction();
    const request = {
      submission_kind: "questionnaire" as const,
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
      answers: [{
        answer_kind: "custom" as const,
        question_id: "production_duration_seconds",
        value: "45",
      }],
    };
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 503,
      code: "guided_product_persistence_unavailable",
      message: "Retry the accepted operation.",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, request);
    });
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interaction, request);
    });

    expect(api.submitAgentCanvasGuidedInteraction).toHaveBeenCalledTimes(2);
    const firstKey = api.submitAgentCanvasGuidedInteraction.mock.calls[0]?.[3];
    const secondKey = api.submitAgentCanvasGuidedInteraction.mock.calls[1]?.[3];
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBe(firstKey);
  });

  it("keeps an invalid duration in the guided interaction field instead of replacing it with a global error", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 422,
      code: "guided_duration_value_invalid",
      message: "Use one of the supported duration values.",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await result.current.actions.submitGuidedInteraction(guidedQuestionnaireInteraction(), {
        submission_kind: "questionnaire",
        expected_interaction_revision: 3,
        expected_session_revision: 8,
        answers: [{ answer_kind: "custom", question_id: "production_duration_seconds", value: "12" }],
      });
    });

    expect(result.current.state.guidedInteractionIssue).toMatchObject({
      summary: "Choose one of the supported duration values.",
      fieldId: "production_duration_seconds",
    });
    expect(result.current.state.workflowRecovery).toBeNull();
  });

  it("routes a Guided Interaction server failure into the Decision Dock", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 500,
      code: "agent_runtime_unavailable",
      message: "Request failed with status 500",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(guidedQuestionnaireInteraction(), {
        submission_kind: "questionnaire",
        expected_interaction_revision: 3,
        expected_session_revision: 8,
        answers: [{ answer_kind: "custom", question_id: "production_duration_seconds", value: "45" }],
      });
    });

    expect(result.current.state.guidedInteractionIssue).toMatchObject({
      summary: "The agent could not submit this response. Try again.",
      retryable: true,
    });
    expect(result.current.state.workflowRecovery).toBeNull();
  });

  it("clears a Decision Dock issue when backend authority replaces the interaction", async () => {
    const interactionA = guidedQuestionnaireInteraction();
    const interactionB = { ...interactionA, interaction_id: "interaction-duration-2" };
    const sessionA = { ...guidedSession(), interaction: interactionA, awaiting: null };
    const sessionB = { ...guidedSession(5, 9), interaction: interactionB, awaiting: null };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: sessionA }));
    api.agentCanvasCreativeSession.mockResolvedValue(sessionA);
    api.submitAgentCanvasGuidedInteraction.mockRejectedValue({
      status: 422,
      code: "guided_duration_value_invalid",
      message: "Invalid duration",
    });
    const { result, rerender } = renderHook(
      ({ chatRevision }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents: [],
      }),
      { initialProps: { chatRevision: 0 } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    await act(async () => {
      await result.current.actions.submitGuidedInteraction(interactionA, {
        submission_kind: "questionnaire",
        expected_interaction_revision: 3,
        expected_session_revision: 8,
        answers: [{ answer_kind: "custom", question_id: "production_duration_seconds", value: "12" }],
      });
    });
    expect(result.current.state.guidedInteractionIssue).not.toBeNull();

    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ guidanceSession: sessionB }));
    api.agentCanvasCreativeSession.mockResolvedValue(sessionB);
    rerender({ chatRevision: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });

    expect(result.current.state.guidedInteraction?.interaction_id).toBe("interaction-duration-2");
    expect(result.current.state.guidedInteractionIssue).toBeNull();
  });

  it("uses backend content when a presentation message key or locale is unsupported", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [],
      presentationItems: [{
        presentation_key: "entry:unknown-message",
        presentation_revision: 1,
        source_entry_ids: ["entry-unknown-message"],
        message_key: "future.message.key",
        message_args: { unsupported: true },
        response_locale: "fr-CA",
        item: {
          item_type: "message",
          message_id: "entry-unknown-message",
          conversation_id: "conversation-1",
          speaker: "adcraft_video_agent",
          text: "Backend fallback content",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          sequence: 8,
          created_at: "2026-08-13T10:11:00Z",
        },
      }],
    }));

    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.items).toMatchObject([{
      item_type: "message",
      text: "Backend fallback content",
    }]);
  });

  it("submits explicit node and image mentions without requiring an inline continuation", async () => {
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: "message-1",
      turn_id: "turn-1",
      status: "queued",
      events_cursor: 4,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.submit({
        text: "Use these references.",
        mentionedNodeIds: ["node-script-1", "node-video-1"],
        mentionedImageAssetIds: ["asset-image-1"],
      });
    });

    expect(api.submitAgentCanvasChatMessage).toHaveBeenCalledWith(
      "workflow-1",
      {
        text: "Use these references.",
        response_locale: undefined,
        mentioned_node_ids: ["node-script-1", "node-video-1"],
        mentioned_image_asset_ids: ["asset-image-1"],
        video_skill_run_id: null,
      },
      expect.any(String),
    );
    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-1");
  });

  it("retries the exact version snapshot with the original idempotency key", async () => {
    api.submitAgentCanvasChatMessage.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: [] }));
    const mediaReferences = [{ node_id: "n", asset_id: "a", version_id: "v1", media_type: "video" as const, label: "Demo" }];
    await act(async () => {
      await result.current.actions.submit({ text: "Use @Demo", mentionedNodeIds: ["n"], mentionedImageAssetIds: [], mediaReferences });
    });
    const failed = result.current.state.failedDraft!;
    await act(async () => { await result.current.actions.submit(failed); });
    expect(api.submitAgentCanvasChatMessage.mock.calls[1]).toEqual(api.submitAgentCanvasChatMessage.mock.calls[0]);
    expect(api.submitAgentCanvasChatMessage.mock.calls[0][1].media_references).toEqual(mediaReferences);
  });

  it("preserves an exact backend code when message submission is rejected", async () => {
    api.submitAgentCanvasChatMessage.mockRejectedValue({
      code: "proposal_persistence_failed",
      message: "The proposal could not be persisted.",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.submit({
        text: "Create a calm product film.",
        mentionedNodeIds: [],
        mentionedImageAssetIds: [],
      });
    });

    expect(result.current.state.composerRecovery).toMatchObject({
      scope: "composer",
      title: "Response could not be submitted",
      action: "retry",
    });
    expect(result.current.state.composerRecovery?.technicalDetail).toContain("proposal_persistence_failed");
    expect(result.current.state.composerRecovery?.technicalDetail).toContain(
      "The proposal could not be persisted.",
    );
    expect(result.current.state.timelineRecovery).toBeNull();
    expect(result.current.state.workflowRecovery).toBeNull();
    expect(result.current.state.failedDraft).toMatchObject({
      text: "Create a calm product film.",
    });
  });

  it("reconciles a pending question even when the timeline already contains its full answer", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    const turn = {
      turn_id: "turn-1", workflow_id: "workflow-1", conversation_id: "conversation-1",
      status: "running", turn_kind: "message", request: {}, continuation: null,
      created_at: "2026-11-10T00:00:00Z", updated_at: "2026-11-10T00:00:00Z",
    };
    api.agentCanvasChatTurn.mockResolvedValue(turn);
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1", conversation_id: "conversation-1",
      message_id: "question-1", turn_id: "turn-1", status: "queued", events_cursor: 0,
    });
    const chatEvents: CanvasRuntimeEventV2[] = [];
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents,
    }));
    await act(async () => { await result.current.actions.refresh(); });
    await act(async () => {
      await result.current.actions.submit({
        text: "Is the project finished?", mentionedNodeIds: [], mentionedImageAssetIds: [],
      });
    });
    expect(result.current.state.agentWorking).toBe(true);
    const question: ChatMessageV2 = {
      item_type: "message", message_kind: "conversation", message_id: "question-1",
      conversation_id: "conversation-1", speaker: "user", text: "Is the project finished?",
      linked_node_ids: [], script_node_id: null, proposal_id: null, capability_id: null,
      sequence: 1, created_at: "2026-11-10T00:00:00Z", metadata: { turn_id: "turn-1" },
    };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ items: [
      question, { ...question, message_id: "answer-1", sequence: 2,
        speaker: "adcraft_video_agent", text: "The Editing node is ready." },
    ] }));
    api.agentCanvasChatTurn.mockResolvedValue({ ...turn, status: "completed" });
    // A turn lookup can discover completion after the timeline read began.
    // Keep waiting through the next read in case the earlier reply was only an acknowledgement.
    await act(async () => { await result.current.actions.refresh(); });
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.turnsById["turn-1"]?.status).toBe("completed");
    expect(api.advanceAgentCanvasGuidance).not.toHaveBeenCalled();
  });

  it("does not let a delayed running response reopen a turn after its terminal event", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    let resolveTurn!: (value: unknown) => void;
    api.agentCanvasChatTurn.mockImplementation(() => new Promise(resolve => { resolveTurn = resolve; }));
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1", conversation_id: "conversation-1",
      message_id: "question-1", turn_id: "turn-1", status: "queued", events_cursor: 0,
    });
    const { result, rerender } = renderHook(
      ({ chatEvents }) => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents }),
      { initialProps: { chatEvents: [] as CanvasRuntimeEventV2[] } },
    );
    await act(async () => {
      await result.current.actions.submit({ text: "Hello", mentionedNodeIds: [], mentionedImageAssetIds: [] });
    });
    rerender({ chatEvents: [turnEvent("agent_turn_completed", "turn-1", 2)] });
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(false);
    await act(async () => { resolveTurn({
      turn_id: "turn-1", workflow_id: "workflow-1", conversation_id: "conversation-1",
      status: "running", turn_kind: "message", request: {}, continuation: null,
    }); });
    expect(result.current.state.agentWorking).toBe(false);
    rerender({ chatEvents: [turnEvent("agent_turn_started", "turn-1", 1)] });
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("recovers a missed completion event and displays the returned result", async () => {
    const events: CanvasRuntimeEventV2[] = [];
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    api.submitAgentCanvasChatMessage.mockResolvedValue({ turn_id: "turn-1", conversation_id: "conversation-1" });
    const { result } = renderHook(() => useAgentCanvasChat({ workflow: workflow(), chatRevision: 0, chatEvents: events }));
    await act(async () => {
      await result.current.actions.submit({ text: "Hello", mentionedNodeIds: [], mentionedImageAssetIds: [] });
      await vi.advanceTimersByTimeAsync(80);
    });
    expect(result.current.state.agentWorking).toBe(true);
    api.agentCanvasChatTurn.mockResolvedValue({ turn_id: "turn-1", workflow_id: "workflow-1", status: "completed" });
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ items: [{
      item_type: "message", message_kind: "conversation", message_id: "reply", speaker: "adcraft_video_agent",
      conversation_id: "conversation-1", text: "Finished", linked_node_ids: [],
      script_node_id: null, proposal_id: null, capability_id: null, sequence: 2, created_at: "2026-08-12T00:00:03Z",
    }] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.items.some(item => item.item_type === "message" && item.message_id === "reply")).toBe(true);
  });

  it("resumes a queued Brand step on reload using reads until its result reaches chat", async () => {
    const events: CanvasRuntimeEventV2[] = [];
    const updated = vi.fn();
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    api.brandDecisions.mockResolvedValueOnce({ workflow_id: "workflow-1", continuation: { status: "running" } })
      .mockResolvedValueOnce({ workflow_id: "workflow-1", continuation: null });
    const { result, rerender } = renderHook(({ pending }) => useAgentCanvasChat({
      workflow: workflow(), chatRevision: 0, chatEvents: events, brandMode: true, brandStage: "hypothesis",
      brandContinuationPending: pending, onBrandDecisionsUpdated: updated,
    }), { initialProps: { pending: true } });
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(updated).not.toHaveBeenCalled();
    let deliver!: (value: AgentCanvasChatViewTimelineV2) => void;
    api.agentCanvasChatTimeline.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(updated).not.toHaveBeenCalled();
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => { deliver(emptyTimeline()); });
    expect(updated).toHaveBeenCalledWith({ workflow_id: "workflow-1", continuation: null });
    rerender({ pending: false });
    expect(result.current.state.agentWorking).toBe(false);
    expect(api.brandNextQuestion).not.toHaveBeenCalled();
  });

  it("ignores a pending turn lookup from the previous workflow", async () => {
    let resolveTurn!: (value: unknown) => void;
    api.agentCanvasChatTurn.mockImplementation(() => new Promise(resolve => { resolveTurn = resolve; }));
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1", conversation_id: "conversation-1",
      message_id: "question-1", turn_id: "turn-1", status: "queued", events_cursor: 0,
    });
    const chatEvents: CanvasRuntimeEventV2[] = [];
    const { result, rerender } = renderHook(
      ({ workflowId }) => useAgentCanvasChat({ workflow: workflow(workflowId), chatRevision: 0, chatEvents }),
      { initialProps: { workflowId: "workflow-1" } },
    );
    await act(async () => {
      await result.current.actions.submit({ text: "Hello", mentionedNodeIds: [], mentionedImageAssetIds: [] });
    });
    expect(result.current.state.agentWorking).toBe(true);
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({ workflow_id: "workflow-2" }));
    rerender({ workflowId: "workflow-2" });
    expect(result.current.state.agentWorking).toBe(false);
    await act(async () => { resolveTurn({
      turn_id: "turn-1", workflow_id: "workflow-1", conversation_id: "conversation-1",
      status: "running", turn_kind: "message", request: {}, continuation: null,
    }); });
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.turnsById["turn-1"]).toBeUndefined();
  });

  it("keeps the Agent working after message acceptance until the turn becomes terminal", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: "message-1",
      turn_id: "turn-1",
      status: "queued",
      events_cursor: 4,
    });
    const { result, rerender } = renderHook(
      ({ chatEvents }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents,
      }),
      { initialProps: { chatEvents: [] as CanvasRuntimeEventV2[] } },
    );

    await act(async () => {
      await result.current.actions.submit({
        text: "Create a calm product film.",
        mentionedNodeIds: [],
        mentionedImageAssetIds: [],
      });
    });

    expect(result.current.state.agentWorking).toBe(true);

    rerender({ chatEvents: [turnEvent("agent_turn_started")] });
    expect(result.current.state.agentWorking).toBe(true);

    rerender({ chatEvents: [turnEvent("agent_turn_waiting", "turn-1", 2)] });
    expect(result.current.state.agentWorking).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(300_000);
      await Promise.resolve();
    });
    expect(result.current.state.agentWorking).toBe(true);

    let deliverReply!: (value: AgentCanvasChatViewTimelineV2) => void;
    api.agentCanvasChatTimeline.mockImplementation(() => new Promise(resolve => { deliverReply = resolve; }));
    rerender({
      chatEvents: [
        turnEvent("agent_turn_waiting"),
        turnEvent("agent_turn_completed", "turn-1", 3),
      ],
    });
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      deliverReply(emptyTimeline({ items: [{
        item_type: "message", message_kind: "conversation", message_id: "final", speaker: "adcraft_video_agent",
        conversation_id: "conversation-1", text: "Your film is ready.", linked_node_ids: [],
        script_node_id: null, proposal_id: null, capability_id: null, sequence: 2, created_at: "2026-08-12T00:00:03Z",
      }] }));
    });
    expect(result.current.state.items.some(item => item.item_type === "message" && item.message_id === "final")).toBe(true);
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("refreshes a provider-waiting turn without adding a duplicate chat message", async () => {
    api.agentCanvasChatTurn.mockResolvedValue({
      turn_id: "turn-waiting-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "running",
      turn_kind: "message",
      request: {},
      error_code: null,
      error_message: null,
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      retry_of_turn_id: null,
      retry_attempt_no: 0,
      replayed: false,
      retryable: false,
      operation_stage: "provider_waiting",
      operation_failure: null,
      created_at: "2026-08-12T00:00:00Z",
      updated_at: "2026-08-12T00:00:00Z",
    });
    const { result, rerender } = renderHook(
      ({ chatEvents }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents,
      }),
      { initialProps: { chatEvents: [] as CanvasRuntimeEventV2[] } },
    );

    api.agentCanvasChatTurn.mockClear();
    rerender({ chatEvents: [turnEvent("agent_turn_waiting", "turn-waiting-1")] });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-waiting-1");
    expect(result.current.state.agentWorking).toBe(true);
    expect(result.current.state.agentWaitingForModel).toBe(true);
    expect(result.current.state.items).toEqual([]);
  });

  it("removes a superseded turn from the pending working state", async () => {
    api.agentCanvasChatTurn.mockResolvedValue({
      turn_id: "turn-superseded-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "superseded",
      turn_kind: "message",
      request: {},
      error_code: null,
      error_message: null,
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      retry_of_turn_id: null,
      retry_attempt_no: 1,
      retryable: false,
      operation_stage: null,
      operation_failure: null,
      created_at: "2026-08-12T00:00:00Z",
      updated_at: "2026-08-12T00:00:01Z",
    });
    const { result, rerender } = renderHook(
      ({ chatEvents }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents,
      }),
      { initialProps: { chatEvents: [] as CanvasRuntimeEventV2[] } },
    );

    rerender({ chatEvents: [turnEvent("agent_turn_waiting", "turn-superseded-1")] });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.turnsById["turn-superseded-1"]?.status).toBe("superseded");
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("sends the active Workflow Style Skill Run without retaining its title on the message", async () => {
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: "message-2",
      turn_id: "turn-2",
      status: "queued",
      events_cursor: 5,
    });
    const activeWorkflow = workflow();
    activeWorkflow.active_style_skill = {
      skill_run_id: "style-run-2",
      skill_id: "cinematic-poetic-realism",
      skill_version: "1.0.0",
      title: "Cinematic Poetic Realism",
      summary: "A restrained cinematic treatment.",
      category: "cinematic-narrative",
      creative_direction_snapshot_id: "direction-2",
    };
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: activeWorkflow,
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.submit({
        text: "Create the next treatment.",
        mentionedNodeIds: [],
        mentionedImageAssetIds: [],
      });
    });

    expect(api.submitAgentCanvasChatMessage).toHaveBeenCalledWith(
      "workflow-1",
      {
        text: "Create the next treatment.",
        response_locale: undefined,
        mentioned_node_ids: [],
        mentioned_image_asset_ids: [],
        video_skill_run_id: "style-run-2",
      },
      expect.any(String),
    );
    expect(result.current.state.items).toContainEqual(expect.objectContaining({
      message_id: "message-2", speaker: "user", text: "Create the next treatment.",
    }));
    expect(result.current.state).not.toHaveProperty("messageSkillTitles");
  });

  it("retries a failed message with the Style Skill Run frozen by the original request", async () => {
    const originalWorkflow = workflow();
    originalWorkflow.active_style_skill = {
      skill_run_id: "style-run-original",
      skill_id: "cinematic-poetic-realism",
      skill_version: "1.0.0",
      title: "Cinematic Poetic Realism",
      summary: "A restrained cinematic treatment.",
      category: "cinematic-narrative",
      creative_direction_snapshot_id: "direction-original",
    };
    const changedWorkflow = workflow();
    changedWorkflow.active_style_skill = {
      ...originalWorkflow.active_style_skill,
      skill_run_id: "style-run-new",
      creative_direction_snapshot_id: "direction-new",
    };
    api.submitAgentCanvasChatMessage
      .mockRejectedValueOnce({ code: "agent_runtime_unavailable", message: "Try again." })
      .mockResolvedValueOnce({
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        message_id: "message-retry",
        turn_id: "turn-retry",
        status: "queued",
        events_cursor: 6,
      });
    const { result, rerender } = renderHook(
      ({ currentWorkflow }) => useAgentCanvasChat({
        workflow: currentWorkflow,
        chatRevision: 0,
        chatEvents: [],
      }),
      { initialProps: { currentWorkflow: originalWorkflow } },
    );

    await act(async () => {
      await result.current.actions.submit({
        text: "Keep this exact treatment.",
        mentionedNodeIds: [],
        mentionedImageAssetIds: [],
      });
    });
    const failedDraft = result.current.state.failedDraft;
    expect(failedDraft).toMatchObject({ videoSkillRunId: "style-run-original" });

    rerender({ currentWorkflow: changedWorkflow });
    await act(async () => {
      await result.current.actions.submit(failedDraft!);
    });

    const firstCall = api.submitAgentCanvasChatMessage.mock.calls[0];
    const retryCall = api.submitAgentCanvasChatMessage.mock.calls[1];
    expect(retryCall[1]).toMatchObject({ video_skill_run_id: "style-run-original" });
    expect(retryCall[2]).toBe(firstCall[2]);
  });

  it("hydrates the durable guidance session, actions, and proposal card", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      guidanceSession: {
        session_id: "guidance-1",
        workflow_id: "workflow-1",
        status: "active",
        goal: {
          requested_output: "video",
          delivery_scope: "generated_media",
          summary: "Create a product film.",
          explicit_constraints: {},
        },
        creative_authority: {
          authority: "user",
          source: "explicit_user",
          decided_at_turn_id: "turn-authority-1",
          revision: 1,
        },
        current_checkpoint: null,
        narrative_direction: null,
        element_decisions: [],
        current_topic_id: "topic-character",
        topics: [{
          topic_id: "topic-character",
          topic_kind: "character",
          title: "Lead character",
          status: "proposed",
          capability_id: "character_design",
          capability_display_name: "Character Designer",
          related_node_ids: [],
          source_proposal_id: "proposal-1",
          revision: 1,
        }],
        active_proposal_id: "proposal-1",
        active_style_skill_run_id: null,
        completion: {
          authoring: "not_ready",
          delivery: "not_ready",
          editing_preparation: "not_ready",
          editing_node_id: null,
          matching_node_ids: [],
          matching_asset_ids: [],
        },
        journey: {
          policy_version: "fixed_ad_production_v2",
          stage: "scene",
          stage_status: "waiting_user",
          stage_revision: 4,
          decisions: [],
          active_occurrence_id: null,
          active_action: null,
          suspended_action: null,
          transition_evidence: [],
        },
        revision: 7,
        updated_at: "2026-08-04T10:00:00Z",
      },
      current_session_actions: [{
        action_id: "action-stop",
        logical_key: "stop:guidance-1:7",
        action: "stop_guidance",
        state: "pending",
        creating_turn_id: "turn-1",
        expected_session_revision: 7,
        label: "Stop guidance",
        workflow_id: "workflow-1",
        confirmation_required: true,
        reason: "Keep the current drafts and stop planning.",
      }],
      items: [{
        item_type: "proposal_pointer",
        proposal_id: "proposal-1",
        sequence: 3,
        created_at: "2026-08-04T10:00:00Z",
      }],
      next_cursor: 3,
    }));
    api.agentCanvasProposal.mockResolvedValue({
      proposal_id: "proposal-1",
      workflow_id: "workflow-1",
      turn_id: "turn-1",
      video_skill_run_id: null,
      topic_id: "topic-character",
      creative_direction_snapshot_id: null,
      proposal_revision: 1,
      source_proposal_id: null,
      proposal_kind: "character",
      capability_id: "character_design",
      capability_display_name: "Character Designer",
      options: [{
        option_id: "option-1",
        title: "Hero",
        public_summary: "Editorial lead",
        key_decisions: ["Confident posture"],
      }],
      proposed_references: [],
      target_node_id: null,
      target_node_revision: null,
      proposal_purpose: null,
      availability: "open",
      application_count: 0,
      latest_application: null,
      materialization: null,
      guidance_session_id: "guidance-1",
      guidance_session_revision: 7,
      actions: [descriptor("select_option")],
      created_at: "2026-08-04T10:00:00Z",
      updated_at: "2026-08-04T10:00:00Z",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(result.current.state.guidanceSession).toMatchObject({
      session_id: "guidance-1",
      revision: 7,
    });
    expect(result.current.state.currentSessionActions).toEqual([
      expect.objectContaining({ action: "stop_guidance" }),
    ]);
    expect(result.current.state.items[0]).toMatchObject({
      item_type: "proposal",
      proposal: { proposal_id: "proposal-1" },
    });
  });

  it("keeps durable Agent Document references in the restored timeline", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "agent_document",
        document_id: "document-storyboard-1",
        document_kind: "storyboard_production_plan",
        revision: 2,
        content_digest: "sha256:storyboard-plan",
        title: "Storyboard production plan",
        sequence: 4,
        created_at: "2026-08-04T10:00:00Z",
      }],
      next_cursor: 4,
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(result.current.state.items).toEqual([
      expect.objectContaining({
        item_type: "agent_document",
        document_id: "document-storyboard-1",
        revision: 2,
      }),
    ]);
  });

  it("hydrates and submits a decision bundle with its backend revision", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "decision_bundle_pointer",
        bundle_id: "bundle-1",
        sequence: 4,
        created_at: "2026-08-10T00:00:00Z",
      }],
      next_cursor: 4,
    }));
    api.agentCanvasDecisionBundle.mockResolvedValue({
      bundle_id: "bundle-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      source_turn_id: "turn-1",
      replacement_bundle_id: null,
      status: "open",
      revision: 4,
      title: "Creative decisions",
      introduction: "Choose a mood.",
      questions: [],
      answers: [],
      requirement_revision_no: null,
      created_at: "2026-08-10T00:00:00Z",
      updated_at: "2026-08-10T00:00:00Z",
      closed_at: null,
    });
    api.actOnAgentCanvasDecisionBundle.mockResolvedValue({
      workflow_id: "workflow-1",
      bundle_id: "bundle-1",
      status: "skipped",
      revision: 5,
      requirement_revision_no: 3,
      turn_id: "turn-bundle-1",
      events_cursor: 8,
      replayed: false,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(result.current.state.items[0]).toMatchObject({
      item_type: "decision_bundle",
      decision_bundle: { bundle_id: "bundle-1", revision: 4 },
    });

    await act(async () => {
      await result.current.actions.actOnDecisionBundle("bundle-1", {
        action: "skip_bundle",
        expected_revision: 4,
      });
    });

    expect(api.actOnAgentCanvasDecisionBundle).toHaveBeenCalledWith(
      "workflow-1",
      "bundle-1",
      { action: "skip_bundle", expected_revision: 4 },
      expect.stringContaining("decision-bundle-skip_bundle"),
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
  });

  it("reuses pointer hydration while refreshing the same timeline twice", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [
        {
          item_type: "proposal_pointer",
          proposal_id: "proposal-cache-1",
          sequence: 1,
          created_at: "2026-08-20T00:00:00Z",
        },
        {
          item_type: "decision_bundle_pointer",
          bundle_id: "bundle-cache-1",
          sequence: 2,
          created_at: "2026-08-20T00:00:01Z",
        },
        {
          item_type: "expert_activity",
          activity_id: "activity-cache-1",
          turn_id: "turn-cache-1",
          capability_id: "scene_design",
          capability_display_name: "Scene Designer",
          status: "completed",
          sequence: 3,
          started_at: "2026-08-20T00:00:02Z",
          finished_at: "2026-08-20T00:00:03Z",
          message: null,
          error_code: null,
          elapsed_ms: 1_000,
          attempt_stage: "initial",
          retryable: false,
          validation_paths: [],
          suggested_actions: [],
          completion_mode: null,
          warning_code: null,
        },
        {
          item_type: "expert_activity",
          activity_id: "activity-cache-failed-1",
          turn_id: "turn-cache-failed-1",
          capability_id: "storyboard_design",
          capability_display_name: "Storyboard Artist",
          status: "failed",
          sequence: 4,
          started_at: "2026-08-20T00:00:04Z",
          finished_at: "2026-08-20T00:00:05Z",
          message: null,
          error_code: "provider_error",
          elapsed_ms: 1_000,
          attempt_stage: "initial",
          retryable: true,
          validation_paths: [],
          suggested_actions: [],
          completion_mode: null,
          warning_code: null,
        },
      ],
      next_cursor: 4,
    }));
    api.agentCanvasProposal.mockResolvedValue({ proposal_id: "proposal-cache-1" });
    api.agentCanvasDecisionBundle.mockResolvedValue({ bundle_id: "bundle-cache-1" });
    api.agentCanvasChatTurn.mockImplementation((_workflowId: string, turnId: string) => Promise.resolve({
      turn_id: turnId,
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: turnId === "turn-cache-failed-1" ? "failed" : "completed",
      turn_kind: "capability",
      request: {},
      error_code: turnId === "turn-cache-failed-1" ? "provider_error" : null,
      error_message: turnId === "turn-cache-failed-1" ? "Provider request failed." : null,
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      created_at: "2026-08-20T00:00:02Z",
      updated_at: "2026-08-20T00:00:03Z",
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
      await result.current.actions.refresh();
      await Promise.resolve();
    });

    expect(api.agentCanvasProposal).toHaveBeenCalledOnce();
    expect(api.agentCanvasDecisionBundle).toHaveBeenCalledOnce();
    expect(api.agentCanvasChatTurn).toHaveBeenCalledTimes(2);
    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-cache-1");
    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-cache-failed-1");
    expect(result.current.state.timelineRecovery).toBeNull();
  });

  it("coalesces refreshes that arrive while the timeline request is in flight", async () => {
    const resolvers: Array<(timeline: AgentCanvasChatViewTimelineV2) => void> = [];
    api.agentCanvasChatTimeline.mockImplementation(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    let third: Promise<void> | undefined;
    await act(async () => {
      first = result.current.actions.refresh();
      second = result.current.actions.refresh();
      third = result.current.actions.refresh();
      expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(1);
      resolvers[0]?.(emptyTimeline());
      for (let attempt = 0; attempt < 5 && resolvers.length < 2; attempt += 1) {
        await Promise.resolve();
      }
      expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(2);
      resolvers[1]?.(emptyTimeline());
      await Promise.all([first, second, third]);
    });

    expect(api.agentCanvasChatTimeline).toHaveBeenCalledTimes(2);
  });

  it("keeps successful capability hydration when a sibling turn lookup fails", async () => {
    const activity = (turnId: string, sequence: number) => ({
      item_type: "expert_activity" as const,
      activity_id: `activity-${turnId}`,
      turn_id: turnId,
      capability_id: "scene_design",
      capability_display_name: "Scene Designer",
      status: "completed" as const,
      sequence,
      started_at: "2026-08-20T00:00:02Z",
      finished_at: "2026-08-20T00:00:03Z",
      message: null,
      error_code: null,
      elapsed_ms: 1_000,
      attempt_stage: "initial" as const,
      retryable: false,
      validation_paths: [],
      suggested_actions: [],
      completion_mode: null,
      warning_code: null,
    });
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [activity("turn-success-1", 1), activity("turn-retry-1", 2)],
      next_cursor: 2,
    }));
    let retryAttempts = 0;
    api.agentCanvasChatTurn.mockImplementation((_workflowId: string, turnId: string) => {
      if (turnId === "turn-retry-1" && retryAttempts++ === 0) {
        return Promise.reject(new Error("temporary turn lookup failure"));
      }
      return Promise.resolve({
        turn_id: turnId,
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        status: "completed",
        turn_kind: "capability",
        request: {},
        error_code: null,
        error_message: null,
        creation_mode: null,
        guidance_session_revision: null,
        continuation: null,
        created_at: "2026-08-20T00:00:02Z",
        updated_at: "2026-08-20T00:00:03Z",
      });
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.state.turnsById["turn-success-1"]?.status).toBe("completed");
    expect(result.current.state.turnsById["turn-retry-1"]).toBeUndefined();

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.agentCanvasChatTurn).toHaveBeenCalledTimes(3);
    expect(result.current.state.turnsById["turn-retry-1"]?.status).toBe("completed");
  });

  it("hydrates an unresolved structured user message Turn without creating Timeline recovery", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "message",
        message_kind: "conversation",
        message_id: "user-message-failed-1",
        conversation_id: "conversation-1",
        speaker: "user",
        text: "Create a calm product film.",
        linked_node_ids: [],
        script_node_id: null,
        proposal_id: null,
        capability_id: null,
        metadata: { turn_id: "turn-message-failed-1" },
        sequence: 1,
        created_at: "2026-09-03T10:00:00Z",
      }],
      next_cursor: 1,
    }));
    const failedTurn = {
      turn_id: "turn-message-failed-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "failed",
      turn_kind: "message",
      request: {},
      error_code: "agent_runtime_unavailable",
      error_message: "The configured agent runtime is unavailable.",
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      retry_of_turn_id: null,
      retry_attempt_no: 0,
      retryable: true,
      operation_stage: "failed",
      operation_failure: null,
      created_at: "2026-09-03T10:00:00Z",
      updated_at: "2026-09-03T10:00:01Z",
    };
    let deliver!: () => void;
    api.agentCanvasChatTurn.mockImplementation(() => new Promise(resolve => { deliver = () => resolve(failedTurn); }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-message-failed-1");
    expect(result.current.state.agentWorking).toBe(true);
    await act(async () => { deliver(); });
    expect(result.current.state.agentWorking).toBe(false);
    expect(result.current.state.turnsById["turn-message-failed-1"]?.status).toBe("failed");
    expect(result.current.state.timelineRecovery).toBeNull();
  });

  it("hydrates an unmatched Agent Turn so retry lineage survives Timeline reload", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [
        {
          item_type: "message",
          message_kind: "conversation",
          message_id: "user-message-original",
          conversation_id: "conversation-1",
          speaker: "user",
          text: "Create a calm product film.",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          capability_id: null,
          metadata: { turn_id: "turn-original" },
          sequence: 1,
          created_at: "2026-09-03T10:00:00Z",
        },
        {
          item_type: "message",
          message_kind: "conversation",
          message_id: "agent-message-retry",
          conversation_id: "conversation-1",
          speaker: "adcraft_video_agent",
          text: "The retried response completed.",
          linked_node_ids: [],
          script_node_id: null,
          proposal_id: null,
          capability_id: null,
          metadata: { turn_id: "turn-retry" },
          sequence: 2,
          created_at: "2026-09-03T10:00:02Z",
        },
      ],
      next_cursor: 2,
    }));
    api.agentCanvasChatTurn.mockImplementation((_workflowId: string, turnId: string) => Promise.resolve({
      turn_id: turnId,
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: turnId === "turn-retry" ? "completed" : "failed",
      turn_kind: "message",
      request: {},
      error_code: turnId === "turn-retry" ? null : "agent_runtime_unavailable",
      error_message: turnId === "turn-retry" ? null : "The Agent runtime was unavailable.",
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      retry_of_turn_id: turnId === "turn-retry" ? "turn-original" : null,
      retry_attempt_no: turnId === "turn-retry" ? 1 : 0,
      retryable: turnId !== "turn-retry",
      operation_stage: turnId === "turn-retry" ? "completed" : "failed",
      operation_failure: null,
      created_at: "2026-09-03T10:00:00Z",
      updated_at: "2026-09-03T10:00:02Z",
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-original");
    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-retry");
    expect(result.current.state.turnsById["turn-retry"]?.retry_of_turn_id).toBe("turn-original");
  });

  it("limits concurrent historical message Turn hydration", async () => {
    const unresolvedMessages = Array.from({ length: 10 }, (_, index) => ({
      item_type: "message" as const,
      message_kind: "conversation" as const,
      message_id: `user-message-${index}`,
      conversation_id: "conversation-1",
      speaker: "user" as const,
      text: `Request ${index}`,
      linked_node_ids: [],
      script_node_id: null,
      proposal_id: null,
      capability_id: null,
      metadata: { turn_id: `turn-message-${index}` },
      sequence: index + 1,
      created_at: "2026-09-03T10:00:00Z",
    }));
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: unresolvedMessages,
      next_cursor: unresolvedMessages.length,
    }));
    api.agentCanvasChatTurn.mockImplementation(() => new Promise(() => {}));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTurn).toHaveBeenCalledTimes(4);
  });

  it("reuses proposal data without retaining stale pointer placement metadata", async () => {
    let pointerSequence = 1;
    api.agentCanvasChatTimeline.mockImplementation(() => Promise.resolve(emptyTimeline({
      items: [{
          item_type: "proposal_pointer",
          proposal_id: "proposal-moving-1",
          sequence: pointerSequence,
          created_at: pointerSequence === 1
            ? "2026-08-20T00:00:00Z"
            : "2026-08-20T00:05:00Z",
      }],
      next_cursor: pointerSequence,
    })));
    api.agentCanvasProposal.mockResolvedValue({ proposal_id: "proposal-moving-1" });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.refresh();
    });
    expect(result.current.state.items[0]?.sequence).toBe(1);
    pointerSequence = 8;
    await act(async () => {
      await result.current.actions.refresh();
    });

    expect(api.agentCanvasProposal).toHaveBeenCalledOnce();
    expect(result.current.state.items[0]).toMatchObject({
      item_type: "proposal",
      sequence: 8,
      created_at: "2026-08-20T00:05:00Z",
    });
  });

  it("invalidates mutable pointer payloads when the chat revision advances", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "proposal_pointer",
        proposal_id: "proposal-revision-1",
        sequence: 1,
        created_at: "2026-08-20T00:00:00Z",
      }],
      next_cursor: 1,
    }));
    api.agentCanvasProposal
      .mockResolvedValueOnce({ proposal_id: "proposal-revision-1", proposal_revision: 1 })
      .mockResolvedValue({ proposal_id: "proposal-revision-1", proposal_revision: 2 });
    const { result, rerender } = renderHook(
      ({ chatRevision }) => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision,
        chatEvents: [],
      }),
      { initialProps: { chatRevision: 0 } },
    );

    await act(async () => {
      await result.current.actions.refresh();
    });
    expect(api.agentCanvasProposal).toHaveBeenCalledOnce();

    rerender({ chatRevision: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });

    expect(api.agentCanvasProposal).toHaveBeenCalledTimes(2);
    expect(result.current.state.items[0]).toMatchObject({
      item_type: "proposal",
      proposal: { proposal_revision: 2 },
    });
  });

  it("accepts a queued proposal materialization turn without assuming a synchronous node", async () => {
    const select = descriptor("select_option", "action-select-1");
    const reference = {
      source_kind: "image_asset" as const,
      source_id: "asset-1",
      binding_kind: "image_reference" as const,
      input_role: "visual_reference" as const,
      required: true,
      display_order: 0,
      display_name: "Hero reference",
      media_type: "image" as const,
    };
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.selectProposal(
        { proposal_id: "proposal-1", availability: "open" },
        select,
        "option-1",
        [reference],
      );
    });

    expect(api.actOnAgentCanvasProposal).toHaveBeenCalledWith(
      "workflow-1",
      "proposal-1",
      {
        action_id: "action-select-1",
        expected_session_revision: 7,
        action: "select_option",
        option_id: "option-1",
        accepted_references: [reference],
      },
      expect.stringContaining("proposal-select-option"),
    );
    expect(api.actOnAgentCanvasProposal.mock.calls[0]?.[2]).not.toHaveProperty("generation_action");
    expect(api.actOnAgentCanvasProposal.mock.calls[0]?.[2]).not.toHaveProperty("position");
    expect(api.actOnAgentCanvasProposal).toHaveBeenCalledTimes(1);
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    expect(result.current.state.agentWorking).toBe(true);
    expect(result.current.state.submittedProposalIds).toEqual({ "proposal-1": true });

    await act(async () => {
      await result.current.actions.selectProposal(
        { proposal_id: "proposal-1", availability: "open" },
        select,
        "option-1",
        [reference],
      );
    });
    expect(api.actOnAgentCanvasProposal).toHaveBeenCalledTimes(1);
  });

  it("rejects applied and superseded proposals before issuing a selection request", async () => {
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.selectProposal(
        { proposal_id: "proposal-applied", availability: "applied" },
        descriptor("select_option"),
        "option-1",
        [],
      );
      await result.current.actions.selectProposal(
        { proposal_id: "proposal-superseded", availability: "superseded" },
        descriptor("select_option"),
        "option-1",
        [],
      );
    });

    expect(api.actOnAgentCanvasProposal).not.toHaveBeenCalled();
  });

  it("refreshes the action turn when a proposal materialization event arrives", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    const { rerender } = renderHook(({ chatEvents }) => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: chatEvents.length,
      chatEvents,
    }), { initialProps: { chatEvents: [] as CanvasRuntimeEventV2[] } });
    const event: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_started", "turn-materialization-1", 8),
      event_type: "proposal_materialization_started",
      payload: {
        proposal_id: "proposal-1",
        materialization_id: "materialization-1",
        option_id: "option-1",
      },
    };

    rerender({ chatEvents: [event] });
    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith("workflow-1", "turn-materialization-1");
  });

  it("hydrates the executable turn identified by guidance advance acceptance", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    const { rerender } = renderHook(({ chatEvents }) => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: chatEvents.length,
      chatEvents,
    }), { initialProps: { chatEvents: [] as CanvasRuntimeEventV2[] } });
    const acceptedEvent: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_started", "turn-guidance-executable-1", 9),
      event_type: "guidance_advance_accepted",
      payload: {
        command_turn_id: "turn-guidance-command-1",
        executable_turn_id: "turn-guidance-executable-1",
      },
    };

    rerender({ chatEvents: [acceptedEvent] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.agentCanvasChatTurn).toHaveBeenCalledWith(
      "workflow-1",
      "turn-guidance-executable-1",
    );
  });

  it("revises options with the backend action id and expected session revision", async () => {
    const revise = descriptor("revise_options", "action-revise-1");
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.reviseProposal("proposal-1", revise, "Make it warmer.");
    });

    expect(api.actOnAgentCanvasProposal).toHaveBeenCalledWith(
      "workflow-1",
      "proposal-1",
      {
        action_id: "action-revise-1",
        expected_session_revision: 7,
        action: "revise_options",
        instruction: "Make it warmer.",
      },
      expect.stringContaining("proposal-revise-options"),
    );
  });

  it.each(["defer_topic", "exclude_element", "delegate_choice"] as const)(
    "applies the %s descriptor without turning its label into chat text",
    async (action) => {
      const proposalAction = descriptor(action);
      const { result } = renderHook(() => useAgentCanvasChat({
        workflow: workflow(),
        chatRevision: 0,
        chatEvents: [],
      }));

      await act(async () => {
        await result.current.actions.applyProposalAction("proposal-1", proposalAction);
      });

      expect(api.actOnAgentCanvasProposal).toHaveBeenCalledWith(
        "workflow-1",
        "proposal-1",
        {
          action_id: proposalAction.action_id,
          expected_session_revision: 7,
          action,
        },
        expect.stringContaining(`proposal-${action.replaceAll("_", "-")}`),
      );
      expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    },
  );

  it("reuses a superseded direction with the descriptor's stable option and session revision", async () => {
    const reuse = {
      ...descriptor("reuse_direction", "action-reuse-direction-1"),
      option_id: "option-superseded-1",
    };
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.applyProposalAction("proposal-1", reuse);
    });

    expect(api.actOnAgentCanvasProposal).toHaveBeenCalledWith(
      "workflow-1",
      "proposal-1",
      {
        action_id: "action-reuse-direction-1",
        expected_session_revision: 7,
        action: "reuse_direction",
        option_id: "option-superseded-1",
      },
      expect.stringContaining("proposal-reuse-direction"),
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
  });

  it("revises a superseded direction with its stable option identity", async () => {
    const revise = {
      ...descriptor("revise_direction", "action-revise-direction-1"),
      option_id: "option-superseded-1",
    };
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.reviseProposal(
        "proposal-1",
        revise,
        "Keep the same direction but simplify the setting.",
      );
    });

    expect(api.actOnAgentCanvasProposal).toHaveBeenCalledWith(
      "workflow-1",
      "proposal-1",
      {
        action_id: "action-revise-direction-1",
        expected_session_revision: 7,
        action: "revise_direction",
        option_id: "option-superseded-1",
        instruction: "Keep the same direction but simplify the setting.",
      },
      expect.stringContaining("proposal-revise-direction"),
    );
  });

  it("retries an accepted failed turn without creating a duplicate user message", async () => {
    api.retryAgentCanvasChatTurn.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      turn_id: "turn-retry-1",
      status: "queued",
      events_cursor: 8,
      retry_of_turn_id: "turn-failed-1",
      retry_attempt_no: 2,
      replayed: false,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.retryCapabilityActivity({
        item_type: "expert_activity",
        activity_id: "activity-failed-1",
        turn_id: "turn-failed-1",
        capability_id: "scene_design",
        capability_display_name: "Scene Designer",
        status: "failed",
        sequence: 4,
        started_at: "2026-08-07T01:00:00Z",
        finished_at: "2026-08-07T01:07:00Z",
        message: "The request timed out.",
        error_code: "agent_deadline_exceeded",
        elapsed_ms: 420000,
        attempt_stage: "transport_retry",
        retryable: true,
        actionable_failure: {
          failure_class: "transient",
          retry_scope: "turn",
          user_action: "retry",
          retryable: true,
        },
        validation_paths: [],
        suggested_actions: ["retry", "revise_request"],
        completion_mode: null,
        warning_code: null,
      });
    });

    expect(api.retryAgentCanvasChatTurn).toHaveBeenCalledWith(
      "workflow-1",
      "turn-failed-1",
      {
        expected_session_revision: 0,
        expected_workflow_revision: 1,
      },
      expect.stringContaining("chat-turn-retry-turn-failed-1"),
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
  });

  it("retries a failed Proposal materialization through its authoritative child Turn", async () => {
    api.retryAgentCanvasChatTurn.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      turn_id: "turn-materialization-retry-1",
      status: "queued",
      events_cursor: 9,
      retry_of_turn_id: "turn-materialization-1",
      retry_attempt_no: 2,
      replayed: false,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.retryProposalMaterialization({
        materialization_id: "materialization-1",
        option_id: "option-1",
        turn_id: "turn-materialization-1",
        status: "failed",
        attempt_no: 1,
        retryable: true,
        error: {
          code: "capability_materialization_failed",
          message: "Draft creation failed.",
          actionable_failure: {
            failure_class: "transient",
            retry_scope: "turn",
            user_action: "retry",
            retryable: true,
          },
        },
        created_at: "2026-08-18T00:00:00Z",
        updated_at: "2026-08-18T00:00:01Z",
      });
    });

    expect(api.retryAgentCanvasChatTurn).toHaveBeenCalledWith(
      "workflow-1",
      "turn-materialization-1",
      {
        expected_session_revision: 0,
        expected_workflow_revision: 1,
      },
      expect.stringContaining("chat-turn-retry-turn-materialization-1"),
    );
    expect(api.submitAgentCanvasChatMessage).not.toHaveBeenCalled();
    expect(api.actOnAgentCanvasProposal).not.toHaveBeenCalled();
  });

  it("does not route legacy retryable or non-turn scopes through Turn Retry", async () => {
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));
    const activity = {
      item_type: "expert_activity" as const,
      activity_id: "activity-failed-scope",
      turn_id: "turn-failed-scope",
      capability_id: "scene_design" as const,
      capability_display_name: "Scene Designer",
      status: "failed" as const,
      sequence: 4,
      started_at: "2026-08-07T01:00:00Z",
      finished_at: "2026-08-07T01:07:00Z",
      message: "Preparation failed.",
      error_code: "node_prompt_preparation_failed",
      elapsed_ms: 420000,
      attempt_stage: "initial" as const,
      retryable: true,
      validation_paths: [],
      suggested_actions: ["retry" as const],
      completion_mode: null,
      warning_code: null,
    };

    await act(async () => {
      expect(await result.current.actions.retryCapabilityActivity(activity)).toBe(false);
      expect(await result.current.actions.retryCapabilityActivity({
        ...activity,
        actionable_failure: {
          failure_class: "transient",
          retry_scope: "prompt_preparation",
          user_action: "retry",
          retryable: true,
        },
      })).toBe(false);
    });

    expect(api.retryAgentCanvasChatTurn).not.toHaveBeenCalled();
  });

  it("refreshes the canonical workflow and session after a stale turn retry", async () => {
    api.retryAgentCanvasChatTurn.mockRejectedValue({
      code: "chat_turn_retry_stale",
      message: "The failed turn snapshot is stale.",
    });
    const onWorkflowRefresh = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
      onWorkflowRefresh,
    }));

    await act(async () => {
      await result.current.actions.retryCapabilityActivity({
        item_type: "expert_activity",
        activity_id: "activity-failed-2",
        turn_id: "turn-failed-2",
        capability_id: "scene_design",
        capability_display_name: "Scene Designer",
        status: "failed",
        sequence: 5,
        started_at: "2026-08-07T01:00:00Z",
        finished_at: "2026-08-07T01:07:00Z",
        message: "The request timed out.",
        error_code: "agent_deadline_exceeded",
        elapsed_ms: 420000,
        attempt_stage: "transport_retry",
        retryable: true,
        actionable_failure: {
          failure_class: "transient",
          retry_scope: "turn",
          user_action: "retry",
          retryable: true,
        },
        validation_paths: [],
        suggested_actions: ["retry"],
        completion_mode: null,
        warning_code: null,
      });
    });

    expect(onWorkflowRefresh).toHaveBeenCalledOnce();
    expect(result.current.state.notice).toContain("latest state");
  });

  it("keeps a Turn retry failure local instead of creating Timeline recovery", async () => {
    api.retryAgentCanvasChatTurn.mockRejectedValue(new Error("retry service unavailable"));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.retryTurn({
        turn_id: "turn-failed-message",
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        status: "failed",
        turn_kind: "message",
        request: {},
        error_code: "agent_runtime_unavailable",
        error_message: "The Agent runtime is unavailable.",
        creation_mode: null,
        guidance_session_revision: null,
        continuation: null,
        retry_of_turn_id: null,
        retry_attempt_no: 0,
        retryable: true,
        actionable_failure: {
          failure_class: "external",
          retry_scope: "turn",
          user_action: "retry",
          retryable: true,
        },
        operation_stage: "failed",
        operation_failure: null,
        created_at: "2026-09-03T10:00:00Z",
        updated_at: "2026-09-03T10:00:01Z",
      });
    });

    expect(result.current.state.timelineRecovery).toBeNull();
    expect(result.current.state.notice).toBe("The failed response could not be retried. Try again when ready.");
  });

  it("restores an in-progress retry relationship from persisted capability turns", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [
        {
          item_type: "expert_activity",
          activity_id: "activity-original",
          turn_id: "turn-original",
          capability_id: "scene_design",
          capability_display_name: "Scene Designer",
          status: "failed",
          sequence: 1,
          started_at: "2026-08-11T10:00:00Z",
          finished_at: "2026-08-11T10:00:03Z",
          message: "The provider timed out.",
          error_code: "agent_deadline_exceeded",
          elapsed_ms: 3000,
          attempt_stage: "initial",
          retryable: true,
          validation_paths: [],
          suggested_actions: ["retry"],
          completion_mode: null,
          warning_code: null,
        },
        {
          item_type: "expert_activity",
          activity_id: "activity-retry",
          turn_id: "turn-retry",
          capability_id: "scene_design",
          capability_display_name: "Scene Designer",
          status: "working",
          sequence: 2,
          started_at: "2026-08-11T10:01:00Z",
          finished_at: null,
          message: null,
          error_code: null,
          elapsed_ms: null,
          attempt_stage: "transport_retry",
          retryable: false,
          validation_paths: [],
          suggested_actions: [],
          completion_mode: null,
          warning_code: null,
        },
      ],
    }));
    api.agentCanvasChatTurn.mockImplementation((_workflowId: string, turnId: string) => Promise.resolve({
      turn_id: turnId,
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: turnId === "turn-retry" ? "running" : "failed",
      turn_kind: "capability",
      request: {},
      error_code: turnId === "turn-retry" ? null : "agent_deadline_exceeded",
      error_message: turnId === "turn-retry" ? null : "The provider timed out.",
      creation_mode: null,
      guidance_session_revision: 8,
      continuation: null,
      retry_of_turn_id: turnId === "turn-retry" ? "turn-original" : null,
      retry_attempt_no: turnId === "turn-retry" ? 2 : 1,
      retryable: turnId !== "turn-retry",
      operation_stage: turnId === "turn-retry" ? "validating" : "failed",
      operation_failure: null,
      created_at: "2026-08-11T10:00:00Z",
      updated_at: "2026-08-11T10:01:00Z",
    }));
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.state.retryingSourceTurnIds).toEqual({
      "turn-original": "turn-retry",
    });
    expect(result.current.state.turnsById["turn-retry"]?.operation_stage).toBe("validating");
  });

  it("keeps a durable terminal capability state when an older live event is still buffered", async () => {
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [{
        item_type: "expert_activity",
        activity_id: "activity-scene-1",
        turn_id: "turn-scene-1",
        capability_id: "scene_design",
        capability_display_name: "Scene Designer",
        status: "completed",
        sequence: 12,
        started_at: "2026-08-07T01:00:00Z",
        finished_at: "2026-08-07T01:01:00Z",
        message: null,
        error_code: null,
        elapsed_ms: 60_000,
        attempt_stage: "initial",
        retryable: false,
        validation_paths: [],
        suggested_actions: [],
        completion_mode: null,
        warning_code: null,
      }],
    }));
    const staleWorkingEvent: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_started", "turn-scene-1", 2),
      event_type: "expert_activity_started",
      payload: {
        activity_id: "activity-scene-1",
        capability_id: "scene_design",
        capability_display_name: "Scene Designer",
      },
    };
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [staleWorkingEvent],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    expect(result.current.state.items).toEqual([
      expect.objectContaining({
        item_type: "expert_activity",
        activity_id: "activity-scene-1",
        status: "completed",
      }),
    ]);
  });

  it("does not let replayed SSE projections override authoritative presentation items", async () => {
    const completedActivity = {
      item_type: "expert_activity" as const,
      activity_id: "activity-scene-1",
      turn_id: "turn-scene-1",
      capability_id: "scene_design" as const,
      capability_display_name: "Scene Designer",
      status: "completed" as const,
      sequence: 12,
      started_at: "2026-08-07T01:00:00Z",
      finished_at: "2026-08-07T01:01:00Z",
      message: "The localized result is ready.",
      error_code: null,
      elapsed_ms: 60_000,
      attempt_stage: "initial" as const,
      retryable: false,
      validation_paths: [],
      suggested_actions: [],
      completion_mode: null,
      warning_code: null,
    };
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline({
      items: [completedActivity],
      presentationItems: [{
        presentation_key: "activity:activity-scene-1",
        presentation_revision: 4,
        source_entry_ids: ["activity-scene-1"],
        message_key: "capability.completed",
        message_args: {},
        response_locale: "en-US",
        item: completedActivity,
      }],
    }));
    const replayedFailure: CanvasRuntimeEventV2 = {
      ...turnEvent("agent_turn_failed", "turn-scene-1", 999),
      event_type: "expert_activity_failed",
      payload: {
        activity_id: "activity-scene-1",
        capability_id: "scene_design",
        capability_display_name: "Scene Designer",
        error_code: "stale_replay",
        error_message: "A replayed event must not replace the Timeline winner.",
      },
    };
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [replayedFailure],
    }));

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    expect(result.current.state.items).toEqual([
      expect.objectContaining({
        item_type: "expert_activity",
        status: "completed",
        message: "The localized result is ready.",
      }),
    ]);
  });

  it("preserves the proposal card and refreshes guidance after a revision conflict", async () => {
    api.actOnAgentCanvasProposal.mockRejectedValue({
      code: "guidance_revision_conflict",
      message: "The guidance session changed.",
    });
    api.agentCanvasChatTimeline.mockResolvedValue(emptyTimeline());
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.selectProposal(
        { proposal_id: "proposal-1", availability: "open" },
        descriptor("select_option"),
        "option-1",
        [],
      );
    });

    expect(result.current.state.proposalIssues["proposal-1"]).toBe(
      "guidance_revision_conflict: The guidance session changed.",
    );
    expect(result.current.state.notice).toContain("latest guidance state");
    expect(api.agentCanvasChatTimeline).toHaveBeenCalled();
  });

  it("keeps overlapping submissions independent across completion and workflow switches", () => {
    const events: CanvasRuntimeEventV2[] = [];
    const { result, rerender } = renderHook(({ id }) => useAgentCanvasChat({
      workflow: workflow(id), chatRevision: 0, chatEvents: events,
    }), { initialProps: { id: "workflow-1" } });
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    let finishNew!: () => void;
    act(() => {
      finishFirst = result.current.actions.beginSubmission();
      finishSecond = result.current.actions.beginSubmission();
    });
    act(finishFirst);
    expect(result.current.state.agentWorking).toBe(true);
    rerender({ id: "workflow-2" });
    expect(result.current.state.agentWorking).toBe(false);
    act(() => { finishNew = result.current.actions.beginSubmission(); });
    act(finishSecond);
    expect(result.current.state.agentWorking).toBe(true);
    act(finishNew);
    expect(result.current.state.agentWorking).toBe(false);
  });

  it("shows work before a command is accepted and ignores acceptance from a previous workflow", async () => {
    const events: CanvasRuntimeEventV2[] = [];
    let accept!: (value: unknown) => void;
    api.actOnAgentCanvasCommandPlan.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const { result, rerender } = renderHook(({ id }) => useAgentCanvasChat({
      workflow: workflow(id), chatRevision: 0, chatEvents: events,
    }), { initialProps: { id: "workflow-1" } });
    let submission!: Promise<void>;
    act(() => { submission = result.current.actions.actOnCommandPlan("plan", "confirm"); });
    expect(result.current.state.agentWorking).toBe(true);
    rerender({ id: "workflow-2" });
    expect(result.current.state.agentWorking).toBe(false);
    await act(async () => {
      accept({ workflow_id: "workflow-1", turn_id: "old-turn" });
      await submission;
    });
    expect(result.current.state.agentWorking).toBe(false);
    expect(api.agentCanvasChatTurn).not.toHaveBeenCalled();
  });

  it("applies stop and resume guidance by stable action id", async () => {
    api.applyAgentCanvasGuidedAction.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: null,
      turn_id: "turn-guidance-action",
      status: "queued",
      events_cursor: 5,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));
    const stopAction: GuidanceSessionActionV2 = {
      action_id: "action-stop",
      logical_key: "guidance:stop:7",
      action: "stop_guidance",
      state: "pending",
      creating_turn_id: "turn-guidance-1",
      expected_session_revision: 7,
      label: "Stop guidance",
      workflow_id: "workflow-1",
      confirmation_required: false,
      reason: "Pause guided production.",
      authority: null,
    };

    await act(async () => {
      await result.current.actions.applyGuidedAction(stopAction);
    });

    expect(api.applyAgentCanvasGuidedAction).toHaveBeenCalledWith(
      "workflow-1",
      "action-stop",
      { confirmed: true },
      expect.stringContaining("guided-action"),
    );
  });

  it("resolves creative authority with the structured guided action contract", async () => {
    api.applyAgentCanvasGuidedAction.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: null,
      turn_id: "turn-authority-action",
      status: "queued",
      events_cursor: 6,
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));
    const authorityAction: GuidanceSessionActionV2 = {
      action_id: "action-authority-director",
      logical_key: "authority:director:8",
      action: "set_creative_authority",
      state: "pending",
      creating_turn_id: "turn-guidance-2",
      expected_session_revision: 8,
      label: "Take the lead",
      workflow_id: "workflow-1",
      confirmation_required: false,
      reason: "Let the Director choose the creative direction.",
      authority: "director",
    };

    await act(async () => {
      await result.current.actions.applyGuidedAction(authorityAction);
    });

    expect(api.applyAgentCanvasGuidedAction).toHaveBeenCalledWith(
      "workflow-1",
      "action-authority-director",
      {
        confirmed: true,
        action: "set_creative_authority",
        authority: "director",
        expected_session_revision: 8,
      },
      expect.stringContaining("guided-action"),
    );
  });

  it("retains an accepted failed Turn beside its structured user message", async () => {
    api.submitAgentCanvasChatMessage.mockResolvedValue({
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      message_id: "message-1",
      turn_id: "turn-1",
      status: "queued",
      events_cursor: 4,
    });
    api.agentCanvasChatTurn.mockResolvedValue({
      turn_id: "turn-1",
      workflow_id: "workflow-1",
      conversation_id: "conversation-1",
      status: "failed",
      turn_kind: "message",
      request: {},
      error_code: "agent_runtime_unavailable",
      error_message: "The configured agent runtime is unavailable.",
      creation_mode: null,
      guidance_session_revision: null,
      continuation: null,
      retry_of_turn_id: null,
      retry_attempt_no: 1,
      retryable: true,
      operation_stage: "failed",
      operation_failure: {
        code: "agent_runtime_unavailable",
        message: "The configured agent runtime is unavailable.",
        operation: "director_message",
        capability_id: null,
        attempt_stage: "initial",
        failure_stage: "provider",
        elapsed_ms: 1000,
        retryable: true,
        validation_paths: [],
        occurred_at: "2026-08-04T10:00:01Z",
      },
      created_at: "2026-08-04T10:00:00Z",
      updated_at: "2026-08-04T10:00:01Z",
    });
    const { result } = renderHook(() => useAgentCanvasChat({
      workflow: workflow(),
      chatRevision: 0,
      chatEvents: [],
    }));

    await act(async () => {
      await result.current.actions.submit({
        text: "Create a calm product film.",
        mentionedNodeIds: [],
        mentionedImageAssetIds: [],
      });
      await Promise.resolve();
    });

    expect(result.current.state.timelineRecovery).toBeNull();
    expect(result.current.state.failedDraft).toBeNull();
    expect(result.current.state.turnsById["turn-1"]?.status).toBe("failed");
    expect(result.current.state.items).toContainEqual(expect.objectContaining({
      item_type: "message",
      message_id: "message-1",
      metadata: { turn_id: "turn-1" },
    }));
  });
});
