// Private detached supervisor for mock-stack.mjs.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertCleanEnvironment } from "./mock-stack.mjs";

const [, , socketPath, dir] = process.argv;
if (!process.send || !dir) throw new Error("Run mock-stack.mjs start instead.");
const root = fileURLToPath(new URL("../../", import.meta.url));
const host = "127.0.0.1";
const windows = process.platform === "win32";
const apiRoot = join(root, "apps/api");
const python = join(apiRoot, ".venv", windows ? "Scripts/python.exe" : "bin/python");
const vite = join(root, "apps/web/node_modules/vite/dist/node/index.js");
let child, web, info, closing;

async function available(port) {
  const probe = createServer();
  try {
    probe.listen(port, host);
    await once(probe, "listening");
    return true;
  } catch (error) {
    if (["EADDRINUSE", "EACCES"].includes(error.code)) return false;
    throw error;
  } finally {
    probe.close();
  }
}

// Windows venv launchers can outlive a killed parent or leave an interpreter behind.
// Tie the actual server's lifetime to a pipe, including on supervisor crashes.
const runApi = String.raw`
import os, socket, sys, threading, time
def watch():
    sys.stdin.buffer.readline()
    if "server" in globals():
        server.should_exit = True
        time.sleep(5)
    os._exit(0)
threading.Thread(target=watch, daemon=True).start()
sock = socket.socket()
for port in map(int, sys.argv[1:]):
    try:
        sock.bind(("127.0.0.1", port))
        break
    except OSError:
        continue
else:
    sys.exit("No free mock port pair.")
os.environ["AGENT_RUNTIME_BASE_URL"] = f"http://127.0.0.1:{port}"
os.environ["LOCAL_SETTINGS_ALLOWED_ORIGINS"] = f"http://127.0.0.1:{port-3000},http://localhost:{port-3000}"
print(port, flush=True)
sys.stdout = sys.stderr
import uvicorn
server = uvicorn.Server(uvicorn.Config("main:app", host="127.0.0.1", port=port))
server.run(sockets=[sock])
`;

async function startApi() {
  const candidates = [];
  for (let port = 18300; port < 18305; port++) {
    if (await available(port - 3000)) candidates.push(String(port));
  }
  const env = { ...process.env, AGENT_RUNTIME_INTERNAL_TOKEN: randomUUID() };
  if (windows) env.FINAL_COMPOSITION_SUBTITLE_FONT_PATH = join(env.WINDIR, "Fonts/msyh.ttc");
  child = spawn(python, ["-B", "-s", "-c", runApi, ...candidates], {
    cwd: apiRoot, env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  child.stdin.on("error", () => {});
  await once(child, "spawn");
  child.once("exit", stop);
  // Do not probe HTTP until our own worker has successfully bound its socket.
  for await (const line of createInterface({ input: child.stdout })) {
    if (candidates.includes(line)) return Number(line);
    break;
  }
  throw new Error("The API did not claim a mock port.");
}

async function read(origin, path) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(2500), redirect: "error" });
  if (!response.ok) throw new Error("Mock API " + path + " returned " + response.status);
  return response.json();
}

async function healthy({ api, url }) {
  try {
    const page = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: "error" });
    if (!page.ok || !/<title>\s*AdCraft\b/i.test(await page.text())) return false;
    for (const origin of [api, url]) {
      const health = await read(origin, "/api/v2/health");
      if (health.status !== "ok" || health.service !== "AdCraft" || health.mode !== "mock") return false;
    }
    const { items } = await read(url, "/api/v2/provider-models/capabilities");
    const models = items.filter((m) => m.available);
    return models.length > 0 && models.every((m) => m.provider === "fake");
  } catch {
    return false;
  }
}

const control = createServer((socket) => {
  socket.setTimeout(12_000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.once("data", async (data) => {
    if (data.toString().trim() === "stop") await stop();
    const running = Boolean(info && !closing && await healthy(info) && !closing);
    socket.end(JSON.stringify({ ...info, running, dir }));
  });
});

function stop() {
  return closing ??= (async () => {
    await startup.catch(() => {});
    if (control.listening) control.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
    }
    await web?.close();
    // Vite's bundler can keep this process alive after everything has stopped.
    setTimeout(() => process.exit(), 3000).unref();
  })();
}

// The plugin probes the page title and uses the API. No client bundle is needed for those checks.
async function startProxy(port) {
  const page = await readFile(join(root, "apps/web/index.html"));
  const server = createHttpServer((req, res) => {
    const route = req.url.split("?")[0];
    if (["/", "/projects", "/assets", "/api-space", "/trash"].includes(route) || /^\/(?:workflow|logs)(?:\/[^/]+)?$/.test(route)) {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
    }
    if (!req.url.startsWith("/api/")) return res.writeHead(404).end();
    const upstream = request({
      host, port, method: req.method, path: req.url,
      headers: { ...req.headers, host: host + ":" + port },
    }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.on("error", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    res.on("close", () => upstream.destroy());
    req.on("error", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.listen(port - 3000, host);
  await once(server, "listening");
  return {
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

async function start() {
  await assertCleanEnvironment(root);
  await access(python);
  let webServer = "vite";
  try {
    await access(vite);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    webServer = "node:http";
  }
  control.listen(socketPath);
  await once(control, "listening");
  const port = await startApi();
  const api = "http://" + host + ":" + port;
  const url = "http://" + host + ":" + (port - 3000);
  if (webServer === "node:http") {
    web = await startProxy(port);
  } else {
    process.env.BACKEND_ORIGIN = api;
    const { createServer: createViteServer } = await import(pathToFileURL(vite));
    web = await createViteServer({
      configLoader: "runner",
      envFile: false,
      cacheDir: join(process.env.HOME, "vite"),
      // Serve the real page, but don't build the client bundle for a health probe.
      server: { host, port: port - 3000, strictPort: true, open: false, preTransformRequests: false },
    });
    await web.listen();
  }
  while (!closing && process.connected) {
    if (await healthy({ api, url }) && !closing && process.connected) {
      info = { running: true, api, url, dir, webServer, data: process.env.MEDIA_DATA_DIR };
      process.send(info);
      return;
    }
    await sleep(250);
  }
  throw new Error("Startup interrupted.");
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// If the caller exits before it receives the addresses, do not leave a stack behind.
let detached = false;
process.once("message", (message) => { detached = message === "detach"; });
process.once("disconnect", () => { if (!detached) stop(); });
const startup = start();
try {
  await startup;
} catch (error) {
  console.error(error.message);
  await stop();
  if (process.connected) process.disconnect();
  process.exitCode = 1;
}
