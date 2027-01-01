import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { mockEnvironment } from "../mock-stack.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const windows = process.platform === "win32";
const origin = port => "http://127.0.0.1:" + port;

function supervise(name, child) {
  let tail = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { tail = (tail + chunk).slice(-2000); });
  child.stdin?.on("error", () => {});
  const closed = new Promise(resolve => {
    child.on("error", error => {
      tail += error.message;
      if (!child.pid) resolve(error.code);
    });
    child.once("exit", resolve);
  });
  async function ready(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        closed.then(code => { throw new Error(name + " exited (" + code + "): " + tail); }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(name + " startup timeout: " + tail)), 45_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function stop() {
    child.stdin?.end();
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    await closed;
    clearTimeout(timer);
  }
  return { child, ready, stop };
}

async function healthy(service, url, token) {
  const headers = token ? { Authorization: "Bearer " + token } : {};
  for (let i = 0; i < 400 && service.child.exitCode === null && !service.child.signalCode; i++) {
    const response = await fetch(url, {
      headers, redirect: "error", signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (response?.ok) {
      const health = await response.json();
      const correct = token ? health.status === "ready" : health.status === "ok" && health.service === "AdCraft";
      if (!correct || health.mode !== "real") throw new Error("Expected real service at " + url);
      return;
    }
    await sleep(100);
  }
  throw new Error("Service unavailable at " + url);
}

export async function startStack({ root = repo, data, networkLog = process.env.ADCRAFT_NETWORK_LOG } = {}) {
  const apiRoot = resolve(root, "apps/api");
  const python = join(apiRoot, ".venv", windows ? "Scripts/python.exe" : "bin/python");
  const dir = await mkdtemp(join(tmpdir(), "ac-"));
  const log = networkLog ? resolve(networkLog) : join(dir, "network.jsonl");
  const token = randomUUID();
  const env = {
    ...mockEnvironment(dir),
    MEDIA_MODE: "real",
    LLM_FRONT_DESK_MODEL: "",
    LLM_TEAM_MODEL: "",
    IMAGE_GENERATION_MODEL: "",
    VIDEO_GENERATION_MODEL: "",
    BGM_MODEL: "",
    AGENT_RUNTIME_MODE: "real",
    AGENT_RUNTIME_INTERNAL_TOKEN: token,
    ADCRAFT_NETWORK_LOG: log,
  };
  if (windows) env.FINAL_COMPOSITION_SUBTITLE_FONT_PATH = join(env.WINDIR, "Fonts/msyh.ttc");
  let apiService, agentService, stopping;
  let apiPort = 0, webPort = 0, agentPort;

  async function startApi(source) {
    const script = fileURLToPath(new URL("./service.py", import.meta.url));
    const args = ["-B", "-s", script, String(apiPort), String(webPort)];
    if (source) args.push(resolve(source));
    apiService = supervise("AdCraft API", spawn(python, args, {
      cwd: apiRoot, env, windowsHide: true,
    }));
    const lines = createInterface({ input: apiService.child.stdout });
    const [line] = await apiService.ready(once(lines, "line"));
    [apiPort, webPort = 0] = JSON.parse(line);
    if (!agentService) {
      const child = fork(new URL("./agent.mjs", import.meta.url), [], {
        cwd: join(apiRoot, "agent"),
        execArgv: [
          "--import", new URL("../isolate.mjs", import.meta.url).href,
          "--import", new URL("./network.mjs", import.meta.url).href,
          "--import", "tsx",
        ],
        env: {
          ...env,
          ADCRAFT_URL: origin(apiPort),
          AGENT_RUNTIME_HOST: "127.0.0.1",
          AGENT_RUNTIME_PORT: "0",
          AGENT_RUNTIME_PYTHON_BASE_URL: origin(apiPort),
        },
        windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      agentService = supervise("AdCraft Agent", child);
      [agentPort] = await agentService.ready(once(child, "message"));
    }
    apiService.child.stdin.write(agentPort + "\n");
    await Promise.all([
      agentService.ready(healthy(agentService, origin(agentPort) + "/internal/v1/health", token)),
      apiService.ready(healthy(apiService, origin(apiPort) + "/api/v2/health")),
    ]);
  }

  function stop() {
    return stopping ??= (async () => {
      try {
        await Promise.all([apiService?.stop(), agentService?.stop()]);
        const content = await readFile(log, "utf8");
        return content.split(/\r?\n/).filter(Boolean).map(row => JSON.parse(row));
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    })();
  }

  async function restartApi() {
    if (stopping) throw new Error("The installation has stopped");
    await apiService.stop();
    try {
      await startApi();
    } catch (error) {
      await stop();
      throw error;
    }
  }

  try {
    await appendFile(log, "", { mode: 0o600 });
    await mkdir(env.MEDIA_DATA_DIR);
    await startApi(data);
    return {
      dir, data: env.MEDIA_DATA_DIR, networkLog: log,
      api: origin(apiPort), agent: origin(agentPort), web: webPort ? origin(webPort) : null,
      restartApi, stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
