import {
  CANVAS_CREATIVE_ROLES,
  CANVAS_NODE_TYPES,
  GENERATION_EXECUTORS,
  expectBoolean,
  expectNonNegativeInteger,
  expectPositiveInteger,
} from "../model/normalizers.ts";
import {
  assetUrl, choice, identifier, list, nonNegative, nullable, oneOf,
  optionalId, positive, record, text, title,
} from "./fields.ts";
import { origin } from "./taskWire.ts";

const fact = record("fact", {
  key: identifier,
  label: text(200, true),
  value: text(8_000, true),
  decided_by: choice("user", "accepted_proposal", "project"),
});

const question = record("question", {
  interaction_id: optionalId,
  question: text(4_000, true),
  options: list(text(2_000)),
});

const material = record("material", {
  asset_id: identifier,
  version_id: identifier,
  version_no: expectPositiveInteger,
  title,
  media_type: choice("image", "video", "audio"),
  origin,
  node_id: optionalId,
  creative_role: optionalId,
  width: nullable(expectPositiveInteger),
  height: nullable(expectPositiveInteger),
  duration_seconds: nullable(nonNegative),
  content_url: assetUrl,
});

const node = record("briefNode", {
  node_id: identifier,
  item_key: nullable(text(60)),
  node_type: oneOf(CANVAS_NODE_TYPES),
  creative_role: oneOf(CANVAS_CREATIVE_ROLES),
  title,
  status: choice("draft", "working", "ready", "failed"),
  executor: oneOf(GENERATION_EXECUTORS),
  shot_number: nullable(expectPositiveInteger),
  shot_seconds: nullable(positive),
  has_result: expectBoolean,
  asset_id: optionalId,
  version_id: optionalId,
  origin: nullable(origin),
  input_node_ids: list(identifier),
  input_asset_ids: list(identifier),
  excerpt: nullable(text(1_200)),
});

export const normalizeCodexProjectBriefV1 = record("codexBrief", {
  project_id: identifier,
  workflow_id: identifier,
  project_name: title,
  workflow_revision: expectPositiveInteger,
  language: choice("zh", "en"),
  generation_executor: oneOf(GENERATION_EXECUTORS),
  media_execution_mode: choice("manual", "automatic"),
  target_seconds: nullable(positive),
  aspect_ratio: nullable(text(20)),
  facts: list(fact),
  open_question: nullable(question),
  materials: list(material),
  nodes: list(node),
  plan: record("plan", {
    exists: expectBoolean,
    item_count: expectNonNegativeInteger,
    shot_count: expectNonNegativeInteger,
    planned_seconds: nonNegative,
  }),
});

export type CodexProjectBriefV1 = ReturnType<typeof normalizeCodexProjectBriefV1>;
export type BriefNodeV1 = ReturnType<typeof node>;
