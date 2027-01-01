import {
  CANVAS_BINDING_ROLES,
  CANVAS_CREATIVE_ROLES,
  CANVAS_NODE_TYPES,
  expectBoolean,
  expectNonNegativeInteger,
  expectPositiveInteger,
  expectRecord,
  fail,
} from "../model/normalizers.ts";
import {
  checked, choice, defaulted, flag, identifier, list, mediaUrl, nonNegative,
  nullable, oneOf, optional, optionalId, positive, record, text, timestamp, title,
} from "./fields.ts";

export const sessionId = checked(
  identifier, value => /^cxs_[A-Za-z0-9_-]{8,80}$/.test(value), "invalid session ID",
);
const sha256 = checked(identifier, value => /^[a-f0-9]{64}$/.test(value), "expected SHA-256 digest");
export const taskKind = choice("text", "image", "video", "audio");
export const taskStatus = choice(
  "waiting", "claimed", "publishing", "succeeded", "blocked", "failed", "cancelled", "superseded",
);
export const origin = choice(
  "user_upload", "codex", "provider", "editing_export", "derived", "library", "unknown",
);
export const method = choice("native_tool", "model_text", "local_composition", "user_file");

const taskInput = record("taskInput", {
  input_id: identifier,
  order: expectPositiveInteger,
  label: identifier,
  media_type: taskKind,
  input_role: oneOf(CANVAS_BINDING_ROLES),
  title,
  creative_role: optionalId,
  source_node_id: optionalId,
  asset_id: optionalId,
  version_id: optionalId,
  version_no: nullable(expectPositiveInteger),
  origin: defaulted(origin, "unknown"),
  sha256: nullable(sha256),
  mime_type: nullable(text(120)),
  size_bytes: nullable(expectNonNegativeInteger),
  width: nullable(expectPositiveInteger),
  height: nullable(expectPositiveInteger),
  duration_seconds: nullable(nonNegative),
  has_audio: nullable(expectBoolean),
  content_url: mediaUrl,
  file_name: nullable(text(120)),
  text: nullable(text(60_000)),
  instruction: nullable(text(2_000)),
});

const output = record("output", {
  media_type: taskKind,
  aspect_ratio: nullable(checked(identifier, value => /^\d{1,4}:\d{1,4}$/.test(value), "invalid aspect ratio")),
  aspect_ratio_tolerance: defaulted(checked(nonNegative, value => value <= 0.5, "invalid tolerance"), 0.03),
  preferred_width: nullable(expectPositiveInteger),
  preferred_height: nullable(expectPositiveInteger),
  duration_seconds: nullable(positive),
  minimum_duration_seconds: nullable(positive),
  maximum_duration_seconds: nullable(positive),
  needs_audio: flag,
  mime_types: list(identifier),
  maximum_bytes: nullable(expectPositiveInteger),
});

function disallowed(value: unknown, path: string): false {
  if (flag(value, path)) fail(path, "expected false");
  return false;
}

const scope = record("scope", {
  allowed_version_ids: list(identifier),
  outside_providers_allowed: disallowed,
  extra_payment_allowed: disallowed,
  replaces_current_result: flag,
});

const brief = record("brief", {
  language: defaulted(choice("zh", "en"), "zh"),
  project_name: title,
  request: text(60_000),
  full_prompt: text(120_000),
  negative_prompt: nullable(text(20_000)),
  world_setting: nullable(text(60_000)),
  shot: nullable(record("shot", {
    number: checked(expectPositiveInteger, number => number <= 200, "expected shot number up to 200"),
    seconds: checked(positive, value => value <= 600, "expected up to 600 seconds"),
    start_seconds: nullable(nonNegative),
    total: nullable(expectPositiveInteger),
  })),
  parameters: defaulted(expectRecord, {}),
  inputs: list(taskInput),
  output,
  scope: (value = {}, path) => scope(value, path),
  previous_result: nullable(taskInput),
});

const agent = record("agent", {
  role: choice("main", "planning", "storyboard", "image", "video", "audio", "review", "other"),
  label: text(80, true),
  model: optionalId,
});

export const execution = checked(
  record("execution", { agent, method, tool: optionalId, model: optionalId }),
  value => (value.method !== "native_tool" && value.method !== "local_composition") || !!value.tool?.trim(),
  "missing tool name",
);

const claim = record("claim", {
  session_id: sessionId,
  agent,
  claimed_at: timestamp,
  expires_at: timestamp,
  expired: expectBoolean,
  count: expectPositiveInteger,
  own_file: optional(expectBoolean),
});

export const media = record("media", {
  mime_type: text(120, true),
  size_bytes: expectPositiveInteger,
  sha256,
  width: nullable(expectPositiveInteger),
  height: nullable(expectPositiveInteger),
  duration_seconds: nullable(nonNegative),
  frame_rate: nullable(positive),
  has_audio: nullable(expectBoolean),
});

const taskError = record("taskError", {
  code: identifier,
  message: text(1024, true),
  retryable: flag,
  details: defaulted(expectRecord, {}),
});

const result = record("result", {
  execution,
  review_note: nullable(text(600)),
  asset_id: optionalId,
  version_id: optionalId,
  version_no: nullable(expectPositiveInteger),
  text_version_id: optionalId,
  media: nullable(media),
  contains_version_ids: optional(checked(list(identifier), ids => ids.length <= 8, "expected at most 8 sound versions")),
  notices: list(taskError),
  submitted_at: timestamp,
});

export const normalizeCodexTaskV1 = record("codexTask", {
  task_id: identifier,
  project_id: identifier,
  workflow_id: identifier,
  execution_id: identifier,
  node_id: identifier,
  attempt_no: expectPositiveInteger,
  kind: taskKind,
  node_type: oneOf(CANVAS_NODE_TYPES),
  creative_role: oneOf(CANVAS_CREATIVE_ROLES),
  title,
  shot_number: nullable(expectPositiveInteger),
  status: taskStatus,
  stage: nullable(choice("preparing", "designing", "generating", "checking", "submitting")),
  stage_note: nullable(text(300)),
  claim: nullable(claim),
  input_version: sha256,
  result: nullable(result),
  error: nullable(taskError),
  brief: nullable(brief),
  revision: expectPositiveInteger,
  created_at: timestamp,
  updated_at: timestamp,
  finished_at: nullable(timestamp),
});

export const queued = record("queuedNode", {
  node_id: identifier,
  title,
  kind: taskKind,
  shot_number: nullable(expectPositiveInteger),
  waiting_for_node_ids: list(identifier),
});

export type CodexTaskV1 = ReturnType<typeof normalizeCodexTaskV1>;
export type CodexTaskKindV1 = CodexTaskV1["kind"];
export type CodexTaskStatusV1 = CodexTaskV1["status"];
export type CodexTaskStageV1 = NonNullable<CodexTaskV1["stage"]>;
export type CodexTaskInputV1 = ReturnType<typeof taskInput>;
export type CodexTaskBriefV1 = ReturnType<typeof brief>;
export type CodexTaskAgentV1 = ReturnType<typeof agent>;
export type CodexAgentRoleV1 = CodexTaskAgentV1["role"];
export type CodexTaskClaimV1 = ReturnType<typeof claim>;
export type CodexTaskExecutionV1 = ReturnType<typeof execution>;
export type CodexExecutionMethodV1 = CodexTaskExecutionV1["method"];
export type CodexTaskErrorV1 = ReturnType<typeof taskError>;
export type CodexTaskResultV1 = ReturnType<typeof result>;
export type CodexQueuedNodeV1 = ReturnType<typeof queued>;
export type CodexMediaFactsV1 = ReturnType<typeof media>;
export type ResultOriginV1 = ReturnType<typeof origin>;
