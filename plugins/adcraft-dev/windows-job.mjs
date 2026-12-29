import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const entry = fileURLToPath(new URL("../adcraft/skills/adcraft/scripts/adcraft.mjs", import.meta.url));
const job = fileURLToPath(new URL("./windows-job.ps1", import.meta.url));
const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", job, process.execPath];
const shell = () => join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
const options = (env) => ({ env, cwd: env.ADCRAFT_REPO, windowsHide: true, timeout: 18000 });

export async function cliStartInJob(env) {
  const { stdout } = await promisify(execFile)(shell(), [...args, entry, "-Cli"], options(env));
  return JSON.parse(stdout);
}

export function windowsJob(env, script = entry) {
  const proc = spawn(shell(), [...args, script], options(env));
  const closed = once(proc, "close");
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  function send(name, input) {
    const params = {
      name, arguments: input,
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
    };
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n");
  }
  async function request(name, input) {
    send(name, input);
    const line = await lines.next();
    assert.ok(!line.done, stderr || "MCP server exited before responding");
    return JSON.parse(JSON.parse(line.value).result.content[0].text);
  }
  return {
    send, request,
    async call(name, input) {
      const result = await request(name, input);
      assert.equal(result.ok, true, result.error?.message);
      return result;
    },
    async close() {
      if (!proc.killed) proc.kill();
      await closed;
    },
  };
}
