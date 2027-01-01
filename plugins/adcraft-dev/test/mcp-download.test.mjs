import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { connectMcp, success } from "../harness.mjs";

function wav(size) {
  const bytes = Buffer.alloc(size);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(size - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(size - 44, 40);
  for (let i = 44; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

test("MCP saves complete files and answers another call after the HTTP server closes each connection",
  { timeout: 12000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adcraft-mcp-download-"));
    const project = { project_id: "proj_local", workflow_id: "wf_local", name: "Download" };
    const node = {
      node_id: "node_audio", node_type: "audio", title: "Sample", status: "ready",
      output_asset_id: "asset_audio", output_asset_version_id: "version_audio",
    };
    let body;
    const server = http.createServer((req, res) => {
      res.setHeader("connection", "close");
      const path = req.url.split("?")[0];
      if (path === "/") return res.end("<title>AdCraft</title>");
      if (path === "/api/v2/health") return res.end('{"service":"AdCraft","status":"ok"}');
      if (path === "/api/v2/projects/proj_local") return res.end(JSON.stringify(project));
      if (path === "/api/v2/projects") return res.end(JSON.stringify({ items: [project] }));
      if (path === "/api/v2/workflows/wf_local") return res.end(JSON.stringify({ nodes: [node], assets: [] }));
      if (path === "/api/v2/assets/asset_audio/content") {
        res.writeHead(200, { "content-type": "audio/wav", "content-length": body.length });
        return res.end(body);
      }
      res.writeHead(404).end();
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const options = {
      cwd: dir, windowsHide: true, env: {
        ...process.env, ADCRAFT_URL: `http://127.0.0.1:${server.address().port}`, ADCRAFT_TEST_PROXY: "",
        ADCRAFT_NO_BROWSER: "1", ADCRAFT_CONFIG_DIR: dir, ADCRAFT_REPO: dir, ADCRAFT_OUTPUT_DIR: join(dir, "outputs"),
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

    const call = await connectMcp(options);
    // The old fetch crash depended on the alignment of the last chunk with the client's buffers.
    for (const size of [300_000, 479_122, 500_000, 524_288]) {
      body = wav(size);
      const saved = success("save", await call("save", { project_id: project.project_id }));
      assert.equal(saved.files.length, 1);
      assert.equal(saved.files[0].bytes, size);
      assert.ok(body.equals(await readFile(saved.files[0].path)), `Incorrect bytes for ${size}-byte download`);
    }
    const { projects } = success("projects", await call("projects"));
    assert.equal(projects[0].id, project.project_id);
  });
