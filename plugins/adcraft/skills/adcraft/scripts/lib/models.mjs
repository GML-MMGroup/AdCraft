import { createHash } from "node:crypto";

import { AdcraftError } from "./errors.mjs";

const MEDIA = ["image", "video", "audio"];
// AdReferenceBundleResolver caps the combined reference bundle even for models that accept more.
const CANVAS_REFERENCE_LIMIT = 8;

export async function loadModels(ctx) {
  const api = await ctx.getApi();
  const [{ data: settings }, { data: capabilities }, { data: catalog }] = await Promise.all([
    api.get("/api/v1/model-defaults", { signal: ctx.signal }),
    api.get("/api/v2/provider-models/capabilities", { query: { include_unavailable: true }, signal: ctx.signal }),
    api.get("/api/v1/models", { signal: ctx.signal }),
  ]);
  if (!settings?.defaults || !Array.isArray(capabilities?.items) || !Array.isArray(catalog?.items)) {
    throw new AdcraftError("unexpected_response", "AdCraft did not return its configured models.");
  }

  // The inclusive capability list explains missing keys, but skips the server's adapter conformance filter.
  const testOnly = (provider, id) => api.mock === false && (provider === "fake" || id?.startsWith("fake:"));
  const runnable = new Map(catalog.items.map((record) => [record.model_ref, record]));
  const items = capabilities.items.map((item) => {
    if (testOnly(item.provider, item.model_id)) {
      return { ...item, available: false, unavailable_reason: "mock_mode_required" };
    }
    const record = runnable.get(item.model_id);
    if (item.available && !record) {
      return { ...item, available: false, unavailable_reason: "model_conformance_required" };
    }
    const priority = record?.capability_metadata?.automatic_tier_priority;
    return {
      ...item,
      provider_model_id: record?.provider_model_id,
      ...(priority !== undefined && { automatic_tier_priority: priority }),
    };
  });
  const textModels = catalog.items.filter((record) => record.capability === "text").map((record) => ({
    model_id: record.model_ref,
    provider: record.provider_id,
    output_type: "text",
    available: !testOnly(record.provider_id, record.model_ref),
    agent_compatible: record.capability_metadata?.agent_compatible === true,
  }));
  return { defaults: settings.defaults, modes: settings.modes, items, textModels };
}

function modelError(code, message, choices) {
  const allowed = choices.length ? ` Available models are ${choices.join(", ")}.` : "";
  return new AdcraftError(code, message + allowed, {
    hint: 'Use adcraft_open with page "models" to configure the provider key or choose a model.',
    details: { next: [{ tool: "adcraft_open", arguments: { page: "models" }, why: "Check the model in API Space." }] },
  });
}

export async function resolveModel(ctx, { media, model, duration_seconds }, catalog) {
  const { defaults, items, modes, textModels = [] } = catalog ?? await loadModels(ctx);
  const ref = model ?? defaults[media === "script" ? "agent" : media];
  const candidates = [...items, ...textModels];
  const fits = (item) => media === "script"
    ? item.output_type === "text" && item.agent_compatible
    : item.output_type === media;
  const choices = candidates.filter((item) => fits(item) && item.available).map((item) => item.model_id);
  if (ref == null) {
    throw modelError("model_default_not_configured", `No ${media} model is selected.`, choices);
  }
  const selected = candidates.find((item) => item.model_id === ref);
  if (!selected) {
    throw modelError("model_not_found", `AdCraft could not find the requested ${media} model.`, choices);
  }
  if (!fits(selected)) {
    throw modelError("model_capability_mismatch", `${ref} cannot generate ${media}.`, choices);
  }
  if (!selected.available) {
    if (selected.unavailable_reason === "mock_mode_required") {
      throw modelError("model_unavailable", "Test models can run only in mock mode.", choices);
    }
    const reason = selected.unavailable_reason === "provider_credentials_missing"
      ? "needs a provider API key" : "is unavailable";
    throw modelError("model_unavailable", `${ref} ${reason}.`, choices);
  }
  // Canvas always includes text in the set of required inputs for media generation.
  if (selected.accepted_input_types && !selected.accepted_input_types.includes("text")) {
    throw modelError("model_capability_mismatch", `${ref} cannot accept a text prompt.`, choices);
  }
  if (media === "audio" && model == null && modes?.audio === "automatic" && Number.isInteger(duration_seconds)) {
    return automaticAudioModel(selected, items, duration_seconds);
  }
  return selected;
}

function automaticAudioModel(preferred, items, duration) {
  const tiers = items.filter((item) =>
    item.provider === preferred.provider && item.output_type === "audio" && item.available);
  const suitable = tiers.filter((item) => {
    const [min, max] = item.duration_range_seconds ?? [];
    return duration >= min && duration <= max;
  });
  if (!suitable.length) {
    const ranges = tiers.map((item) => item.duration_range_seconds?.join(" to ")).filter(Boolean);
    const message = ranges.length ? `Allowed durations in whole seconds are ${ranges.join(" or ")}.` : "Choose another model.";
    throw new AdcraftError("invalid_duration_seconds", `${preferred.provider} cannot generate this duration. ${message}`);
  }
  if (suitable.includes(preferred)) return preferred;
  if (suitable.length === 1) return suitable[0];
  const priorities = suitable.map((item) => item.automatic_tier_priority);
  if (priorities.every((value) => Number.isInteger(value) && value > 0)) {
    const priority = Math.min(...priorities);
    const best = suitable.filter((item) => item.automatic_tier_priority === priority);
    if (best.length === 1) return best[0];
  }
  throw modelError("model_automatic_selection_unavailable", "Select an audio model for this duration.",
    suitable.map((item) => item.model_id));
}

function referencePolicy(model) {
  const total = Math.min(model.max_references ?? 0, CANVAS_REFERENCE_LIMIT);
  const limit = (type) => model.reference_limits?.[type] ?? total;
  const types = { image: ["image"], video: MEDIA, audio: [] }[model.output_type] ?? [];
  const allowed = types.filter((type) => model.accepted_input_types?.includes(type) && limit(type) > 0);
  return { total, limit, allowed };
}

export function imageReferenceLimit(model) {
  const { total, limit, allowed } = referencePolicy(model);
  return allowed.includes("image") ? Math.min(total, limit("image")) : 0;
}

function checkReferences(model, references) {
  const { total, limit, allowed } = referencePolicy(model);
  const counts = new Map();
  for (const reference of references) {
    const type = reference?.media_type;
    if (!allowed.includes(type)) {
      const reason = allowed.length
        ? `${model.model_id} supports only these reference types (${allowed.join(", ")}).`
        : `${model.model_id} accepts no media references.`;
      throw new AdcraftError("unsupported_reference", reason);
    }
    const count = (counts.get(type) ?? 0) + 1;
    if (count > limit(type)) {
      throw new AdcraftError("reference_limit_exceeded",
        `${model.model_id} accepts at most ${limit(type)} ${type} references.`);
    }
    counts.set(type, count);
  }
  if (references.length > total) {
    throw new AdcraftError("reference_limit_exceeded", `AdCraft accepts at most ${total} references in total with ${model.model_id}.`);
  }
}

/** References here are typed descriptors. No upload or canvas mutation is required for this check. */
export function checkParameters(model, input) {
  const parameters = {};
  const supports = (key) => model.supported_parameters?.includes(key);
  function invalid(key, allowed) {
    const reason = allowed ? `Allowed values are ${allowed}.` : `Omit ${key} or choose a different model.`;
    throw new AdcraftError(`invalid_${key}`, `${model.model_id} cannot use this ${key}. ${reason}`);
  }
  function choice(key, options) {
    if (input[key] === undefined) return;
    if (!supports(key) || !options?.includes(input[key])) invalid(key, supports(key) && options?.join(", "));
    parameters[key] = input[key];
  }

  choice("aspect_ratio", model.supported_aspect_ratios);
  choice("resolution", model.output_type === "video" ? model.supported_resolutions : []);
  const duration = input.duration_seconds;
  if (duration !== undefined) {
    const range = model.duration_range_seconds;
    if (!supports("duration_seconds") || !range) invalid("duration_seconds");
    const [min, max] = range;
    if (!Number.isInteger(duration) || duration < min || duration > max) {
      invalid("duration_seconds", `whole seconds from ${min} to ${max}`);
    }
    parameters.duration_seconds = duration;
  }
  const sound = input.with_sound ?? input.generate_audio;
  if (sound !== undefined) {
    if (model.output_type !== "video") invalid("with_sound");
    const native = supports("generate_audio") && model.supports_native_audio;
    if (typeof sound !== "boolean" || (sound && !native)) invalid("with_sound", native ? "true, false" : "false");
    if (supports("generate_audio")) parameters.generate_audio = sound;
  }
  checkReferences(model, input.references ?? []);
  return { parameters, warnings: [] };
}

/** Each item has a resolved model capability, an optional count, and the node's parameters. */
export function assessCost(items, inputs) {
  const groups = new Map();
  const providers = new Set();
  let paid = 0;
  let hasVideo = false;
  for (const { model, count = 1, parameters = {} } of items) {
    const media = model?.output_type;
    const resolved = model?.provider && model.model_id && (MEDIA.includes(media) || media === "text");
    if (!resolved || !Number.isInteger(count) || count < 1) {
      throw new AdcraftError("invalid_cost_item", "AdCraft could not determine the model or count for this generation.");
    }
    if (media === "video") hasVideo = true;
    if (model.provider !== "fake") {
      paid += count;
      providers.add(model.provider);
    }
    const value = (key) => parameters[key] ?? model.default_parameters?.[key];
    const resolution = value("resolution");
    let duration = value("duration_seconds");
    // The server fits a planned clip into the model's range instead of refusing it.
    const range = media === "video" && model.duration_range_seconds;
    if (range && duration != null) duration = Math.min(Math.max(duration, range[0]), range[1]);
    const sound = media === "video" ? value("generate_audio") : undefined;
    const key = JSON.stringify([media, model.model_id, duration, resolution, sound]);
    const group = groups.get(key) ?? {
      media, model: model.model_id, count: 0,
      ...(duration != null ? { duration_seconds: duration } : {}),
      ...(resolution != null ? { resolution } : {}),
      ...(sound != null ? { with_sound: sound } : {}),
    };
    group.count += count;
    groups.set(key, group);
  }
  const plan = [...groups].map(([key, { count }]) => [key, count]).sort();
  const quote = inputs ? [plan, inputs.toSorted()] : plan;
  return {
    needsConfirmation: hasVideo || paid > 4,
    cost: { items: [...groups.values()], billed_by: [...providers] },
    costId: createHash("sha256").update(JSON.stringify(quote)).digest("hex").slice(0, 12),
  };
}

// A quotation can be repeated by the host. It must never carry its own consent.
export function quoteStep(tool, { confirm_cost, ...args }, cost_id, cost) {
  return {
    tool, arguments: { ...args, cost_id },
    why: cost.billed_by.length ? "Add confirm_cost only after the user agrees to the listed provider charges."
      : "Add confirm_cost only after the user confirms the free placeholder test.",
  };
}

/** The user agreed to the plan they saw. If someone changed it on the canvas since, ask again. */
export function agreed({ confirm_cost, cost_id }, { costId, matchesRepeat }) {
  return confirm_cost === true && (cost_id === undefined || cost_id === costId || matchesRepeat?.(cost_id) === true);
}
