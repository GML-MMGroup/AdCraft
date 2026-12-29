import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AgentCanvasWorkflowV2,
  ChatMessageV2,
  CanvasRuntimeEventV2,
  GuidedInteractionV1,
} from "../../../types-v2.ts";

const fixture = vi.hoisted(() => ({
  chat: null as unknown as ReturnType<typeof createChatFixture>,
  context: null as unknown as ReturnType<typeof createContextFixture>,
}));

vi.mock("./useAgentCanvasChat.ts", () => ({
  useAgentCanvasChat: () => fixture.chat,
}));

vi.mock("./useComposerContext.ts", () => ({
  useComposerContext: () => fixture.context,
}));

import { AgentCanvasChatPanel } from "./AgentCanvasChatPanel.tsx";
import { normalizeBrandDecisionPanelV1 } from "../brand/brandDecisionNormalizers.ts";

function message(id: string, text: string): ChatMessageV2 {
  return {
    item_type: "message",
    message_kind: "conversation",
    message_id: id,
    conversation_id: "conversation-1",
    speaker: "adcraft_video_agent",
    text,
    linked_node_ids: [],
    script_node_id: null,
    proposal_id: null,
    capability_id: null,
    sequence: Number(id.at(-1)),
    created_at: "2026-08-27T05:00:00Z",
  };
}

function interaction(): GuidedInteractionV1 {
  return {
    interaction_id: "interaction-1",
    workflow_id: "workflow-1",
    session_id: "session-1",
    checkpoint_id: "checkpoint-1",
    kind: "clarification_questionnaire",
    status: "open",
    response_locale: "en-US",
    expected_session_revision: 3,
    revision: 2,
    title: "Choose duration",
    context: "Choose one duration.",
    content: {
      content_kind: "questionnaire",
      questions: [{
        question_id: "production_duration_seconds",
        prompt: "How long should the ad be?",
        input_kind: "single_select",
        options: [{
          option_id: "duration-30",
          title: "30 seconds",
          summary: "Balanced runtime.",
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
    submit_path: "/submit",
    created_at: "2026-08-27T05:00:00Z",
    updated_at: "2026-08-27T05:00:00Z",
  };
}

function createChatFixture() {
  return {
    state: {
      items: [message("message-1", "First answer."), message("message-2", "Second answer.")],
      guidedAnswerBubbles: [],
      guidanceSession: null,
      guidedInteraction: null,
      guidanceAwaiting: null,
      currentSessionActions: [],
      continuations: [],
      turnsById: {},
      retryingSourceTurnIds: {},
      loading: false,
      sending: false,
      agentWorking: false,
      postReadyCheckpoint: null,
      agentWaitingForModel: false,
      actingProposalId: null,
      actingDecisionBundleId: null,
      actingCommandPlanId: null,
      actingGuidedActionId: null,
      actingInteractionId: null,
      composerRecovery: null,
      timelineRecovery: null,
      workflowRecovery: null,
      guidedInteractionIssue: null,
      notice: null,
      proposalIssues: {},
      failedDraft: null,
    },
    actions: {
      refresh: vi.fn(),
      submit: vi.fn().mockResolvedValue(true),
      selectProposal: vi.fn(),
      reviseProposal: vi.fn(),
      applyProposalAction: vi.fn(),
      actOnCommandPlan: vi.fn(),
      applyGuidedAction: vi.fn(),
      actOnDecisionBundle: vi.fn(),
      submitGuidedInteraction: vi.fn(),
      retryCapabilityActivity: vi.fn(),
      retryProposalMaterialization: vi.fn(),
      retryTurn: vi.fn(),
      clearFailedDraft: vi.fn(),
      clearComposerRecovery: vi.fn(),
      clearTimelineRecovery: vi.fn(),
      clearWorkflowRecovery: vi.fn(),
      clearNotice: vi.fn(),
    },
  };
}

function createContextFixture() {
  return {
    view: {
      skill: { title: "Quiet Product Film", summary: "Restrained cinematography." },
      assets: [{
        assetId: "asset-1",
        displayName: "Hero image",
        mediaType: "image" as const,
        thumbnailUrl: "/preview/asset-1",
      }],
      nodes: [{ nodeId: "node-1", title: "Product Main", nodeType: "image" as const }],
      uploadState: "idle" as const,
    },
    selectedNodeIds: ["node-1"],
    selectedAssetIds: ["asset-1"],
    availableImageAssets: [{
      asset_id: "asset-1",
      display_name: "Hero image",
      media_type: "image",
    }],
    uploadIssue: null,
    actions: {
      toggleNode: vi.fn(),
      toggleAsset: vi.fn(),
      removeNode: vi.fn(),
      removeAsset: vi.fn(),
      upload: vi.fn(),
      clearMessageContext: vi.fn(),
      consumeSubmittedContext: vi.fn(),
      clearUploadIssue: vi.fn(),
    },
  };
}

const workflow = {
  workflow_id: "workflow-1",
  nodes: [{ node_id: "node-1", title: "Product Main", node_type: "image" }],
  assets: [],
  active_style_skill: { title: "Quiet Product Film" },
} as AgentCanvasWorkflowV2;

function renderPanel() {
  return render(
    <AgentCanvasChatPanel
      workflow={workflow}
      chatRevision={0}
      chatEvents={[]}
      onFocusNode={vi.fn()}
    />,
  );
}

describe("Agent Conversation Shell v2", () => {
  beforeEach(() => {
    fixture.chat = createChatFixture();
    fixture.context = createContextFixture();
  });

  afterEach(cleanup);

  it("orders Timeline, Decision Dock, Recovery, and Composer without a context tray", () => {
    fixture.chat.state.guidedInteraction = interaction();
    fixture.chat.state.composerRecovery = {
      scope: "composer",
      title: "Response could not be submitted",
      message: "Your message is still here. Try sending it again.",
      technicalDetail: "send_failed",
      action: "retry",
    };
    renderPanel();

    const panel = document.querySelector(".agent-chat")!;
    const timeline = panel.querySelector(".agent-chat__timeline-shell")!;
    const dock = panel.querySelector(".agent-chat__current-interaction")!;
    const recovery = panel.querySelector(":scope > .agent-chat__recovery")!;
    const contextTray = panel.querySelector(":scope > .agent-chat__context-tray");
    const composer = panel.querySelector(":scope > .agent-chat__composer")!;
    const follows = (left: Element, right: Element) => Boolean(
      left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING,
    );

    expect(follows(timeline, dock)).toBe(true);
    expect(follows(dock, recovery)).toBe(true);
    expect(contextTray).toBeNull();
    expect(follows(recovery, composer)).toBe(true);
  });

  it("places a submitted guided answer before later timeline content", () => {
    fixture.chat.state.items = [
      message("message-1", "Before the answer."),
      message("message-3", "The next step is ready."),
    ];
    fixture.chat.state.guidedAnswerBubbles = [{
      bubble_id: "guided-answer:interaction-1:production_duration_seconds",
      interaction_id: "interaction-1",
      question_id: "production_duration_seconds",
      label: "How long should the ad be?",
      value: "30 seconds",
      sequence: 2,
    }];
    renderPanel();

    const answer = screen.getByRole("article", { name: "Your guided answer" });
    const followUp = screen.getByText("The next step is ready.");

    expect(Boolean(answer.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const question = screen.getByRole("article", { name: "Agent question" });
    expect(question.textContent).toContain("How long should the ad be?");
    expect(Boolean(question.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const details = answer.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("How long should the ad be?");
    expect(screen.getByText("30 seconds")).toBeTruthy();
  });

  it.each([true, false])("replaces only the latest skill answer with a summary when early confirmation is %s", (earlyConfirmed) => {
    fixture.chat.state.guidedAnswerBubbles = ["skill-stack-early", "hypothesis", "adspec", "skill-stack"]
      .map((stage, index) => ({
        bubble_id: `answer-${stage}`,
        interaction_id: `interaction_workflow_brand_${stage}_${index + 1}_choice`,
        question_id: stage,
        label: `Choose ${stage}`,
        value: `Selected ${stage}`,
        sequence: index + 3,
      }));
    const decisions = normalizeBrandDecisionPanelV1({
      project_id: "project-1", workflow_id: workflow.workflow_id, mode: "brand", brand_name: "Brand",
      journey: { stage: "treatment", stage_revision: 5, stage_status: "waiting_user" },
      early_skills_confirmed: earlyConfirmed,
      skill_stack: { entries: [
        { skill_kind: "creative_method", skill_id: "ritual", title: "Private Ritual", selected: true },
        { skill_kind: "audiovisual_style", skill_id: "tvc", title: "Product TVC", selected: true },
      ] },
    });
    // Keep the submitted answers while the decisions read model is still loading.
    const view = renderPanel();
    expect(screen.getAllByRole("article", { name: "Your guided answer" })).toHaveLength(4);

    const confirmedPanel = <AgentCanvasChatPanel workflow={workflow} chatRevision={1}
      chatEvents={[]} onFocusNode={vi.fn()} brandDecisions={decisions} />;
    view.rerender(confirmedPanel);
    const expectSingleSkillReceipt = () => {
      const receipt = screen.getByRole("article", { name: "Your selections" });
      expect(receipt.querySelector("summary strong")?.textContent).toBe("Skill Stack");
      expect(receipt.textContent).toContain("Private Ritual");
      expect(receipt.textContent).toContain("Product TVC");
      expect(screen.getAllByRole("article", { name: "Your guided answer" })).toHaveLength(3);
      expect(screen.getByText("Selected skill-stack-early")).toBeTruthy();
      expect(screen.getByText("Choose skill-stack")).toBeTruthy();
      expect(screen.queryByText("Selected skill-stack")).toBeNull();
      expect(screen.getByText("Selected hypothesis")).toBeTruthy();
      expect(screen.getByText("Selected adspec")).toBeTruthy();
    };
    expectSingleSkillReceipt();
    // The same restored history must remain deduplicated on a fresh mount.
    view.unmount();
    render(confirmedPanel);
    expectSingleSkillReceipt();
  });

  it("places a failed message Turn directly after its source user message", () => {
    fixture.chat.state.items = [
      {
        ...message("message-1", "Create a calm product film."),
        speaker: "user",
        metadata: { turn_id: "turn-failed-1" },
        sequence: 1,
      },
      {
        ...message("message-2", "A later Agent update."),
        sequence: 2,
      },
    ];
    fixture.chat.state.turnsById = {
      "turn-failed-1": {
        turn_id: "turn-failed-1",
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        status: "failed",
        turn_kind: "message",
        request: {},
        error_code: "agent_runtime_unavailable",
        error_message: "The configured Agent runtime is unavailable.",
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
      },
    };

    renderPanel();

    const userMessage = screen.getByText("Create a calm product film.").closest("article")!;
    const failure = screen.getByRole("alert", { name: "Agent response failed" });
    const laterMessage = screen.getByText("A later Agent update.").closest("article")!;
    const follows = (left: Element, right: Element) => Boolean(
      left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(follows(userMessage, failure)).toBe(true);
    expect(follows(failure, laterMessage)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Retry failed Agent response" }));
    expect(fixture.chat.actions.retryTurn).toHaveBeenCalledWith(
      fixture.chat.state.turnsById["turn-failed-1"],
    );
  });

  it("disables duplicate retry while a failed message Turn is retrying", () => {
    fixture.chat.state.items = [{
      ...message("message-1", "Create a calm product film."),
      speaker: "user",
      metadata: { turn_id: "turn-failed-1" },
    }];
    fixture.chat.state.turnsById = {
      "turn-failed-1": {
        turn_id: "turn-failed-1",
        workflow_id: "workflow-1",
        conversation_id: "conversation-1",
        status: "failed",
        turn_kind: "message",
        request: {},
        error_code: "agent_runtime_unavailable",
        error_message: "The configured Agent runtime is unavailable.",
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
      },
    };
    fixture.chat.state.retryingSourceTurnIds = {
      "turn-failed-1": "turn-retry-1",
    };

    renderPanel();

    expect((screen.getByRole("button", {
      name: "Retry failed Agent response",
    }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Retrying…")).toBeTruthy();
  });

  it("optimistically hides the submitted interaction and restores it when submission fails", async () => {
    let finish!: (accepted: boolean) => void;
    fixture.chat.state.guidedInteraction = interaction();
    fixture.chat.actions.submitGuidedInteraction.mockImplementation(() => new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
    renderPanel();

    fireEvent.click(screen.getByRole("radio", { name: /30 seconds/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));

    expect(screen.queryByRole("button", { name: "Submit answers" })).toBeNull();
    expect(screen.queryByRole("status", { name: "Guided interaction submitted" })).toBeNull();
    expect(document.querySelector(".agent-chat__current-interaction--overlay[hidden]")).toBeTruthy();

    finish(false);
    await waitFor(() => expect(screen.getByRole("button", { name: "Submit answers" })).toBeTruthy());
    expect(screen.getByRole("radio", { name: /30 seconds/, checked: true })).toBeTruthy();
  });

  it("keeps the interaction hidden after acceptance until the authoritative interaction closes", async () => {
    let finish!: (accepted: boolean) => void;
    fixture.chat.state.guidedInteraction = interaction();
    fixture.chat.actions.submitGuidedInteraction.mockImplementation(() => new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
    const view = renderPanel();

    fireEvent.click(screen.getByRole("radio", { name: /30 seconds/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));
    finish(true);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Submit answers" })).toBeNull());
    expect(document.querySelector(".agent-chat__current-interaction--overlay[hidden]")).toBeTruthy();

    fixture.chat.state.guidedInteraction = null;
    view.rerender(
      <AgentCanvasChatPanel
        workflow={workflow}
        chatRevision={1}
        chatEvents={[]}
        onFocusNode={vi.fn()}
      />,
    );
    expect(screen.queryByRole("status", { name: "Guided interaction submitted" })).toBeNull();
    expect(document.querySelector(".agent-chat__current-interaction--overlay")).toBeNull();
  });

  it("restores the interaction when a later materialization failure event arrives", async () => {
    fixture.chat.state.guidedInteraction = interaction();
    fixture.chat.actions.submitGuidedInteraction.mockResolvedValue(true);
    const view = renderPanel();

    fireEvent.click(screen.getByRole("radio", { name: /30 seconds/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Submit answers" })).toBeNull());
    expect(document.querySelector(".agent-chat__current-interaction--overlay[hidden]")).toBeTruthy();

    const failedEvent = {
      workflow_id: "workflow-1",
      event_type: "proposal_materialization_failed",
      seq: 1,
      action_id: "interaction-1",
      payload: { interaction_id: "interaction-1" },
    } as unknown as CanvasRuntimeEventV2;
    view.rerender(
      <AgentCanvasChatPanel
        workflow={workflow}
        chatRevision={1}
        chatEvents={[failedEvent]}
        onFocusNode={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Submit answers" })).toBeTruthy());
    expect(screen.getByRole("radio", { name: /30 seconds/, checked: true })).toBeTruthy();
  });

  it("clears a sent draft immediately, restores it on failure and consumes context only after acceptance", async () => {
    let finish!: (accepted: boolean) => void;
    fixture.chat.actions.submit.mockImplementation(() => new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
    renderPanel();
    const textarea = screen.getByRole("textbox", { name: "Message AdCraft Video Agent" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Use these references." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(textarea.value).toBe("");
    expect(fixture.context.actions.clearMessageContext).not.toHaveBeenCalled();
    finish(false);
    await waitFor(() => expect(textarea.value).toBe("Use these references."));
    expect(fixture.chat.actions.submit).toHaveBeenCalledOnce();
    expect(screen.queryByText("Quiet Product Film")).toBeNull();
    expect(screen.queryByRole("region", { name: "Message context" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    finish(true);
    await waitFor(() => expect(fixture.context.actions.consumeSubmittedContext).toHaveBeenCalledWith({
      nodeIds: ["node-1"],
      assetIds: ["asset-1"],
    }));
    expect(textarea.value).toBe("");
  });

  it("submits the message and references without the active style title", async () => {
    renderPanel();
    const textarea = screen.getByRole("textbox", { name: "Message AdCraft Video Agent" });
    fireEvent.change(textarea, { target: { value: "Use the selected visual language." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(fixture.chat.actions.submit).toHaveBeenCalledWith(
      {
        text: "Use the selected visual language.",
        mentionedNodeIds: ["node-1"],
        mentionedImageAssetIds: ["asset-1"],
      },
    ));
  });

  it("preserves a newer draft while an earlier message is being accepted", async () => {
    let finish!: (accepted: boolean) => void;
    fixture.chat.actions.submit.mockImplementation(() => new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
    renderPanel();
    const textarea = screen.getByRole("textbox", { name: "Message AdCraft Video Agent" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Send this first." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    fireEvent.change(textarea, { target: { value: "Keep this as my next message." } });

    finish(true);
    await waitFor(() => expect(textarea.value).toBe("Keep this as my next message."));
    expect(fixture.context.actions.consumeSubmittedContext).toHaveBeenCalledWith({
      nodeIds: ["node-1"],
      assetIds: ["asset-1"],
    });
  });

  it("retries the failed request without erasing a newer composer draft", async () => {
    fixture.chat.state.composerRecovery = {
      scope: "composer",
      title: "Response could not be submitted",
      message: "Your message is still here. Try sending it again.",
      technicalDetail: "send_failed",
      action: "retry",
    };
    fixture.chat.state.failedDraft = {
      text: "Original failed request",
      mentionedNodeIds: ["node-1"],
      mentionedImageAssetIds: ["asset-1"],
      idempotencyKey: "message-key-1",
    };
    fixture.chat.actions.submit.mockResolvedValue(true);
    renderPanel();
    const textarea = screen.getByRole("textbox", { name: "Message AdCraft Video Agent" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "A newer unsent request" } });

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fixture.chat.actions.submit).toHaveBeenCalledWith(
      fixture.chat.state.failedDraft,
    ));
    expect(textarea.value).toBe("A newer unsent request");
    expect(fixture.context.actions.consumeSubmittedContext).toHaveBeenCalledWith({
      nodeIds: ["node-1"],
      assetIds: ["asset-1"],
    });
  });

  it("clears workflow recovery after all requested authority refreshes finish", async () => {
    fixture.chat.state.workflowRecovery = {
      scope: "workflow",
      title: "Agent workspace could not be refreshed",
      message: "Your current workspace state was preserved.",
      technicalDetail: "workflow_failed",
      action: "refresh",
    };
    const refreshWorkflow = vi.fn().mockResolvedValue(undefined);
    const refreshRuntime = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentCanvasChatPanel
        workflow={workflow}
        chatRevision={0}
        chatEvents={[]}
        onFocusNode={vi.fn()}
        onWorkflowRefresh={refreshWorkflow}
        onRuntimeRefresh={refreshRuntime}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(fixture.chat.actions.clearWorkflowRecovery).toHaveBeenCalledOnce());
    expect(fixture.chat.actions.refresh).toHaveBeenCalledOnce();
    expect(refreshWorkflow).toHaveBeenCalledOnce();
    expect(refreshRuntime).toHaveBeenCalledOnce();
  });

  it("renders one Agent identity per run and keeps context out of composer chips", () => {
    renderPanel();

    expect(screen.getAllByText("AdCraft Video Agent")).toHaveLength(1);
    expect(screen.getAllByRole("img", { name: "AdCraft" })).toHaveLength(1);
    expect(document.querySelector(".agent-chat__mentions")).toBeNull();
    expect(screen.getByRole("button", { name: "Mention node or image asset" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Upload context images" })).toBeTruthy();
  });

  it("locks message-scoped context controls while a message is pending", () => {
    fixture.chat.state.sending = true;
    renderPanel();

    expect((screen.getByRole("button", {
      name: "Mention node or image asset",
    }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", {
      name: "Upload context images",
    }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps Timeline recovery inside Timeline ownership", () => {
    fixture.chat.state.timelineRecovery = {
      scope: "timeline",
      title: "Conversation could not be refreshed",
      message: "The last available conversation is still shown.",
      technicalDetail: "timeline_failed",
      action: "refresh",
    };
    renderPanel();

    const alert = screen.getByRole("alert");
    expect(alert.closest(".agent-chat__timeline")).toBeTruthy();
    expect(document.querySelector(":scope > .agent-chat__recovery")).toBeNull();
  });

  it("reports structured node links for viewing on canvas", async () => {
    fixture.chat.state.items = [{
      ...message("message-1", "The product frame is ready."),
      linked_node_ids: ["node-1"],
    }];
    const onViewNodes = vi.fn();
    render(
      <AgentCanvasChatPanel
        workflow={workflow}
        chatRevision={0}
        chatEvents={[]}
        onFocusNode={vi.fn()}
        onViewNodes={onViewNodes}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "View related nodes on canvas" }));
    expect(onViewNodes).toHaveBeenCalledWith(["node-1"]);
  });
});
