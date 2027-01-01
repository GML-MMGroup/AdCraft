import {
  expectBoolean,
  expectNonNegativeInteger,
  expectPositiveInteger,
  expectRecord,
  expectString,
  GENERATION_EXECUTORS,
} from "../model/normalizers.ts";
import {
  checked, choice, defaulted, flag, identifier, list, mediaUrl, nonNegative,
  nullable, oneOf, optional, optionalId, positive, record, text, timestamp, title,
} from "./fields.ts";
import {
  execution, media, method, normalizeCodexTaskV1, origin, queued, sessionId,
  taskKind, taskStatus, type CodexTaskStatusV1,
} from "./taskWire.ts";

export type { GenerationExecutorV1 } from "../../../types-v2.ts";
export * from "./briefWire.ts";
export type * from "./taskWire.ts";
export { normalizeCodexTaskV1 } from "./taskWire.ts";

const executor = oneOf(GENERATION_EXECUTORS);
const ability = checked(
  record("ability", {
    state: choice("available", "unavailable", "unknown"),
    tool: optionalId,
    model: optionalId,
    runs_in: nullable(choice("main", "subagent", "both")),
    reason: nullable(text(400)),
  }),
  value => value.state !== "unavailable" || !!value.reason?.trim(),
  "unavailable abilities require a reason",
);

const agentModel = record("agentModel", {
  requested: optionalId,
  used: optionalId,
  available: checked(list(identifier), models => models.length <= 40, "expected at most 40 models"),
  reason: nullable(text(400)),
});

export const normalizeCodexSessionV1 = record("codexSession", {
  session_id: sessionId,
  workflow_id: optional(nullable(identifier)),
  label: nullable(text(120)),
  client_version: nullable(text(80)),
  abilities: record("abilities", {
    text: ability,
    reference_input: ability,
    image: ability,
    video: ability,
    audio: ability,
    file_return: ability,
  }),
  agent_model: (value = {}, path) => agentModel(value, path),
  connected: expectBoolean,
  created_at: timestamp,
  last_seen_at: timestamp,
  ended_at: nullable(timestamp),
});

const nodeState = record("nodeState", {
  node_id: identifier,
  executor,
  executor_source: choice("project", "node"),
  task: nullable(normalizeCodexTaskV1),
  queued: nullable(queued),
  rewritten: flag,
});

function counts(value: unknown = {}, path: string) {
  const result: Partial<Record<CodexTaskStatusV1, number>> = {};
  for (const [key, count] of Object.entries(expectRecord(value, path))) {
    const field = `${path}.${key}`;
    result[taskStatus(key, field)] = expectNonNegativeInteger(count, field);
  }
  return result;
}

export const normalizeCodexProjectStateV1 = record("codexProject", {
  project_id: identifier,
  workflow_id: identifier,
  project_name: title,
  generation_executor: executor,
  provider_node_ids: optional(list(identifier)),
  connection: record("connection", {
    connected: expectBoolean,
    session: nullable(normalizeCodexSessionV1),
  }),
  nodes: list(nodeState),
  counts,
  queued_count: defaulted(expectNonNegativeInteger, 0),
  updated_at: timestamp,
});

export const normalizeNodeExecutorV1 = record("nodeExecutor", {
  workflow_id: identifier,
  node_id: identifier,
  choice: choice("inherit", "provider", "codex"),
  executor,
});

const nodeVersion = record("version", {
  version_id: identifier,
  version_no: expectPositiveInteger,
  kind: taskKind,
  is_current: expectBoolean,
  origin,
  created_at: timestamp,
  asset_id: optionalId,
  media: nullable(media),
  preview_url: mediaUrl,
  content_url: mediaUrl,
  text: nullable(expectString),
  prompt: nullable(text(120_000)),
  provider: optionalId,
  model_id: nullable(text(320)),
  execution: nullable(execution),
  review_note: nullable(text(600)),
  inputs: list(record("versionInput", { asset_id: optionalId, version_id: optionalId, title })),
  contains_version_ids: optional(list(identifier)),
  task_id: optionalId,
  restored_from_version_id: optionalId,
});

export const normalizeNodeVersionListV1 = record("nodeVersions", {
  workflow_id: identifier,
  node_id: identifier,
  versions: list(nodeVersion),
});

export const normalizeNodeVersionRestoreResultV1 = record("restoredVersion", {
  changed: expectBoolean,
  versions: normalizeNodeVersionListV1,
});

const filmShot = record("shot", {
  number: expectPositiveInteger,
  title,
  planned_seconds: nullable(positive),
  keyframe_node_id: optionalId,
  keyframe_version_id: optionalId,
  clip_node_id: optionalId,
  clip_state: choice("missing", "waiting", "working", "ready", "blocked", "failed", "cancelled"),
  clip_version_id: optionalId,
  clip_seconds: nullable(positive),
  clip_has_audio: nullable(expectBoolean),
  clip_origin: nullable(origin),
  clip_method: nullable(method),
  timeline_start_seconds: nullable(nonNegative),
  timeline_seconds: nullable(positive),
});

export type FilmProblemCodeV1 =
  | "no_shots" | "clip_missing" | "clip_not_ready" | "clip_too_short" | "clip_outdated" | "clip_not_on_timeline"
  | "clip_length_wrong" | "clip_order_wrong" | "timeline_gap" | "timeline_length_wrong"
  | "music_missing" | "voice_missing" | "sound_missing" | "clip_is_local_composition"
  | "timeline_edited_by_hand" | "export_missing" | "export_outdated" | "export_length_wrong";

const filmProblem = record("filmProblem", {
  // Keep new problem codes visible with the server's explanation.
  code: identifier,
  severity: choice("blocking", "notice"),
  shot_number: nullable(expectPositiveInteger),
  message: text(400, true),
});

export const normalizeFilmCheckV1 = record("film", {
  workflow_id: identifier,
  editing_node_id: optionalId,
  state: choice("incomplete", "ready_to_export", "preview", "final"),
  target_seconds: nullable(positive),
  planned_seconds: nonNegative,
  timeline_seconds: nonNegative,
  shots: list(filmShot),
  missing_shot_numbers: list(expectPositiveInteger),
  sound: record("sound", {
    music_node_id: optionalId,
    music_ready: flag,
    music_on_timeline: flag,
    shots_with_sound: list(expectPositiveInteger),
    silent: expectBoolean,
  }),
  problems: list(filmProblem),
  exporting: optional(expectBoolean),
  hand_cut: optional(nullable(record("handCut", {
    export_asset_id: optionalId,
    export_is_current: expectBoolean,
  }))),
  export: nullable(record("export", {
    export_id: optionalId,
    node_id: optionalId,
    asset_id: optionalId,
    version_id: optionalId,
    seconds: nullable(positive),
    frame_rate: nullable(positive),
    is_current: expectBoolean,
    created_at: nullable(timestamp),
  })),
});

export const normalizeFilmAssembleResultV1 = record("assembledFilm", {
  changed: expectBoolean,
  film: normalizeFilmCheckV1,
});

export type CodexSessionV1 = ReturnType<typeof normalizeCodexSessionV1>;
export type CodexAgentModelV1 = CodexSessionV1["agent_model"];
export type CodexAbilityNameV1 = keyof CodexSessionV1["abilities"];
export type CodexAbilityV1 = ReturnType<typeof ability>;
export type CodexAbilityStateV1 = CodexAbilityV1["state"];
export type CodexProjectStateV1 = ReturnType<typeof normalizeCodexProjectStateV1>;
export type CodexConnectionV1 = CodexProjectStateV1["connection"];
export type CodexNodeStateV1 = ReturnType<typeof nodeState>;
export type NodeExecutorV1 = ReturnType<typeof normalizeNodeExecutorV1>;
export type NodeExecutorChoiceV1 = NodeExecutorV1["choice"];
export type NodeVersionV1 = ReturnType<typeof nodeVersion>;
export type NodeVersionInputV1 = NodeVersionV1["inputs"][number];
export type NodeVersionListV1 = ReturnType<typeof normalizeNodeVersionListV1>;
export type NodeVersionRestoreResultV1 = ReturnType<typeof normalizeNodeVersionRestoreResultV1>;
export type FilmCheckV1 = ReturnType<typeof normalizeFilmCheckV1>;
export type FilmShotV1 = ReturnType<typeof filmShot>;
export type FilmClipStateV1 = FilmShotV1["clip_state"];
export type FilmProblemV1 = ReturnType<typeof filmProblem>;
export type FilmSoundV1 = FilmCheckV1["sound"];
export type FilmExportV1 = NonNullable<FilmCheckV1["export"]>;
export type FilmHandCutV1 = NonNullable<FilmCheckV1["hand_cut"]>;
export type FilmAssembleResultV1 = ReturnType<typeof normalizeFilmAssembleResultV1>;
