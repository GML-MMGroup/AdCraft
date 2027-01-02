import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AdcraftError } from "./errors.mjs";
import { assertAllowedOrigin } from "./http.mjs";
import { createStateStore, readSettings, withFileLock, writeSettings } from "./state.mjs";

export { withFileLock };

const fields = ["version", "repo", "url", "output_dir", "start_command", "tools"];
const toolNames = ["node", "ffmpeg", "ffprobe", "uv", "npm"];
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && !value.includes("\0");
const nonempty = (value) => text(value) && value.trim() !== "";

function validConfig(value) {
  if (!record(value) || Object.keys(value).some((key) => !fields.includes(key))) return false;
  if (value.version !== undefined && value.version !== 1) return false;
  if (value.repo != null && !nonempty(value.repo)) return false;
  if (value.output_dir != null && !nonempty(value.output_dir)) return false;
  if (value.url != null) {
    if (!nonempty(value.url)) return false;
    try {
      assertAllowedOrigin(value.url, { allowRemote: true });
    } catch {
      return false;
    }
  }
  const command = value.start_command;
  if (command != null && !(Array.isArray(command) && nonempty(command[0]) && command.every(text))) return false;
  return value.tools === undefined || (record(value.tools) && Object.entries(value.tools).every(
    ([name, location]) => toolNames.includes(name) && (location === null || nonempty(location)),
  ));
}

function homeDir(env) {
  return env.USERPROFILE || env.HOME || homedir();
}

function resolvePath(value, base, env) {
  if (path.isAbsolute(value)) return path.normalize(value);
  if (value === "~" || /^~[\\/]/.test(value)) return path.resolve(homeDir(env), value.slice(2));
  if (!base) {
    throw new AdcraftError("invalid_path", "AdCraft needs an absolute path when the working folder is unknown.", {
      hint: "Specify the full path in the settings or environment variable.",
    });
  }
  return path.resolve(base, value);
}

function configPath(env, cwd) {
  const dir = env.ADCRAFT_CONFIG_DIR ? resolvePath(env.ADCRAFT_CONFIG_DIR, cwd, env) : path.join(homeDir(env), ".adcraft");
  return path.join(dir, "config.json");
}

function configFrom(file, value, env, cwd) {
  const dir = path.dirname(file);
  const allowRemote = env.ADCRAFT_ALLOW_REMOTE === "1";
  let url = null;
  if (env.ADCRAFT_URL || value.url) {
    try {
      url = assertAllowedOrigin(env.ADCRAFT_URL || value.url, { allowRemote });
    } catch (error) {
      if (error.code === "remote_not_allowed") throw error;
      throw new AdcraftError("invalid_url", "The configured AdCraft address is invalid.", {
        hint: "Use an http or https address without credentials.",
      });
    }
  }
  const setting = (override, stored, fallback) =>
    override ? resolvePath(override, cwd, env) : stored ? resolvePath(stored, dir, env) : fallback;
  const tools = {};
  for (const [name, location] of Object.entries(value.tools ?? {})) {
    if (location) tools[name] = resolvePath(location, dir, env);
  }
  return Object.freeze({
    dir,
    file,
    repo: setting(env.ADCRAFT_REPO, value.repo, null),
    url,
    outputDir: setting(env.ADCRAFT_OUTPUT_DIR, value.output_dir, path.join(dir, "outputs")),
    startCommand: value.start_command ? Object.freeze([...value.start_command]) : null,
    tools: Object.freeze(tools),
    allowRemote,
  });
}

function readConfigFile(file) {
  return readSettings(file, "config", { version: 1 }, validConfig);
}

export async function loadConfig({ env = process.env, cwd = process.cwd() } = {}) {
  const file = configPath(env, cwd);
  return configFrom(file, await readConfigFile(file), env, cwd);
}

// A pinned stop needs only the location of the process records, never the configured address.
export async function stopConfig({ env, cwd }, repo) {
  const file = configPath(env, cwd);
  const { start_command: startCommand } = await readConfigFile(file);
  return { repo, dir: path.dirname(file), startCommand };
}

/** Merge file-format settings under the same lock as the read. Never persist environment overrides. */
export async function writeConfig(patch, { env = process.env, cwd = process.cwd() } = {}) {
  const file = configPath(env, cwd);
  if (!validConfig(patch)) {
    throw new AdcraftError("invalid_config", "Invalid AdCraft settings.", {
      hint: "Use version 1, valid paths, an http(s) address and a start_command array of strings.",
    });
  }
  return withFileLock(file, async () => {
    const previous = await readConfigFile(file);
    const next = { version: 1, ...previous, ...patch };
    if (patch.tools) next.tools = { ...previous.tools, ...patch.tools };
    const config = configFrom(file, next, env, cwd);
    await writeSettings(file, next);
    return config;
  });
}

async function isRepo(dir) {
  for (const marker of ["apps/api/pyproject.toml", "apps/api/agent/package.json", "apps/web/package.json"]) {
    const info = await fs.stat(path.join(dir, marker)).catch(() => null);
    if (!info?.isFile()) return false;
  }
  return true;
}

function* ancestors(folder) {
  for (let dir = folder; dir; dir = path.dirname(dir)) {
    yield dir;
    if (dir === path.dirname(dir)) break;
  }
}

export function checkStartFolder(repo) {
  if (repo?.includes("%")) {
    throw new AdcraftError("invalid_path", `AdCraft cannot run in “${repo}” because the path contains %.`, {
      hint: "Move the AdCraft folder to a path without % and start it from there.",
    });
  }
}

export async function repoFromFolder(folder, { cwd, env }) {
  const invalid = (reason) => new AdcraftError("invalid_path", `${reason} “${folder}”.`, {
    hint: "Give the full path to the AdCraft folder that contains apps and scripts.",
  });
  if (!nonempty(folder)) throw invalid("Invalid folder");
  if (!cwd && !path.isAbsolute(folder) && !/^~(?:[\\/]|$)/.test(folder)) {
    throw invalid("A working folder is needed to resolve");
  }
  const root = path.resolve(resolvePath(folder, cwd, env));
  const info = await fs.stat(root).catch(() => null);
  if (!info?.isDirectory()) throw invalid("Cannot find the folder");
  for (const dir of ancestors(root)) {
    if (await isRepo(dir)) return dir;
  }
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const child = path.join(root, entry.name);
    if (!await isRepo(child)) continue;
    if (entry.name === "AdCraft") return child;
    matches.push(child);
  }
  if (matches.length === 1) return matches[0];
  throw invalid(matches.length ? "Several AdCraft folders were found in" : "AdCraft was not found in");
}

export async function findRepo({ config, cwd, env = process.env }) {
  const explicit = config.repo || (env.ADCRAFT_REPO && resolvePath(env.ADCRAFT_REPO, cwd, env));
  if (explicit) return (await isRepo(explicit)) ? explicit : null;

  // A host may load the skill in-place, via a symlink, or from a copy in its own plugin cache.
  const candidates = new Set(ancestors(cwd));
  candidates.add(path.resolve(fileURLToPath(new URL("../../../../../../", import.meta.url))));
  const home = homeDir(env);
  for (const parent of ["", "Desktop", "Documents", "Downloads", "Projects", "GitHub", "Documents/GitHub", "src"]) {
    candidates.add(path.join(home, parent, "AdCraft"));
  }
  for (const dir of candidates) {
    if (await isRepo(dir)) return dir;
  }
  const saved = await createStateStore(config).repo();
  return saved && await isRepo(saved) ? saved : null;
}

// Desktop hosts frequently start with a much shorter PATH than an interactive shell.
const windows = process.platform === "win32";

function envValue(env, key) {
  if (env[key] || !windows) return env[key];
  const actual = Object.keys(env).find((name) => name.toUpperCase() === key.toUpperCase());
  return env[actual];
}

async function children(directory, pattern, suffix = "") {
  if (!directory) return [];
  const entries = await fs.readdir(directory).catch(() => []);
  return entries.filter((name) => pattern.test(name)).sort().reverse().map((name) => path.join(directory, name, suffix));
}

async function searchPaths(env) {
  const home = homeDir(env);
  const paths = (envValue(env, "PATH") || "").split(path.delimiter).map((dir) => dir.replace(/^"|"$/g, ""));
  paths.push(path.dirname(process.execPath), path.join(home, ".local/bin"), path.join(home, ".volta/bin"));
  if (windows) {
    const local = env.LOCALAPPDATA || path.join(home, "AppData/Local");
    const programFiles = envValue(env, "ProgramFiles") || "C:\\Program Files";
    paths.push(
      path.join(programFiles, "nodejs"), path.join(local, "Programs/nodejs"), path.join(home, "scoop/shims"),
      path.join(local, "Microsoft/WinGet/Links"), "C:\\ProgramData\\chocolatey\\bin", "C:\\ffmpeg\\bin",
      path.join(programFiles, "ffmpeg/bin"), env.NVM_SYMLINK,
      ...await children(env.NVM_HOME || path.join(local, "nvm"), /^v22\./),
      ...await children(path.join(env.APPDATA || path.join(home, "AppData/Roaming"), "fnm/node-versions"), /^v22\./, "installation"),
    );
    for (const dir of await children(path.join(local, "Microsoft/WinGet/Packages"), /^(Gyan\.FFmpeg|BtbN\.FFmpeg)/i)) {
      paths.push(...await children(dir, /^ffmpeg/i, "bin"));
    }
  } else {
    paths.push(
      "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin", "/opt/homebrew/opt/node@22/bin",
      "/usr/local/opt/node@22/bin", "/opt/homebrew/opt/ffmpeg@7/bin", "/usr/local/opt/ffmpeg@7/bin",
      ...await children(path.join(env.NVM_DIR || path.join(home, ".nvm"), "versions/node"), /^v22\./, "bin"),
      ...await children(path.join(home, ".local/share/fnm/node-versions"), /^v22\./, "installation/bin"),
    );
  }
  return [...new Set(paths.filter((dir) => dir && path.isAbsolute(dir)))];
}

async function isFile(filename, access = fs.constants.R_OK) {
  try {
    await fs.access(filename, access);
    return (await fs.stat(filename)).isFile();
  } catch {
    return false;
  }
}

function probe(executable, args, { env, signal }) {
  return new Promise((resolve, reject) => {
    const options = { env, signal: signal ?? undefined, windowsHide: true, timeout: 1800, maxBuffer: 128 * 1024 };
    const done = (err, out) => {
      if (signal?.aborted) reject(new AdcraftError("cancelled", "Checking the installed tools was cancelled."));
      else resolve(err ? "" : out.trim());
    };
    try {
      execFile(executable, args, options, done);
    } catch (err) {
      // Node throws right away if the file is not a program. The next candidate may work.
      done(err);
    }
  });
}

async function findTool(ctx, paths, name, accept = () => true) {
  const filename = windows ? name + (name === "npm" ? ".cmd" : ".exe") : name;
  const candidates = [ctx.config.tools?.[name], ...paths.map((dir) => path.join(dir, filename))];
  for (const file of new Set(candidates)) {
    if (file && await isFile(file, fs.constants.X_OK) && await accept(file)) return file;
  }
  return null;
}

async function subtitleFont(env) {
  const configured = env.FINAL_COMPOSITION_SUBTITLE_FONT_PATH;
  const fonts = windows
    ? ["msyh.ttc", "msyh.ttf", "simhei.ttf", "arial.ttf"].map((name) => path.join(env.WINDIR || "C:\\Windows", "Fonts", name))
    : [
        "/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
      ];
  for (const file of configured ? [configured] : fonts) {
    if (await isFile(file)) return file;
  }
  return null;
}

async function mediaTools(ctx, paths, tools) {
  const version = async (file, name) => {
    const out = await probe(file, ["-version"], ctx);
    const match = out.match(/^(ffmpeg|ffprobe) version n?([67])\.(\d+)/);
    if (match?.[1] !== name || (match[2] === "6" && Number(match[3]) < 1)) return null;
    return match[2];
  };
  tools.ffmpeg = await findTool(ctx, paths, "ffmpeg", async (file) => {
    const major = await version(file, "ffmpeg");
    if (!major) return false;
    tools.ffprobe = await findTool(ctx, [path.dirname(file), ...paths], "ffprobe",
      async (candidate) => await version(candidate, "ffprobe") === major);
    return Boolean(tools.ffprobe);
  });
}

/** The folder of the interpreter behind a virtual environment. */
export async function pythonHome(python) {
  const file = path.join(path.dirname(path.dirname(python)), "pyvenv.cfg");
  const settings = await fs.readFile(file, "utf8").catch(() => "");
  return /^home\s*=\s*(.+)$/m.exec(settings)?.[1].trim();
}

const distribution = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");

async function apiPackages(root) {
  const manifest = await fs.readFile(path.join(root, "../pyproject.toml"), "utf8").catch(() => "");
  const project = manifest.split(/^\s*\[project\]/m)[1]?.split(/^\s*\[/m)[0];
  const list = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]\s*(?:#.*)?$/m.exec(project)?.[1];
  if (list === undefined) return null;
  const packages = [];
  for (const [, , name, spec] of list.matchAll(/#.*|(["'])\s*([\w.-]+)(.*?)\1/g)) {
    if (name && !spec.includes(";")) packages.push(distribution(name));
  }
  return packages;
}

// Reading the state of a folder must not run anything in it. It can be a stranger's project that looks like AdCraft.
async function pythonReady(python) {
  if (!await isFile(python, fs.constants.X_OK)) return false;
  const root = path.dirname(path.dirname(python));
  const required = await apiPackages(root);
  if (!required) return false;
  let sites = [path.join(root, "Lib/site-packages")];
  if (windows) {
    // The launcher in Scripts only starts the interpreter named here, which may have been uninstalled since.
    const home = await pythonHome(python);
    if (!home || !await isFile(path.join(home, "python.exe"))) return false;
  } else {
    sites = await children(path.join(root, "lib"), /^python3\./, "site-packages");
  }
  for (const site of sites) {
    const installed = new Set();
    const entries = await fs.readdir(site, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const name = /^(.+)-[^-]+\.dist-info$/i.exec(entry.name)?.[1];
      if (name && entry.isDirectory()) installed.add(distribution(name));
    }
    if (required.every((name) => installed.has(name))) return true;
  }
  return false;
}

// patch-package changes installed files. The lock files do not show whether it did, or with which version of a patch.
async function patched(root, installed) {
  const folder = path.join(root, "patches");
  const files = (await fs.readdir(folder).catch(() => [])).filter((name) => name.endsWith(".patch")).sort();
  const lines = (text) => text.split("\n").map((line) => line.trimEnd());
  // A package can have several patches. Only the last one for a file is sure to be seen in it.
  const changes = new Map();
  for (const file of files) {
    const patch = await fs.readFile(path.join(folder, file), "utf8").catch(() => "");
    for (const part of patch.split(/^diff --git /m).slice(1)) {
      const name = /^\+\+\+ b\/(node_modules\/.+)$/m.exec(part)?.[1];
      if (name && !name.split("/").includes("..")) changes.set(name, part);
    }
  }
  for (const [name, part] of changes) {
    // npm leaves out optional packages for other systems.
    if (installed && !installed[/^.*node_modules\/(@[^/]+\/)?[^/]+/.exec(name)[0]]) continue;
    const content = ["", ...lines(await fs.readFile(path.join(root, name), "utf8").catch(() => "")), ""].join("\n");
    for (const hunk of part.split(/^(?=@@ )/m).slice(1)) {
      // What the patch leaves here: its new lines between the unchanged ones around them.
      const [header, ...body] = lines(hunk);
      const count = Number(/^@@ \S+ \+\d+(?:,(\d+))?/.exec(header)?.[1] ?? 1);
      const result = body.filter((line) => !/^[-\\]/.test(line)).slice(0, count).map((line) => line.slice(1));
      if (!content.includes(["", ...result, ""].join("\n"))) return false;
    }
  }
  return true;
}

// An update of AdCraft leaves the old npm packages in place. A package or patch that is missing ends the service at start.
// Another version of a package rarely does, so it counts only once the user has agreed to a download.
async function packagesCurrent(root, exact) {
  const [wanted, installed] = await Promise.all(["package-lock.json", "node_modules/.package-lock.json"].map(async (file) => {
    try { return JSON.parse(await fs.readFile(path.join(root, file), "utf8")).packages; } catch { return null; }
  }));
  if (wanted && installed) {
    for (const [name, { version, dev, optional, devOptional, peer }] of Object.entries(wanted)) {
      if (!name || optional || devOptional || peer) continue;
      if (exact ? installed[name]?.version !== version : !dev && !installed[name]) return false;
    }
  }
  return patched(root, installed);
}

/** Only check tools for services we need to launch. A healthy stack needs no local executables. */
export async function dependencies(ctx, services, retry = [], install = false) {
  const { repo } = ctx.config;
  const paths = await searchPaths(ctx.env);
  const tools = { install: [] };
  const prerequisites = [];
  const missing = [];
  const requireInstall = (service, reason) => {
    tools.install.push(service);
    missing.push(reason);
  };

  if (services.includes("agent") || services.includes("web")) {
    // The web app's Vite needs 22.12.
    tools.node = await findTool(ctx, paths, "node", async (file) =>
      Number(/^v22\.(\d+)\.\d+$/.exec(await probe(file, ["--version"], ctx))?.[1]) >= 12);
    if (!tools.node) {
      prerequisites.push("Install Node.js 22.12 or a later 22 release with npm from https://nodejs.org/dist/latest-v22.x/ or set tools.node to its executable.");
    }
    for (const [service, folder, marker, label, tool] of [
      ["agent", "apps/api/agent", "tsx/package.json", "Agent npm packages", "tsx"],
      ["web", "apps/web", "vite/bin/vite.js", "Web npm packages", "Vite"],
    ]) {
      if (!services.includes(service)) continue;
      const root = path.join(repo, folder);
      if (retry.includes(service) || !await isFile(path.join(root, "node_modules", marker))) requireInstall(service, `${label} (${tool})`);
      else if (!await packagesCurrent(root, install)) requireInstall(service, `${label} (out of date)`);
    }
    if (tools.install.length && tools.node) {
      tools.npm = await findTool(ctx, [path.dirname(tools.node), ...paths], "npm");
      if (!tools.npm) prerequisites.push("Install npm with Node.js 22 from https://nodejs.org/.");
    }
  }
  if (services.includes("api")) {
    tools.python = path.join(repo, "apps/api/.venv", windows ? "Scripts/python.exe" : "bin/python");
    if (retry.includes("api") || !await pythonReady(tools.python)) {
      requireInstall("api", "API Python environment (uv sync)");
      tools.uv = await findTool(ctx, paths, "uv");
      if (!tools.uv) prerequisites.push("Install uv from https://docs.astral.sh/uv/getting-started/installation/.");
    }
    await mediaTools(ctx, paths, tools);
    if (!tools.ffmpeg) {
      prerequisites.push("Install matching ffmpeg and ffprobe 6.1–7.x from https://ffmpeg.org/download.html or set tools.ffmpeg and tools.ffprobe.");
    }
    tools.font = await subtitleFont(ctx.env);
    if (!tools.font) prerequisites.push("Install Noto Sans CJK or set FINAL_COMPOSITION_SUBTITLE_FONT_PATH to a readable font file.");
  }
  return { tools, missing, prerequisites };
}

// The full deploy scripts stop running processes, rotate the token and open a browser.
// Select their dependency stages only. Fail closed if the installer layout changes.
export async function installer(ctx, tools) {
  const cwd = ctx.config.repo;
  const script = windows ? "deploy-native-windows.ps1" : "deploy-native-linux.sh";
  const source = await fs.readFile(path.join(cwd, "scripts", script), "utf8").catch(() => "");
  const stage = windows ? "Write-AdCraftNativeStage" : "native_stage";
  const end = windows ? "Write-AdCraftNativeState" : "native_write_state";
  const stages = [];
  for (const [index, service] of ["api", "agent", "web"].entries()) {
    if (!tools.install.includes(service)) continue;
    const from = stage + " " + (index + 3) + " 8 ";
    const until = index === 2 ? end : stage + " " + (index + 4) + " 8 ";
    const start = source.indexOf(from);
    const finish = source.indexOf(until, start + from.length);
    const body = source.slice(start, finish);
    const expected = service === "api" ? /(?:uv|\$uvPath) sync/ : /(?:npm|\$npmPath) ci/;
    if (start < 0 || finish <= start || !expected.test(body) || /Stop-AdCraftNativeProcess|native_stop_process|Start-AdCraftNativeProcess|native_write_state/.test(body)) {
      throw new AdcraftError("installer_unavailable", "Could not isolate the dependency steps in scripts/" + script + ".", {
        hint: "Update AdCraft or run the dependency installation steps manually, then call adcraft_start.",
      });
    }
    stages.push(body);
  }

  const env = { ...ctx.env };
  const dirs = [tools.node, tools.uv, tools.npm].filter(Boolean).map((file) => path.dirname(file));
  const oldPath = envValue(env, "PATH");
  if (windows) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  }
  env.PATH = [...new Set([...dirs, oldPath].filter(Boolean))].join(path.delimiter);
  const body = stages.join("\n");
  env.ADCRAFT_INSTALL_UV = tools.uv || "";
  env.ADCRAFT_INSTALL_NPM = tools.npm || "";
  if (windows) {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new()",
      ". ./scripts/native-windows-common.ps1",
      "$uvPath = $env:ADCRAFT_INSTALL_UV",
      "$npmPath = $env:ADCRAFT_INSTALL_NPM",
      body,
      "Write-Output 'AdCraft dependencies installed.'",
    ].join("\n");
    // Windows PowerShell can exit with code 0 and empty logs when directly detached.
    // Let a detached Node process wait for the hidden installer and inherit its log handles.
    const shell = path.join(envValue(env, "SystemRoot") || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
    const wait = [
      "const { spawnSync } = require('node:child_process');",
      "const child = spawnSync(process.argv[1], process.argv.slice(2), { windowsHide: true, stdio: 'inherit' });",
      "process.exitCode = child.status ?? 1;",
    ].join("\n");
    const args = ["-e", wait, shell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command];
    return { cmd: process.execPath, args, cwd, env };
  }
  const command = [
    "source ./scripts/lib/native-linux-common.sh",
    'uv() { "$ADCRAFT_INSTALL_UV" "$@"; }',
    'npm() { "$ADCRAFT_INSTALL_NPM" "$@"; }',
    body,
    "echo 'AdCraft dependencies installed.'",
  ].join("\n");
  return { cmd: "/bin/bash", args: ["-c", command], cwd, env };
}
