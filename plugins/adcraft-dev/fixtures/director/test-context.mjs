import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { ApiClient } from "../../../adcraft/skills/adcraft/scripts/lib/http.mjs";

export const pythonExecutable = fileURLToPath(new URL(
  process.platform === "win32" ? "../../../../apps/api/.venv/Scripts/python.exe" : "../../../../apps/api/.venv/bin/python",
  import.meta.url,
));
const defaultScript = fileURLToPath(new URL("./gateway.py", import.meta.url));

export async function testContext(t, script = defaultScript) {
  // Forward HTTP to TestClient over pipes. No listening socket or provider credentials are needed.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|windir|tmp|temp|tmpdir|adcraft_url|adcraft_no_browser|adcraft_config_dir)$/i.test(name)));
  const child = spawn(pythonExecutable, ["-B", "-X", "utf8", script], { env, windowsHide: true, timeout: 90_000 });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
  t.after(async () => {
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, errors);
  });

  const { value } = await lines.next();
  const files = JSON.parse(value);
  const api = new ApiClient({
    origin: "http://127.0.0.1:15189",
    async fetchImpl({ pathname, search }, { method, headers, body }) {
      const request = { method, url: pathname + search, headers };
      if (body instanceof FormData) {
        const form = new Response(body);
        request.headers["content-type"] = form.headers.get("content-type");
        request.multipart = Buffer.from(await form.arrayBuffer()).toString("base64");
      } else {
        request.content = body;
      }
      child.stdin.write(JSON.stringify(request) + "\n");
      const line = await lines.next();
      assert.equal(line.done, false, errors);
      const reply = JSON.parse(line.value);
      return new Response(reply.body, { status: reply.status, headers: reply.headers });
    },
  });
  return {
    files, getApi: async () => api,
    getEndpoints: async () => ({ api: api.origin, web: null }),
    session: { project: null, lastNodeIds: [] },
    state: { remember: async () => {} },
    signal: t.signal,
    progress() {},
    log() {},
    openBrowser: async () => assert.fail("A test must never open a browser"),
  };
}
