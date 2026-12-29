import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { canvas, wait } from "../../adcraft/skills/adcraft/scripts/lib/ops/canvas.mjs";
import { redraw, run } from "../../adcraft/skills/adcraft/scripts/lib/ops/draw.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";
import { mutateWorkflow } from "../../adcraft/skills/adcraft/scripts/lib/workflow.mjs";
import { pythonExecutable, testContext } from "../fixtures/director/test-context.mjs";

// Fail the first source attempt. On retry, simulate a tighter model limit at dispatch.
const gateway = fileURLToPath(new URL("../fixtures/director/gateway.py", import.meta.url));
const scenario = `-c
import sys
from contextlib import redirect_stdout
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from unittest.mock import patch

output = sys.stdout
with TemporaryDirectory() as temp, redirect_stdout(sys.stderr), patch("dotenv.load_dotenv", return_value=False):
    fixture = run_path(${JSON.stringify(gateway)})
    from app.services.agent_canvas_node_execution import NodeExecutionDispatcher
    from app.services.agent_canvas_runtime import apply_provider_reference_limits
    from app.persistence.errors import V2PersistenceError
    execute = NodeExecutionDispatcher.execute
    failed = set()
    def fail_source(self, context):
        if context.node.title == "Source bike" and context.node.node_id not in failed:
            failed.add(context.node.node_id)
            raise V2PersistenceError("provider_timeout", "Image timed out.", stage="image_provider")
        return execute(self, context)
    def limit(manifest, model):
        metadata = {**model.capability_metadata, "max_references": 0}
        return apply_provider_reference_limits(manifest, model.model_copy(update={"capability_metadata": metadata}))
    with patch.object(NodeExecutionDispatcher, "execute", fail_source), patch(
        "app.services.agent_canvas_runtime.apply_provider_reference_limits", limit
    ):
        fixture["serve"](Path(temp), output)
`;

async function setup(ctx, name) {
  const api = await ctx.getApi();
  const { data: { project } } = await newProject(ctx, { name, open: false });
  const path = "/api/v2/workflows/" + project.workflow_id;
  const post = (suffix, json) => mutateWorkflow(api, project.workflow_id, async ({ etag }) =>
    (await api.post(path + suffix, { ifMatch: etag, json })).data);
  const node = async (title, x) => (await post("/nodes", {
    title, node_type: "image", creative_role: "general_image", generation_prompt: title, position: { x, y: 0 },
  })).node.node_id;
  const source = await node("Source bike", 0);
  const target = await node("Same bike on the beach", 500);
  await post("/bindings", {
    source: { kind: "node_output", source_node_id: source }, target_node_id: target, input_role: "image_reference",
  });
  return { source, target, read: async (suffix = "") => (await api.get(path + suffix)).data };
}

test("a failed image reference", {
  skip: !existsSync(pythonExecutable) && "The API virtual environment is missing",
}, async (t) => {
  const ctx = await testContext(t, scenario);
  await t.test("following the suggested run leaves the dependent image untouched", async () => {
    const { source, target, read } = await setup(ctx, "Missing reference");
    const { data } = await run(ctx, { node_ids: [target] });
    assert.equal(data.state, "needs_input");
    const step = data.next[0];
    assert.equal(step.tool, "adcraft_run");
    await run(ctx, { ...step.arguments, wait_seconds: 6 });
    const { nodes } = await read();
    assert.equal(nodes.find((n) => n.node_id === source).latest_attempt.status, "failed");
    const untouched = nodes.find((n) => n.node_id === target);
    assert.equal(untouched.status, "draft");
    assert.equal(untouched.output_asset_id, null);
    assert.equal(untouched.latest_attempt, null);
    assert.deepEqual(step.arguments.node_ids, [source]);
    assert.notEqual(step.arguments.confirm_cost, true);
  });

  await t.test("an explicit joint run reports the omitted reference alongside the placeholder warning", async () => {
    const { source, target, read } = await setup(ctx, "Explicit joint run");
    const result = await run(ctx, { node_ids: [source, target], wait_seconds: 6 });
    assert.equal(result.data.state, "partial");
    assert.equal(result.data.nodes.find((n) => n.id === source).status, "failed");
    const version = result.data.nodes.find((n) => n.id === target).asset_version_id;
    assert.ok(version);
    const { node_runtime } = await read("/runtime");
    const [omitted] = node_runtime[target].omitted_optional_inputs;
    assert.equal(omitted.source_node_id, source);
    assert.equal(omitted.reason_code, "omitted_no_output");
    assert.ok(omitted.binding_id);
    const selected = { node_ids: [target], wait_seconds: 0 };
    const choice = await redraw(ctx, { instruction: "Add rain" });
    assert.equal(choice.data.state, "needs_input");
    for (const { data } of [result, await wait(ctx, selected), await canvas(ctx, {}), await run(ctx, selected), choice]) {
      const image = data.nodes.find((n) => n.id === target);
      assert.equal(image.status, "ready");
      assert.equal(image.asset_version_id, version);
      const warnings = data.warnings ?? [];
      assert.ok(warnings.some((w) => /placeholders/i.test(w)));
      const missing = warnings.filter((w) => w.includes("Same bike on the beach") && w.includes("Source bike"));
      assert.equal(missing.length, 1, JSON.stringify(warnings));
      assert.doesNotMatch(missing[0], /omitted_no_output|binding_id/);
    }
    const { data } = await canvas(ctx, { node_ids: [source] });
    assert.doesNotMatch(JSON.stringify(data.warnings ?? []), /Same bike on the beach/);

    const api = await ctx.getApi();
    const path = "/api/v2/workflows/" + result.data.project.workflow_id;
    const { etag, data: { assets } } = await api.get(path);
    const saved = assets.find((a) => a.version_id === version).generation_provenance.omitted_optional_inputs;
    await api.patch(path + "/nodes/" + source, { ifMatch: etag, json: { title: "Renamed bike" } });
    for (const { data } of [await wait(ctx, selected), await canvas(ctx, selected)]) {
      assert.match(data.warnings[0], saved ? /Source bike/ : /Renamed bike/);
    }

    const retry = await run(ctx, { node_ids: [source], retry_failed: true, wait_seconds: 6 });
    assert.equal(retry.data.state, "ready");
    const omissions = async () => (await read("/runtime")).node_runtime[target].omitted_optional_inputs;
    assert.equal((await omissions())[0].reason_code, "omitted_no_output");
    const updated = await run(ctx, { node_ids: [target], wait_seconds: 6 });
    assert.equal(updated.data.state, "ready");
    assert.notEqual(updated.data.nodes[0].asset_version_id, version);
    assert.equal((await omissions())[0].reason_code, "omitted_provider_reference_limit");
    assert.ok(updated.data.warnings.some((w) => /Same bike on the beach.*model.*fewer references/.test(w)));
    assert.doesNotMatch(JSON.stringify(updated.data.warnings), /Source bike|Renamed bike/);
    const repeated = await run(ctx, selected);
    assert.equal(repeated.data.state, "ready");
    assert.equal(repeated.data.nodes[0].asset_version_id, updated.data.nodes[0].asset_version_id);
  });
});
