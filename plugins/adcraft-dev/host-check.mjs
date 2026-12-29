import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { TOOLS } from "../adcraft/skills/adcraft/scripts/lib/tools.mjs";

const source = fileURLToPath(new URL("../../", import.meta.url));
const execute = promisify(execFile);
const toolNames = TOOLS.map(tool => tool.name).sort();

export function hostEnvironment(home) {
  const env = {
    HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_CONFIG_HOME: join(home, "config"),
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"),
    ADCRAFT_URL: "http://127.0.0.1:15189", ADCRAFT_NO_BROWSER: "1", ADCRAFT_CONFIG_DIR: join(home, "adcraft"),
    ADCRAFT_REPO: home,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
    CODEX_DISABLE_UPDATE_CHECK: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
    OPENAI_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    PATH: [dirname(process.execPath), ...process.env.PATH.split(delimiter)]
      .filter(path => isAbsolute(path) && !/(?:^|[\\/])\.(?:codex|claude)(?:[\\/]|$)/i.test(path)).join(delimiter),
  };
  for (const name of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (process.platform === "win32") {
    env.HOMEDRIVE = parse(home).root.slice(0, -1);
    env.HOMEPATH = home.slice(env.HOMEDRIVE.length);
  }
  return env;
}

// Launch native executables or the npm entry point directly. Never interpolate a path into cmd.exe.
function executable(host, env) {
  if (process.platform !== "win32") return [host];
  for (const dir of env.PATH.split(delimiter)) {
    const native = join(dir, host + ".exe");
    if (existsSync(native)) return [native];
    const entry = host === "codex" ? "@openai/codex/bin/codex.js" : "@anthropic-ai/claude-code/bin/claude.exe";
    const local = join(dir, "node_modules", entry);
    if (existsSync(local)) return local.endsWith(".js") ? [process.execPath, local] : [local];
  }
  throw new Error(host + " is missing from PATH");
}

async function stage(market, manifest) {
  for (const path of [manifest, "plugins/adcraft"]) {
    await cp(join(source, path), join(market, path), {
      recursive: true,
      async filter(file) {
        assert.ok(!/^(?:native)?\.env(?:\.|$)/i.test(basename(file)), "Unexpected environment file");
        assert.ok(!(await lstat(file)).isSymbolicLink(), "Plugin contains a link");
        return true;
      },
    });
  }
  const { name, plugins } = JSON.parse(await readFile(join(market, manifest), "utf8"));
  const entry = plugins.find(plugin => plugin.name === "adcraft");
  const location = typeof entry?.source === "string" ? entry.source
    : entry?.source?.source === "local" ? entry.source.path : null;
  assert.match(name, /^[\w.-]+$/, "Invalid marketplace name");
  assert.ok(/^(?:\.\/)?plugins\/adcraft\/?$/.test(location), "Expected the local AdCraft marketplace entry");
  return "adcraft@" + name;
}

async function command(options, ...args) {
  const { file, prefix, cwd, env } = options;
  try {
    const { stdout } = await execute(file, [...prefix, ...args], {
      cwd, env, windowsHide: true, timeout: 12_000, maxBuffer: 2_000_000,
    });
    return stdout.trim();
  } catch (error) {
    // Host stderr can contain machine details and settings. Keep diagnostics scoped to the failed command.
    throw new Error(args.slice(0, 3).join(" ") + " failed (" + (error.killed ? "timeout" : error.code) + ")");
  }
}

async function inventory(options, args, inspect) {
  const { file, prefix, cwd, env } = options;
  const child = spawn(file, [...prefix, ...args], {
    cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: 15_000,
  });
  let error;
  const closed = new Promise(resolve => child.on("close", resolve));
  child.on("error", e => { error = e; });
  child.stdin.on("error", e => { error = e; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  function send(message) {
    child.stdin.write(JSON.stringify(message) + "\n");
  }
  async function receive(matches, method) {
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error(method + " did not answer (" + (error?.code ?? "host exited or timed out") + ")");
      const message = JSON.parse(value);
      if (matches(message)) return message;
    }
  }
  try {
    return await inspect(send, receive);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    const code = await closed;
    clearTimeout(timer);
    if (!child.killed) assert.equal(code, 0, "Host did not shut down cleanly");
  }
}

export function checkTools(names) {
  const missing = toolNames.filter(name => !names.includes(name));
  assert.equal(missing.length, 0, "Missing MCP tools: " + missing.join(", "));
  assert.equal(names.length, toolNames.length, "Unexpected or duplicate MCP tools");
}

async function inspectCodex(options, id, installed) {
  return inventory(options, ["app-server"], async (send, receive) => {
    let seq = 0;
    async function request(method, params) {
      send({ id: ++seq, method, params });
      const response = await receive(m => m.id === seq && !m.method, method);
      assert.ok(response.result, method + " failed");
      return response.result;
    }
    await request("initialize", { clientInfo: { name: "adcraft-qa", version: "1" } });
    send({ method: "initialized", params: {} });
    const list = await request("skills/list", { forceReload: true });
    const skills = list.data.flatMap(item => item.skills).filter(skill => skill.pluginId === id && skill.enabled);
    assert.equal(skills.length, 1, "Expected one enabled Codex plugin skill");
    assert.match(skills[0].name, /^(adcraft:)?adcraft$/);
    assert.equal(await realpath(skills[0].path), await realpath(join(installed, "skills/adcraft/SKILL.md")));
    // Codex lists plugin skills. Its app-server has no Claude subagent registry.
    assert.ok((await lstat(join(installed, "agents/adcraft.md"))).isFile(), "Missing bundled Claude agent");
    const status = await request("mcpServerStatus/list", {});
    const servers = status.data.filter(server => server.pluginId === id);
    assert.equal(servers.length, 1, "Expected one Codex plugin MCP server");
    const failure = servers[0].toolsError;
    if (failure) {
      // Surface protocol incompatibilities without dumping credentials or the child command line.
      const field = failure.match(/(?:invalid |missing |unknown )field [`'"][\w.-]+[`'"]/i)?.[0];
      const method = failure.match(/(?:server\/discover|initialize|tools\/list)/)?.[0];
      const reason = field ?? (/connection closed/i.test(failure) ? "connection closed" : "no tool catalog");
      throw new Error("Codex MCP " + (method ?? "discovery") + " failed: " + reason);
    }
    checkTools(Object.keys(servers[0].tools));
    return "skill " + skills[0].name + ", agent file installed (Claude-only agent discovery)";
  });
}

// Send control frames only. No user prompt, thread/turn request or model authentication.
async function inspectClaude(options) {
  const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
    "--no-session-persistence"];
  return inventory(options, args, async (send, receive) => {
    let seq = 0;
    async function request(subtype) {
      const id = String(++seq);
      send({ type: "control_request", request_id: id, request: { subtype } });
      const reply = await receive(m => m.type === "control_response" && m.response.request_id === id, subtype);
      assert.equal(reply.response.subtype, "success", subtype + " failed");
      return reply.response.response;
    }
    const { commands, agents } = await request("initialize");
    const skill = commands.find(command => command.name === "adcraft:adcraft");
    const agent = agents.find(entry => entry.name === "adcraft:adcraft");
    assert.ok(skill, "Claude did not list the AdCraft skill");
    assert.ok(agent, "Claude did not list the AdCraft agent");
    const deadline = Date.now() + 8000;
    for (;;) {
      const { mcpServers } = await request("mcp_status");
      const servers = mcpServers.filter(server => server.name.startsWith("plugin:adcraft:"));
      if (servers.length || Date.now() >= deadline) {
        assert.equal(servers.length, 1, "Expected one Claude plugin MCP server");
        const [server] = servers;
        if (server.status !== "pending" || Date.now() >= deadline) {
          assert.equal(server.status, "connected", "Claude MCP server failed to connect");
          checkTools(server.tools.map(tool => tool.name));
          return "skill " + skill.name + ", agent " + agent.name;
        }
      }
      await sleep(150);
    }
  });
}

async function checkHost(host) {
  const home = await mkdtemp(join(tmpdir(), "adcraft host-"));
  try {
    const env = hostEnvironment(home);
    const codex = host === "codex";
    const config = codex ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
    const cwd = join(home, "workspace");
    const market = join(home, "marketplace");
    for (const folder of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.ADCRAFT_CONFIG_DIR, cwd]) await mkdir(folder);
    const [file, ...prefix] = executable(host, env);
    const options = { file, prefix, env, cwd };
    const id = await stage(market, codex ? ".agents/plugins/marketplace.json" : ".claude-plugin/marketplace.json");
    const version = await command(options, "--version");
    await command(options, "plugin", "marketplace", "add", market);
    const result = JSON.parse(await command(options, "plugin", codex ? "add" : "install", id, "--json"));
    const list = JSON.parse(await command(options, "plugin", "list", "--json"));
    const plugin = (codex ? list.installed : list).find(item => (item.pluginId ?? item.id) === id);
    assert.ok(plugin?.enabled, id + " is missing or disabled");
    const installed = codex ? result.installedPath : plugin.installPath;
    const path = relative(await realpath(config), await realpath(installed));
    assert.ok(path && !isAbsolute(path) && !path.split(sep).includes(".."), "Plugin escaped the temporary home");
    const summary = await (codex ? inspectCodex(options, id, installed) : inspectClaude(options));
    return version + " installed " + id + " v" + plugin.version + ", " + summary + ", " + toolNames.length + " MCP tools";
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Starts only Codex unless other hosts are named: node host-check.mjs codex claude
  const hosts = process.argv.length > 2 ? process.argv.slice(2) : ["codex"];
  await Promise.all(hosts.map(async host => {
    try {
      assert.ok(["codex", "claude"].includes(host), "Choose codex or claude");
      console.log(await checkHost(host));
    } catch (error) {
      console.error(host + " host check failed: " + error.message);
      process.exitCode = 1;
    }
  }));
}
