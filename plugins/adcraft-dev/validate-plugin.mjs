/** Offline package inspection. Never import or execute code from the directory being checked. */
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = fileURLToPath(new URL("../adcraft/", import.meta.url));
const skill = "skills/adcraft";
const script = `${skill}/scripts/adcraft.mjs`;
const registry = `${skill}/scripts/lib/tools.mjs`;
const manifests = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"];
const forbidden = [
  /^(?:\.git|\.DS_Store|Thumbs\.db|node_modules|__pycache__|\.cache|coverage|\.vscode|\.idea|package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml)$/i,
  /^(?:\._|(?:tmp|temp|debug|scratch|tests?)(?:[._-]|$))|\.env(?:\.|$)/i,
  /(?:~|\.(?:log|tmp|bak|old|swp|orig|rej|pyc|map|pem|key|test\.mjs))$/i,
];
const signatures = { png: "89504e470d0a1a0a", ico: "00000100", jpg: "ffd8ff", gif: "47494638", webp: "52494646" };
const hazards = [
  ["email address", /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i],
  ["embedded credentials", /:\/\/[^/:\s]+:[^@\s]+@/],
  // The Windows runtime searches these common system locations if environment variables are absent.
  ["machine path", /\b[a-z]:(?![/\\]+(?:Windows|Program Files|ProgramData[/\\]+chocolatey[/\\]+bin|ffmpeg[/\\]+bin)["'])[/\\]/i],
  ["machine path", /\/(?:home|Users|root|mnt\/[a-z]|private\/var\/folders)\/[^\s"'<>]+|\\\\[^\\\s]+\\(?:Users|home)\\/i],
  ["possible secret", /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|ms-|Bearer\s+)[\w.-]{12,}/i],
  ["possible secret", /\b(?:\w+_)?(?:api[_-]?key|access[_-]?token|password|secret|token)["']?\s*[:=]\s*(?:["'][\w.-]{8,}|[\w-]{15,}(?:\s|$))/i],
];

const safeLabel = value => hazards.some(([, pattern]) => pattern.test(value)) ? "[private]" : value;

async function inventory(root, report) {
  const files = new Map();
  const paths = new Set(["."]);
  async function visit(folder) {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = posix.join(folder, entry.name);
      if (safeLabel(path) !== path || forbidden.some(pattern => pattern.test(entry.name))) {
        report(path, "development or private file in package");
        continue;
      }
      if (entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) {
        report(path, "links and special files cannot be bundled");
        continue;
      }
      paths.add(path);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      const bytes = await readFile(join(root, path));
      if (/^assets\/.*\.(png|ico|jpe?g|gif|webp)$/i.test(path)) {
        const ext = posix.extname(path).slice(1).toLowerCase().replace("jpeg", "jpg");
        if (!bytes.subarray(0, 8).toString("hex").startsWith(signatures[ext])) report(path, "invalid icon signature");
        continue;
      }
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        report(path, "invalid UTF-8");
        continue;
      }
      if (text.startsWith("\uFEFF")) report(path, "UTF-8 BOM");
      if (text.includes("\0")) report(path, "unexpected binary data");
      for (const [reason, pattern] of hazards) if (pattern.test(text)) report(path, reason);
      files.set(path, text);
    }
  }
  await visit(".");
  return { files, paths };
}

// The two front matters use top-level YAML keys with plain, quoted or block scalar values.
function checkFrontMatter(text, report) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return report("missing or unclosed front matter");
  if (!text.slice(match[0].length).trim()) report("empty Markdown body");
  const fields = new Map();
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:#.*)?$/.test(lines[i])) continue;
    const field = /^([\w-]+):(?: +(.*))?$/.exec(lines[i]);
    if (!field) return report(`malformed front matter on line ${i + 2}`);
    const [, key, raw = ""] = field;
    if (fields.has(key)) report(`duplicate front matter field ${key}`);
    let value = raw.trim();
    const continuation = [];
    while (i + 1 < lines.length && /^(?: |$)/.test(lines[i + 1])) continuation.push(lines[++i].trim());
    if (/^[|>][+-]?$/.test(value)) {
      value = continuation.join(" ").trim();
    } else if (value.startsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        report(`invalid quoted ${key}`);
      }
    } else if (value.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(value)) report(`invalid quoted ${key}`);
      value = value.slice(1, -1).replaceAll("''", "'");
    } else {
      value = value.replace(/(?:^|\s)#.*$/, "").trim();
      if (/:\s|:$/.test(value)) report(`quote the colon in ${key}`);
      if ((value.startsWith("[") && !value.endsWith("]")) || (value.startsWith("{") && !value.endsWith("}"))) {
        report("unclosed front matter collection");
      }
      if (["name", "description"].includes(key) && /^(?:[\[{&*!]|- |true$|false$|null$|~$|[0-9]+$)/i.test(value)) {
        report(`${key} must be a string`);
      }
    }
    fields.set(key, value);
  }
  if (fields.get("name") !== "adcraft") report("front matter name must be adcraft");
  if (!fields.get("description")?.trim()) report("missing front matter description");
}

function checkModule(text, report, checkPath) {
  // A launcher may embed an app-side script in a string. Only module declarations load its own dependencies.
  const imports = /(?:(?:^|[;}])\s*(?:import|export)\b\s*(?:[^;'"\x60]*?\bfrom\s*)?|\b(?:import|require)\s*\(\s*)(["'\x60])([^"'\x60]+)\1/gm;
  for (const [, , specifier] of text.matchAll(imports)) {
    if (isBuiltin(specifier)) continue;
    if (!/^\.\.?\//.test(specifier)) {
      report("external or npm module");
    } else if (specifier === "./ops/${module}.mjs") {
      for (const [, module] of text.matchAll(/\boperation\(["']([\w-]+)["']/g)) checkPath(`./ops/${module}.mjs`);
    } else {
      checkPath(specifier);
    }
  }
}

function checkConfig(value, checkPath, key = "") {
  if (typeof value === "string") {
    if (/^(?:\.\.?[/\\]|[/\\]|\$\{\w+_ROOT\})|\.(?:mjs|js|json|md|svg|png|ico|ya?ml)$/i.test(value)
        || /^(?:skills|agents|hooks|mcpServers|path|cwd|icon|logo|logoSmall|composerIcon|screenshots)$/.test(key)) {
      checkPath(value);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) checkConfig(item, checkPath, key);
  } else if (value && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) checkConfig(item, checkPath, name);
  }
}

function checkManifests(configs, report) {
  const first = configs.get(manifests[0]);
  for (const [path, json] of configs) {
    if (posix.basename(path) !== "plugin.json") continue;
    if (json?.name !== "adcraft") report(path, "name must be adcraft");
    if (typeof json?.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(json.version)) report(path, "invalid version");
    if (typeof json?.description !== "string" || !json.description.trim()) report(path, "missing description");
    for (const key of ["name", "version", "description"]) {
      if (first && json && first[key] !== json[key]) report(path, `${key} differs from ${manifests[0]}`);
    }
    for (const author of [json?.author?.name, json?.interface?.developerName]) {
      if (author && !/adcraft/i.test(author)) report(path, "check author for personal data");
    }
  }
  for (const path of [".mcp.json", "mcp.json"]) {
    if (!configs.has(path)) continue;
    const server = configs.get(path)?.mcpServers?.adcraft;
    const args = server?.args;
    if (server?.command !== "node" || !Array.isArray(args) || args[1] !== "mcp"
        || typeof args[0] !== "string" || !args[0].endsWith(script)) {
      report(path, "expected the bundled AdCraft MCP entry point");
    }
  }
}

async function checkMarketplaces(manifest, report) {
  for (const path of [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json"]) {
    let marketplace;
    try {
      const bytes = await readFile(join(pluginRoot, "../..", path));
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      for (const [reason, pattern] of hazards) if (pattern.test(text)) report(path, reason);
      marketplace = JSON.parse(text);
    } catch {
      report(path, "expected a UTF-8 marketplace manifest without BOM");
      continue;
    }
    const plugins = marketplace?.plugins;
    const entries = Array.isArray(plugins) ? plugins.filter(item => item?.name === "adcraft") : [];
    const entry = entries[0];
    const source = path.startsWith(".agents/")
      ? entry?.source?.source === "local" && entry.source.path
      : entry?.source;
    if (entries.length !== 1 || source !== "./plugins/adcraft") report(path, "expected one local AdCraft plugin");
    for (const key of ["description", "version"]) {
      if (entry && key in entry && entry[key] !== manifest?.[key]) report(path, `${key} differs from plugin`);
    }
  }
}

export async function validatePlugin(root = pluginRoot) {
  const issues = new Set();
  const report = (path, problem) => issues.add(`${safeLabel(path)}: ${safeLabel(problem)}`);
  const { files, paths } = await inventory(root, report);
  const names = new Set(Array.from((files.get(registry) ?? "").matchAll(/\bname:\s*["'](adcraft_\w+)["']/g), m => m[1]));
  if (!names.size) report(registry, "empty tool registry");
  const mentioned = new Set();
  const configs = new Map();
  const required = [...manifests, ".mcp.json", `${skill}/SKILL.md`, `${skill}/agents/openai.yaml`, "agents/adcraft.md", script, registry];
  for (const path of required) if (!files.has(path)) report(path, "missing required file");

  for (const [path, text] of files) {
    const fail = problem => report(path, problem);
    function checkPath(ref, base = posix.dirname(path)) {
      let target = ref.split(/[?#]/)[0];
      if (path.endsWith(".md") && (!target || /^(?:https?:|mailto:)/i.test(target))) return;
      if (!target) return fail("empty package path");
      try {
        target = decodeURIComponent(target).replaceAll("\\", "/");
      } catch {
        return fail("invalid path encoding");
      }
      if (/^\$\{(?:CLAUDE|CODEX)_PLUGIN_ROOT\}/.test(target)) {
        target = target.replace(/^\$\{\w+\}\/?/, "");
        base = ".";
      }
      const normalized = posix.join(base, target).replace(/\/$/, "") || ".";
      if (/^(?:\/|\w+:)/.test(target) || /^\.\.(?:\/|$)/.test(normalized)) return fail("reference outside plugin " + target);
      if (!paths.has(normalized)) fail(`missing path ${normalized}`);
    }

    if (path.endsWith(".json")) {
      try {
        const json = JSON.parse(text);
        configs.set(path, json);
        checkConfig(json, ref => checkPath(ref, "."));
      } catch {
        fail("invalid JSON");
      }
    }
    if (/\.[cm]?js$/.test(path)) checkModule(text, fail, checkPath);
    if (path === `${skill}/SKILL.md` || /^agents\/.+\.md$/.test(path)) checkFrontMatter(text, fail);
    if (path.endsWith(".md")) {
      for (const [, ref] of text.matchAll(/\]\(<?([^\s)>]+)>?(?:\s+["'][^)]*["'])?\)/g)) checkPath(ref);
      for (const [, ref] of text.matchAll(/^\s*\[[^\]]+\]:\s*<?([^\s>]+)/gm)) checkPath(ref);
      for (const [, ref] of text.matchAll(/<skill-dir>\/([\w./-]+)/g)) checkPath(ref, skill);
      for (const [, ref] of text.matchAll(/\x60((?:\.\.?\/|scripts\/|references\/|assets\/|agents\/|skills\/)[\w./-]+\.[\w]+)\x60/g)) {
        checkPath(ref, path.startsWith(`${skill}/`) && /^(?:scripts|references)\//.test(ref) ? skill : undefined);
      }
    }
    if (path === `${skill}/agents/openai.yaml`) {
      if (!/^interface:\s*$/m.test(text) || !/^\s+display_name:\s+["']?[^"'\s]+/m.test(text)) {
        fail("expected an interface with a display_name");
      }
      for (const [, ref] of text.matchAll(/\bicon_(?:small|large):\s*["']?([^"'\r\n]+)/g)) checkPath(ref.trim(), skill);
    }
    if (/\.(?:md|ya?ml)$/.test(path)) {
      for (const [, name] of text.matchAll(/(?:^|[^A-Za-z0-9]|__)(adcraft_[a-z][a-z0-9_]*)/g)) {
        if (names.has(name)) mentioned.add(name);
        else fail(`unknown tool ${name}`);
      }
    }
  }
  for (const name of names) if (!mentioned.has(name)) report("documentation", `missing tool ${name}`);
  checkManifests(configs, report);
  if (root === pluginRoot) await checkMarketplaces(configs.get(manifests[0]), report);
  return [...issues].sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const issues = await validatePlugin(process.argv[2]);
  if (issues.length) {
    console.error(issues.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("AdCraft plugin passed offline validation.");
  }
}
