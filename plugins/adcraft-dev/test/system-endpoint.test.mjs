import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));

test("MCP status retires a replaced web origin even when the direct API is healthy", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "adcraft-endpoint-"));
  t.after(() => rm(repo, { recursive: true, force: true, maxRetries: 4 }));
  for (const marker of ["apps/api/pyproject.toml", "apps/api/agent/package.json", "apps/web/package.json"]) {
    await mkdir(dirname(join(repo, marker)), { recursive: true });
    await writeFile(join(repo, marker), "");
  }
  const recipients = [];
  async function listen(role, port = 0) {
    const server = createServer((req, res) => {
      if (req.method === "POST") recipients.push([role, req.url]);
      if (role === "other") return res.writeHead(404).end("different app");
      if (role === "agent") return res.writeHead(401).end('{"code":"agent_internal_auth_failed"}');
      if (req.url === "/api/v2/health") return res.end('{"service":"AdCraft","status":"ok","mode":"mock"}');
      if (role === "web" && req.url === "/") return res.end("<title>AdCraft</title>");
      if (req.method === "POST") return res.end('{"project_id":"proj_A","workflow_id":"wf_A"}');
      res.end('{"items":[],"defaults":{}}');
    }).listen(port, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    assert.ok(![5189, 8000, 8765].includes(server.address().port));
    return server;
  }
  const [web, api, agent] = await Promise.all(["web", "api", "agent"].map((role) => listen(role)));
  const port = web.address().port;
  const env = {
    ...process.env, ADCRAFT_REPO: repo, ADCRAFT_CONFIG_DIR: repo, ADCRAFT_NO_BROWSER: "1",
    ADCRAFT_URL: "http://127.0.0.1:" + port, ADCRAFT_NATIVE_WEB_PORT: port,
    ADCRAFT_NATIVE_API_PORT: api.address().port, ADCRAFT_NATIVE_AGENT_PORT: agent.address().port,
  };
  const child = spawn(process.execPath, [entry, "mcp"], { cwd: repo, env, windowsHide: true, timeout: 12000 });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function call(id, name, args = {}) {
    const params = { name, arguments: args, _meta: {
      threadId: "T", "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {},
    } };
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params }) + "\n");
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    return JSON.parse(reply.result.content[0].text);
  }
  try {
    assert.equal((await call(1, "adcraft_projects")).ok, true);
    await new Promise((resolve) => web.close(resolve));
    await listen("other", port);
    const status = await call(2, "adcraft_status");
    assert.equal(status.services.web, "port_in_use");
    assert.equal(status.api, "http://127.0.0.1:" + api.address().port);
    const created = await call(3, "adcraft_new_project", { name: "Demo", description: "test brief", open: false });
    assert.deepEqual(recipients, [["api", "/api/v2/projects"]]);
    assert.equal(created.ok, true);
  } finally {
    child.stdin.end();
    await exited;
  }
});
