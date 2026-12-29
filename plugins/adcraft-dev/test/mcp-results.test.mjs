import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { cli, connectMcp } from "../harness.mjs";

test("generation outcomes agree with MCP isError and the CLI exit code", { timeout: 12000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-results-"));
  const project_id = "proj_local";
  const nodes = ["failed", "ready", "draft"].map(status => ({ node_id: status, node_type: "image", status }));
  nodes[0].latest_attempt = { status: "failed", error: { code: "upstream_error", message: "Generation failed." } };
  const routes = {
    "/api/v2/health": { service: "AdCraft", status: "ok" },
    "/api/v2/projects/proj_local": { project_id, workflow_id: "wf_local", name: "Results" },
    "/api/v2/workflows/wf_local/runtime": { node_runtime: {} },
    "/api/v2/workflows/wf_local": { nodes, assets: [] },
    "/api/v1/model-defaults": { defaults: { video: "paid:video" } },
    "/api/v1/models": { items: [{ model_ref: "paid:video", provider_id: "paid" }] },
    "/api/v2/provider-models/capabilities": {
      items: [{ model_id: "paid:video", provider: "paid", output_type: "video", available: true }],
    },
  };
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/") return res.end("<title>AdCraft</title>");
    if (!routes[path]) return res.writeHead(404).end();
    res.end(JSON.stringify(routes[path]));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const options = {
    cwd: dir, windowsHide: true, env: {
      ...process.env, ADCRAFT_URL: `http://127.0.0.1:${server.address().port}`, ADCRAFT_TEST_PROXY: "",
      ADCRAFT_NO_BROWSER: "1", ADCRAFT_CONFIG_DIR: dir, ADCRAFT_REPO: dir,
    },
  };
  t.after(async () => {
    server.close();
    try {
      await options.close?.();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  function checkFailed(result) {
    assert.equal(result.state, "failed");
    assert.equal(result.ok, false);
    assert.match(result.summary, /failed/i);
    assert.equal(result.project.id, project_id);
    assert.equal(result.nodes[0].id, "failed");
    assert.equal(result.nodes[0].status, "failed");
  }

  const mcp = await connectMcp(options);
  const wait = (...node_ids) => ({ project_id, node_ids, wait_seconds: 0 });
  await t.test("MCP preserves the failed result", async () => {
    checkFailed(await mcp("wait", wait("failed")));
  });
  await t.test("CLI preserves the failed result and exits 1", async () => {
    const entry = fileURLToPath(new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));
    const args = ["--import", new URL("../isolate.mjs", import.meta.url).href, entry,
      "wait", "--project-id", project_id, "--node-ids", "failed", "--wait-seconds", "0", "--json"];
    await assert.rejects(promisify(execFile)(process.execPath, args, options), error => {
      assert.equal(error.code, 1);
      checkFailed(JSON.parse(error.stdout));
      return true;
    });
  });
  await t.test("partial results and pending decisions are successful", async () => {
    await Promise.all([mcp, cli(options)].map(async call => {
      for (const [state, verb, input] of [
        ["partial", "wait", wait("failed", "ready")],
        ["needs_input", "wait", wait("draft")],
        ["needs_confirmation", "draw", { prompt: "cup", media: "video" }],
      ]) {
        const result = await call(verb, input);
        assert.equal(result.state, state, JSON.stringify(result));
        assert.equal(result.ok, true);
      }
    }));
  });
});
