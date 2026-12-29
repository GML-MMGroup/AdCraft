import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const defaultDir = join(tmpdir(), "adcraft-mock-" + digest(root));

export async function assertCleanEnvironment(repo) {
  for (const folder of [repo, join(repo, "apps/api"), join(repo, "apps/web")]) {
    for (const name of [".env", ".env.local", ".env.development", ".env.development.local"]) {
      try {
        await lstat(join(folder, name));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      throw new Error("Refusing to start with " + name + " in " + folder + ". Use a clean worktree.");
    }
  }
}

// Do not inherit provider settings, language startup hooks, or proxy variables.
export function mockEnvironment(home) {
  const env = {};
  for (const name of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "ComSpec", "LANG", "LC_ALL"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env,
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, TMPDIR: home,
    NO_PROXY: "127.0.0.1,localhost,::1",
    PYTHONUTF8: "1",
    PYTHON_DOTENV_DISABLED: "1",
    AGENT_RUNTIME_MODE: "fake",
    MEDIA_MODE: "mock",
    MEDIA_DATA_DIR: join(home, "data"),
  };
}

// A live supervisor owns the child handles. Never signal a PID from a file.
function controlPath(dir) {
  const name = "adcraft-" + digest(root + resolve(dir));
  return process.platform === "win32" ? "\\\\.\\pipe\\" + name : join(tmpdir(), name + ".sock");
}

function request(dir, action) {
  return new Promise((resolveRequest, reject) => {
    const socket = connect(controlPath(dir));
    let data = "";
    socket.setTimeout(15_000, () => socket.destroy(new Error("Mock supervisor timed out.")));
    socket.on("connect", () => socket.write(action + "\n"));
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", (error) => {
      if (["ENOENT", "ECONNREFUSED"].includes(error.code)) resolveRequest({ running: false, dir });
      else reject(error);
    });
    socket.on("end", () => {
      try { resolveRequest(JSON.parse(data)); } catch (error) { reject(error); }
    });
  });
}

export const statusStack = (dir = defaultDir) => request(resolve(dir), "status");
export const stopStack = (dir = defaultDir) => request(resolve(dir), "stop");

export async function startStack(dir = defaultDir) {
  dir = resolve(dir);
  await assertCleanEnvironment(root);
  const existing = await statusStack(dir);
  if (existing.running) return existing;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const home = await mkdtemp(join(dir, "run-"));
  await mkdir(join(home, "data"));
  const logPath = join(home, "services.log");
  const log = await open(logPath, "wx", 0o600);
  try {
    const supervisor = fork(fileURLToPath(new URL("mock-service.mjs", import.meta.url)), [controlPath(dir), dir], {
      cwd: join(root, "apps/web"),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, log.fd, "ipc"],
      execArgv: [],
      env: mockEnvironment(home),
    });
    return await new Promise((ready, reject) => {
      const timer = setTimeout(() => {
        if (supervisor.connected) supervisor.disconnect();
        reject(new Error("Mock startup timed out. Check " + logPath));
      }, 50_000);
      supervisor.once("message", (info) => {
        supervisor.send("detach", (error) => {
          clearTimeout(timer);
          if (supervisor.connected) supervisor.disconnect();
          supervisor.unref();
          if (error) reject(error);
          else ready(info);
        });
      });
      supervisor.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Mock startup failed. Check " + logPath));
      });
      supervisor.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } finally {
    await log.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const commands = new Map([["start", startStack], ["status", statusStack], ["stop", stopStack]]);
    const run = commands.get(process.argv[2]);
    if (!run || process.argv.length > 4) throw new Error("Usage: node mock-stack.mjs start|status|stop [dir]");
    console.log(JSON.stringify(await run(process.argv[3])));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
