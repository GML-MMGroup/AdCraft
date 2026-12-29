import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { validatePlugin } from "../validate-plugin.mjs";

const skill = "skills/adcraft";
const manifest = { name: "adcraft", version: "1.2.3", description: "Draw with AdCraft." };
const instructions = "---\nname: adcraft\ndescription: >-\n  Draw on a canvas.\n---\nSee adcraft_draw.";

async function fixture(t, changes = {}) {
  const root = await mkdtemp(join(tmpdir(), "adcraft-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    ".codex-plugin/plugin.json": JSON.stringify({ ...manifest, skills: "./skills/", mcpServers: "./.mcp.json" }),
    ".claude-plugin/plugin.json": JSON.stringify(manifest),
    ".mcp.json": JSON.stringify({ mcpServers: { adcraft: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/skills/adcraft/scripts/adcraft.mjs", "mcp"] } } }),
    "agents/adcraft.md": instructions,
    [`${skill}/SKILL.md`]: instructions + "\n[guide](references/user.md#using-adcraft)",
    [`${skill}/references/user.md`]: "Use adcraft_draw.",
    [`${skill}/agents/openai.yaml`]: 'interface:\n  display_name: "AdCraft"\n  icon_small: "../../assets/icon.svg"',
    "assets/icon.svg": "<svg></svg>",
    [`${skill}/scripts/adcraft.mjs`]: 'import "./lib/tools.mjs";',
    [`${skill}/scripts/lib/tools.mjs`]: 'import { join } from "node:path"; export const TOOLS = [{ name: "adcraft_draw" }];',
    ...changes,
  };
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return validatePlugin(root);
}

test("shipped plugin passes offline validation", async () => {
  const issues = await validatePlugin();
  assert.equal(issues.length, 0, issues.join("\n"));
});

test("accepts block YAML, anchors, icon and installed MCP paths, built-in and local modules", async t => {
  const issues = await fixture(t, {
    "launcher.mjs": 'const script = \x60import { run } from "app-only";\x60;',
  });
  assert.deepEqual(issues, []);
});

test("MCP, agent metadata, and lazy operation paths must be usable in a copied plugin", async t => {
  const issues = await fixture(t, {
    ".mcp.json": JSON.stringify({ mcpServers: { adcraft: { command: "node", args: ["./wrong.mjs", "mcp"] } } }),
    [`${skill}/agents/openai.yaml`]: 'interface:\n  icon_small: "../../assets/missing.png"',
    [`${skill}/scripts/lib/tools.mjs`]: [
      'const operation = module => import(\x60./ops/${module}.mjs\x60);',
      'export const TOOLS = [{ name: "adcraft_draw", run: operation("draw") }];',
    ].join("\n"),
  });
  const result = issues.join("\n");
  assert.match(result, /expected the bundled AdCraft MCP entry point/);
  assert.match(result, /expected an interface with a display_name/);
  assert.match(result, /missing path wrong.mjs/);
  assert.match(result, /missing path assets\/missing.png/);
  assert.match(result, /missing path .*ops\/draw.mjs/);
});

test("directory links cannot satisfy paths that only exist outside the bundle", async t => {
  const root = await mkdtemp(join(tmpdir(), "adcraft-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, "bundle");
  const outside = join(root, "outside");
  await mkdir(bundle);
  await mkdir(outside);
  await writeFile(join(outside, "guide.md"), "Outside the bundle");
  await symlink(outside, join(bundle, "linked"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(bundle, "README.md"), "[guide](linked/guide.md)");
  const result = (await validatePlugin(bundle)).join("\n");
  assert.match(result, /links and special files/);
  assert.match(result, /missing path linked\/guide.md/);
});

test("invalid JSON, conflicting metadata and paths outside or missing from the package", async t => {
  const issues = await fixture(t, {
    ".claude-plugin/plugin.json": JSON.stringify({
      name: "other", description: "Wrong", version: "0.1.0", agents: ["./not-here.md", "../agent.md"],
    }),
    ".mcp.json": "{",
    "README.md": "[outside](%2e%2e/private.md) [missing](absent.md)",
    [`${skill}/scripts/adcraft.mjs`]: 'import "./lib/absent.mjs";',
  });
  for (const pattern of [/invalid JSON/, /description differs/, /name differs/, /version differs/, /not-here.md/,
    /README.md: reference outside/, /missing path absent.md/, /missing path .*absent.mjs/]) {
    assert.match(issues.join("\n"), pattern);
  }
});

test("both front matters and tool names are checked against the actual registry", async t => {
  const issues = await fixture(t, {
    "agents/adcraft.md": "---\nname: adcraft\ndescription: 'unclosed\n---\nCall adcraft_typo.",
    [`${skill}/SKILL.md`]: "---\nname: adcraft\n---\nUse adcraft_draw.",
    [`${skill}/scripts/lib/tools.mjs`]: 'export const TOOLS = [{ name: "adcraft_draw" }, { name: "adcraft_chat" }];',
  });
  assert.match(issues.join("\n"), /invalid quoted description/);
  assert.match(issues.join("\n"), /missing front matter description/);
  assert.match(issues.join("\n"), /unknown tool adcraft_typo/);
  assert.match(issues.join("\n"), /missing tool adcraft_chat/);
});

test("flags private data, leftover files, external imports and invalid encodings without echoing values", async t => {
  const marker = "synthetic" + "value".repeat(4);
  const issues = await fixture(t, {
    "README.md": `\uFEFF${marker}@example.invalid C:\\Users\\${marker}\\tmp`,
    "notes.md": Buffer.from([0xc3, 0x28]),
    "debug.log": "left over",
    "lib.mjs": `const token = "${marker}"; import("external");`,
    "extra.js": 'export { tool } from "npm:other";',
    "extra.cjs": 'const pkg = require("package");',
  });
  const result = issues.join("\n");
  for (const pattern of [/BOM/, /email address/, /machine path/, /invalid UTF-8/, /debug.log/, /possible secret/,
    /lib.mjs: external/, /extra.js: external/, /extra.cjs: external/]) assert.match(result, pattern);
  assert.ok(!result.includes(marker));
});
