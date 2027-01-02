import type {
  ChatTimelineItemV2,
  ChatTimelinePresentationViewItemV2,
} from "../../../types-v2.ts";
import { translateUi } from "../../../i18n/uiMessages.ts";
import { promptInterruptionMessage } from "./planningNoise.ts";

type PresentationMessageKey =
  | "action.reference_skipped"
  | "action.reference_applied"
  | "concept_proposal.review"
  | "planning_progress.next_action"
  | "storyboard.authoring_progress"
  | "expert_activity.working"
  | "expert_activity.completed"
  | "expert_activity.failed"
  | "expert_activity.superseded"
  | "draft.materialized"
  | "media_review.pending_action"
  | "action.topic_deferred"
  | "action.element_excluded"
  | "prompt_preparation.failed";

type PresentationTemplate = (
  args: Record<string, unknown>,
) => string | null;

const EN_MESSAGES: Record<PresentationMessageKey, PresentationTemplate> = {
  "action.reference_skipped": () => "You skipped the reference. Authoring has resumed.",
  "action.reference_applied": () => "The selected reference is applied and authoring has resumed.",
  "concept_proposal.review": (args) => {
    const count = positiveIntegerArgument(args, "option_count");
    return count === null ? null : `Review ${count} option${count === 1 ? "" : "s"}.`;
  },
  "planning_progress.next_action": () => "Planning the next creative action.",
  "storyboard.authoring_progress": (args) => storyboardProgressMessage(args, "en"),
  "expert_activity.working": (args) => capabilityLabel(args, "is working."),
  "expert_activity.completed": () => null,
  "expert_activity.failed": (args) => capabilityLabel(args, "failed."),
  "expert_activity.superseded": (args) => capabilityLabel(args, "was superseded by later progress."),
  "draft.materialized": (args) => {
    const count = positiveIntegerArgument(args, "created_node_count");
    return count === null ? null : `${count} Draft node${count === 1 ? "" : "s"} created.`;
  },
  "media_review.pending_action": (args) => mediaReviewMessage(args, "en"),
  "action.topic_deferred": () => "This topic was deferred.",
  "action.element_excluded": () => "This element was excluded.",
  "prompt_preparation.failed": (args) => promptFailureMessage(args, "en"),
};

const ZH_MESSAGES: Record<PresentationMessageKey, PresentationTemplate> = {
  "action.reference_skipped": () => "你已跳过参考素材，创作已继续。",
  "action.reference_applied": () => "已应用所选参考素材，创作已继续。",
  "concept_proposal.review": (args) => {
    const count = positiveIntegerArgument(args, "option_count");
    return count === null ? null : `请查看 ${count} 个方案。`;
  },
  "planning_progress.next_action": () => "正在规划下一项创作操作。",
  "storyboard.authoring_progress": (args) => storyboardProgressMessage(args, "zh"),
  "expert_activity.working": (args) => capabilityLabel(args, "正在工作。"),
  "expert_activity.completed": () => null,
  "expert_activity.failed": (args) => capabilityLabel(args, "失败。"),
  "expert_activity.superseded": (args) => capabilityLabel(args, "任务已被后续进度取代。"),
  "draft.materialized": (args) => {
    const count = positiveIntegerArgument(args, "created_node_count");
    return count === null ? null : `已创建 ${count} 个草稿节点。`;
  },
  "media_review.pending_action": (args) => mediaReviewMessage(args, "zh"),
  "action.topic_deferred": () => "该主题已暂缓处理。",
  "action.element_excluded": () => "该元素已排除。",
  "prompt_preparation.failed": (args) => promptFailureMessage(args, "zh"),
};

function storyboardProgressMessage(args: Record<string, unknown>, locale: "en" | "zh"): string | null {
  const completed = positiveIntegerArgument(args, "completed");
  const total = positiveIntegerArgument(args, "total");
  if (completed === null || total === null || total < 1 || completed > total) return null;
  if (locale === "zh") {
    if (completed === total) return `${total}/${total} 段分镜已编写完成，正在准备画布节点。`;
    if (completed === 0) return `正在编写分镜，共 ${total} 段。`;
    return `分镜编写完成 ${completed}/${total}，正在编写第 ${completed + 1} 段。`;
  }
  if (completed === total) return `${total}/${total} storyboard segments written. Preparing canvas nodes.`;
  if (completed === 0) return `Writing the storyboard (${total} segments).`;
  return `Storyboard writing: ${completed}/${total} complete. Writing segment ${completed + 1}.`;
}

const MEDIA_REVIEW_ACTION_LABELS = {
  en: {
    accept: "Accept",
    retry: "Retry",
    replace: "Replace",
    exclude: "Exclude",
  },
  zh: {
    accept: "接受",
    retry: "重试",
    replace: "替换",
    exclude: "排除",
  },
} as const;

function mediaReviewMessage(
  args: Record<string, unknown>,
  locale: keyof typeof MEDIA_REVIEW_ACTION_LABELS,
): string | null {
  const mediaTitle = args.media_title;
  const allowedActions = args.allowed_actions;
  if (typeof mediaTitle !== "string" || !mediaTitle.trim() || !Array.isArray(allowedActions)) {
    return null;
  }
  const labels = allowedActions.map((action) => (
    typeof action === "string"
      ? MEDIA_REVIEW_ACTION_LABELS[locale][action as keyof typeof MEDIA_REVIEW_ACTION_LABELS[typeof locale]]
      : undefined
  ));
  if (!labels.length || labels.some((label) => !label)) return null;
  const actionList = localizedList(labels as string[], locale);
  return locale === "zh"
    ? `${mediaTitle.trim()} 正在等待审核。可用操作：${actionList}。`
    : `${mediaTitle.trim()} is waiting for review. Available actions: ${actionList}.`;
}

const PROMPT_FAILURE_REASONS: Record<string, { en: string; zh: string }> = {
  agent_provider_timeout: {
    en: "the model service timed out",
    zh: "模型服务响应超时",
  },
  agent_provider_insufficient_balance: {
    en: "the model service balance is too low",
    zh: "模型服务余额不足",
  },
};

function promptFailureMessage(
  args: Record<string, unknown>,
  locale: "en" | "zh",
): string | null {
  const title = args.node_title;
  if (typeof title !== "string" || !title.trim()) return null;
  const code = typeof args.error_code === "string" ? args.error_code : "";
  const interrupted = promptInterruptionMessage(title.trim(), code, key => translateUi(locale, key));
  if (interrupted) return interrupted;
  const reason = PROMPT_FAILURE_REASONS[code]?.[locale] ?? code;
  const revise = args.recovery === "revise";
  if (locale === "zh") {
    const hint = revise ? "请打开节点，修改提示词后运行。" : "回复「继续」即可重试。";
    return `「${title.trim()}」的提示词生成失败${reason ? `（${reason}）` : ""}。${hint}`;
  }
  const hint = revise ? "Open the node, edit the prompt and run it." : 'Reply "continue" to retry.';
  return `${title.trim()}: prompt preparation failed${reason ? ` (${reason})` : ""}. ${hint}`;
}

function localizedList(values: string[], locale: "en" | "zh"): string {
  if (values.length === 1) return values[0]!;
  const finalValue = values[values.length - 1]!;
  const leadingValues = values.slice(0, -1);
  if (locale === "zh") return `${leadingValues.join("、")}和${finalValue}`;
  if (values.length === 2) return `${leadingValues[0]} and ${finalValue}`;
  return `${leadingValues.join(", ")}, and ${finalValue}`;
}

function positiveIntegerArgument(
  args: Record<string, unknown>,
  key: string,
): number | null {
  const value = args[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function capabilityLabel(
  args: Record<string, unknown>,
  suffix: string,
): string | null {
  const label = args.capability_display_name;
  return typeof label === "string" && label.trim()
    ? `${label.trim()} ${suffix}`
    : null;
}

function localeMessages(locale: string): Record<PresentationMessageKey, PresentationTemplate> | null {
  const normalized = locale.toLocaleLowerCase();
  if (normalized === "en" || normalized.startsWith("en-")) return EN_MESSAGES;
  if (normalized === "zh" || normalized.startsWith("zh-")) return ZH_MESSAGES;
  return null;
}

function localizedMessage(item: ChatTimelinePresentationViewItemV2): string | null {
  if (!item.message_key) return null;
  const messages = localeMessages(item.response_locale);
  if (!messages) return null;
  const template = messages[item.message_key as PresentationMessageKey];
  return template ? template(item.message_args) : null;
}

function withLocalizedContent(
  item: ChatTimelineItemV2,
  content: string,
): ChatTimelineItemV2 {
  if (item.item_type === "message") return { ...item, text: content };
  if (item.item_type === "action_receipt") {
    return {
      ...item,
      action_receipt: {
        ...item.action_receipt,
        summary: content,
      },
    };
  }
  if (item.item_type === "expert_activity") {
    return {
      ...item,
      presentation_text: content,
    };
  }
  return item;
}

export function localizeTimelinePresentationItem(
  presentation: ChatTimelinePresentationViewItemV2,
): ChatTimelineItemV2 {
  const content = localizedMessage(presentation);
  return content ? withLocalizedContent(presentation.item, content) : presentation.item;
}

// The server checks availability on every read without revising the original message.
function refreshMediaAvailability(current: ChatTimelineItemV2, incoming: ChatTimelineItemV2): ChatTimelineItemV2 {
  if (current.item_type !== "message" || incoming.item_type !== "message"
    || current.message_id !== incoming.message_id || current.speaker !== "user"
    || !incoming.metadata?.media_references?.length) return current;

  const unavailable = incoming.metadata.unavailable_media_version_ids;
  if (unavailable === current.metadata?.unavailable_media_version_ids) return current;
  const metadata = { ...current.metadata };
  if (unavailable === undefined) delete metadata.unavailable_media_version_ids;
  else metadata.unavailable_media_version_ids = unavailable;
  return { ...current, metadata };
}

export function mergeTimelinePresentationItems(
  current: ReadonlyMap<string, ChatTimelinePresentationViewItemV2>,
  incoming: readonly ChatTimelinePresentationViewItemV2[],
): Map<string, ChatTimelinePresentationViewItemV2> {
  const merged = new Map(current);
  incoming.forEach((item) => {
    const previous = merged.get(item.presentation_key);
    if (!previous) {
      merged.set(item.presentation_key, item);
      return;
    }
    const sameRevision = item.presentation_revision === previous.presentation_revision;
    const incomingIsNewer = item.presentation_revision > previous.presentation_revision
      || (sameRevision && item.item.sequence > previous.item.sequence);
    const retained = incomingIsNewer ? item : previous;
    const sourceEntryIds = [...new Set([
      ...previous.source_entry_ids,
      ...item.source_entry_ids,
    ])];
    merged.set(item.presentation_key, {
      ...retained,
      item: sameRevision && item.item.sequence === previous.item.sequence
        ? refreshMediaAvailability(previous.item, item.item)
        : retained.item,
      source_entry_ids: sourceEntryIds,
    });
  });
  return merged;
}

export function visibleTimelinePresentationItems(
  items: ReadonlyMap<string, ChatTimelinePresentationViewItemV2>,
): ChatTimelineItemV2[] {
  return [...items.values()]
    .sort((left, right) => (
      left.item.sequence - right.item.sequence
      || left.presentation_key.localeCompare(right.presentation_key)
    ))
    .map(localizeTimelinePresentationItem);
}
