import assert from "node:assert/strict";
import { test } from "node:test";

import { createSession } from "../../adcraft/skills/adcraft/scripts/lib/context.mjs";
import { findTool } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { validate } from "../../adcraft/skills/adcraft/scripts/lib/validate.mjs";
import { mutateWorkflow } from "../../adcraft/skills/adcraft/scripts/lib/workflow.mjs";
import { integration, sandbox, testUrl } from "../harness.mjs";

async function setup(t) {
  const { env, cwd } = await sandbox(t);
  const session = await createSession({ env, cwd, findEndpoints: async () => ({ api: testUrl, web: testUrl }) });
  const ctx = session.context({ signal: t.signal });
  const api = await ctx.getApi();

  const call = async (name, args = {}) => {
    const tool = findTool("adcraft_" + name);
    return (await tool.run(ctx, validate(tool.inputSchema, args))).data;
  };
  const { project } = await call("new_project", { name: "Iced coffee storyboard", open: false });
  t.diagnostic(project.id);
  const post = (path, json) => mutateWorkflow(api, project.workflow_id, ({ etag }) =>
    api.post(`/api/v2/workflows/${project.workflow_id}/${path}`, { json, ifMatch: etag }));
  let x = 0;
  async function add(node_type, creative_role, title, structured_content, parameters) {
    const { data: { node } } = await post("nodes", {
      node_type, creative_role, title, structured_content, parameters, position: { x, y: 120 },
      generation_prompt: node_type === "editing" ? undefined : title,
    });
    x += 500;
    return node.node_id;
  }
  function connect(source_node_id, target_node_id, input_role = "image_reference") {
    return post("bindings", { source: { kind: "node_output", source_node_id }, target_node_id, input_role });
  }
  return { call, project, add, connect };
}

test("a storyboard keeps running across scheduler steps and leads to export", integration, async (t) => {
  const { call, project, add, connect } = await setup(t);
  const style = { style_prompt: "Still life", source: "user" };
  const grid = (title) => add("image", "storyboard_sequence", title, {
    sequence_summary: title, narrative_goal: "Serve an iced coffee", style,
    panels: ["wide", "overhead", "detail", "side"].map((camera, i) => ({
      panel_index: i + 1, beat: camera, composition: "Centered", camera,
      subject_action: title, continuity_from_previous: "Same cup",
    })),
  });
  const product = await add("image", "product", "Iced coffee", {
    subject_identity: "Glass", design_summary: "Tall ice-filled glass", style,
  });
  const ice = await grid("Add ice to the cup");
  const coffee = await grid("Pour the coffee");
  const video = await add("video", "storyboard_video", "Swirl the coffee", {
    segment_summary: "Iced coffee", duration_seconds: 2, storyboard_content: "Swirl the glass", style,
  }, { duration_seconds: 2 });
  await connect(product, ice);
  await connect(ice, coffee);
  await connect(coffee, video);

  const before = await Promise.all([call("canvas"), call("wait")]);
  const consent = await call("run", { all_drafts: true });
  assert.equal(consent.state, "needs_confirmation");
  assert.ok(consent.cost.items.every((item) => item.model.startsWith("fake:")));
  const result = await call("run", { ...consent.next[0].arguments, confirm_cost: true });
  assert.equal(result.state, "ready", JSON.stringify(result.nodes));
  assert.deepEqual(new Set(result.nodes.map((node) => node.id)), new Set([product, ice, coffee, video]));
  assert.ok(result.nodes.every((node) => node.status === "ready" && node.asset_version_id));
  assert.match(result.warnings?.join(" ") ?? "", /placeholder/i);
  assert.ok(result.next.some((step) => step.tool === "adcraft_open" && step.arguments.page === "models"));

  for (const view of before) {
    const start = view.next?.find((step) => step.tool === "adcraft_run");
    assert.ok(start, "The idle project should offer to run its drafts");
    assert.equal(start.arguments.project_id, project.id);
    assert.notEqual(start.arguments.confirm_cost, true);
    assert.ok(start.arguments.all_drafts || start.arguments.node_ids?.length);
  }

  const edit = await add("editing", "editing", "The final cut");
  await connect(video, edit, "video_reference");
  for (const view of await Promise.all([call("canvas"), call("wait")])) {
    const step = view.next?.find((entry) => entry.tool === "adcraft_export");
    assert.ok(step, "The finished clip should lead to exporting the edit");
    assert.equal(step.arguments.project_id, project.id);
    assert.ok(!step.arguments.node_id || step.arguments.node_id === edit);
    assert.ok(!view.next.some((entry) => entry.tool === "adcraft_run"));
  }
});
