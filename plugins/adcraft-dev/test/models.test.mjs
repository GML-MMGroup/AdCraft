import assert from "node:assert/strict";
import test from "node:test";

import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { agreed, assessCost, checkParameters, imageReferenceLimit, loadModels, resolveModel } from "../../adcraft/skills/adcraft/scripts/lib/models.mjs";

const image = {
  model_id: "fake:picture", output_type: "image", provider: "fake", available: true,
  accepted_input_types: ["text", "image"], reference_limits: { image: 2 }, max_references: 2,
  supported_parameters: ["aspect_ratio"], supported_aspect_ratios: ["16:9", "1:1"],
};
const video = {
  model_id: "fake:clip", output_type: "video", provider: "fake", available: true,
  accepted_input_types: ["text", "video", "image", "audio"], reference_limits: { image: 2, video: 1, audio: 1 },
  max_references: 3, supported_parameters: ["aspect_ratio", "resolution", "duration_seconds", "generate_audio"],
  supported_aspect_ratios: ["9:16", "16:9"], supported_resolutions: ["480p", "720p"], duration_range_seconds: [4, 15],
  supports_native_audio: true, default_parameters: { duration_seconds: 5, resolution: "720p" },
};
const audio = {
  model_id: "sound:short", output_type: "audio", provider: "sound", available: true, accepted_input_types: ["text"],
  max_references: 0, supported_parameters: ["duration_seconds"], duration_range_seconds: [1, 120],
};
const paid = { ...image, model_id: "studio:picture", provider: "studio" };
const unavailable = { ...paid, model_id: "studio:off", available: false, unavailable_reason: "provider_credentials_missing" };
const unverified = { ...paid, model_id: "studio:unverified" };

function fakeContext() {
  const settings = { defaults: { image: image.model_id, video: video.model_id, text: "fake:writer", agent: "studio:director" } };
  const items = [image, video, paid, unavailable, unverified];
  const records = [
    ...[image, video, paid].map((model) => ({
      model_ref: model.model_id, provider_id: model.provider, capability: model.output_type,
    })),
    { model_ref: "fake:writer", provider_id: "fake", capability: "text" },
    { model_ref: "studio:director", provider_id: "studio", capability: "text", capability_metadata: { agent_compatible: true } },
  ];
  const signal = new AbortController().signal;
  const api = {
    async get(path, options) {
      assert.equal(options.signal, signal);
      if (path === "/api/v1/model-defaults") return { data: settings };
      if (path === "/api/v1/models") return { data: { items: records } };
      assert.equal(path, "/api/v2/provider-models/capabilities");
      assert.equal(options.query.include_unavailable, true);
      return { data: { items } };
    },
  };
  return { signal, getApi: async () => api };
}

test("resolve actual models, including distinct defaults for script and text", async () => {
  const ctx = fakeContext();
  assert.equal((await resolveModel(ctx, { media: "image" })).model_id, image.model_id);
  assert.equal((await resolveModel(ctx, { media: "image", model: paid.model_id })).provider, "studio");
  assert.equal((await resolveModel(ctx, { media: "script" })).provider, "studio");
  assert.equal((await resolveModel(ctx, { media: "text" })).provider, "fake");
  await assert.rejects(resolveModel(ctx, { media: "script", model: "fake:writer" }), /studio:director/);
  await assert.rejects(resolveModel(ctx, { media: "audio" }), { code: "model_default_not_configured" });
  await assert.rejects(resolveModel(ctx, { media: "image", model: "missing" }), /fake:picture.*studio:picture/);
  await assert.rejects(resolveModel(ctx, { media: "image", model: video.model_id }), { code: "model_capability_mismatch" });
});

test("missing credentials and non-runnable adapters fail before use and link to settings", async () => {
  const ctx = fakeContext();
  const catalog = await loadModels(ctx);
  assert.equal(catalog.items.find((item) => item.model_id === unverified.model_id).available, false);
  await assert.rejects(resolveModel(ctx, { media: "image", model: unverified.model_id }), { code: "model_unavailable" });
  await assert.rejects(resolveModel(ctx, { media: "image", model: unavailable.model_id }), (error) => {
    assert.equal(error.code, "model_unavailable");
    assert.match(error.message, /API key/);
    assert.match(error.hint, /adcraft_open.*"models"/);
    assert.deepEqual(error.details.next[0].arguments, { page: "models" });
    return true;
  });
});

test("automatic audio prefers the same provider and the server's highest priority compatible tier", async () => {
  const long = { ...audio, model_id: "sound:long", duration_range_seconds: [1, 270], automatic_tier_priority: 2 };
  const other = { ...long, model_id: "other:long", provider: "other", automatic_tier_priority: 1 };
  const longest = { ...long, model_id: "sound:longest", automatic_tier_priority: 3 };
  const catalog = { defaults: { audio: audio.model_id }, modes: { audio: "automatic" }, items: [audio, other, longest, long] };
  const select = (duration_seconds, model) => resolveModel(null, { media: "audio", duration_seconds, model }, catalog);
  assert.equal((await select(110)).model_id, audio.model_id);
  assert.equal((await select(180)).model_id, long.model_id);
  assert.equal((await select(180, audio.model_id)).model_id, audio.model_id);
  await assert.rejects(select(360), /1 to 270/);
  longest.automatic_tier_priority = 2;
  await assert.rejects(select(180), { code: "model_automatic_selection_unavailable" });
});

test("parameters match the server schema and do not pass prompt or other tool input through", () => {
  const input = Object.freeze({ prompt: "lake", aspect_ratio: "9:16", duration_seconds: 4, resolution: "480p", with_sound: false });
  assert.deepEqual(checkParameters(video, input), {
    parameters: { aspect_ratio: "9:16", duration_seconds: 4, resolution: "480p", generate_audio: false },
    warnings: [],
  });
  assert.deepEqual(checkParameters(video, { generate_audio: true }).parameters, { generate_audio: true });
  assert.deepEqual(checkParameters(image, {}).parameters, {});
  assert.deepEqual(checkParameters(audio, { duration_seconds: 120 }).parameters, { duration_seconds: 120 });
  assert.throws(() => checkParameters(video, { aspect_ratio: "4:3" }), /9:16.*16:9/);
  assert.throws(() => checkParameters(video, { resolution: "1080p" }), /480p.*720p/);
  for (const value of [3, 4.5, 16, Infinity]) {
    assert.throws(() => checkParameters(video, { duration_seconds: value }), /whole seconds.*4.*15/);
  }
  assert.throws(() => checkParameters(audio, { duration_seconds: 121 }), /1.*120/);
  assert.throws(() => checkParameters(image, { with_sound: false }), /with_sound/);
  assert.throws(() => checkParameters(image, { duration_seconds: 5 }), /duration_seconds/);
  assert.throws(() => checkParameters(audio, { aspect_ratio: "9:16" }), /aspect_ratio/);
  assert.throws(() => checkParameters({ ...video, supports_native_audio: false }, { with_sound: true }), /false/);
  assert.throws(() => checkParameters({ ...video, supported_parameters: [] }, { with_sound: true }), /false/);
});

test("media references must fit accepted input types and both per-type and total limits", () => {
  const check = (model, ...types) => checkParameters(model, { references: types.map((media_type) => ({ media_type })) });
  assert.deepEqual(check(video, "image", "video", "audio").parameters, {});
  assert.throws(() => check(image, "video"), /reference types.*image/);
  assert.throws(() => check(image, "image", "image", "image"), /2 image/);
  assert.throws(() => check(video, "video", "video"), /1 video/);
  assert.throws(() => check(video, "image", "image", "video", "audio"), /3 references in total/);
  assert.throws(() => check(audio, "image"), /no media references/);
});

test("canvas reference policy also applies when a provider advertises broader input support", () => {
  const references = Array.from({ length: 9 }, () => ({ media_type: "image" }));
  const generous = { ...video, max_references: 15, reference_limits: { image: 9 } };
  assert.equal(imageReferenceLimit(generous), 8);
  assert.equal(imageReferenceLimit(video), 2);
  assert.equal(imageReferenceLimit({ ...image, max_references: 1 }), 1);
  assert.equal(imageReferenceLimit({ ...image, accepted_input_types: ["text"] }), 0);
  assert.equal(imageReferenceLimit({ ...generous, output_type: "audio" }), 0);
  assert.throws(() => checkParameters(generous, { references }), /8 references in total/);
  assert.doesNotThrow(() => checkParameters(generous, { references: references.slice(1) }));
  const imageModel = { ...generous, output_type: "image" };
  assert.throws(() => checkParameters(imageModel, { references: [{ media_type: "video" }] }), /reference types.*image/);
  assert.throws(() => checkParameters({ ...generous, output_type: "audio" }, { references }), /no media references/);
});

test("video always requires confirmation and groups only identical durations and resolutions", () => {
  const { needsConfirmation, cost } = assessCost([
    { model: video },
    { model: video, parameters: { duration_seconds: 5, resolution: "720p" } },
    { model: video, parameters: { duration_seconds: 9, resolution: "480p" } },
  ]);
  assert.equal(needsConfirmation, true);
  assert.deepEqual(cost, {
    items: [
      { media: "video", model: video.model_id, count: 2, duration_seconds: 5, resolution: "720p" },
      { media: "video", model: video.model_id, count: 1, duration_seconds: 9, resolution: "480p" },
    ],
    billed_by: [],
  });
  assert.equal(assessCost([{ model: video }]).needsConfirmation, true);
});

test("a video is quoted with the length and sound it will really have", () => {
  const model = { ...video, default_parameters: { ...video.default_parameters, generate_audio: false } };
  const quote = (parameters) => assessCost([{ model, parameters }]).cost.items[0];
  assert.deepEqual([1, undefined, 60].map((duration_seconds) => quote({ duration_seconds }).duration_seconds), [4, 5, 15]);
  assert.equal(quote().with_sound, false);
  assert.equal(quote({ generate_audio: true }).with_sound, true);
  assert.notEqual(assessCost([{ model }]).costId, assessCost([{ model, parameters: { generate_audio: true } }]).costId);
});

test("an agreement covers the listed plan in any order, not a longer, larger or different one", () => {
  const plan = [{ model: video, parameters: { duration_seconds: 4 } }, { model: paid, count: 2 }];
  const { costId } = assessCost(plan);
  const yes = { confirm_cost: true, cost_id: costId };
  assert.equal(agreed(yes, assessCost(plan.toReversed())), true);
  assert.equal(agreed({ confirm_cost: true }, assessCost(plan)), true);
  assert.equal(agreed({ cost_id: costId }, assessCost(plan)), false);
  for (const changed of [
    [{ ...plan[0], parameters: { duration_seconds: 15 } }, plan[1]],
    [plan[0], { ...plan[1], count: 3 }],
    [plan[0], { ...plan[1], model: { ...paid, model_id: "studio:other" } }],
  ]) assert.equal(agreed(yes, assessCost(changed)), false);
});

test("all-drafts approval covers the same runnable ids in any order", () => {
  const plan = [{ model: video }, { model: paid }];
  const { costId, cost } = assessCost(plan, ["b", "a"]);
  assert.equal(assessCost(plan.toReversed(), ["a", "b"]).costId, costId);
  assert.notEqual(assessCost(plan, ["c", "a"]).costId, costId);
  assert.deepEqual(assessCost(plan).cost, cost);
});

test("only paid nodes count toward the four-node threshold across providers", () => {
  const batch = [{ model: paid, count: 3 }, { model: image, count: 10 }, { model: audio }];
  assert.equal(assessCost(batch).needsConfirmation, false);
  const verdict = assessCost([...batch, { model: paid }]);
  assert.equal(verdict.needsConfirmation, true);
  assert.deepEqual(verdict.cost.billed_by, ["studio", "sound"]);
  assert.equal(verdict.cost.items[0].count, 4);
});

test("incomplete model information or a bad count never leads to approval", () => {
  assert.throws(() => assessCost([{ model: { model_id: "video" } }]), { code: "invalid_cost_item" });
  assert.throws(() => assessCost([{ model: paid, count: 0 }]), { code: "invalid_cost_item" });
});

test("load defaults and executable capabilities on the shared instance", { skip: !process.env.ADCRAFT_TEST_URL }, async () => {
  const api = new ApiClient({ origin: process.env.ADCRAFT_TEST_URL });
  const ctx = { getApi: async () => api };
  const catalog = await loadModels(ctx);
  for (const media of ["image", "audio", "video", "text", "script"]) {
    const model = await resolveModel(ctx, { media }, catalog);
    assert.equal(model.provider, "fake");
    assert.equal(model.model_id, catalog.defaults[media === "script" ? "agent" : media]);
    if (media === "video") assert.throws(() => checkParameters(model, { aspect_ratio: "4:3" }), /16:9/);
  }
});
