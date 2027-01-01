import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, writeConfig } from "./config.mjs";
import { endSessions } from "./codex-session.mjs";
import { createSession, failure, success, VERSION } from "./context.mjs";
import { AdcraftError } from "./errors.mjs";
import { fieldHelp, invokeTool, TOOLS } from "./tools.mjs";
import { validate } from "./validate.mjs";

const kebab = (name) => name.replaceAll("_", "-");
// There is no adcraft executable. Show commands the way this one was started.
const program = "node " + (/\s/.test(process.argv[1]) ? `"${process.argv[1]}"` : process.argv[1]);
const commands = new Map(TOOLS.map((tool) => [kebab(tool.name.slice("adcraft_".length)), tool]));
commands.set("stop", {
  title: "Stop services started by this skill",
  description: "Stop only the local services that this skill started. Running generations are interrupted and may still be billed.",
  inputSchema: {
    type: "object", required: [], additionalProperties: false,
    properties: { folder: { type: "string", minLength: 1, description: "Stop services in this AdCraft folder without changing settings." } },
  },
  run: async (ctx, args) => (await import("./ops/system.mjs")).stop(ctx, args),
});

const SETTINGS = ["repo", "url", "output_dir", "start_command", "tools.node", "tools.ffmpeg", "tools.ffprobe", "tools.uv", "tools.npm"];
const CONFIG_HELP = [
  program + " config get [key]",
  program + " config set <key> <value>",
  program + " config unset <key>",
  "Keys include " + SETTINGS.join(", ") + ".",
  'For start_command use a JSON array such as ["node","server.mjs"].',
  "Paths are relative to this folder. Get shows effective values including environment overrides.",
].join("\n");

function usage(message, hint) {
  throw new AdcraftError("invalid_arguments", message, { hint });
}

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const char of a) {
    const next = [row[0] + 1];
    for (let i = 0; i < b.length; i++) {
      next.push(Math.min(next[i] + 1, row[i + 1] + 1, row[i] + Number(char !== b[i])));
    }
    row = next;
  }
  return row[b.length];
}

function command(verb) {
  const tool = commands.get(verb);
  if (tool) return tool;
  const choices = [...commands.keys(), "mcp", "config", "help", "--version"];
  const score = (name) => distance(verb.toLowerCase().slice(0, 64), name);
  choices.sort((a, b) => score(a) - score(b));
  usage(`Unknown command "${verb}". Did you mean "${choices[0]}"?`, `Run ${program} help to list commands.`);
}

function help(verb) {
  if (verb === "config") return CONFIG_HELP;
  if (verb === "--version") return program + " --version\nPrint the installed skill version.";
  if (verb === "mcp") return program + " mcp\nRun the MCP server over standard input and output.";
  if (!verb || verb === "help") {
    return [
      `AdCraft ${VERSION}`,
      program + " <command> [arguments] [--json]",
      ...Array.from(commands, ([name, tool]) => `  ${name.padEnd(14)}${tool.title}`),
      "  config        Get, set or unset a setting",
      "  mcp           Serve MCP over stdio",
      "  help [verb]   Show command options",
      "  --version     Print the version",
      "",
      "Use --json for machine-readable results. Use -- before a positional value starting with --.",
      "For an option whose value starts with --, use the equals form, such as --references=--one.png.",
      "Exit codes are 0 for success (including pending decisions), 1 for operation failure,",
      "2 for invalid arguments and 130 for Ctrl+C.",
    ].join("\n");
  }
  const { positional, inputSchema, description } = command(verb);
  const bare = positional ? ` ${inputSchema.required.includes(positional) ? `<${positional}>` : `[${positional}]`}` : "";
  const lines = [`${program} ${verb}${bare} [options] [--json]`, description];
  for (const [name, field] of Object.entries(inputSchema.properties)) {
    const flag = kebab(name);
    const type = field.enum?.join("|") ?? field.items?.type ?? field.type;
    const option = field.type === "boolean" ? `--${flag} / --no-${flag}` : `--${flag} <${type}>`;
    const notes = [];
    if (inputSchema.required.includes(name)) notes.push("required");
    if (field.type === "array") notes.push("repeatable");
    if (type === "object") notes.push("JSON");
    if ("minimum" in field) notes.push(`${field.minimum} to ${field.maximum}`);
    if ("default" in field) notes.push(`default ${JSON.stringify(field.default)}`);
    lines.push(`  ${option}${notes.length ? " (" + notes.join(", ") + ")" : ""}`);
    const hint = fieldHelp(field) ?? field.description;
    if (hint) lines.push("    " + hint);
  }
  return lines.join("\n");
}

function parse(tool, argv) {
  const { positional, inputSchema } = tool;
  const flags = new Map(Object.keys(inputSchema.properties).map((name) => [kebab(name), name]));
  const args = {};
  function assign(name, value) {
    const field = inputSchema.properties[name];
    if (field.type === "object" || field.items?.type === "object") {
      try {
        value = JSON.parse(value);
      } catch {
        usage(`Give --${kebab(name)} as valid JSON.`);
      }
    }
    if (field.type === "array") args[name] = (args[name] ?? []).concat(value);
    else if (Object.hasOwn(args, name)) usage(`Give --${kebab(name)} only once.`);
    else args[name] = value;
  }
  let bare = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!bare && arg === "--") {
      bare = true;
      continue;
    }
    if (bare || !arg.startsWith("--")) {
      if (!positional) usage("Unexpected positional argument. Use a named option.");
      assign(positional, arg);
      continue;
    }
    const separator = arg.indexOf("=");
    const flag = arg.slice(2, separator < 0 ? undefined : separator);
    let value = separator < 0 ? undefined : arg.slice(separator + 1);
    const negative = flag.startsWith("no-");
    const name = flags.get(negative ? flag.slice(3) : flag);
    if (!name || (negative && inputSchema.properties[name].type !== "boolean")) usage(`Unknown option --${flag}.`);
    if (inputSchema.properties[name].type === "boolean") {
      if (negative && value !== undefined) usage(`--${flag} takes no value.`);
      if (!negative && value === undefined && ["true", "false"].includes(argv[i + 1])) value = argv[++i];
      if (value !== undefined && !["true", "false"].includes(value)) usage(`--${flag} expects true or false.`);
      assign(name, !negative && value !== "false");
    } else {
      if (value === undefined) {
        if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) usage(`--${flag} needs a value.`);
        value = argv[++i];
      }
      assign(name, value);
    }
  }
  return validate(inputSchema, args);
}

async function configure([action, rawKey, ...values]) {
  const key = rawKey?.replaceAll("-", "_");
  const needsKey = action === "set" || action === "unset";
  if ((!needsKey && action !== "get") || ((needsKey || key !== undefined) && !SETTINGS.includes(key)) ||
      values.length !== (action === "set" ? 1 : 0)) {
    usage("Invalid config command.", CONFIG_HELP);
  }
  const tool = key?.startsWith("tools.") ? key.slice(6) : null;
  if (action === "get") {
    const config = await loadConfig();
    const settings = {
      repo: config.repo, url: config.url, output_dir: config.outputDir,
      start_command: config.startCommand, tools: config.tools,
    };
    const value = tool ? config.tools[tool] : settings[key];
    return { summary: "Current AdCraft settings.", data: { config: key ? { [key]: value ?? null } : settings } };
  }
  let value = values[0] ?? null;
  if (action === "set" && key === "start_command") {
    try {
      value = JSON.parse(value);
    } catch {
      usage("start_command needs a JSON array of strings.", CONFIG_HELP);
    }
    if (!Array.isArray(value)) usage("start_command needs a JSON array of strings.", CONFIG_HELP);
  } else if (action === "set" && key !== "url") {
    if (!value.trim()) usage("Specify a directory or executable path.");
    value = /^~([\\/]|$)/.test(value) ? resolve(homedir(), value.slice(2)) : resolve(value);
  }
  const config = await writeConfig(tool ? { tools: { [tool]: value } } : { [key]: value });
  return { summary: `${action === "set" ? "Set" : "Unset"} ${key}.`, data: { file: config.file } };
}

async function previewPaths(args, result) {
  if (!result.images?.length || args.save === false) return;
  const saved = result.data.nodes?.filter((node) => node.saved_to) ?? [];
  if (saved.length >= result.images.length) return;
  const paths = [];
  try {
    // The output folder holds only what the user asked to keep.
    const dir = await mkdtemp(join(tmpdir(), "adcraft-previews-"));
    for (const { mimeType, data } of result.images.slice(0, 4)) {
      const extension = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[mimeType];
      if (!extension || !Buffer.isBuffer(data) || data.length > 1_000_000) continue;
      const path = join(dir, `${paths.length + 1}.${extension}`);
      await writeFile(path, data);
      paths.push(path);
    }
  } catch {
    (result.data.warnings ??= []).push("Could not write the previews to the temporary folder.");
  }
  if (paths.length) result.data.images = paths;
}

function lines(value, indent = "") {
  const list = Array.isArray(value);
  return Object.entries(value).flatMap(([key, child]) => {
    const label = list ? "-" : key.replaceAll("_", " ") + ":";
    if (child === undefined) return [];
    if (child === null || typeof child !== "object") return [`${indent}${label} ${child ?? "—"}`];
    const nested = lines(child, indent + "  ");
    if (!nested.length) return [];
    if (list) nested[0] = indent + "- " + nested[0].trimStart();
    else nested.unshift(indent + label);
    return nested;
  });
}

function cliText(text) {
  return text
    .replace(/adcraft_open with page "([a-z]+)"/g, "adcraft open $1")
    .replace(/\badcraft_(\w+)/g, (match, name) => commands.has(kebab(name)) ? "adcraft " + kebab(name) : match)
    .replace(/\barguments\.(\w+)/g, (_, name) => "--" + kebab(name))
    .replace(/\b(project_id|node_id|style_id|aspect_ratio|duration_seconds|with_sound|confirm_cost)\b/g, (name) => "--" + kebab(name));
}

function statusLines({ status, web, api, repo, services, models, providers_needing_keys, prerequisites, missing, log, started,
  executor, connection, abilities, codex_supported }) {
  const output = [];
  if (repo) output.push("Folder   " + repo);
  if (web && status !== "ready") output.push("Web      " + web);
  if (api && api !== web) output.push("API      " + api);
  if (started?.length) output.push("Started  " + started.join(", "));
  if (executor) output.push("Executor " + executor);
  if (codex_supported === false) output.push("Update AdCraft to use Codex. 需要更新 AdCraft。");
  if (connection) output.push("Codex    " + (connection.connected ? "connected" : "disconnected"));
  if (abilities) output.push(...lines({ abilities }));
  if (status !== "ready") output.push(...lines({ services, prerequisites, missing, log }));
  if (models) {
    output.push(`Models   ${models.length} usable`);
    for (const model of models) {
      const label = [model.default && "default", model.agent_default && "director"].filter(Boolean).join(", ");
      const note = label ? ` (${label})` : "";
      output.push(`  ${model.media.padEnd(7)}${model.model_ref}${note}`);
    }
  }
  if (providers_needing_keys) output.push("No key   " + providers_needing_keys.join(", "));
  return output;
}

// Only print navigation and progress commands. A generation request can contain private text or authorize payment.
function followUp({ tool, arguments: args = {} }) {
  if (args.folder !== undefined) return;
  const verb = kebab(tool.slice("adcraft_".length));
  if (!["wait", "canvas", "open", "status", "projects", "start", "tasks"].includes(verb)) return;
  const command = [verb];
  if (args.page) command.push(args.page);
  if (args.project_id) command.push("--project-id", args.project_id);
  for (const id of args.node_ids ?? []) command.push("--node-ids", id);
  if (args.turn_id) command.push("--turn-id", args.turn_id);
  if (args.install) command.push("--install");
  if (command.every((part) => /^[\w-]+$/.test(part))) return [program, ...command].join(" ");
}

function describe({ summary, data = {} }, verb) {
  const { project, projects, state, cost, next = [], warnings = [], ...fields } = data;
  const output = [cliText(summary)];
  if (project) {
    output.push(`Project  ${project.name} (${project.id})`);
    if (project.canvas_url) output.push("Canvas   " + project.canvas_url);
  }
  if (projects) {
    for (const item of projects) {
      output.push(`${item.name}  (${item.id})`);
      if (item.canvas_url) output.push("  " + item.canvas_url);
    }
  } else if (["status", "start"].includes(verb)) {
    output.push(...statusLines(fields));
  } else {
    // The summary names them.
    delete fields.stopped;
    if (fields.nodes && ["draw", "redraw", "run", "wait"].includes(verb)) {
      for (const node of fields.nodes) {
        if (fields.nodes.length > 1 || node.error || state === "needs_input") {
          output.push(`${node.status}  ${node.title || node.type || ""}  (${node.id})`);
        } else if (node.id && node.status === "ready") {
          output.push("Node     " + node.id);
        }
        if (node.saved_to) output.push("Saved    " + node.saved_to);
        else if (!project?.canvas_url && node.media_url) output.push("Media    " + node.media_url);
        if (node.error && !summary.includes(node.error)) output.push("  " + cliText(node.error));
      }
      delete fields.nodes;
    }
    output.push(...lines(fields));
  }
  for (const warning of warnings) {
    if (warning !== "ADCRAFT_NO_BROWSER=1 disables browser launch." && !summary.includes(warning)) {
      output.push("Warning  " + cliText(warning));
    }
  }
  if (cost) {
    for (const item of cost.items) {
      const count = `${item.count} ${item.media}${item.count === 1 ? "" : "s"}`;
      const duration = item.duration_seconds && item.duration_seconds + "s";
      output.push([count, item.model, duration, item.resolution].filter(Boolean).join("  "));
    }
    if (cost.billed_by.length) output.push("Billed by " + cost.billed_by.join(", "));
    if (state === "needs_confirmation") {
      const id = next[0]?.arguments?.cost_id;
      const reason = cost.billed_by.length ? "approve any charges" : "confirm the mock run";
      output.push(`To ${reason}, repeat the command with --confirm-cost${id ? " --cost-id " + id : ""}.`);
    }
  }
  for (const step of next) {
    const command = followUp(step);
    if (command && !output.some((line) => line.includes(command))) output.push("Next     " + command);
  }
  return output.join("\n");
}

// Names and replies come from projects and models. They must not steer the terminal or reverse the text around them.
function printable(text) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

async function execute([verb, ...argv], signal, json) {
  if (!verb || verb === "help") return { summary: help(argv[0]) };
  if (verb === "--version") return { summary: VERSION };
  if (verb === "config") return configure(argv);
  const tool = command(verb);
  const args = parse(tool, argv);
  if (verb === "stop" && args.folder) return tool.run({ cwd: process.cwd(), env: process.env, signal }, args);
  const { context } = await createSession({ cwd: process.cwd() });
  let lastUpdate = Date.now();
  const progress = (message) => {
    if (json || Date.now() - lastUpdate < 3000) return;
    console.error(printable(cliText(message)));
    lastUpdate = Date.now();
  };
  const result = await invokeTool(tool, args, context, { signal, progress });
  signal.throwIfAborted();
  await previewPaths(args, result);
  return result;
}

export async function runCli(argv) {
  const boundary = argv.indexOf("--");
  const args = argv.filter((arg, i) => arg !== "--json" || (boundary !== -1 && i > boundary));
  const json = args.length !== argv.length;
  const controller = new AbortController();
  const interrupt = async () => {
    if (controller.signal.aborted) return;
    controller.abort();
    process.exitCode = 130;
    let message = "Interrupted. Any running jobs may continue in AdCraft.";
    if (args[0] === "start") {
      // A failed record write can require a 20-second wait for database preparation.
      setTimeout(() => process.exit(130), 30000).unref();
      const { waitForRecords } = await import("./stack.mjs");
      const left = (await waitForRecords()).find(({ reason }) => reason?.details?.pid);
      if (left) message += " " + left.reason.message + " " + left.reason.hint;
    }
    if (json) console.log(JSON.stringify(failure(new AdcraftError("cancelled", message))));
    else console.error(message);
    setTimeout(() => process.exit(130), 150).unref();
  };
  process.on("SIGINT", interrupt);
  try {
    const result = await execute(args, controller.signal, json);
    if (controller.signal.aborted) return 130;
    console.log(json ? JSON.stringify(success(result)) : printable(describe(result, args[0])));
    return result.data?.state === "failed" ? 1 : 0;
  } catch (cause) {
    if (controller.signal.aborted) return 130;
    const body = failure(cause);
    if (json) console.log(JSON.stringify(body));
    else console.error(printable([body.error.message, body.error.hint].filter(Boolean).map(cliText).join("\n")));
    return body.error.code === "invalid_arguments" ? 2 : 1;
  } finally {
    process.off("SIGINT", interrupt);
    await endSessions();
  }
}
