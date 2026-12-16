import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

import { agentCanvasApi, isV2ApiError } from "../../../api/agentCanvasApi.ts";
import { createOperationKey } from "../../../api/operationKey.ts";
import type {
  ActionableFailureV1,
  AgentCanvasWorkflowV2,
  AgentCanvasChatTurnV2,
  ChatTurnAcceptedV2,
  AgentCanvasContinuationV2,
  AgentActionReceiptV2,
  CanvasPostReadyCheckpointV2,
  CanvasRuntimeEventV2,
  CanvasRuntimeSnapshotV2,
  ChatCapabilityActivityV2,
  ChatMediaReferenceV2,
  ChatMessageV2,
  ChatTimelineItemV2,
  ChatTimelinePresentationViewItemV2,
  PresentationStreamSummaryV1,
  ConceptProposalV2,
  DecisionBundleV2,
  DecisionBundleActionRequestV2,
  GuidanceSessionActionV2,
  GuidanceAdvancePreconditionV1,
  GuidedSessionStateV2,
  GuidedInteractionV1,
  GuidedInteractionSubmitRequestV1,
  ProposalActionDescriptorV2,
  ProposalMaterializationProjectionV2,
  ProposedDraftReferenceV2,
} from "../../../types-v2.ts";
import {
  activityActionableFailure,
  canRetryFailureInScope,
  turnActionableFailure,
} from "./actionableFailure.ts";
import { projectChatEvents } from "./projectChatEvents.ts";
import { productionWork, useGuidedExportState } from "./productionWork.ts";
import { guidedInteractionReferences } from "./guidedInteractionReferences.ts";
import { agentCanvasChatErrorMessage } from "./chatErrorMessage.ts";
import {
  mergeTimelinePresentationItems,
  visibleTimelinePresentationItems,
} from "./timelinePresentation.ts";
import { mergeGuidedSessionState } from "../session/journeyState.ts";
import {
  guidanceAdvanceIdempotencyKey,
  mayRebaseGuidanceAdvance,
} from "./guidanceAdvance.ts";
import {
  decisionDockIssueFromError,
  isDecisionDockStaleError,
  productSourceDecisionDockIssueFromCode,
  productSourceDecisionDockIssueFromError,
  type DecisionDockIssue,
} from "./decisionDockIssue.ts";
import {
  conversationRecoveryFromError,
  type ConversationRecoveryView,
} from "./conversationRecovery.ts";
import { useAgentCanvasPresentationStreams } from "../runtime/useAgentCanvasPresentationStreams.ts";
import {
  buildGuidedAnswerBubbles,
  projectGuidedAnswerBubbles,
  type GuidedAnswerBubbleV1,
} from "./guidedAnswerPresentation.ts";
import { structuredMessageTurnId } from "./failedTurnPresentation.ts";
import { useBrandCardRecovery } from "./useBrandCardRecovery";
import type { BrandDecisionPanelV1, BrandStageV2 } from "../brand/brandDecisions.ts";

type SubmitDraft = {
  mediaReferences?: ChatMediaReferenceV2[];
  text: string;
  mentionedNodeIds: string[];
  mentionedImageAssetIds: string[];
  videoSkillRunId?: string | null;
  idempotencyKey?: string;
  /** Local presentation metadata; deliberately excluded from the backend request. */
  skillTitle?: string | null;
};

type PendingPostReadyBarrier = {
  checkpointId: string | null;
  executionId: string;
  precondition: GuidanceAdvancePreconditionV1;
  idempotencyKey: string;
  retryAfterMs: number;
};

type GuidanceAdvanceAttemptOptions = {
  idempotencyKey?: string;
  allowAuthorityReplay?: boolean;
};

type HydratableTimelinePointer = Extract<
  ChatTimelineItemV2,
  { item_type: "proposal_pointer" | "decision_bundle_pointer" }
>;
type HydratableTimelineItem = Extract<
  ChatTimelineItemV2,
  { item_type: "proposal_pointer" | "decision_bundle_pointer" | "proposal" | "decision_bundle" }
>;

const MESSAGE_TURN_HYDRATION_CONCURRENCY = 4;

const PRODUCTION_WORK_EVENTS = new Set([
  "continuation_queued", "continuation_started", "continuation_retry_scheduled",
  "agent_command_queued", "proposal_materialization_queued", "proposal_materialization_started",
  "materialization_prompt_preparation_dependency_wait", "parent_derived_materialization_queued",
  "expert_activity_started", "guided_continuation_queued", "guided_media_resume_queued",
  "journey_stage_started", "guided_product_source_pending", "guidance_advance_accepted", "chat_turn_retry_accepted",
  "agent_operation_queued", "agent_operation_started", "agent_operation_waiting", "agent_operation_retrying",
  "agent_operation_validating", "agent_operation_publishing",
]);

function matchesTimelinePointer(
  item: ChatTimelineItemV2,
  pointer: HydratableTimelinePointer,
): item is HydratableTimelineItem {
  if (pointer.item_type === "proposal_pointer") {
    return (item.item_type === "proposal_pointer" && item.proposal_id === pointer.proposal_id)
      || (item.item_type === "proposal" && item.proposal.proposal_id === pointer.proposal_id);
  }
  return (item.item_type === "decision_bundle_pointer" && item.bundle_id === pointer.bundle_id)
    || (item.item_type === "decision_bundle" && item.decision_bundle.bundle_id === pointer.bundle_id);
}

const PROPOSAL_ACTION_ERROR_CODES = new Set([
  "proposal_reference_unavailable",
  "proposal_snapshot_unavailable",
  "proposal_action_stale",
  "proposal_action_invalid",
  "draft_reference_not_allowed",
  "idempotency_conflict",
]);

const TURN_RETRY_AUTHORITY_ERROR_CODES = new Set([
  "chat_turn_retry_stale",
  "chat_turn_not_retryable",
  "chat_turn_already_retried",
  "chat_turn_superseded",
]);

const GUIDANCE_CONFLICT_ERROR_CODES = new Set([
  "guidance_revision_conflict",
  "journey_revision_conflict",
  "proposal_action_stale",
]);

function chatRequestErrorMessage(error: unknown, fallback: string): string {
  if (isV2ApiError(error) && error.code) {
    return agentCanvasChatErrorMessage(error.code, error.message);
  }
  return error instanceof Error ? error.message : fallback;
}

function postReadyRetryAfterMs(details: Record<string, unknown>): number {
  const seconds = details.retry_after_seconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return 1_000;
  return Math.max(250, Math.min(5_000, Math.round(seconds * 1_000)));
}

function pendingPostReadyBarrier(
  error: { details: Record<string, unknown> },
  precondition: GuidanceAdvancePreconditionV1,
  idempotencyKey: string,
): PendingPostReadyBarrier | null {
  const executionId = error.details.execution_id;
  if (typeof executionId !== "string" || !executionId.trim()) return null;
  const checkpointId = error.details.checkpoint_id;
  return {
    checkpointId: typeof checkpointId === "string" && checkpointId.trim() ? checkpointId : null,
    executionId,
    precondition,
    idempotencyKey,
    retryAfterMs: postReadyRetryAfterMs(error.details),
  };
}

function postReadyFailureMessage(checkpoint: CanvasPostReadyCheckpointV2): string {
  const failure = checkpoint.error ?? checkpoint.effects.find((effect) => effect.error)?.error;
  return failure
    ? agentCanvasChatErrorMessage(failure.code, failure.message)
    : "post_ready_progression_failed: The current production step could not be prepared.";
}

function handleProposalActionError(
  proposalId: string,
  error: unknown,
  setIssues: Dispatch<SetStateAction<Record<string, string>>>,
) {
  if (
    !isV2ApiError(error)
    || !error.code
    || !PROPOSAL_ACTION_ERROR_CODES.has(error.code)
  ) return false;
  setIssues((current) => ({
    ...current,
    [proposalId]: agentCanvasChatErrorMessage(error.code!, error.message),
  }));
  return true;
}

function mergeTimelineItems(
  persisted: ChatTimelineItemV2[],
  projected: ChatTimelineItemV2[],
  optimistic: ChatTimelineItemV2[],
) {
  const keys = new Map<string, ChatTimelineItemV2>();
  const keyFor = (item: ChatTimelineItemV2) => {
    if (item.item_type === "message") return `message:${item.message_id}`;
    if (item.item_type === "artifact") return `artifact:${item.artifact_id}`;
    if (item.item_type === "proposal") return `proposal:${item.proposal.proposal_id}`;
    if (item.item_type === "expert_activity") return `activity:${item.activity_id}`;
    if (item.item_type === "command_plan") return `command:${item.command_plan.plan_id}`;
    if (item.item_type === "action_receipt") return `receipt:${item.action_receipt.receipt_id}`;
    if (item.item_type === "agent_document") return `document:${item.document_id}:${item.revision}`;
    if (item.item_type === "proposal_pointer") return `proposal:${item.proposal_id}`;
    if (item.item_type === "decision_bundle") return `decision-bundle:${item.decision_bundle.bundle_id}`;
    if (item.item_type === "decision_bundle_pointer") return `decision-bundle:${item.bundle_id}`;
    const exhaustiveItem: never = item;
    return exhaustiveItem;
  };
  [...persisted, ...projected, ...optimistic].forEach((item) => {
    const key = keyFor(item);
    const current = keys.get(key);
    if (current?.item_type === "expert_activity" && item.item_type === "expert_activity") {
      const currentTerminal = current.status !== "working";
      const nextTerminal = item.status !== "working";
      if (currentTerminal && !nextTerminal) return;
      if (currentTerminal === nextTerminal && current.sequence >= item.sequence) return;
    }
    keys.set(key, item);
  });
  return [...keys.values()].sort((left, right) => left.sequence - right.sequence);
}

export function useAgentCanvasChat({
  workflow,
  runtime = null,
  chatRevision,
  chatEvents,
  onActionReceipt,
  onWorkflowRefresh,
  onRuntimeRefresh,
  onAssetsRefresh,
  brandMode = false,
  brandStage = null,
  brandContextReady = true,
  brandContinuationPending = false,
  onBrandDecisionsRefresh,
  onBrandDecisionsUpdated,
}: {
  workflow: AgentCanvasWorkflowV2 | null;
  runtime?: CanvasRuntimeSnapshotV2 | null;
  chatRevision: number;
  chatEvents: CanvasRuntimeEventV2[];
  onActionReceipt?: (receipt: AgentActionReceiptV2) => void;
  onWorkflowRefresh?: () => Promise<void> | void;
  onRuntimeRefresh?: () => Promise<void> | void;
  onAssetsRefresh?: () => Promise<void> | void;
  brandMode?: boolean;
  brandStage?: BrandStageV2 | null;
  /** True once the Brand decision lookup has completed for this workflow. */
  brandContextReady?: boolean;
  brandContinuationPending?: boolean;
  onBrandDecisionsRefresh?: () => Promise<BrandStageV2 | null> | BrandStageV2 | null;
  onBrandDecisionsUpdated?: (panel: BrandDecisionPanelV1) => void;
}) {
  const [persistedItems, setPersistedItems] = useState<ChatTimelineItemV2[]>([]);
  const [optimisticItems, setOptimisticItems] = useState<ChatTimelineItemV2[]>([]);
  const [guidedAnswerBubbles, setGuidedAnswerBubbles] = useState<GuidedAnswerBubbleV1[]>([]);
  const [messageSkillTitles, setMessageSkillTitles] = useState<Record<string, string>>({});
  const [submissionCount, setSubmissionCount] = useState(0);
  const [terminalTurnRevision, setTerminalTurnRevision] = useState(0);
  const [pendingAgentTurnIds, setPendingAgentTurnIds] = useState<string[]>([]);
  const [readingLatestUserTurn, setReadingLatestUserTurn] = useState(false);
  const [presentationStreamIds, setPresentationStreamIds] = useState<string[]>([]);
  const [presentationStreamSummaries, setPresentationStreamSummaries] = useState<PresentationStreamSummaryV1[]>([]);
  const [usingTimelinePresentation, setUsingTimelinePresentation] = useState(false);
  const [turnsById, setTurnsById] = useState<Record<string, AgentCanvasChatTurnV2>>({});
  const [retryingSourceTurnIds, setRetryingSourceTurnIds] = useState<Record<string, string>>({});
  const [guidanceSession, setGuidanceSession] = useState<GuidedSessionStateV2 | null>(null);
  const [submittedBrandFormInteraction, setSubmittedBrandFormInteraction] = useState<GuidedInteractionV1 | null>(null);
  const [guidanceAdvancePrecondition, setGuidanceAdvancePrecondition] = useState<GuidanceAdvancePreconditionV1 | null>(null);
  const [currentSessionActions, setCurrentSessionActions] = useState<GuidanceSessionActionV2[]>([]);
  const [continuations, setContinuations] = useState<AgentCanvasContinuationV2[]>([]);
  const [pendingWorkEventSequence, setPendingWorkEventSequence] = useState(-1);
  const processedEventSequenceRef = useRef(-1);
  const [loading, setLoading] = useState(false);
  const [timelineHydrated, setTimelineHydrated] = useState(false);
  const [initialTimelineSequence, setInitialTimelineSequence] = useState<number | null>(null);
  const [pendingMessages, setPendingMessages] = useState(0);
  const sending = pendingMessages > 0;
  const [actingProposalId, setActingProposalId] = useState<string | null>(null);
  const [submittedProposalIds, setSubmittedProposalIds] = useState<Record<string, true>>({});
  const [actingDecisionBundleId, setActingDecisionBundleId] = useState<string | null>(null);
  const [actingCommandPlanId, setActingCommandPlanId] = useState<string | null>(null);
  const [actingGuidedActionId, setActingGuidedActionId] = useState<string | null>(null);
  const [actingInteractionId, setActingInteractionId] = useState<string | null>(null);
  const [advancingGuidance, setAdvancingGuidance] = useState(false);
  const [postReadyBarrier, setPostReadyBarrier] = useState<PendingPostReadyBarrier | null>(null);
  const [postReadyCheckpoint, setPostReadyCheckpoint] = useState<CanvasPostReadyCheckpointV2 | null>(null);
  const [postReadyPollRevision, setPostReadyPollRevision] = useState(0);
  const [composerRecovery, setComposerRecovery] = useState<ConversationRecoveryView | null>(null);
  const [timelineRecovery, setTimelineRecovery] = useState<ConversationRecoveryView | null>(null);
  const [workflowRecovery, setWorkflowRecovery] = useState<ConversationRecoveryView | null>(null);
  const [guidedInteractionIssue, setGuidedInteractionIssue] = useState<DecisionDockIssue | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [proposalIssues, setProposalIssues] = useState<Record<string, string>>({});
  const [failedDraft, setFailedDraft] = useState<SubmitDraft | null>(null);
  const [brandNextQuestionPending, setBrandNextQuestionPending] = useState(false);
  const [brandNextQuestionIssue, setBrandNextQuestionIssue] = useState<string | null>(null);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const refreshQueuedRef = useRef(false);
  const chatRevisionRefreshTimerRef = useRef<number | null>(null);
  const refreshAbortControllerRef = useRef<AbortController | null>(null);
  const refreshGenerationRef = useRef(0);
  const workflowGenerationRef = useRef(0);
  const pendingAgentTurnIdsRef = useRef(new Set<string>());
  const submittedTurnIdsRef = useRef(new Set<string>());
  const terminalAgentTurnIdsRef = useRef(new Set<string>());
  const pendingActionTurnIdsRef = useRef(new Set<string>());
  const submittedProposalIdsRef = useRef(new Set<string>());
  const pendingCommandPlanIdsRef = useRef(new Set<string>());
  const expectedReceiptIdsRef = useRef(new Set<string>());
  const deliveredReceiptIdsRef = useRef(new Set<string>());
  const retryingSourceTurnIdsRef = useRef(new Set<string>());
  const presentationItemsByKeyRef = useRef(new Map<string, ChatTimelinePresentationViewItemV2>());
  const proposalPointerHydrationsRef = useRef(new Map<string, Promise<ConceptProposalV2>>());
  const decisionBundlePointerHydrationsRef = useRef(new Map<string, Promise<DecisionBundleV2>>());
  const capabilityTurnHydrationsRef = useRef(new Map<string, Promise<AgentCanvasChatTurnV2>>());
  const completedCapabilityTurnIdsRef = useRef(new Set<string>());
  const messageTurnHydrationsRef = useRef(new Map<string, Promise<AgentCanvasChatTurnV2>>());
  const terminalMessageTurnIdsRef = useRef(new Set<string>());
  const submittedGuidanceAuthorityDigestsRef = useRef(new Set<string>());
  const guidanceAdvanceInFlightRef = useRef<string | null>(null);
  const postReadyBarrierRef = useRef<PendingPostReadyBarrier | null>(null);
  const guidedInteractionSubmitSeqRef = useRef<number | null>(null);
  const latestTimelineSequenceRef = useRef(-1);
  const guidedInteractionIdempotencyKeysRef = useRef(new Map<string, string>());
  const guidedInteractionSubmissionIdentityRef = useRef<string | null>(null);
  const pendingInteractionRevisionRef = useRef<{ interactionId: string; revision: number } | null>(null);
  const brandNextQuestionInFlightRef = useRef<Promise<void> | null>(null);
  const brandGuidedTurnIdRef = useRef<string | null>(null);
  const previousInteractionIdRef = useRef<string | null>(null);
  const guidanceAdvanceRebaseRef = useRef<{
    stalePrecondition: GuidanceAdvancePreconditionV1;
    replacementAttempted: boolean;
  } | null>(null);
  const workflowId = workflow?.workflow_id ?? null;
  const runtimeWorkflowId = runtime?.workflow_id === workflowId ? workflowId : null;
  // Output language belongs to the task, independently of the UI preference.
  const responseLocale = guidanceSession?.workflow_id === workflowId ? guidanceSession?.response_locale : undefined;
  const workflowRevision = workflow?.revision ?? null;
  const activeVideoSkillRunId = workflow?.active_style_skill?.skill_run_id ?? null;
  const currentInteractionId = guidanceSession?.interaction?.interaction_id ?? null;

  useEffect(() => {
    if (previousInteractionIdRef.current === currentInteractionId) return;
    previousInteractionIdRef.current = currentInteractionId;
    setGuidedInteractionIssue(null);
  }, [currentInteractionId]);

  // A submitted request can outlive its card or overlap a different request.
  const beginSubmission = useCallback(() => {
    const generation = workflowGenerationRef.current;
    setSubmissionCount(count => count + 1);
    return () => {
      if (generation === workflowGenerationRef.current) setSubmissionCount(count => count - 1);
    };
  }, []);

  const markTurnTerminal = useCallback((turnId: string) => {
    if (terminalAgentTurnIdsRef.current.has(turnId)) return;
    terminalAgentTurnIdsRef.current.add(turnId);
    if (pendingAgentTurnIdsRef.current.has(turnId)) setTerminalTurnRevision(revision => revision + 1);
  }, []);

  const applyTurnProjection = useCallback((turn: AgentCanvasChatTurnV2) => {
    const terminal = turn.status === "completed"
      || turn.status === "failed"
      || turn.status === "superseded";
    // Retries have new Turn IDs. A late response cannot reopen a terminal Turn.
    if (!terminal && terminalAgentTurnIdsRef.current.has(turn.turn_id)) return;
    setTurnsById((current) => ({ ...current, [turn.turn_id]: turn }));
    if (terminal) {
      if (turn.status === "failed" || turn.status === "superseded") {
        pendingAgentTurnIdsRef.current.delete(turn.turn_id);
        submittedTurnIdsRef.current.delete(turn.turn_id);
      }
      markTurnTerminal(turn.turn_id);
    } else {
      pendingAgentTurnIdsRef.current.add(turn.turn_id);
    }
    setPendingAgentTurnIds([...pendingAgentTurnIdsRef.current]);
    if (turn.retry_of_turn_id) {
      if (terminal) {
        retryingSourceTurnIdsRef.current.delete(turn.retry_of_turn_id);
        setRetryingSourceTurnIds((current) => {
          if (!(turn.retry_of_turn_id! in current)) return current;
          const next = { ...current };
          delete next[turn.retry_of_turn_id!];
          return next;
        });
      } else {
        retryingSourceTurnIdsRef.current.add(turn.retry_of_turn_id);
        setRetryingSourceTurnIds((current) => ({
          ...current,
          [turn.retry_of_turn_id!]: turn.turn_id,
        }));
      }
    }
  }, [markTurnTerminal]);

  const refreshTurn = useCallback(async (turnId: string) => {
    if (!workflowId) return;
    const workflowGeneration = workflowGenerationRef.current;
    try {
      const turn = await agentCanvasApi.agentCanvasChatTurn(workflowId, turnId);
      if (workflowGeneration !== workflowGenerationRef.current) return;
      applyTurnProjection(turn);
    } catch {
      // A later timeline refresh remains authoritative after a transient turn lookup failure.
    }
  }, [applyTurnProjection, workflowId]);

  const trackAcceptedTurn = useCallback((
    accepted: Pick<ChatTurnAcceptedV2, "turn_id">
      & Partial<Pick<ChatTurnAcceptedV2, "retry_of_turn_id" | "presentation_stream_id">>,
  ) => {
    submittedTurnIdsRef.current.add(accepted.turn_id);
    pendingAgentTurnIdsRef.current.add(accepted.turn_id);
    setPendingAgentTurnIds([...pendingAgentTurnIdsRef.current]);
    if (terminalAgentTurnIdsRef.current.has(accepted.turn_id)) {
      setTerminalTurnRevision(revision => revision + 1);
    }
    if (accepted.presentation_stream_id) {
      setPresentationStreamIds((current) => (
        current.includes(accepted.presentation_stream_id!)
          ? current
          : [...current, accepted.presentation_stream_id!]
      ));
    }
    if (accepted.retry_of_turn_id) {
      retryingSourceTurnIdsRef.current.add(accepted.retry_of_turn_id);
      setRetryingSourceTurnIds((current) => ({
        ...current,
        [accepted.retry_of_turn_id!]: accepted.turn_id,
      }));
    }
    void refreshTurn(accepted.turn_id);
  }, [refreshTurn]);

  const hydrateCapabilityTurns = useCallback((
    items: ChatTimelineItemV2[],
    generation: number,
  ) => {
    if (!workflowId) return;
    const workflowGeneration = workflowGenerationRef.current;
    const turnIds = [...new Set(items.flatMap((item) => (
      item.item_type === "expert_activity" && !completedCapabilityTurnIdsRef.current.has(item.turn_id)
        ? [item.turn_id]
        : []
    )))];
    if (!turnIds.length) return;
    const hydrateTurn = (turnId: string) => {
      const cached = capabilityTurnHydrationsRef.current.get(turnId);
      if (cached) return cached;
      const hydration = agentCanvasApi.agentCanvasChatTurn(workflowId, turnId).then((turn) => {
        if (
          workflowGeneration === workflowGenerationRef.current
          && (turn.status === "completed" || turn.status === "failed" || turn.status === "superseded")
        ) {
          completedCapabilityTurnIdsRef.current.add(turnId);
        }
        return turn;
      });
      capabilityTurnHydrationsRef.current.set(turnId, hydration);
      void hydration.finally(() => {
        if (capabilityTurnHydrationsRef.current.get(turnId) === hydration) {
          capabilityTurnHydrationsRef.current.delete(turnId);
        }
      }).catch(() => {
        // Failed turn hydration must be retried by the next timeline refresh.
      });
      return hydration;
    };
    turnIds.forEach((turnId) => {
      void hydrateTurn(turnId).then((turn) => {
        if (generation !== refreshGenerationRef.current) return;
        applyTurnProjection(turn);
      }).catch(() => {
        // Failed turn hydration is deliberately not cached and retries on the next refresh.
      });
    });
  }, [applyTurnProjection, workflowId]);

  const hydrateMessageTurns = useCallback((
    items: ChatTimelineItemV2[],
    generation: number,
  ) => {
    if (!workflowId) return;
    const agentTurnIds = new Set(items.flatMap((item) => (
      item.item_type === "message" && item.speaker === "adcraft_video_agent"
        ? [structuredMessageTurnId(item)].filter((turnId): turnId is string => Boolean(turnId))
        : []
    )));
    const userTurnIds = new Set(items.flatMap((item) => (
      item.item_type === "message" && item.speaker === "user"
        ? [structuredMessageTurnId(item)].filter((turnId): turnId is string => Boolean(turnId))
        : []
    )));
    const unresolvedUserTurnIds = items.flatMap((item) => {
      if (item.item_type !== "message" || item.speaker !== "user") return [];
      const turnId = structuredMessageTurnId(item);
      return turnId
        && !agentTurnIds.has(turnId)
        && !terminalMessageTurnIdsRef.current.has(turnId)
        ? [turnId]
        : [];
    });
    const unmatchedAgentTurnIds = [...agentTurnIds].filter((turnId) => (
      !userTurnIds.has(turnId) && !terminalMessageTurnIdsRef.current.has(turnId)
    ));
    // A full question/answer pair does not prove that its tracked Turn ended.
    // Reconcile pending message Turns when stream completion refreshes the timeline.
    const pendingMessageTurnIds = [...pendingAgentTurnIdsRef.current].filter((turnId) => (
      userTurnIds.has(turnId) || agentTurnIds.has(turnId)
    ));
    const latest = items.at(-1);
    const latestUserTurn = latest?.item_type === "message" && latest.speaker === "user"
      && latest.message_kind === "conversation" && latest.metadata?.presentation_kind !== "guided_answer"
      ? structuredMessageTurnId(latest) : null;
    const unreadTail = latestUserTurn && unresolvedUserTurnIds.includes(latestUserTurn) ? latestUserTurn : null;
    setReadingLatestUserTurn(Boolean(unreadTail));
    const turnIds = [...new Set([...(unreadTail ? [unreadTail] : []), ...pendingMessageTurnIds, ...unresolvedUserTurnIds, ...unmatchedAgentTurnIds])];
    const hydrateTurn = async (turnId: string) => {
      const cached = messageTurnHydrationsRef.current.get(turnId);
      const hydration = cached ?? agentCanvasApi.agentCanvasChatTurn(workflowId, turnId);
      if (!cached) {
        messageTurnHydrationsRef.current.set(turnId, hydration);
        void hydration.finally(() => {
          if (messageTurnHydrationsRef.current.get(turnId) === hydration) {
            messageTurnHydrationsRef.current.delete(turnId);
          }
        }).catch(() => {
          // A later Timeline refresh retries unresolved message Turn hydration.
        });
      }
      await hydration.then((turn) => {
        if (generation !== refreshGenerationRef.current) return;
        if (turn.status === "completed" || turn.status === "failed" || turn.status === "superseded") {
          terminalMessageTurnIdsRef.current.add(turnId);
        }
        applyTurnProjection(turn);
      }).catch(error => {
        if (generation === refreshGenerationRef.current && turnId === unreadTail) {
          setTimelineRecovery(conversationRecoveryFromError("timeline", error));
        }
      }).finally(() => {
        if (generation === refreshGenerationRef.current && turnId === unreadTail) setReadingLatestUserTurn(false);
      });
    };
    const workerCount = Math.min(MESSAGE_TURN_HYDRATION_CONCURRENCY, turnIds.length);
    Array.from({ length: workerCount }, (_, workerIndex) => async () => {
      for (let index = workerIndex; index < turnIds.length; index += workerCount) {
        await hydrateTurn(turnIds[index]!);
      }
    }).forEach((worker) => {
      void worker();
    });
  }, [applyTurnProjection, workflowId]);

  const hydrateTimelineItem = useCallback((item: HydratableTimelinePointer): Promise<HydratableTimelineItem> => {
    if (!workflowId) return Promise.resolve(item);
    if (item.item_type === "proposal_pointer") {
      const cached = proposalPointerHydrationsRef.current.get(item.proposal_id);
      const hydration = cached ?? agentCanvasApi.agentCanvasProposal(workflowId, item.proposal_id);
      if (!cached) {
        proposalPointerHydrationsRef.current.set(item.proposal_id, hydration);
        const invalidate = () => {
          if (proposalPointerHydrationsRef.current.get(item.proposal_id) === hydration) {
            proposalPointerHydrationsRef.current.delete(item.proposal_id);
          }
        };
        void hydration.then(proposal => {
          if (proposal.materialization?.status === "queued" || proposal.materialization?.status === "working") invalidate();
        }, invalidate);
      }
      return hydration.then((proposal) => ({
        item_type: "proposal" as const,
        proposal,
        sequence: item.sequence,
        created_at: item.created_at,
      }));
    }
    if (item.item_type === "decision_bundle_pointer") {
      const cached = decisionBundlePointerHydrationsRef.current.get(item.bundle_id);
      const hydration = cached ?? agentCanvasApi.agentCanvasDecisionBundle(workflowId, item.bundle_id);
      if (!cached) {
        decisionBundlePointerHydrationsRef.current.set(item.bundle_id, hydration);
        void hydration.catch(() => {
          if (decisionBundlePointerHydrationsRef.current.get(item.bundle_id) === hydration) {
            decisionBundlePointerHydrationsRef.current.delete(item.bundle_id);
          }
        });
      }
      return hydration.then((decisionBundle) => ({
        item_type: "decision_bundle" as const,
        decision_bundle: decisionBundle,
        sequence: item.sequence,
        created_at: item.created_at,
      }));
    }
    return Promise.resolve(item);
  }, [workflowId]);

  const hydrateTimelineItems = useCallback((
    items: ChatTimelineItemV2[],
    generation: number,
    usingPresentationProjection: boolean,
  ) => {
    const pointers = items.filter((item): item is HydratableTimelinePointer => (
      item.item_type === "proposal_pointer" || item.item_type === "decision_bundle_pointer"
    ));
    const uniquePointers = new Map(pointers.map(pointer => [
      pointer.item_type === "proposal_pointer" ? `proposal:${pointer.proposal_id}` : `bundle:${pointer.bundle_id}`,
      pointer,
    ]));
    uniquePointers.forEach((pointer) => {
      void hydrateTimelineItem(pointer).then((hydrated) => {
        if (generation !== refreshGenerationRef.current) return;
        if (usingPresentationProjection) {
          const nextPresentationItems = new Map(presentationItemsByKeyRef.current);
          let changed = false;
          nextPresentationItems.forEach((presentation, key) => {
            if (!matchesTimelinePointer(presentation.item, pointer)) return;
            // Entity detail changes independently of the presentation revision.
            // Keep the winning placement even when the incoming pointer is older.
            nextPresentationItems.set(key, { ...presentation, item: {
              ...hydrated, sequence: presentation.item.sequence, created_at: presentation.item.created_at,
            } });
            changed = true;
          });
          if (changed) {
            presentationItemsByKeyRef.current = nextPresentationItems;
            setPersistedItems(visibleTimelinePresentationItems(nextPresentationItems));
          }
          return;
        }
        setPersistedItems((current) => current.map((existing) => {
          return matchesTimelinePointer(existing, pointer)
            ? { ...hydrated, sequence: existing.sequence, created_at: existing.created_at } : existing;
        }));
      }).catch(() => {
        // Pointer detail is optional enrichment and retries on a later Timeline refresh.
      });
    });
  }, [hydrateTimelineItem]);

  const runRefresh = useCallback(async (throwOnError = false) => {
    if (!workflowId) return;
    const generation = refreshGenerationRef.current + 1;
    refreshGenerationRef.current = generation;
    // A read already in flight when the turn ended may still contain the old timeline.
    const finishedTurns = [...pendingAgentTurnIdsRef.current].filter(id => terminalAgentTurnIdsRef.current.has(id));
    const eventSequenceAtStart = processedEventSequenceRef.current;
    setLoading(true);
    const abortController = new AbortController();
    refreshAbortControllerRef.current?.abort();
    refreshAbortControllerRef.current = abortController;
    const creativeSessionPromise = agentCanvasApi.agentCanvasCreativeSession(workflowId, {
      signal: abortController.signal,
    })
      .catch(() => null);
    let timelineReadComplete = false;
    try {
      const rawItems: ChatTimelineItemV2[] = [];
      const hydrationItems: ChatTimelineItemV2[] = [];
      let presentationItems = new Map(presentationItemsByKeyRef.current);
      let usingPresentationProjection = false;
      let nextGuidanceSession: GuidedSessionStateV2 | null = null;
      let nextGuidanceAdvancePrecondition: GuidanceAdvancePreconditionV1 | null = null;
      let nextCurrentSessionActions: GuidanceSessionActionV2[] = [];
      const nextContinuations = new Map<string, AgentCanvasContinuationV2>();
      let cursor = 0;
      for (;;) {
        const timeline = await agentCanvasApi.agentCanvasChatTimeline(workflowId, cursor, 200, {
          signal: abortController.signal,
        });
        nextGuidanceSession = mergeGuidedSessionState(nextGuidanceSession, timeline.guidanceSession);
        nextGuidanceAdvancePrecondition = timeline.guidanceAdvancePrecondition;
        nextCurrentSessionActions = timeline.current_session_actions ?? [];
        (timeline.continuations ?? []).forEach((continuation) => {
          nextContinuations.set(continuation.continuation_id, continuation);
        });
        if (timeline.presentationItems !== null) {
          usingPresentationProjection = true;
          hydrationItems.push(...timeline.presentationItems.map(presentation => presentation.item));
          presentationItems = mergeTimelinePresentationItems(
            presentationItems,
            timeline.presentationItems,
          );
        } else {
          rawItems.push(...timeline.items);
          hydrationItems.push(...timeline.items);
        }
        if (timeline.items.length < 200 || timeline.next_cursor <= cursor) break;
        cursor = timeline.next_cursor;
      }
      timelineReadComplete = true;
      if (generation !== refreshGenerationRef.current) return;
      setTimelineHydrated(true);
      setTimelineRecovery(null);
      setGuidanceSession((current) => mergeGuidedSessionState(current, nextGuidanceSession));
      setGuidanceAdvancePrecondition(nextGuidanceAdvancePrecondition);
      setCurrentSessionActions(nextCurrentSessionActions);
      // Read the whole queue together. An older turn lookup must not reopen its continuation.
      setContinuations([...nextContinuations.values()]);
      // A GET begun before a handoff cannot settle it, even if the runtime's
      // bounded replay buffer has already dropped the original queue event.
      setPendingWorkEventSequence(current => current <= eventSequenceAtStart ? -1 : current);
      const items = usingPresentationProjection
        ? visibleTimelinePresentationItems(presentationItems)
        : rawItems;
      // Capture history once, before later refreshes append new Agent replies.
      setInitialTimelineSequence(current => current ?? Math.max(0, ...items.map(item => item.sequence)));
      if (usingPresentationProjection) {
        presentationItemsByKeyRef.current = presentationItems;
      } else {
        presentationItemsByKeyRef.current.clear();
      }
      setUsingTimelinePresentation(usingPresentationProjection);
      setPersistedItems(items);
      const persistedGuidedAnswerBubbles = projectGuidedAnswerBubbles(items);
      setGuidedAnswerBubbles((current) => {
        const persistedInteractionIds = new Set(
          persistedGuidedAnswerBubbles.map((bubble) => bubble.interaction_id),
        );
        const merged = [
          ...current.filter((bubble) => !persistedInteractionIds.has(bubble.interaction_id)),
          ...persistedGuidedAnswerBubbles,
        ];
        const bubblesById = new Map(merged.map((bubble) => [bubble.bubble_id, bubble]));
        return [...bubblesById.values()].sort((left, right) => left.sequence - right.sequence);
      });
      // Revalidate wire references even when presentation reconciliation retained
      // an already-hydrated card; otherwise mutable detail stays frozen forever.
      hydrateTimelineItems(hydrationItems, generation, usingPresentationProjection);
      hydrateCapabilityTurns(items, generation);
      hydrateMessageTurns(items, generation);
      items.forEach((item) => {
        if (item.item_type !== "action_receipt") return;
        const receipt = item.action_receipt;
        const expectedByEvent = expectedReceiptIdsRef.current.has(receipt.receipt_id);
        const expectedByTurn = Boolean(
          receipt.action_id
          && pendingActionTurnIdsRef.current.has(receipt.action_id),
        );
        const expectedByPlan = Boolean(
          receipt.plan_id
          && pendingCommandPlanIdsRef.current.has(receipt.plan_id),
        );
        if (
          (!expectedByEvent && !expectedByTurn && !expectedByPlan)
          || deliveredReceiptIdsRef.current.has(receipt.receipt_id)
        ) return;
        if (receipt.status === "applied" || receipt.status === "applied_with_run_error") {
          onActionReceipt?.(receipt);
        }
        if (receipt.action_id) pendingActionTurnIdsRef.current.delete(receipt.action_id);
        if (receipt.plan_id) pendingCommandPlanIdsRef.current.delete(receipt.plan_id);
        expectedReceiptIdsRef.current.delete(receipt.receipt_id);
        deliveredReceiptIdsRef.current.add(receipt.receipt_id);
      });
      const persistedMessageIds = new Set(
        items
          .filter((item): item is ChatMessageV2 => item.item_type === "message")
          .map((item) => item.message_id),
      );
      setOptimisticItems((current) => current.filter((item) => (
        item.item_type !== "message"
        || !persistedMessageIds.has(item.message_id)
      )));
      void creativeSessionPromise.then((session) => {
        if (generation !== refreshGenerationRef.current || !session) return;
        setGuidanceSession((current) => mergeGuidedSessionState(current, session));
      });
    } catch (refreshError) {
      if (generation !== refreshGenerationRef.current) return;
      if (timelineReadComplete) {
        setNotice("Conversation details could not be updated.");
      } else {
        setTimelineRecovery(conversationRecoveryFromError("timeline", refreshError));
      }
      if (throwOnError) throw refreshError;
    } finally {
      if (generation === refreshGenerationRef.current) {
        if (timelineReadComplete && finishedTurns.length) {
          for (const id of finishedTurns) {
            pendingAgentTurnIdsRef.current.delete(id);
            submittedTurnIdsRef.current.delete(id);
          }
          setPendingAgentTurnIds([...pendingAgentTurnIdsRef.current]);
        }
        setLoading(false);
      }
      if (refreshAbortControllerRef.current === abortController) {
        refreshAbortControllerRef.current = null;
      }
    }
  }, [hydrateCapabilityTurns, hydrateMessageTurns, hydrateTimelineItems, onActionReceipt, workflowId]);

  const refresh = useCallback(async () => {
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return refreshInFlightRef.current;
    }
    const generation = workflowGenerationRef.current;
    const readQueuedSnapshots = async () => {
      try {
        do {
          refreshQueuedRef.current = false;
          await runRefresh();
        } while (workflowGenerationRef.current === generation && refreshQueuedRef.current);
      } finally {
        if (workflowGenerationRef.current === generation) refreshInFlightRef.current = null;
      }
    };
    const request = readQueuedSnapshots();
    refreshInFlightRef.current = request;
    return request;
  }, [runRefresh]);

  const scheduleChatRevisionRefresh = useCallback(() => {
    if (chatRevisionRefreshTimerRef.current !== null) return;
    chatRevisionRefreshTimerRef.current = window.setTimeout(() => {
      chatRevisionRefreshTimerRef.current = null;
      if (refreshInFlightRef.current) {
        refreshQueuedRef.current = true;
        return;
      }
      void refresh();
    }, 80);
  }, [refresh]);

  const projectedItems = useMemo(() => projectChatEvents(chatEvents), [chatEvents]);
  const items = useMemo(
    () => mergeTimelineItems(
      persistedItems,
      usingTimelinePresentation ? [] : projectedItems,
      optimisticItems,
    ),
    [optimisticItems, persistedItems, projectedItems, usingTimelinePresentation],
  );
  // A clarification can carry guided_production while production_readiness
  // is not_ready, without an explicit gate reason. Consult the latest
  // authoritative production reply; ordinary conversation cannot clear it.
  const productionIntentMessage = useMemo(() => [...items].reverse().find(
    (item): item is ChatMessageV2 => item.item_type === "message"
      && item.speaker === "adcraft_video_agent"
      && (item.metadata?.intent_mode === "guided_production"
        || (typeof item.metadata?.production_gate_reason === "string"
          && Boolean(item.metadata.production_gate_reason.trim()))),
  ), [items]);
  const gateReason = productionIntentMessage?.metadata?.production_gate_reason;
  const productionGateReason = typeof gateReason === "string" && gateReason.trim()
    ? gateReason
    : productionIntentMessage?.metadata?.production_readiness === "not_ready"
      ? "production_not_ready"
      : null;
  const hasGuidedProductionIntent = !productionGateReason
    && productionIntentMessage?.metadata?.intent_mode === "guided_production";

  useEffect(() => {
    if (productionGateReason) setBrandNextQuestionIssue(null);
  }, [productionGateReason]);

  const brandRecoveryBusy = Boolean(productionGateReason)
    || sending || brandNextQuestionPending || Boolean(actingInteractionId)
    || pendingAgentTurnIds.length > 0 || Object.values(turnsById).some(turn => (
      turn.status !== "completed" && turn.status !== "failed" && turn.status !== "superseded"
    ));
  const refreshRecoveryTimeline = useCallback(() => runRefresh(true), [runRefresh]);
  const applyRecoverySession = useCallback((session: GuidedSessionStateV2) => {
    setGuidanceSession(current => mergeGuidedSessionState(current, session));
    setGuidedInteractionIssue(null);
  }, []);
  const brandRecovery = useBrandCardRecovery({
    workflowId, busy: brandRecoveryBusy, refreshTimeline: refreshRecoveryTimeline,
    onDecisions: onBrandDecisionsUpdated, onSession: applyRecoverySession,
  });
  const { blocksAutomaticQuestion, blocksSubmission, markStale: markBrandCardStale, clear: clearBrandCardRecovery } = brandRecovery;
  useEffect(() => {
    if (brandStage === "production") clearBrandCardRecovery();
  }, [brandStage, clearBrandCardRecovery]);

  const openBrandInteractionId = useMemo(() => {
    const interaction = guidanceSession?.interaction;
    if (!interaction || interaction.status !== "open") return null;
    if (interaction.content.content_kind === "brand_form") return interaction.interaction_id;
    if (interaction.kind !== "concept_choice") return null;
    if (!("capability_id" in interaction.content)) return null;
    if (!interaction.content.capability_id.startsWith("brand_")) return null;
    return interaction.interaction_id;
  }, [guidanceSession?.interaction]);

  const staleBrandInteractionId = brandRecovery.state?.interactionId;
  useEffect(() => {
    if (!staleBrandInteractionId || !openBrandInteractionId
      || openBrandInteractionId === staleBrandInteractionId
      || guidanceSession?.interaction?.expected_session_revision !== guidanceSession?.revision) return;
    // A new authoritative question makes the previous card's recovery notice obsolete.
    clearBrandCardRecovery();
    setGuidedInteractionIssue(null);
  }, [clearBrandCardRecovery, guidanceSession, openBrandInteractionId, staleBrandInteractionId]);

  const triggerBrandNextQuestion = useCallback((
    currentStage: BrandStageV2 | null,
    submittedInteractionId: string | null = null,
    retryFailed = false,
  ) => {
    if (
      !brandMode
      || productionGateReason
      || brandContinuationPending
      || blocksAutomaticQuestion()
      || !workflowId
      || !currentStage
      || currentStage === "production"
      || (openBrandInteractionId && openBrandInteractionId !== submittedInteractionId)
    ) return undefined;
    const inFlight = brandNextQuestionInFlightRef.current;
    if (inFlight) return inFlight;

    const workflowGeneration = workflowGenerationRef.current;
    setBrandNextQuestionPending(true);
    setBrandNextQuestionIssue(null);
    const submission = retryFailed
      ? agentCanvasApi.brandNextQuestion(workflowId, { retryFailed: true })
      : agentCanvasApi.brandNextQuestion(workflowId);
    const request = submission
      .then(async () => {
        if (workflowGeneration === workflowGenerationRef.current) await refresh();
        if (workflowGeneration === workflowGenerationRef.current) await onBrandDecisionsRefresh?.();
      })
      .catch(() => {
        if (workflowGeneration === workflowGenerationRef.current) {
          setBrandNextQuestionIssue("下一阶段暂时无法加载。请重试，已确认的内容会保留。");
        }
      })
      .finally(() => {
        if (brandNextQuestionInFlightRef.current === request) {
          brandNextQuestionInFlightRef.current = null;
        }
        if (workflowGeneration === workflowGenerationRef.current) {
          setBrandNextQuestionPending(false);
        }
      });
    brandNextQuestionInFlightRef.current = request;
    return request;
  }, [blocksAutomaticQuestion, brandContinuationPending, brandMode, onBrandDecisionsRefresh, openBrandInteractionId, productionGateReason, refresh, workflowId]);

  const presentationStreams = useAgentCanvasPresentationStreams(
    workflowId,
    presentationStreamIds,
    presentationStreamSummaries,
  );
  const handledPresentationEventsRef = useRef(new Set<string>());

  useEffect(() => {
    const refreshStreamResult = () => {
      const finishSubmission = beginSubmission();
      void refresh().finally(finishSubmission);
    };
    Object.values(presentationStreams).forEach((view) => {
      const event = view.last_event;
      if (["completed", "failed", "superseded"].includes(view.status)
        && (!event || !["committed", "failed", "superseded"].includes(event.event_type))) {
        const summaryKey = `${view.stream_id}:discovered:${view.status}`;
        if (!handledPresentationEventsRef.current.has(summaryKey)) {
          handledPresentationEventsRef.current.add(summaryKey);
          // A completed summary may close a queued or stalled stream before
          // its terminal event; still load the authoritative conversation.
          refreshStreamResult();
        }
        return;
      }
      if (!event || !["committed", "failed", "superseded", "reset"].includes(event.event_type)) return;
      const eventKey = `${event.stream_id}:${event.sequence_no}`;
      if (handledPresentationEventsRef.current.has(eventKey)) return;
      handledPresentationEventsRef.current.add(eventKey);
      if (event.event_type === "reset" && (
        event.reset?.reason === "attempt_restarted" || event.reset?.reason === "final_replaced"
      )) return;
      if (event.stream_kind === "node_prompt") {
        void onWorkflowRefresh?.();
      } else {
        refreshStreamResult();
      }
    });
  }, [beginSubmission, onWorkflowRefresh, presentationStreams, refresh]);

  const submissionPending = submissionCount > 0 || sending || Boolean(
    actingProposalId || actingCommandPlanId || actingDecisionBundleId || actingGuidedActionId || actingInteractionId
  ) || pendingAgentTurnIds.some(id => submittedTurnIdsRef.current.has(id));
  const exportState = useGuidedExportState(guidanceSession, workflow, chatEvents, runtime);
  const production = useMemo(() => productionWork({
    session: guidanceSession, continuations, actions: currentSessionActions, nodes: workflow?.nodes ?? [],
    runtime, items, turns: turnsById, exportState,
  }), [guidanceSession, continuations, currentSessionActions, workflow?.nodes, runtime, items, turnsById, exportState]);
  const productionWorking = pendingWorkEventSequence >= 0 || production.working;
  const presentationWorking = submissionPending
    || readingLatestUserTurn
    || productionWorking
    || brandContinuationPending
    || advancingGuidance
    || brandNextQuestionPending
    || brandRecovery.pending
    || Boolean(postReadyBarrier)
    || pendingAgentTurnIds.length > 0
    || presentationStreamSummaries.some(summary => summary.stream_kind === "assistant" && summary.status === "open");

  useEffect(() => {
    if (!workflowId) {
      setPresentationStreamSummaries([]);
      return undefined;
    }
    let cancelled = false;
    let loadingStreams = false;
    const controller = new AbortController();
    const loadStreams = async () => {
      if (loadingStreams || typeof agentCanvasApi.listAgentCanvasPresentationStreams !== "function") return;
      loadingStreams = true;
      try {
        const response = await agentCanvasApi.listAgentCanvasPresentationStreams(workflowId, 20, { signal: controller.signal });
        if (cancelled) return;
        const summaries = response.streams.slice(0, 20);
        setPresentationStreamSummaries(summaries);
        const assistantIds = summaries
          .filter((summary) => summary.stream_kind === "assistant" && summary.status === "open")
          .map((summary) => summary.stream_id);
        setPresentationStreamIds((current) => (
          [...new Set([...assistantIds, ...current])].slice(0, 20)
        ));
      } catch {
        // Stream discovery is best effort and should never interrupt chat.
      } finally {
        loadingStreams = false;
      }
    };
    void loadStreams();
    if (!presentationWorking) return () => { cancelled = true; controller.abort(); };
    const timer = window.setInterval(() => { void loadStreams(); }, 2_000);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [presentationWorking, workflowId]);

  // After reopening the page a Brand continuation may be queued before its stream exists.
  useEffect(() => {
    if (!workflowId || !brandContinuationPending || !onBrandDecisionsUpdated) return;
    let cancelled = false;
    let reading = false;
    const timer = window.setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const panel = await agentCanvasApi.brandDecisions(workflowId);
        if (cancelled || panel.workflow_id !== workflowId) return;
        if (panel.continuation?.status === "queued" || panel.continuation?.status === "running") return;
        await refresh();
        if (!cancelled) onBrandDecisionsUpdated(panel);
      } catch {
        // A transient read failure leaves the last confirmed state in place.
      } finally {
        reading = false;
      }
    }, 2_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [brandContinuationPending, brandStage, onBrandDecisionsUpdated, refresh, workflowId]);

  // Workers can continue after the chat turn ends, even when SSE is disconnected.
  const hasPendingTurns = pendingAgentTurnIds.length > 0;
  const interaction = guidanceSession?.interaction;
  const missingProposal = interaction?.status === "open" && guidedInteractionReferences(interaction, items) === null;
  const pollExport = exportState === "queued" || exportState === "exporting" || exportState === "waiting"
    || exportState === "inputs_pending" || exportState === "published" || exportState === "delivery_failed" || exportState === "loading_node";
  const pollTimeline = pollExport || productionWorking || Boolean(actingInteractionId) || missingProposal;
  useEffect(() => {
    if (!hasPendingTurns && !pollTimeline) return;
    let reading = false;
    const timer = window.setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const ids = [...pendingAgentTurnIdsRef.current].filter(id => !terminalAgentTurnIdsRef.current.has(id));
        const reads: Array<Promise<unknown> | void> = ids.map(refreshTurn);
        if (pollTimeline || ids.length < pendingAgentTurnIdsRef.current.size) reads.push(refresh());
        if (pollExport) reads.push(onWorkflowRefresh?.());
        await Promise.allSettled(reads);
      } finally {
        reading = false;
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [hasPendingTurns, pollTimeline, pollExport, refresh, refreshTurn, onWorkflowRefresh]);

  const handleStructuredActionError = useCallback((actionError: unknown): boolean => {
    if (!isV2ApiError(actionError)) return false;
    if (
      actionError.code === "guided_action_stale"
      || actionError.code === "guided_action_superseded"
    ) {
      setNotice("This action is no longer current. The conversation was refreshed.");
      void refresh();
      return true;
    }
    if (actionError.code === "guided_action_no_effect") {
      void refresh();
      return true;
    }
    if (
      actionError.code === "guidance_revision_conflict"
      || actionError.code === "journey_revision_conflict"
      || actionError.code === "proposal_action_stale"
    ) {
      setNotice("The guidance session changed. Review the latest guidance state before trying again.");
      void refresh();
      void onWorkflowRefresh?.();
      return true;
    }
    if (actionError.code) {
      setWorkflowRecovery(conversationRecoveryFromError("workflow", actionError));
      return true;
    }
    return false;
  }, [onWorkflowRefresh, refresh]);

  const handleProposalFailure = useCallback(async (
    proposalId: string,
    actionError: unknown,
    fallbackMessage: string,
  ) => {
    if (
      isV2ApiError(actionError)
      && actionError.code
      && GUIDANCE_CONFLICT_ERROR_CODES.has(actionError.code)
    ) {
      setProposalIssues((current) => ({
        ...current,
        [proposalId]: agentCanvasChatErrorMessage(actionError.code!, actionError.message),
      }));
      setNotice("The guidance session changed. Review the latest guidance state before trying again.");
      await refresh();
      await onWorkflowRefresh?.();
      return;
    }
    if (handleProposalActionError(proposalId, actionError, setProposalIssues)) return;
    setProposalIssues((current) => ({
      ...current,
      [proposalId]: chatRequestErrorMessage(actionError, fallbackMessage),
    }));
  }, [onWorkflowRefresh, refresh]);

  useEffect(() => {
    return () => {
      refreshQueuedRef.current = false;
      if (chatRevisionRefreshTimerRef.current !== null) {
        window.clearTimeout(chatRevisionRefreshTimerRef.current);
        chatRevisionRefreshTimerRef.current = null;
      }
      refreshAbortControllerRef.current?.abort();
      refreshAbortControllerRef.current = null;
      refreshInFlightRef.current = null;
      brandNextQuestionInFlightRef.current = null;
    };
  }, [workflowId]);

  useEffect(() => {
    refreshGenerationRef.current += 1;
    workflowGenerationRef.current += 1;
    setPersistedItems([]);
    setOptimisticItems([]);
    setGuidedAnswerBubbles([]);
    setMessageSkillTitles({});
    setSubmissionCount(0);
    setPendingAgentTurnIds([]);
    setReadingLatestUserTurn(false);
    pendingAgentTurnIdsRef.current.clear();
    terminalAgentTurnIdsRef.current.clear();
    submittedTurnIdsRef.current.clear();
    setPresentationStreamIds([]);
    setPresentationStreamSummaries([]);
    setUsingTimelinePresentation(false);
    setTurnsById({});
    setRetryingSourceTurnIds({});
    setGuidanceSession(null);
    setSubmittedBrandFormInteraction(null);
    setGuidanceAdvancePrecondition(null);
    setCurrentSessionActions([]);
    setContinuations([]);
    processedEventSequenceRef.current = -1;
    setPendingWorkEventSequence(-1);
    setLoading(false);
    setTimelineHydrated(false);
    setInitialTimelineSequence(null);
    setPendingMessages(0);
    setFailedDraft(null);
    setBrandNextQuestionPending(false);
    setBrandNextQuestionIssue(null);
    setActingProposalId(null);
    setSubmittedProposalIds({});
    setActingDecisionBundleId(null);
    setActingCommandPlanId(null);
    setActingGuidedActionId(null);
    setActingInteractionId(null);
    setAdvancingGuidance(false);
    setPostReadyBarrier(null);
    setPostReadyCheckpoint(null);
    setPostReadyPollRevision(0);
    pendingActionTurnIdsRef.current.clear();
    submittedProposalIdsRef.current.clear();
    pendingCommandPlanIdsRef.current.clear();
    expectedReceiptIdsRef.current.clear();
    deliveredReceiptIdsRef.current.clear();
    retryingSourceTurnIdsRef.current.clear();
    presentationItemsByKeyRef.current.clear();
    proposalPointerHydrationsRef.current.clear();
    decisionBundlePointerHydrationsRef.current.clear();
    capabilityTurnHydrationsRef.current.clear();
    completedCapabilityTurnIdsRef.current.clear();
    messageTurnHydrationsRef.current.clear();
    terminalMessageTurnIdsRef.current.clear();
    submittedGuidanceAuthorityDigestsRef.current.clear();
    guidanceAdvanceInFlightRef.current = null;
    postReadyBarrierRef.current = null;
    guidedInteractionSubmitSeqRef.current = null;
    latestTimelineSequenceRef.current = -1;
    guidedInteractionIdempotencyKeysRef.current.clear();
    guidedInteractionSubmissionIdentityRef.current = null;
    pendingInteractionRevisionRef.current = null;
    brandNextQuestionInFlightRef.current = null;
    brandGuidedTurnIdRef.current = null;
    guidanceAdvanceRebaseRef.current = null;
    handledPresentationEventsRef.current.clear();
    setComposerRecovery(null);
    setTimelineRecovery(null);
    setWorkflowRecovery(null);
    setGuidedInteractionIssue(null);
    setNotice(null);
    setProposalIssues({});
  }, [workflowId]);

  useEffect(() => {
    const events = chatEvents.filter(event => event.workflow_id === workflowId && event.seq > processedEventSequenceRef.current);
    if (!events.length) return;
    processedEventSequenceRef.current = Math.max(...events.map(event => event.seq));
    const latestWork = events.findLast(event => PRODUCTION_WORK_EVENTS.has(event.event_type));
    if (latestWork) setPendingWorkEventSequence(latestWork.seq);
    events.forEach((event) => {
      if (!event.turn_id) return;
      if (event.event_type === "agent_turn_completed" || event.event_type === "agent_turn_failed" || event.event_type === "agent_turn_interrupted") {
        markTurnTerminal(event.turn_id);
      }
    });
    events.forEach((event) => {
      if (!event.turn_id) return;
      if (
        event.event_type === "agent_turn_queued"
        || event.event_type === "agent_turn_waiting"
        || event.event_type === "agent_turn_started"
      ) {
        if (!terminalAgentTurnIdsRef.current.has(event.turn_id)) {
          pendingAgentTurnIdsRef.current.add(event.turn_id);
        }
      }
    });
    const reconciled = [...pendingAgentTurnIdsRef.current];
    setPendingAgentTurnIds((current) => (
      reconciled.length === current.length
        && reconciled.every((turnId, index) => turnId === current[index])
        ? current
        : reconciled
    ));
    const turnIds = new Set<string>();
    events.forEach((event) => {
      if (event.event_type === "action_receipt_created") {
        const receiptId = event.payload?.receipt_id;
        if (typeof receiptId === "string" && !deliveredReceiptIdsRef.current.has(receiptId)) {
          expectedReceiptIdsRef.current.add(receiptId);
        }
      }
      if (
        event.event_type === "agent_turn_waiting" || event.event_type === "agent_turn_interrupted"
        || event.event_type.startsWith("continuation_")
        || event.event_type.startsWith("agent_command_")
        || event.event_type.startsWith("proposal_materialization_")
        || event.event_type.startsWith("agent_operation_")
        || event.event_type === "chat_turn_retry_accepted"
        || event.event_type === "guidance_advance_accepted"
        || event.event_type === "journey_stage_recovered"
      ) {
        const turnId = event.turn_id
          ?? (typeof event.payload?.turn_id === "string" ? event.payload.turn_id : null);
        if (turnId) turnIds.add(turnId);
      }
    });
    turnIds.forEach(id => { void refreshTurn(id); });
  }, [chatEvents, markTurnTerminal, refreshTurn, workflowId]);

  useEffect(() => {
    proposalPointerHydrationsRef.current.clear();
    decisionBundlePointerHydrationsRef.current.clear();
    // A timeline read begun before the initial runtime baseline can miss work
    // already included in the event cursor where the live subscription starts.
    scheduleChatRevisionRefresh();
  }, [chatRevision, terminalTurnRevision, runtimeWorkflowId, scheduleChatRevisionRefresh]);

  useEffect(() => {
    if (!guidanceSession) return;
    const authoritativeInteraction = guidanceSession.interaction;
    if (
      submittedBrandFormInteraction
      && authoritativeInteraction
      && authoritativeInteraction.interaction_id !== submittedBrandFormInteraction.interaction_id
    ) {
      setSubmittedBrandFormInteraction(null);
    }
    if (submittedBrandFormInteraction && brandStage === "production") {
      setSubmittedBrandFormInteraction(null);
    }
    if (!actingInteractionId) {
      if (authoritativeInteraction?.status === "submitted") {
        pendingInteractionRevisionRef.current = {
          interactionId: authoritativeInteraction.interaction_id,
          revision: authoritativeInteraction.revision,
        };
        setActingInteractionId(authoritativeInteraction.interaction_id);
      }
      return;
    }
    if (
      authoritativeInteraction?.interaction_id === actingInteractionId
      && (
        authoritativeInteraction.status === "open"
        || authoritativeInteraction.status === "submitted"
      )
    ) {
      const pendingRevision = pendingInteractionRevisionRef.current;
      // Option expansion republishes the same card identity at a newer revision.
      const republished = authoritativeInteraction.status === "open"
        && pendingRevision?.interactionId === actingInteractionId
        && authoritativeInteraction.revision > pendingRevision.revision;
      if (!republished) return;
    }
    guidedInteractionSubmitSeqRef.current = null;
    pendingInteractionRevisionRef.current = null;
    setActingInteractionId(null);
  }, [actingInteractionId, brandStage, guidanceSession, submittedBrandFormInteraction]);

  useEffect(() => {
    if (!actingInteractionId) return;
    const interaction = guidanceSession?.interaction;
    if (
      !interaction
      || interaction.interaction_id !== actingInteractionId
      || interaction.content.content_kind !== "concept_choice"
    ) return;
    const proposalId = interaction.content.proposal_id;
    if (!proposalId) return;
    const materializationFailed = chatEvents.some((event) => (
      event.workflow_id === workflowId
      && event.event_type === "proposal_materialization_failed"
      && event.payload?.proposal_id === proposalId
      && event.seq > (guidedInteractionSubmitSeqRef.current ?? -1)
    ));
    if (materializationFailed) {
      const submissionIdentity = guidedInteractionSubmissionIdentityRef.current;
      if (submissionIdentity) {
        guidedInteractionIdempotencyKeysRef.current.delete(submissionIdentity);
        guidedInteractionSubmissionIdentityRef.current = null;
      }
      guidedInteractionSubmitSeqRef.current = null;
      setActingInteractionId(null);
    }
  }, [actingInteractionId, chatEvents, guidanceSession, workflowId]);

  useEffect(() => {
    if (!actingInteractionId) return;
    const interaction = guidanceSession?.interaction;
    if (
      !interaction
      || interaction.interaction_id !== actingInteractionId
      || interaction.content.content_kind !== "product_source"
    ) return;
    const inputKind = interaction.content.input_kind;
    const failure = chatEvents.find((event) => (
      event.workflow_id === workflowId
      && event.event_type === "guided_product_source_failed"
      && event.payload?.input_kind === inputKind
      && event.seq > (guidedInteractionSubmitSeqRef.current ?? -1)
    ));
    if (!failure) return;
    const errorCode = typeof failure.payload?.error_code === "string"
      ? failure.payload.error_code
      : "guided_product_source_failed";
    setGuidedInteractionIssue(productSourceDecisionDockIssueFromCode(errorCode));
    const submissionIdentity = guidedInteractionSubmissionIdentityRef.current;
    if (submissionIdentity) {
      guidedInteractionIdempotencyKeysRef.current.delete(submissionIdentity);
      guidedInteractionSubmissionIdentityRef.current = null;
    }
    guidedInteractionSubmitSeqRef.current = null;
    setActingInteractionId(null);
  }, [actingInteractionId, chatEvents, guidanceSession, workflowId]);

  const submitGuidanceAdvance = useCallback(async (
    precondition: GuidanceAdvancePreconditionV1,
    isReplacement: boolean,
    options: GuidanceAdvanceAttemptOptions = {},
  ) => {
    if (!workflowId || guidanceAdvanceInFlightRef.current) return;
    if (productionGateReason) return;
    if (!brandContextReady) return;
    if (brandMode && brandStage !== "production") return;
    if (
      submittedGuidanceAuthorityDigestsRef.current.has(precondition.authority_digest)
      && !options.allowAuthorityReplay
    ) return;
    const workflowGeneration = workflowGenerationRef.current;
    const idempotencyKey = options.idempotencyKey
      ?? guidanceAdvanceIdempotencyKey(workflowId, precondition.authority_digest);
    submittedGuidanceAuthorityDigestsRef.current.add(precondition.authority_digest);
    guidanceAdvanceInFlightRef.current = precondition.authority_digest;
    setAdvancingGuidance(true);
    setWorkflowRecovery(null);
    try {
      const accepted = await agentCanvasApi.advanceAgentCanvasGuidance(
        workflowId,
        { precondition },
        idempotencyKey,
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      guidanceAdvanceRebaseRef.current = null;
      trackAcceptedTurn(accepted);
      void refresh();
    } catch (advanceError) {
      if (workflowGeneration !== workflowGenerationRef.current) return;
      if (isV2ApiError(advanceError) && advanceError.code === "active_continuation_conflict") {
        guidanceAdvanceRebaseRef.current = null;
        void refresh();
        void onWorkflowRefresh?.();
        return;
      }
      if (isV2ApiError(advanceError) && advanceError.code === "guidance_post_ready_pending") {
        const barrier = pendingPostReadyBarrier(advanceError, precondition, idempotencyKey);
        if (!barrier) {
          setWorkflowRecovery(conversationRecoveryFromError(
            "workflow",
            new Error(agentCanvasChatErrorMessage(
              "post_ready_checkpoint_unavailable",
              advanceError.message,
            )),
          ));
          void refresh();
          void onWorkflowRefresh?.();
          return;
        }
        postReadyBarrierRef.current = barrier;
        setPostReadyCheckpoint(null);
        setPostReadyBarrier(barrier);
        setNotice("Preparing the current production step before continuing.");
        return;
      }
      if (isV2ApiError(advanceError) && advanceError.code === "guidance_advance_stale") {
        if (isReplacement) {
          guidanceAdvanceRebaseRef.current = null;
          setWorkflowRecovery(conversationRecoveryFromError("workflow", advanceError));
          return;
        }
        guidanceAdvanceRebaseRef.current = {
          stalePrecondition: precondition,
          replacementAttempted: false,
        };
        setNotice("The guidance state changed. Refreshing the current production step.");
        await refresh();
        return;
      }
      setWorkflowRecovery(conversationRecoveryFromError("workflow", advanceError));
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        guidanceAdvanceInFlightRef.current = null;
        setAdvancingGuidance(false);
      }
    }
  }, [brandContextReady, brandMode, brandStage, onWorkflowRefresh, productionGateReason, refresh, trackAcceptedTurn, workflowId]);

  useEffect(() => {
    if (!workflowId || !postReadyBarrier) return;
    let disposed = false;
    let timer: number | null = null;
    const isCurrentBarrier = () => postReadyBarrierRef.current === postReadyBarrier;
    const clearBarrier = () => {
      if (!isCurrentBarrier()) return;
      postReadyBarrierRef.current = null;
      setPostReadyBarrier(null);
    };
    const scheduleNextPoll = () => {
      timer = window.setTimeout(() => {
        if (!disposed && isCurrentBarrier()) {
          setPostReadyPollRevision((revision) => revision + 1);
        }
      }, postReadyBarrier.retryAfterMs);
    };
    const poll = async () => {
      try {
        const checkpoint = await agentCanvasApi.agentCanvasPostReadyCheckpoint(
          workflowId,
          postReadyBarrier.executionId,
        );
        if (disposed || !isCurrentBarrier()) return;
        if (
          checkpoint.workflow_id !== workflowId
          || checkpoint.execution_id !== postReadyBarrier.executionId
        ) {
          clearBarrier();
          setWorkflowRecovery(conversationRecoveryFromError(
            "workflow",
            new Error("post_ready_checkpoint_unavailable: The production checkpoint no longer matches this workflow."),
          ));
          void refresh();
          void onWorkflowRefresh?.();
          return;
        }
        setPostReadyCheckpoint(checkpoint);
        if (checkpoint.status === "pending") {
          scheduleNextPoll();
          return;
        }
        if (checkpoint.status === "failed") {
          clearBarrier();
          setWorkflowRecovery(conversationRecoveryFromError(
            "workflow",
            new Error(postReadyFailureMessage(checkpoint)),
          ));
          return;
        }
        if (guidanceSession?.awaiting) {
          clearBarrier();
          setNotice("The current guided action must finish before production can continue.");
          void refresh();
          return;
        }
        clearBarrier();
        setNotice("Production work is ready. Continuing the guided step.");
        void submitGuidanceAdvance(postReadyBarrier.precondition, false, {
          idempotencyKey: postReadyBarrier.idempotencyKey,
          allowAuthorityReplay: true,
        });
      } catch (checkpointError) {
        if (disposed || !isCurrentBarrier()) return;
        if (isV2ApiError(checkpointError) && checkpointError.code === "post_ready_checkpoint_unavailable") {
          clearBarrier();
          setWorkflowRecovery(conversationRecoveryFromError("workflow", checkpointError));
          void refresh();
          void onWorkflowRefresh?.();
          return;
        }
        if (isV2ApiError(checkpointError)) {
          clearBarrier();
          setWorkflowRecovery(conversationRecoveryFromError("workflow", checkpointError));
          return;
        }
        setNotice("Waiting for the current production step to settle.");
        scheduleNextPoll();
      }
    };
    void poll();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [
    onWorkflowRefresh,
    postReadyBarrier,
    postReadyPollRevision,
    refresh,
    submitGuidanceAdvance,
    guidanceSession?.awaiting,
    workflowId,
  ]);

  useEffect(() => {
    const rebase = guidanceAdvanceRebaseRef.current;
    if (guidanceSession?.awaiting) {
      if (rebase) guidanceAdvanceRebaseRef.current = null;
      return;
    }
    if (!guidanceAdvancePrecondition) {
      if (rebase) guidanceAdvanceRebaseRef.current = null;
      return;
    }
    if (rebase) {
      if (rebase.replacementAttempted || !mayRebaseGuidanceAdvance(
        rebase.stalePrecondition,
        guidanceAdvancePrecondition,
      )) {
        guidanceAdvanceRebaseRef.current = null;
        setNotice("The guidance state changed. The latest projected state now controls the next step.");
        return;
      }
      rebase.replacementAttempted = true;
      void submitGuidanceAdvance(guidanceAdvancePrecondition, true);
      return;
    }
    void submitGuidanceAdvance(guidanceAdvancePrecondition, false);
  }, [brandContextReady, guidanceAdvancePrecondition, guidanceSession?.awaiting, submitGuidanceAdvance]);

  const submit = useCallback(async (draft: SubmitDraft) => {
    if (!workflowId || !draft.text.trim()) return false;
    const workflowGeneration = workflowGenerationRef.current;
    const optimisticId = createOperationKey("optimistic");
    const idempotencyKey = draft.idempotencyKey ?? createOperationKey("chat");
    const videoSkillRunId = draft.videoSkillRunId === undefined
      ? activeVideoSkillRunId
      : draft.videoSkillRunId;
    const skillTitle = draft.skillTitle?.trim() || null;
    if (skillTitle) {
      setMessageSkillTitles((current) => ({
        ...current,
        [optimisticId]: skillTitle,
      }));
    }
    setOptimisticItems((current) => [...current, {
      item_type: "message",
      message_kind: "conversation",
      message_id: optimisticId,
      conversation_id: "pending",
      speaker: "user",
      text: draft.text.trim(),
      linked_node_ids: draft.mentionedNodeIds,
      ...(draft.mediaReferences?.length ? { metadata: { media_references: draft.mediaReferences } } : {}),
      script_node_id: null,
      proposal_id: null,
      capability_id: null,
      sequence: Date.now(),
      created_at: new Date().toISOString(),
    }]);
    setPendingMessages(count => count + 1);
    setFailedDraft(null);
    setComposerRecovery(null);
    try {
      const accepted = await agentCanvasApi.submitAgentCanvasChatMessage(workflowId, {
        text: draft.text.trim(),
        mentioned_node_ids: draft.mentionedNodeIds,
        ...(draft.mediaReferences?.length ? { media_references: draft.mediaReferences } : {}),
        mentioned_image_asset_ids: draft.mentionedImageAssetIds,
        video_skill_run_id: videoSkillRunId,
        response_locale: responseLocale,
      }, idempotencyKey);
      if (workflowGeneration !== workflowGenerationRef.current) return false;
      if (accepted.message_id) {
        setOptimisticItems((current) => current.map((item) => (
          item.item_type === "message" && item.message_id === optimisticId
            ? {
                ...item,
                message_id: accepted.message_id!,
                conversation_id: accepted.conversation_id,
                metadata: {
                  ...item.metadata,
                  turn_id: accepted.turn_id,
                },
              }
            : item
        )));
        if (skillTitle) {
          setMessageSkillTitles((current) => {
            const next = { ...current };
            delete next[optimisticId];
            next[accepted.message_id!] = skillTitle;
            return next;
          });
        }
      }
      trackAcceptedTurn(accepted);
      setComposerRecovery(null);
      return true;
    } catch (submitError) {
      if (workflowGeneration !== workflowGenerationRef.current) return false;
      setOptimisticItems((current) => current.filter((item) => (
        item.item_type !== "message" || item.message_id !== optimisticId
      )));
      setMessageSkillTitles((current) => {
        if (!(optimisticId in current)) return current;
        const next = { ...current };
        delete next[optimisticId];
        return next;
      });
      setFailedDraft({ ...draft, videoSkillRunId, idempotencyKey });
      setComposerRecovery(conversationRecoveryFromError(
        "composer",
        submitError,
        { retryable: true },
      ));
      return false;
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setPendingMessages(count => count - 1);
      }
    }
  }, [activeVideoSkillRunId, responseLocale, trackAcceptedTurn, workflowId]);

  const selectProposal = useCallback(async (
    proposal: Pick<ConceptProposalV2, "proposal_id" | "availability">,
    actionDescriptor: ProposalActionDescriptorV2,
    optionId: string,
    acceptedReferences: ProposedDraftReferenceV2[],
  ) => {
    const proposalId = proposal.proposal_id;
    if (
      !workflowId
      || proposal.availability !== "open"
      || actingProposalId
      || submittedProposalIdsRef.current.has(proposalId)
      || actionDescriptor.action !== "select_option"
    ) return;
    const workflowGeneration = workflowGenerationRef.current;
    submittedProposalIdsRef.current.add(proposalId);
    setSubmittedProposalIds((current) => ({ ...current, [proposalId]: true }));
    setActingProposalId(proposalId);
    setProposalIssues((current) => {
      const next = { ...current };
      delete next[proposalId];
      return next;
    });
    try {
      const request = {
        action_id: actionDescriptor.action_id,
        expected_session_revision: actionDescriptor.expected_session_revision,
        action: "select_option",
        option_id: optionId,
        accepted_references: acceptedReferences,
      } as const;
      const accepted = await agentCanvasApi.actOnAgentCanvasProposal(
        workflowId,
        proposalId,
        request,
        createOperationKey("proposal-select-option"),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      pendingActionTurnIdsRef.current.add(accepted.turn_id);
      trackAcceptedTurn(accepted);
      proposalPointerHydrationsRef.current.delete(proposalId);
      void refresh();
    } catch (actionError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        submittedProposalIdsRef.current.delete(proposalId);
        setSubmittedProposalIds((current) => {
          if (!(proposalId in current)) return current;
          const next = { ...current };
          delete next[proposalId];
          return next;
        });
        await handleProposalFailure(proposalId, actionError, "The proposal could not be selected.");
      }
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setActingProposalId(null);
      }
    }
  }, [actingProposalId, handleProposalFailure, refresh, trackAcceptedTurn, workflowId]);

  const reviseProposal = useCallback(async (
    proposalId: string,
    actionDescriptor: ProposalActionDescriptorV2,
    instruction: string,
  ) => {
    if (
      !workflowId
      || !instruction.trim()
      || actingProposalId
      || !["revise_options", "revise_direction"].includes(actionDescriptor.action)
    ) return;
    const workflowGeneration = workflowGenerationRef.current;
    setActingProposalId(proposalId);
    setProposalIssues((current) => {
      const next = { ...current };
      delete next[proposalId];
      return next;
    });
    try {
      const request = actionDescriptor.action === "revise_direction"
        ? {
            action_id: actionDescriptor.action_id,
            expected_session_revision: actionDescriptor.expected_session_revision,
            action: "revise_direction" as const,
            option_id: actionDescriptor.option_id ?? "",
            instruction: instruction.trim(),
          }
        : {
            action_id: actionDescriptor.action_id,
            expected_session_revision: actionDescriptor.expected_session_revision,
            action: "revise_options" as const,
            instruction: instruction.trim(),
          };
      if (request.action === "revise_direction" && !request.option_id) return;
      const accepted = await agentCanvasApi.actOnAgentCanvasProposal(
        workflowId,
        proposalId,
        request,
        createOperationKey(`proposal-${request.action.replaceAll("_", "-")}`),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      pendingActionTurnIdsRef.current.add(accepted.turn_id);
      trackAcceptedTurn(accepted);
      proposalPointerHydrationsRef.current.delete(proposalId);
      void refresh();
    } catch (actionError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        await handleProposalFailure(proposalId, actionError, "The proposal could not be revised.");
      }
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setActingProposalId(null);
      }
    }
  }, [actingProposalId, handleProposalFailure, refresh, trackAcceptedTurn, workflowId]);

  const applyProposalAction = useCallback(async (
    proposalId: string,
    actionDescriptor: ProposalActionDescriptorV2,
  ) => {
    if (
      !workflowId
      || actingProposalId
      || !["defer_topic", "exclude_element", "delegate_choice", "reuse_direction"].includes(actionDescriptor.action)
    ) return;
    const workflowGeneration = workflowGenerationRef.current;
    setActingProposalId(proposalId);
    setProposalIssues((current) => {
      const next = { ...current };
      delete next[proposalId];
      return next;
    });
    try {
      const request = actionDescriptor.action === "reuse_direction"
        ? {
            action_id: actionDescriptor.action_id,
            expected_session_revision: actionDescriptor.expected_session_revision,
            action: "reuse_direction" as const,
            option_id: actionDescriptor.option_id ?? "",
          }
        : {
            action_id: actionDescriptor.action_id,
            expected_session_revision: actionDescriptor.expected_session_revision,
            action: actionDescriptor.action as "defer_topic" | "exclude_element" | "delegate_choice",
          };
      if (request.action === "reuse_direction" && !request.option_id) return;
      const accepted = await agentCanvasApi.actOnAgentCanvasProposal(
        workflowId,
        proposalId,
        request,
        createOperationKey(`proposal-${actionDescriptor.action.replaceAll("_", "-")}`),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      pendingActionTurnIdsRef.current.add(accepted.turn_id);
      trackAcceptedTurn(accepted);
      proposalPointerHydrationsRef.current.delete(proposalId);
      void refresh();
    } catch (actionError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        await handleProposalFailure(proposalId, actionError, "The proposal action could not be applied.");
      }
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setActingProposalId(null);
      }
    }
  }, [actingProposalId, handleProposalFailure, refresh, trackAcceptedTurn, workflowId]);

  const actOnCommandPlan = useCallback(async (
    planId: string,
    action: "confirm" | "reject",
  ) => {
    if (!workflowId || actingCommandPlanId) return;
    const workflowGeneration = workflowGenerationRef.current;
    pendingCommandPlanIdsRef.current.add(planId);
    setActingCommandPlanId(planId);
    setWorkflowRecovery(null);
    try {
      const accepted = await agentCanvasApi.actOnAgentCanvasCommandPlan(
        workflowId,
        planId,
        { action },
        createOperationKey(`command-${action}`),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      pendingActionTurnIdsRef.current.add(accepted.turn_id);
      trackAcceptedTurn(accepted);
      void refresh();
    } catch (actionError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        pendingCommandPlanIdsRef.current.delete(planId);
        if (!handleStructuredActionError(actionError)) {
          setWorkflowRecovery(conversationRecoveryFromError("workflow", actionError));
        }
      }
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setActingCommandPlanId(null);
      }
    }
  }, [actingCommandPlanId, handleStructuredActionError, refresh, trackAcceptedTurn, workflowId]);

  const applyGuidedAction = useCallback(async (action: GuidanceSessionActionV2) => {
    const actionId = action.action_id;
    if (!workflowId || actingGuidedActionId) return;
    if (action.action === "set_creative_authority" && !action.authority) {
      setWorkflowRecovery(conversationRecoveryFromError(
        "workflow",
        new Error("The creative authority action is incomplete. Refresh the conversation and try again."),
      ));
      return;
    }
    const workflowGeneration = workflowGenerationRef.current;
    setActingGuidedActionId(actionId);
    setWorkflowRecovery(null);
    try {
      const accepted = await agentCanvasApi.applyAgentCanvasGuidedAction(
        workflowId,
        actionId,
        action.action === "set_creative_authority"
          ? {
              confirmed: true,
              action: "set_creative_authority",
              authority: action.authority!,
              expected_session_revision: action.expected_session_revision,
            }
          : { confirmed: true },
        createOperationKey("guided-action"),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      pendingActionTurnIdsRef.current.add(actionId);
      trackAcceptedTurn(accepted);
      void refresh();
    } catch (actionError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        if (!handleStructuredActionError(actionError)) {
          setWorkflowRecovery(conversationRecoveryFromError("workflow", actionError));
        }
      }
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setActingGuidedActionId(null);
      }
    }
  }, [actingGuidedActionId, handleStructuredActionError, refresh, trackAcceptedTurn, workflowId]);

  const actOnDecisionBundle = useCallback(async (
    bundleId: string,
    request: DecisionBundleActionRequestV2,
  ) => {
    if (!workflowId || actingDecisionBundleId) return;
    const workflowGeneration = workflowGenerationRef.current;
    setActingDecisionBundleId(bundleId);
    setWorkflowRecovery(null);
    try {
      const accepted = await agentCanvasApi.actOnAgentCanvasDecisionBundle(
        workflowId,
        bundleId,
        request,
        createOperationKey(`decision-bundle-${request.action}`),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return;
      trackAcceptedTurn(accepted);
      decisionBundlePointerHydrationsRef.current.delete(bundleId);
      void refresh();
    } catch (actionError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        if (!handleStructuredActionError(actionError)) {
          setWorkflowRecovery(conversationRecoveryFromError("workflow", actionError));
        }
      }
    } finally {
      if (workflowGeneration === workflowGenerationRef.current) {
        setActingDecisionBundleId(null);
      }
    }
  }, [actingDecisionBundleId, handleStructuredActionError, refresh, trackAcceptedTurn, workflowId]);

  const submitGuidedInteraction = useCallback(async (
    interaction: GuidedInteractionV1,
    request: GuidedInteractionSubmitRequestV1,
  ) => {
    if (!workflowId || productionGateReason || actingInteractionId || interaction.status !== "open" || blocksSubmission(interaction.interaction_id)) return false;
    if (brandMode && brandStage && interaction.content.content_kind === "concept_choice"
      && ["brand_skill-stack", "brand_skill-stack-early"].includes(interaction.content.capability_id)
      && interaction.content.capability_id !== `brand_${brandStage}`) return false;
    if (brandMode && brandStage === "treatment" && request.submission_kind === "concept_choice"
      && request.action === "delegate") {
      setGuidedInteractionIssue({ code: "guided_interaction_action_not_allowed", summary: "请先选择候选方案，再通过最终审阅中的步骤编辑器修改内容。", detail: null, fieldId: null, retryable: false });
      return false;
    }
    const workflowGeneration = workflowGenerationRef.current;
    pendingInteractionRevisionRef.current = {
      interactionId: interaction.interaction_id,
      revision: interaction.revision,
    };
    setActingInteractionId(interaction.interaction_id);
    guidedInteractionSubmitSeqRef.current = chatEvents.reduce(
      (latest, event) => Math.max(latest, event.seq),
      -1,
    );
    const answerBubbles = buildGuidedAnswerBubbles(
      interaction,
      request,
      latestTimelineSequenceRef.current,
    );
    const previousAnswerBubbles = guidedAnswerBubbles.filter(bubble => bubble.interaction_id === interaction.interaction_id);
    if (answerBubbles.length) {
      setGuidedAnswerBubbles((current) => [
        ...current.filter((bubble) => bubble.interaction_id !== interaction.interaction_id),
        ...answerBubbles,
      ]);
    }
    setGuidedInteractionIssue(null);
    const isBrandInteraction = interaction.content.content_kind === "brand_form"
      || (interaction.content.content_kind === "concept_choice"
        && interaction.content.capability_id.startsWith("brand_"));
    const finishSubmission = beginSubmission();
    try {
      const submissionIdentity = `${interaction.interaction_id}:${interaction.revision}:${JSON.stringify(request)}`;
      guidedInteractionSubmissionIdentityRef.current = submissionIdentity;
      let idempotencyKey = guidedInteractionIdempotencyKeysRef.current.get(submissionIdentity);
      if (!idempotencyKey) {
        idempotencyKey = createOperationKey(`guided-interaction-${interaction.kind}`);
        guidedInteractionIdempotencyKeysRef.current.set(submissionIdentity, idempotencyKey);
        if (guidedInteractionIdempotencyKeysRef.current.size > 64) {
          const oldest = guidedInteractionIdempotencyKeysRef.current.keys().next().value;
          if (oldest) guidedInteractionIdempotencyKeysRef.current.delete(oldest);
        }
      }
      const accepted = await agentCanvasApi.submitAgentCanvasGuidedInteraction(
        workflowId,
        interaction.interaction_id,
        request,
        idempotencyKey,
      );
      if (workflowGeneration !== workflowGenerationRef.current) return false;
      if (interaction.content.content_kind === "brand_form") {
        setSubmittedBrandFormInteraction({ ...interaction, status: "submitted" });
      }
      setNotice(accepted.replayed ? "The existing submission is still being processed." : null);
      await refresh();
      if (isBrandInteraction) {
        const refreshedBrandStage = onBrandDecisionsRefresh
          ? await onBrandDecisionsRefresh()
          : brandStage;
        if (workflowGeneration !== workflowGenerationRef.current) return false;
        if (refreshedBrandStage) {
          void triggerBrandNextQuestion(refreshedBrandStage, interaction.interaction_id);
        }
      }
    } catch (interactionError) {
      if (workflowGeneration !== workflowGenerationRef.current) return false;
      setGuidedAnswerBubbles((current) => [
        ...current.filter(bubble => bubble.interaction_id !== interaction.interaction_id),
        ...previousAnswerBubbles,
      ].sort((left, right) => left.sequence - right.sequence));
      setGuidedInteractionIssue(
        request.submission_kind === "product_source"
          ? productSourceDecisionDockIssueFromError(interactionError)
          : decisionDockIssueFromError(interactionError),
      );
      const staleBrandForm = request.submission_kind === "brand_form"
        && isV2ApiError(interactionError)
        && interactionError.status === 409;
      const staleBrandCard = isBrandInteraction && isV2ApiError(interactionError)
        && (interactionError.code === "brand_context_stale" || interactionError.code === "guided_interaction_stale");
      if (staleBrandForm) {
        setGuidedInteractionIssue({
          code: "brand_context_stale",
          summary: "表单内容已更新。请核对保留的填写内容后，再确认整张表。",
          detail: null,
          fieldId: null,
          retryable: false,
        });
        await refresh();
        await onBrandDecisionsRefresh?.();
      } else if (staleBrandCard) {
        markBrandCardStale(interaction.interaction_id, interactionError.code === "brand_context_stale");
      } else if (isDecisionDockStaleError(interactionError)) {
        await refresh();
        await onWorkflowRefresh?.();
      }
      guidedInteractionSubmitSeqRef.current = null;
      setActingInteractionId(null);
      return false;
    } finally {
      finishSubmission();
    }
    // The conversation already has the accepted result. Canvas refreshes can
    // finish later or fail independently of the user's submitted answer.
    try {
      await onWorkflowRefresh?.();
      if (workflowGeneration !== workflowGenerationRef.current) return true;
      await onRuntimeRefresh?.();
      if (workflowGeneration !== workflowGenerationRef.current) return true;
      await onAssetsRefresh?.();
    } catch (refreshError) {
      if (workflowGeneration === workflowGenerationRef.current) {
        setWorkflowRecovery(conversationRecoveryFromError("workflow", refreshError));
      }
    }
    return true;
  }, [
    beginSubmission, actingInteractionId,
    blocksSubmission,
    markBrandCardStale,
    guidedAnswerBubbles,
    brandMode,
    brandStage,
    chatEvents,
    onBrandDecisionsRefresh,
    onRuntimeRefresh,
    onAssetsRefresh,
    onWorkflowRefresh,
    productionGateReason,
    refresh,
    triggerBrandNextQuestion,
    workflowId,
  ]);

  const retryTurn = useCallback(async (
    turnId: string,
    actionableFailure: ActionableFailureV1 | null | undefined,
  ) => {
    if (
      !workflowId
      || workflowRevision === null
      || sending
      || !canRetryFailureInScope(actionableFailure, "turn")
      || retryingSourceTurnIdsRef.current.has(turnId)
    ) return false;
    const workflowGeneration = workflowGenerationRef.current;
    const finishSubmission = beginSubmission();
    retryingSourceTurnIdsRef.current.add(turnId);
    setRetryingSourceTurnIds((current) => ({ ...current, [turnId]: "pending" }));
    try {
      const accepted = await agentCanvasApi.retryAgentCanvasChatTurn(
        workflowId,
        turnId,
        {
          expected_session_revision: guidanceSession?.revision ?? 0,
          expected_workflow_revision: workflowRevision,
        },
        createOperationKey(`chat-turn-retry-${turnId}`),
      );
      if (workflowGeneration !== workflowGenerationRef.current) return false;
      trackAcceptedTurn({ ...accepted, retry_of_turn_id: accepted.retry_of_turn_id ?? turnId });
      setNotice(accepted.replayed ? "The existing recovery attempt is still in progress." : null);
      void refresh();
      return true;
    } catch (retryError) {
      if (workflowGeneration !== workflowGenerationRef.current) return false;
      retryingSourceTurnIdsRef.current.delete(turnId);
      setRetryingSourceTurnIds((current) => {
        if (!(turnId in current)) return current;
        const next = { ...current };
        delete next[turnId];
        return next;
      });
      if (
        isV2ApiError(retryError)
        && retryError.code
        && TURN_RETRY_AUTHORITY_ERROR_CODES.has(retryError.code)
      ) {
        setNotice("This failed request no longer matches the latest state. Review the refreshed conversation before trying again.");
        void onWorkflowRefresh?.();
        void refresh();
        return false;
      }
      setNotice("The failed response could not be retried. Try again when ready.");
      return false;
    } finally {
      finishSubmission();
    }
  }, [beginSubmission, guidanceSession?.revision, onWorkflowRefresh, refresh, sending, trackAcceptedTurn, workflowId, workflowRevision]);

  const retryCapabilityActivity = useCallback((activity: ChatCapabilityActivityV2) => {
    if (activity.status !== "failed") return Promise.resolve(false);
    return retryTurn(
      activity.turn_id,
      activityActionableFailure(activity, turnsById[activity.turn_id]),
    );
  }, [retryTurn, turnsById]);

  const retryProposalMaterialization = useCallback((
    materialization: ProposalMaterializationProjectionV2,
  ) => {
    if (materialization.status !== "failed") return Promise.resolve(false);
    return retryTurn(materialization.turn_id, materialization.error?.actionable_failure);
  }, [retryTurn]);

  // Brand Professional questions begin only after the authoritative Agent
  // intent classifies a completed turn as guided production. Ordinary
  // conversation (including greetings and identity questions) must not open
  // a Brand interaction merely because the Brand canvas is visible.
  useEffect(() => {
    if (!brandMode || !workflowId || !brandStage || !timelineHydrated) return;
    if (!hasGuidedProductionIntent) return;
    const turnId = productionIntentMessage?.metadata?.turn_id;
    if (typeof turnId !== "string" || brandGuidedTurnIdRef.current === turnId) return;
    brandGuidedTurnIdRef.current = turnId;
    void triggerBrandNextQuestion(brandStage);
  }, [brandMode, brandStage, hasGuidedProductionIntent, productionIntentMessage, timelineHydrated, triggerBrandNextQuestion, workflowId]);

  useEffect(() => {
    const terminalProposalIds = new Set(items.flatMap((item) => (
      item.item_type === "proposal" && item.proposal.availability !== "open"
        ? [item.proposal.proposal_id]
        : []
    )));
    if (terminalProposalIds.size === 0) return;
    let changed = false;
    for (const proposalId of terminalProposalIds) {
      changed = submittedProposalIdsRef.current.delete(proposalId) || changed;
    }
    if (!changed) return;
    setSubmittedProposalIds((current) => {
      const next = { ...current };
      for (const proposalId of terminalProposalIds) delete next[proposalId];
      return next;
    });
  }, [items]);
  useEffect(() => {
    latestTimelineSequenceRef.current = items.reduce(
      (latest, item) => Math.max(latest, item.sequence),
      -1,
    );
  }, [items]);
  const visibleGuidedInteraction = useMemo(() => {
    // A refresh after a 202 can still return the previous form. Keep its
    // submitted state until the next interaction arrives so it stays retired.
    const authoritativeInteraction = guidanceSession?.interaction ?? null;
    const interaction = submittedBrandFormInteraction
      && (!authoritativeInteraction
        || authoritativeInteraction.interaction_id === submittedBrandFormInteraction.interaction_id)
      ? submittedBrandFormInteraction
      : authoritativeInteraction;
    if (productionGateReason) return null;
    if (brandRecovery.state?.phase === "review") return null;
    const isBrandForm = interaction?.content.content_kind === "brand_form";
    const isBrandConcept = interaction?.content.content_kind === "concept_choice"
      && interaction.content.capability_id.startsWith("brand_");
    if (
      brandMode
      && interaction
      && brandStage
      && brandStage !== "production"
      && (
        (!isBrandForm && !isBrandConcept)
        || (!isBrandForm && !hasGuidedProductionIntent)
      )
    ) return null;
    return interaction;
  }, [brandMode, brandStage, brandRecovery.state?.phase, guidanceSession?.interaction, hasGuidedProductionIntent, productionGateReason, submittedBrandFormInteraction]);
  const agentWaitingForModel = useMemo(() => (
    brandNextQuestionPending || brandRecovery.pending
    || Object.values(turnsById).some((turn) => (
      turn.status === "running" && turn.operation_stage === "provider_waiting"
    ))
  ), [brandNextQuestionPending, brandRecovery.pending, turnsById]);

  return {
    state: {
      items,
      initialTimelineSequence,
      guidedAnswerBubbles,
      messageSkillTitles,
      guidanceSession,
      hasGuidedProductionIntent,
      guidedInteraction: visibleGuidedInteraction,
      guidanceAwaiting: guidanceSession?.awaiting ?? null,
      exportState,
      currentSessionActions,
      continuations,
      activeContinuation: production.continuation,
      turnsById,
      retryingSourceTurnIds,
      presentationStreams,
      presentationStreamSummaries,
      loading,
      sending,
      // Guided submission can precede the next Turn; keep feedback until authority releases its lock.
      agentWorking: presentationWorking,
      submissionPending,
      postReadyCheckpoint,
      agentWaitingForModel,
      actingProposalId,
      submittedProposalIds,
      actingDecisionBundleId,
      actingCommandPlanId,
      actingGuidedActionId,
      actingInteractionId,
      composerRecovery,
      timelineRecovery,
      workflowRecovery,
      guidedInteractionIssue,
      brandCardRecovery: brandRecovery.state,
      brandCardRecoveryBusy: brandRecoveryBusy,
      brandNextQuestionIssue,
      brandNextQuestionPending,
      brandCardLocked: brandRecovery.locked,
      notice,
      proposalIssues,
      failedDraft,
    },
    actions: {
      beginSubmission,
      refresh,
      submit,
      selectProposal,
      reviseProposal,
      applyProposalAction,
      actOnCommandPlan,
      applyGuidedAction,
      actOnDecisionBundle,
      submitGuidedInteraction,
      refreshBrandCard: brandRecovery.refresh,
      retryBrandNextQuestion: (failedContinuation = false) => triggerBrandNextQuestion(brandStage, failedContinuation ? openBrandInteractionId : null, true),
      retryCapabilityActivity,
      retryProposalMaterialization,
      retryTurn: (turn: AgentCanvasChatTurnV2) => retryTurn(turn.turn_id, turnActionableFailure(turn)),
      clearFailedDraft: () => setFailedDraft(null),
      clearComposerRecovery: () => setComposerRecovery(null),
      clearTimelineRecovery: () => setTimelineRecovery(null),
      clearWorkflowRecovery: () => setWorkflowRecovery(null),
      clearNotice: () => setNotice(null),
    },
  };
}
