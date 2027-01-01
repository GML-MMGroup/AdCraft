import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";

import { TOOLS } from "../../adcraft/skills/adcraft/scripts/lib/tools.mjs";
import { checkTools, hostEnvironment } from "../host-check.mjs";

const { mcpServers: { adcraft } } = JSON.parse(await readFile(new URL("../../adcraft/mcp.json", import.meta.url), "utf8"));

test("Codex forwards both proxy spellings to the services AdCraft starts", () => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    assert.ok(adcraft.env_vars.includes(key), key);
    assert.ok(adcraft.env_vars.includes(key.toLowerCase()), key.toLowerCase());
  }
});

test("Codex preserves desktop detection, browser launch and native startup settings", () => {
  for (const key of [
    "DISPLAY", "WAYLAND_DISPLAY", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "SESSIONNAME",
    "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS", "BROWSER",
    "NVM_HOME", "NVM_SYMLINK", "NVM_DIR", "FINAL_COMPOSITION_SUBTITLE_FONT_PATH",
    "ADCRAFT_NATIVE_WEB_PORT", "ADCRAFT_NATIVE_API_PORT", "ADCRAFT_NATIVE_AGENT_PORT",
  ]) assert.ok(adcraft.env_vars.includes(key), key);
  assert.ok(!adcraft.env_vars.some(key => /TOKEN|API_KEY|PASSWORD|SECRET/.test(key)));
});

test("Codex allows extra time for cold startup and for previewing and saving long generations", () => {
  assert.ok(adcraft.startup_timeout_sec > 10);
  assert.ok(adcraft.tool_timeout_sec > 60);
});

test("host processes get private homes and no inherited authentication or startup hooks", () => {
  const home = join(tmpdir(), "isolated test home");
  const env = hostEnvironment(home);
  for (const name of ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "ADCRAFT_CONFIG_DIR",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR"]) {
    const part = relative(home, env[name]);
    assert.ok(isAbsolute(env[name]) && !isAbsolute(part) && !part.startsWith(".."), name);
  }
  assert.notEqual(env.CODEX_HOME, env.CLAUDE_CONFIG_DIR);
  assert.equal(env.ADCRAFT_NO_BROWSER, "1");
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.ok(!Object.keys(env).some(key => /KEY|TOKEN|AUTH|NODE_OPTIONS|NODE_PATH/.test(key)));
});

test("host inventory catches missing, duplicate and unrelated tools even if counts match", () => {
  const names = TOOLS.map(tool => tool.name);
  checkTools([...names].reverse());
  const tail = names.slice(1);
  assert.throws(() => checkTools(tail), /Missing MCP tools/);
  assert.throws(() => checkTools([...tail, tail[0]]), /Missing MCP tools/);
  assert.throws(() => checkTools([...tail, "something_else"]), /Missing MCP tools/);
  assert.throws(() => checkTools([...names, names[0]]), /Unexpected or duplicate/);
});
