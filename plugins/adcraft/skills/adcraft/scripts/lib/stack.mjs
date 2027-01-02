import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { checkStartFolder, dependencies, findRepo, installer, loadConfig, pythonHome, withFileLock } from "./config.mjs";
import { AdcraftError } from "./errors.mjs";
import { assertAllowedOrigin } from "./http.mjs";
import { createStateStore, publish } from "./state.mjs";
import { DEFAULT_WAIT_SECONDS } from "./tools.mjs";

const windows = process.platform === "win32";
const run = promisify(execFile);
const host = "127.0.0.1";
const local = (port) => `http://${host}:${port}`;
const names = ["agent", "api", "web"];
const defaults = { api: 8000, agent: 8765, web: 5189 };
const portKey = (name) => `ADCRAFT_NATIVE_${name.toUpperCase()}_PORT`;
const tokenKey = "ADCRAFT_NATIVE_AGENT_RUNTIME_TOKEN";

function check(signal) {
  if (signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
}

async function read(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new AdcraftError("read_failed", `Could not read ${path}. Check its permissions.`);
  }
}

async function regularFile(path) {
  try {
    if (!(await lstat(path)).isFile()) throw new AdcraftError("invalid_state", `Expected a regular file at ${path}.`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function nativeSettings(dir, env) {
  const path = join(dir, "native.env");
  await regularFile(path);
  const raw = await read(path);
  const settings = new Map();
  const invalid = () => new AdcraftError("invalid_native_config",
    raw === null ? "Invalid native service ports." : `Invalid ports or runtime credentials in ${path}. The file was preserved.`,
    { hint: "Use three different ports from 1024 to 65535. Restore a damaged native.env from a backup." });
  if (raw !== null) {
    for (const line of raw.replace(/\r?\n$/, "").split(/\r?\n/)) {
      const pair = /^([A-Z_]+)=([0-9a-f]+)$/.exec(line);
      if (!pair || settings.has(pair[1])) throw invalid();
      settings.set(pair[1], pair[2]);
    }
    if (settings.size !== 4 || !/^[0-9a-f]{64}$/.test(settings.get(tokenKey))) throw invalid();
  }
  const ports = {};
  for (const name of names) {
    const key = portKey(name);
    const value = raw === null ? env[key] || defaults[name] : settings.get(key);
    if (!/^\d+$/.test(value) || value < 1024 || value > 65535) throw invalid();
    ports[name] = Number(value);
  }
  if (new Set(Object.values(ports)).size !== names.length) throw invalid();
  return { ports, token: settings.get(tokenKey) };
}

async function target(ctx, { stopping = false } = {}) {
  check(ctx.signal);
  const { env } = ctx;
  // A long-lived MCP session can predate a folder saved by adcraft_start.
  const config = ctx.config.file && !env.ADCRAFT_REPO ? await loadConfig(ctx) : ctx.config;
  const url = config.url ? assertAllowedOrigin(config.url, config) : null;
  // Only stop needs the local records when the configured address points elsewhere.
  const address = url?.replace(/^http:\/\/localhost(?=:|$)/, "http://" + host);
  const nativeDefault = [local(defaults.web), local(defaults.api)].includes(address);
  const direct = (!stopping || config.startCommand) && url && !nativeDefault && !config.repo && !env.ADCRAFT_REPO;
  const repo = config.startCommand && config.repo ? config.repo : direct ? null : await findRepo({ ...ctx, config });
  const runtime = repo && join(repo, "runtime-data", "native");
  const dir = runtime && !config.startCommand ? runtime : config.dir;
  // A custom launcher changes how services start. Discovery still uses the saved ports.
  const settings = runtime && (!url || (!config.startCommand && address.startsWith("http://" + host + ":")))
    ? await nativeSettings(runtime, env) : null;
  const native = !config.startCommand && settings && (!url || [settings.ports.web, settings.ports.api].map(local).includes(address));
  return {
    ...ctx, config: { ...config, repo }, dir, url, ports: settings?.ports,
    searched: !config.repo && !env.ADCRAFT_REPO,
    native: native ? settings : null,
    fallback: !url && (!settings || (!settings.token && !names.some((name) => env[portKey(name)]))),
  };
}

// Discovery must distinguish a refused connection from an unrelated listener,
// including a listener that accepts TCP but never sends HTTP headers.
async function probe(ctx, url, token) {
  check(ctx.signal);
  const response = await new Promise((resolve) => {
    const result = { connected: false };
    const transport = url.startsWith("https:") ? https : http;
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(850)].filter(Boolean));
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const req = transport.get(url, { signal, headers, agent: false }, (res) => {
      result.connected = true;
      result.status = res.statusCode;
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > 64 * 1024) req.destroy(new Error("Oversize probe"));
      });
      res.on("end", () => {
        let data;
        try { data = JSON.parse(text); } catch { /* HTML and non-AdCraft responses */ }
        resolve({ ...result, text, data });
      });
      res.on("error", () => resolve(result));
    });
    req.on("socket", (socket) => socket.once("connect", () => { result.connected = true; }));
    req.on("error", () => resolve({ ...result, timedOut: signal.aborted }));
  });
  check(ctx.signal);
  return response;
}

const recognized = (status) => ["ready", "unavailable", "database_failed"].includes(status);

// The API opens its port once its database is ready or has failed. Ending it earlier can leave
// a half-finished migration that no later start gets past.
async function databasePreparing(ctx, pid) {
  const deadline = Date.now() + 20_000;
  const url = local(ctx.native.ports.api);
  while (alive(pid)) {
    const { status, busy } = await apiProbe(ctx, url);
    // A busy API may accept TCP without answering. A foreign HTTP reply proves nothing.
    if (busy || recognized(status)) return false;
    if (Date.now() >= deadline) return true;
    await sleep(250, undefined, { signal: ctx.signal });
  }
  return false;
}

async function apiProbe(ctx, url) {
  const result = await probe(ctx, `${url}/api/v2/health`);
  const detail = result.data?.detail;
  if (result.status === 503 && detail?.code === "v2_persistence_not_ready") {
    const stages = ["agent_working_documents", "event_import", "event_store", "lock", "payload", "schema"];
    return { status: "database_failed", stage: stages.includes(detail.stage) ? detail.stage : undefined };
  }
  if (result.data?.service === "AdCraft") {
    const status = result.status === 200 && result.data.status === "ok" ? "ready" : "unavailable";
    return { status, mock: result.data.mode === "mock" };
  }
  return { status: result.connected ? "port_in_use" : "stopped", busy: result.connected && !result.status && result.timedOut };
}

const settled = ({ status }) => ["ready", "port_in_use", "database_failed"].includes(status);

function databaseFailure(ctx, stage, services) {
  const { repo } = ctx.config;
  return {
    repo, api: null, web: null, status: "database_failed", stage, services,
    ...(ctx.native && {
      log_file: logs(ctx.dir, "api").at(-1),
      backup_folder: join(repo, "runtime-data", "api", "v2", "migration-backups", "database"),
    }),
  };
}

async function webProbe(ctx, url) {
  const result = await probe(ctx, `${url}/`);
  if (result.status === 200 && /<title>\s*AdCraft\b/i.test(result.text)) return "ready";
  return result.connected ? "port_in_use" : "stopped";
}

async function agentProbe(ctx) {
  const { ports, token } = ctx.native;
  const url = `${local(ports.agent)}/internal/v1/health`;
  const response = await probe(ctx, url);
  if (!response.connected) return "stopped";
  // Do not offer a bearer token to an unknown listener or follow redirects.
  if (response.status !== 401 || response.data?.code !== "agent_internal_auth_failed") return "port_in_use";
  if (!token) return "unavailable";
  const authenticated = await probe(ctx, url, token);
  return authenticated.status === 200 && authenticated.data?.status === "ready" ? "ready" : "unavailable";
}

async function publicEndpoint(ctx, url) {
  const [{ status: api, mock, stage }, page] = await Promise.all([apiProbe(ctx, url), webProbe(ctx, url)]);
  if (api === "database_failed") return databaseFailure(ctx, stage, { api, web: page });
  const web = page === "ready" ? url : null;
  const healthy = api === "ready";
  const busy = !web && !healthy && (api === "port_in_use" || page === "port_in_use");
  const port = Number(new URL(url).port || (url.startsWith("https") ? 443 : 80));
  return {
    repo: ctx.config.repo, web, api: healthy ? url : null, mock,
    status: healthy && web ? "ready" : healthy || web ? "partial" : busy ? "port_in_use" : "stopped",
    services: { api: web && !healthy ? "unavailable" : api, web: web ? "ready" : "stopped" },
    ...(busy ? { conflicts: [{ service: "AdCraft", port }] } : {}),
    ...(healthy && !web ? { note: "Only the API is available at this address. Set ADCRAFT_URL to the web address to open pages." } : {}),
    ...(web && !healthy ? { note: "The AdCraft page cannot reach its API. Check the backend or set ADCRAFT_REPO to the checkout folder." } : {}),
  };
}

async function discover(ctx) {
  if (ctx.url && !ctx.native) return publicEndpoint(ctx, ctx.url);
  const { ports } = ctx;
  const candidates = ctx.fallback ? [5189, 8080, 8000] : [ports.web, ports.api];
  let unavailable = null;
  for (const port of candidates) {
    const result = await publicEndpoint(ctx, local(port));
    if (result.api || result.status === "database_failed") return result;
    if (result.status !== "stopped") unavailable ??= result;
  }
  return unavailable;
}

export { discoverEndpoints as findEndpoints };

export async function discoverEndpoints(ctx, { includeMode = false } = {}) {
  const result = await discover(await target(ctx));
  if (result?.api) return { web: result.web, api: result.api, ...(includeMode && { mock: result.mock }) };
  throw new AdcraftError("adcraft_unreachable", "AdCraft is not responding.", {
    hint: "Call adcraft_start, then repeat this call.", retryable: true,
  });
}

async function nativeStatus(ctx) {
  const { ports } = ctx.native;
  const web = local(ports.web);
  const [agent, { status: api, mock, stage }, page] = await Promise.all([
    agentProbe(ctx), apiProbe(ctx, local(ports.api)), webProbe(ctx, web),
  ]);
  // Avoid filling Vite's error log with proxy failures while the API is still booting.
  const proxy = api === "ready" && page === "ready" ? (await apiProbe(ctx, web)).status : null;
  const services = { agent, api, web: page };
  if (api === "database_failed") return databaseFailure(ctx, stage, services);
  // A slow first response during startup is not evidence of a different listener.
  for (const name of names) {
    if (services[name] === "port_in_use" && await managed(ctx, name)) services[name] = "starting";
  }
  const conflicts = names.filter((name) => services[name] === "port_in_use")
    .map((service) => ({ service, port: ports[service] }));
  const ready = names.every((name) => services[name] === "ready") && proxy === "ready";
  const partial = names.some((name) => services[name] !== "stopped");
  return {
    repo: ctx.config.repo, services, mock,
    api: page === "ready" && proxy === "ready" ? web : api === "ready" ? local(ports.api) : null,
    web: page === "ready" ? web : null,
    status: conflicts.length ? "port_in_use" : ready ? "ready" : partial ? "partial" : "stopped",
    ...(conflicts.length ? { conflicts } : {}),
    ...(page === "ready" && api === "ready" && proxy !== "ready" ? { note: "The web page is running but cannot reach its API. Check BACKEND_ORIGIN." } : {}),
    ...(agent === "unavailable" ? { note: "Check the agent and API are using the same native.env runtime token." } : {}),
  };
}

const powershell = windows ? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : null;
const pidPath = (dir, name) => join(dir, `${name}.pid`);
const ownerPath = (dir, name) => join(dir, `${name}.skill.json`);
const logs = (dir, name) => windows
  ? [join(dir, `${name}.out.log`), join(dir, `${name}.err.log`)]
  : [join(dir, `${name}.log`)];

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 2147483647) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// The native PID file is shared with the project's scripts. Keep a separate
// birth stamp so that neither an external start nor PID reuse grants ownership.
async function identity(pid) {
  if (!alive(pid)) return null;
  try {
    let stamp;
    if (windows) {
      const script = `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToFileTimeUtc(); $p.Path`;
      stamp = (await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 5000 })).stdout.trim();
    } else if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z") return null;
      const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8");
      stamp = `${boot}:${fields[19]}`;
    } else {
      stamp = (await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "lstart=", "-o", "command="],
        { timeout: 3000, env: { ...process.env, LC_ALL: "C" } })).stdout.trim();
    }
    return stamp ? createHash("sha256").update(`${pid}:${stamp}`).digest("hex") : null;
  } catch {
    return null;
  }
}

// Directory identity follows aliases but does not travel with copied PID files.
async function folderId(ctx) {
  const { dev, ino } = await stat(ctx.config?.repo ?? ctx.dir, { bigint: true });
  return dev + ":" + ino;
}

async function owner(ctx, name, skipped) {
  const path = ownerPath(ctx.dir, name);
  const raw = await read(path);
  if (raw === null) return null;
  const folder = await folderId(ctx);
  try {
    const item = JSON.parse(raw);
    if (Number.isInteger(item.pid) && item.pid > 1 && /^[0-9a-f]{64}$/.test(item.identity)) {
      if (item.folder === folder) return item;
      skipped?.push(name);
      return null;
    }
  } catch { /* Report damage without disclosing file contents. */ }
  throw new AdcraftError("invalid_state", `Invalid process record in ${path}.`, {
    hint: "Check running services and restore the process record or move it aside before trying again.",
  });
}

async function tail(dir, name) {
  const lines = [];
  for (const path of logs(dir, name)) {
    const file = await open(path, "r").catch(() => null);
    if (!file) continue;
    try {
      const { size } = await file.stat();
      const buffer = Buffer.alloc(Math.min(size, 8192));
      await file.read(buffer, 0, buffer.length, size - buffer.length);
      const text = buffer.toString("utf8").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
      const recent = text.split(/[\r\n]+/).slice(size > buffer.length ? 1 : 0).filter(Boolean);
      // Keep the error itself when PowerShell or Node follows it with a stack trace.
      const useful = recent.filter((line) => line.trim() && !/^\s*(?:at |File "|[+~]\s|Traceback \()/.test(line));
      lines.push(...useful.slice(-10));
    } finally {
      await file.close();
    }
  }
  return lines.map((line) => line
    .replace(/(?:[\w.-]*(?:token|secret|password|passphrase|[_-]key|api[_-]?key|access[_-]?key|credential|authorization|cookie)[\w.-]*|bearer|key)\b.*/i, "[redacted]")
    .replace(/[a-z][\w+.-]*:\/\/[^\s]+|(?:sk|ms|pk)-[\w.-]+|[\w+\/=-]{32,}/gi, "[redacted]")
    .slice(0, 300)).join("\n");
}

const installed = (log) => log.split("\n").some((line) => line.trim() === "AdCraft dependencies installed.");

async function failed(ctx, name) {
  const log = await tail(ctx.dir, name);
  return new AdcraftError("start_failed", `The ${name} process exited before AdCraft was ready.`, {
    hint: `Check the ${name} dependencies and logs in ${ctx.dir}, then run adcraft_start again.`
      + (["agent", "web"].includes(name) ? " With the user's permission, install: true also updates packages that are older than AdCraft." : ""),
    details: { service: name, log },
  });
}

function serviceEnv(env) {
  // HTTPX and Node may prefer different spellings. Windows collapses them at spawn.
  const child = { ...env };
  const bypass = new Set([host, "localhost", "::1"]);
  for (const [key, value] of Object.entries(env)) {
    if (key !== "NO_PROXY" && key !== "no_proxy" && !(windows && key.toLowerCase() === "no_proxy")) continue;
    for (const entry of (value || "").split(",")) if (entry.trim()) bypass.add(entry.trim());
    delete child[key];
  }
  child.NO_PROXY = child.no_proxy = [...bypass].join(",");
  return child;
}

// Ctrl+C can stop a readiness wait immediately, but stop needs both files for every new PID.
const recording = new Set();
export function waitForRecords() {
  return Promise.allSettled(recording);
}

async function launch(ctx, name, command, installing) {
  const folder = await folderId(ctx);
  const paths = logs(ctx.dir, name);
  const files = [];
  let child;
  try {
    for (const path of paths) {
      await regularFile(path);
      files.push(await open(path, "w", 0o600));
    }
    ctx.progress?.(name === "install" ? "Installing AdCraft dependencies." : `Starting ${name}.`);
    check(ctx.signal);
    child = spawn(command.cmd, command.args, {
      cwd: command.cwd, env: serviceEnv(command.env), windowsHide: true,
      // Windows PowerShell can silently exit with detached file handles. It has no
      // console with windowsHide and its own stdio, and is unreferenced below.
      detached: !(windows && /(?:^|[\\/])powershell(?:\.exe)?$/i.test(command.cmd)),
      stdio: ["ignore", files[0].fd, (files[1] ?? files[0]).fd],
    });
    await once(child, "spawn");
    child.unref();
  } catch {
    check(ctx.signal);
    throw new AdcraftError("start_failed", `Could not launch ${name}. Check the executable, directory and log permissions.`);
  } finally {
    await Promise.all(files.map((file) => file.close()));
  }
  const pid = child.pid;
  const stamp = await identity(pid);
  if (!stamp) {
    if (child.exitCode === 0 && name === "custom") return child;
    if (child.exitCode === 0 && name === "install" && installed(await tail(ctx.dir, name))) return child;
    if (!alive(pid)) throw await failed(ctx, name);
  }
  const record = ownerPath(ctx.dir, name);
  let saved = false;
  try {
    if (!stamp) throw new AdcraftError("identity_unavailable", `Could not verify the new ${name} process (PID ${pid}).`, {
      hint: "Check its status manually before retrying.",
    });
    await publish(record, JSON.stringify({ pid, identity: stamp, folder, installing, sessionBound: ctx.sessionBound }));
    saved = true;
    await publish(pidPath(ctx.dir, name), `${pid}\n`);
  } catch (error) {
    // Only this launcher still holds the actual child handle. A later stop needs both records.
    if (name === "api" && await databasePreparing({ ...ctx, signal: undefined }, pid)) {
      throw new AdcraftError("start_failed", `Could not record the API (PID ${pid}). It is still preparing the database and was left running.`, {
        hint: "Check this process manually in a minute before retrying.", details: { pid },
      });
    }
    if (child.kill("SIGKILL")) {
      child.ref();
      await once(child, "exit");
    }
    if (saved) await unlink(record).catch(() => {});
    if (error instanceof AdcraftError) throw error;
    throw new AdcraftError("start_failed", `Could not record the new ${name} process in ${ctx.dir}.`, {
      hint: "Check the folder permissions and available space, then try again.",
    });
  }
  return child;
}

async function prepare(ctx) {
  const { ports } = ctx.native;
  if (!ctx.native.token) {
    ctx.native.token = randomBytes(32).toString("hex");
    const lines = ["api", "agent", "web"].map((name) => `${portKey(name)}=${ports[name]}`);
    lines.push(`${tokenKey}=${ctx.native.token}`);
    await publish(join(ctx.dir, "native.env"), `${lines.join("\n")}\n`);
  }
  await mkdir(join(ctx.config.repo, "runtime-data", "api"), { recursive: true, mode: 0o700 });
}

async function command(ctx, name, tools) {
  const { ports, token } = ctx.native;
  const api = join(ctx.config.repo, "apps", "api");
  const env = { ...ctx.env };
  if (name === "agent") {
    Object.assign(env, {
      AGENT_RUNTIME_HOST: host, AGENT_RUNTIME_PORT: String(ports.agent),
      AGENT_RUNTIME_PYTHON_BASE_URL: local(ports.api), AGENT_RUNTIME_INTERNAL_TOKEN: token,
    });
    return { cwd: join(api, "agent"), cmd: tools.node, args: ["--import", "tsx", "src/main.ts"], env };
  }
  if (name === "api") {
    let python = tools.python;
    if (windows) {
      // The Windows venv launcher would leave the real interpreter behind on exit.
      const home = await pythonHome(python);
      if (home) {
        env.__PYVENV_LAUNCHER__ = python;
        python = join(home, "python.exe");
      }
    }
    Object.assign(env, {
      PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1",
      MEDIA_DATA_DIR: join(ctx.config.repo, "runtime-data", "api"),
      FFMPEG_PATH: tools.ffmpeg, FFPROBE_PATH: tools.ffprobe,
      FINAL_COMPOSITION_SUBTITLE_FONT_PATH: tools.font,
      LOCAL_SETTINGS_ALLOWED_ORIGINS: [host, "localhost", "[::1]"].map((h) => `http://${h}:${ports.web}`).join(","),
      AGENT_RUNTIME_BASE_URL: local(ports.agent), AGENT_RUNTIME_INTERNAL_TOKEN: token,
    });
    return { cwd: api, cmd: python, args: ["-m", "uvicorn", "main:app", "--host", host, "--port", String(ports.api)], env };
  }
  const options = {
    configLoader: "runner", cacheDir: join(ctx.dir, "vite"),
    server: { host, port: ports.web, strictPort: true, open: false },
  };
  const script = `import { createServer } from "vite"; const server = await createServer(${JSON.stringify(options)}); await server.listen(); server.printUrls();`;
  env.BACKEND_ORIGIN = local(ports.api);
  return { cwd: join(ctx.config.repo, "apps", "web"), cmd: tools.node, args: ["--input-type=module", "-e", script], env };
}

async function readiness(ctx) {
  if (ctx.native) {
    const result = await nativeStatus(ctx);
    if (!ctx.fallback || result.web || result.status === "database_failed") return result;
    const docker = await publicEndpoint(ctx, local(8080));
    return docker.api ? docker : result;
  }
  const result = await discover(ctx) ?? { repo: null, web: null, api: null, services: {}, status: "stopped" };
  if (result.status === "stopped" && !ctx.config.startCommand) {
    if (!ctx.config.repo) result.status = "not_found";
    else result.note = "The configured address differs from the native ports. Check ADCRAFT_URL or set start_command.";
  }
  return result;
}

// A busy computer can take too long to identify a process. Then a live PID counts as the one we started,
// because starting a second copy does more harm than waiting. Stopping one always needs the proof.
async function running({ pid, identity: recorded }) {
  const current = await identity(pid);
  return current ? current === recorded : alive(pid);
}

async function managed(ctx, name) {
  const item = await owner(ctx, name);
  return item && running(item);
}

// A live PID left by the regular launcher can be warming up. A stale PID
// belonging to some other application should not prevent a later start.
async function externalProcess(name, pid) {
  if (!alive(pid)) return false;
  const patterns = { api: /\buvicorn\b.*main:app/, agent: /\btsx\b.*src[\\/]main\.ts/, web: /\bvite\b|\bnpm(?:-cli\.js)?\b.*run dev/ };
  try {
    const result = windows
      ? await run(powershell, ["-NoProfile", "-NonInteractive", "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { windowsHide: true, timeout: 3000 })
      : await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { timeout: 3000 });
    return patterns[name].test(result.stdout);
  } catch {
    return true;
  }
}

async function assess(ctx, result, { starting = false, install = false } = {}) {
  if (settled(result)) return {};
  if (ctx.config.startCommand) {
    if (result.status === "stopped" && await managed(ctx, "custom")) result.status = "starting";
    return { needed: result.status === "stopped" ? ["custom"] : [] };
  }
  if (!ctx.native || result.note) return {};
  const installation = await owner(ctx, "install");
  let retry = [];
  if (installation) {
    // Read the log last. The installer can finish while its process is being identified.
    const busy = await running(installation);
    const log = await tail(ctx.dir, "install");
    if (busy) {
      result.status = "installing";
      result.log = log;
      return {};
    }
    if (!installed(log)) {
      if (!install) {
        result.status = "install_failed";
        result.log = log;
        return {};
      }
      retry = installation.installing ?? [];
    } else if (starting) {
      await unlink(ownerPath(ctx.dir, "install"));
      await unlink(pidPath(ctx.dir, "install")).catch(() => {});
    }
  }
  const needed = [];
  for (const name of names) {
    if (result.services[name] === "starting") result.status = "starting";
    if (result.services[name] !== "stopped") continue;
    const pid = Number(await read(pidPath(ctx.dir, name)));
    const item = await owner(ctx, name);
    const ours = item && await running(item);
    if (ours || (pid !== item?.pid && await externalProcess(name, pid))) {
      result.services[name] = "starting";
      result.status = "starting";
    } else {
      if (item && !starting) result.log = await tail(ctx.dir, name);
      needed.push(name);
    }
  }
  if (!needed.length) return {};
  const { tools, missing, prerequisites } = await dependencies(ctx, needed, retry, install);
  if (missing.length || prerequisites.length) {
    result.missing = missing;
    result.prerequisites = prerequisites;
    if (install && missing.length && !prerequisites.length) return { needed: ["install"], tools };
    result.status = "not_installed";
    return {};
  }
  return { needed, tools };
}

// "stop" on the command line ends only services that the plugin started.
async function ownership(ctx, { services = {} }) {
  const recorded = ctx.config.startCommand ? ["custom"] : ctx.native ? [...names, "install"] : [];
  const flags = { stoppable: false, sessionBound: false };
  // After a power cut other programs can have the recorded PIDs. A native service that is really on its way is "starting".
  const down = ctx.native && Object.values(services).every((state) => state === "stopped");
  await Promise.all(recorded.map(async (name) => {
    if (down && name !== "install") return;
    const item = await owner(ctx, name).catch(() => null);
    if (!item || !alive(item.pid)) return;
    if (item.sessionBound) flags.sessionBound = true;
    if (name !== "install" && Number(await read(pidPath(ctx.dir, name)).catch(() => null)) === item.pid) {
      flags.stoppable = true;
    }
  }));
  return flags;
}

export async function inspectStack(ctx) {
  const resolved = await target(ctx);
  const result = await readiness(resolved);
  await assess(resolved, result);
  return { ...result, ...await ownership(resolved, result) };
}

async function startMissing(ctx, install, children) {
  // Other hosts may have created native.env or launched a process while we waited.
  if (ctx.native) ctx.native = await nativeSettings(ctx.dir, ctx.env);
  const result = await readiness(ctx);
  const { needed = [], tools } = await assess(ctx, result, { starting: true, install });
  if (!needed.length) return result;
  check(ctx.signal);
  if (ctx.native && !needed.includes("install")) await prepare(ctx);
  const launches = await Promise.allSettled(needed.map(async (name) => {
    let spec;
    if (name === "custom") {
      const [file, ...args] = ctx.config.startCommand;
      const script = windows && /\.ps1$/i.test(file);
      spec = {
        cmd: script ? powershell : file,
        args: script ? ["-NoProfile", "-NonInteractive", "-File", file, ...args] : args,
        cwd: ctx.config.repo ?? ctx.cwd ?? ctx.config.dir, env: ctx.env,
      };
    } else {
      spec = name === "install" ? await installer(ctx, tools) : await command(ctx, name, tools);
    }
    const pending = launch(ctx, name, spec, name === "install" ? tools.install : undefined);
    recording.add(pending);
    try {
      children.set(name, await pending);
    } finally {
      recording.delete(pending);
    }
    ctx.recorded?.(name);
    result.services[name] = "starting";
  }));
  const failure = launches.find((item) => item.reason?.details?.pid) ?? launches.find((item) => item.status === "rejected");
  if (failure) throw failure.reason;
  if (children.has("install") && children.get("install").exitCode !== null) {
    const log = await tail(ctx.dir, "install");
    if (children.get("install").exitCode !== 0 || !installed(log)) throw await failed(ctx, "install");
    const current = await readiness(ctx);
    await assess(ctx, current, { starting: true });
    return { ...current, started: needed, log };
  }
  result.status = needed.includes("install") ? "installing" : "starting";
  return { ...result, started: needed };
}

async function checkChildren(ctx, children) {
  for (const [name, child] of children) {
    if (child.exitCode === null && !child.signalCode) continue;
    if (name === "custom" && child.exitCode === 0) continue;
    throw await failed(ctx, name);
  }
}

async function waitForStartup(ctx, result, children, deadline) {
  if (result.status !== "starting") return result;
  const exited = new AbortController();
  const signal = AbortSignal.any([ctx.signal, exited.signal].filter(Boolean));
  const wake = (code) => {
    // User launchers may return successfully after spawning their own daemon.
    if (!ctx.config.startCommand || code !== 0) exited.abort();
  };
  for (const child of children.values()) child.once("exit", wake);
  try {
    await checkChildren(ctx, children);
    while (Date.now() < deadline) {
      await sleep(Math.min(1000, deadline - Date.now()), undefined, { signal }).catch(() => check(ctx.signal));
      await checkChildren(ctx, children);
      const current = await readiness(ctx);
      await checkChildren(ctx, children);
      if (settled(current) || (ctx.config.startCommand && current.api)) {
        return { ...current, started: result.started ?? [] };
      }
      for (const name of names) {
        if (current.services[name] === "ready") result.services[name] = "ready";
        if (current.services[name] === "stopped" && result.services[name] === "starting" && !children.has(name)) {
          const item = await owner(ctx, name);
          if (item && !alive(item.pid)) throw await failed(ctx, name);
        }
      }
      result.api = current.api;
      result.web = current.web;
      result.mock = current.mock;
    }
    return result;
  } finally {
    for (const child of children.values()) child.removeListener("exit", wake);
  }
}

export async function startStack(input, { install = false, wait_seconds = DEFAULT_WAIT_SECONDS } = {}) {
  const deadline = Date.now() + wait_seconds * 1000;
  const ctx = await target(input);
  checkStartFolder(ctx.config.repo);
  const started = [];
  ctx.recorded = (name) => started.push(name);
  const result = await startServices(ctx, install, deadline).catch((error) => {
    const others = started.filter((name) => name !== error.details?.service);
    if (others.length && error.code !== "cancelled") {
      if (!(error instanceof AdcraftError)) error = new AdcraftError("start_failed", "AdCraft could not finish starting.");
      error.message += ` Started ${others.join(", ")}. The next start will continue with the missing services.`;
      error.details = { ...error.details, started: others };
    }
    throw error;
  });
  if (ctx.searched && result.repo && result.status === "ready") {
    // Without this note the next call searches again. AdCraft itself is running.
    await createStateStore(ctx.config).rememberRepo(result.repo).catch(() => {});
  }
  const flags = await ownership(ctx, result);
  if (ctx.sessionBound && started.length) flags.sessionBound = true;
  return { ...result, ...flags };
}

async function startServices(ctx, install, deadline) {
  const initial = await readiness(ctx);
  if (settled(initial) || (!ctx.native && !ctx.config.startCommand)) return initial;
  if (windows && ctx.mcp) {
    const { env, cwd, config, dir, url, ports, fallback } = ctx;
    const stack = { env, cwd, config, dir, url, ports, fallback, native: !!ctx.native };
    const result = await windowsTask({ stack, install, deadline }, ctx);
    if (result) return result;
    ctx.sessionBound = true;
  }
  return launchServices(ctx, install, deadline);
}

async function launchServices(ctx, install, deadline) {
  const children = new Map();
  const custom = ctx.config.startCommand;
  const result = await withFileLock(join(ctx.dir, "skill-start"), async () => {
    const launch = await startMissing(ctx, install, children);
    // The native PID records are enough once published. A custom launcher
    // can exit before its daemon binds, so serialize through its health check.
    return custom ? waitForStartup(ctx, launch, children, deadline) : launch;
  }, { signal: ctx.signal, timeoutMs: Math.max(2000, deadline - Date.now()) });
  return custom ? result : waitForStartup(ctx, result, children, deadline);
}

// Codex closes every member of its Windows job with the chat. Ask Windows to
// create one same-user Node process for the whole start, including the lock
// and PID records. Only the executable, this module and a pipe name go in argv.
const startHelper = [
  "$ErrorActionPreference = 'Stop'",
  '$vars = [string[]]@("SystemRoot=$env:SystemRoot", "WINDIR=$env:WINDIR", "ADCRAFT_TICKET=$env:ADCRAFT_TICKET")',
  "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ CreateFlags = [uint32]8; EnvironmentVariables = $vars }",
  "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:ADCRAFT_HELPER; ProcessStartupInformation = $startup }",
  "if ($r.ReturnValue -ne 0) { exit 1 }",
].join("\n");

// Prove the ticket in both directions before sharing the environment or acting on a request.
const proof = (ticket) => createHash("sha256").update(ticket).digest("hex");

export async function windowsTask(request, { signal, progress, recorded }) {
  const pipe = "\\\\.\\pipe\\adcraft-" + randomUUID();
  const ticket = randomUUID();
  const server = createServer();
  server.maxConnections = 1;
  // The first PowerShell after a restart can take several seconds.
  const startup = AbortSignal.any([AbortSignal.timeout(15_000), signal].filter(Boolean));
  let socket;
  let sent = false;
  const cancel = () => socket?.destroy();
  try {
    server.listen(pipe);
    await once(server, "listening", { signal: startup });
    const command = '"' + process.execPath + '" "' + fileURLToPath(import.meta.url) + '" ' + pipe;
    const incoming = once(server, "connection", { signal: startup }).then(([client]) => {
      socket = client;
      socket.on("error", cancel);
    });
    await Promise.all([incoming, run(powershell, ["-NoProfile", "-NonInteractive", "-Command", startHelper], {
      windowsHide: true, signal: startup, env: { ...process.env, ADCRAFT_HELPER: command, ADCRAFT_TICKET: ticket },
    })]);
    check(signal);
    if (socket.destroyed) return null;
    signal?.addEventListener("abort", cancel, { once: true });
    socket.setTimeout(3000, cancel);
    const lines = createInterface({ input: socket });
    // destroy() on cancellation emits close without the end event readline expects.
    socket.once("close", () => lines.close());
    for await (const line of lines) {
      if (!sent) {
        if (line !== proof(ticket)) return null;
        socket.setTimeout(Math.max(request.stack ? 30000 : 5000, (request.deadline ?? 0) - Date.now() + 5000));
        sent = true;
        socket.write(JSON.stringify({ ticket, ...request }) + "\n");
        continue;
      }
      const { result, error, message, started } = JSON.parse(line);
      if (error) throw new AdcraftError(error.code, error.message, error);
      if (result) return result;
      if (started) recorded?.(started);
      else progress?.(message);
    }
    throw new Error("Helper disconnected");
  } catch (error) {
    check(signal);
    // Once the request has gone out, retrying directly could launch twice.
    if (!sent) return null;
    if (error instanceof AdcraftError) throw error;
    throw new AdcraftError("start_failed", "Lost contact with the Windows launcher. Check adcraft_status.");
  } finally {
    signal?.removeEventListener("abort", cancel);
    socket?.destroy();
    server.close();
  }
}

async function serveWindowsTask(pipe) {
  const ticket = process.env.ADCRAFT_TICKET;
  if (!ticket) return;
  delete process.env.ADCRAFT_TICKET;
  const socket = createConnection(pipe);
  const controller = new AbortController();
  const { signal } = controller;
  socket.on("error", () => socket.destroy());
  socket.on("close", () => controller.abort());
  socket.setTimeout(8000, () => socket.destroy());
  socket.write(proof(ticket) + "\n");
  const progress = (message) => socket.write(JSON.stringify({ message }) + "\n");
  const recorded = (started) => socket.write(JSON.stringify({ started }) + "\n");
  try {
    for await (const line of createInterface({ input: socket })) {
      socket.setTimeout(0);
      const request = JSON.parse(line);
      if (request.ticket !== ticket) return socket.destroy();
      const { stack, install, deadline, page } = request;
      // JSON lost the case-insensitive Windows environment lookup.
      Object.assign(process.env, stack?.env ?? request.env);
      let result;
      if (stack) {
        result = await launchServices({ ...stack, env: process.env, signal, progress, recorded }, install, deadline);
      } else {
        const { openBrowser } = await import("./browser.mjs");
        result = await openBrowser(page, { signal });
      }
      socket.end(JSON.stringify({ result }) + "\n");
      return;
    }
  } catch (cause) {
    const error = cause instanceof AdcraftError ? cause : new AdcraftError("start_failed", "The Windows launcher failed.");
    socket.end(JSON.stringify({ error: error.toJSON() }) + "\n");
  }
}

if (windows && process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2]?.startsWith("\\\\.\\pipe\\adcraft-")) {
  await serveWindowsTask(process.argv[2]);
}

async function clearOwner(dir, name, pid) {
  // The project's launcher can replace the shared PID file while we check identity.
  const path = pidPath(dir, name);
  const current = Number(await read(path));
  if (current === pid) await unlink(path);
  await unlink(ownerPath(dir, name));
  return current;
}

export async function stopStack(input) {
  const ctx = await target(input, { stopping: true });
  const result = { stopped: [], skipped: [] };
  if (!ctx.native && !ctx.config.startCommand) {
    if (ctx.url && ctx.config.repo) {
      const setting = ctx.env.ADCRAFT_URL ? "ADCRAFT_URL" : "The configured URL";
      const ports = ctx.ports ?? (await nativeSettings(ctx.dir, ctx.env)).ports;
      throw new AdcraftError("stop_target_mismatch",
        `Nothing was stopped. ${setting} points to ${ctx.url}, which does not match the services in ${ctx.config.repo}.`,
        { hint: `Set ADCRAFT_URL to ${local(ports.web)} for this folder and run stop again.` });
    }
    return result;
  }
  return withFileLock(join(ctx.dir, "skill-start"), async () => {
    for (const name of ctx.config.startCommand ? ["custom"] : ["web", "api", "agent"]) {
      check(ctx.signal);
      const item = await owner(ctx, name, result.skipped);
      if (!item) continue;
      const owned = async () => Number(await read(pidPath(ctx.dir, name))) === item.pid &&
        await identity(item.pid) === item.identity;
      try {
        let verified = await owned();
        if (verified && name === "api") {
          if (await databasePreparing(ctx, item.pid)) {
            result.preparing = item.pid;
            result.skipped.push(name);
            continue;
          }
          verified = await owned();
        }
        if (!verified) {
          if (alive(item.pid)) {
            result.skipped.push(name);
            continue;
          }
          const current = await clearOwner(ctx.dir, name, item.pid);
          if (alive(current)) result.skipped.push(name);
          else result.alreadyGone = true;
          continue;
        }
        // Each native process is a detached process group leader on POSIX.
        process.kill(windows ? item.pid : -item.pid, "SIGTERM");
        const deadline = Date.now() + 3000;
        // A Windows process can disappear from the PID table before its sockets close.
        do {
          await sleep(50);
        } while (alive(item.pid) && Date.now() < deadline);
        if (alive(item.pid) && await identity(item.pid) === item.identity) {
          result.skipped.push(name);
          continue;
        }
        await clearOwner(ctx.dir, name, item.pid);
        result.stopped.push(name);
      } catch {
        check(ctx.signal);
        result.skipped.push(name);
      }
    }
    const remaining = names.filter((name) => !result.skipped.includes(name) && !result.stopped.includes(name));
    if (ctx.native && remaining.length) {
      const { services } = await nativeStatus(ctx);
      const external = remaining.filter((name) => recognized(services[name]));
      if (external.length) result.external = external;
    }
    return result;
  }, { signal: ctx.signal });
}
