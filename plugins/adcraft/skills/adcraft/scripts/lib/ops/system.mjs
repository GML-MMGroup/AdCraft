import { fileURLToPath } from "node:url";

import { pageUrl } from "../browser.mjs";
import { projectWork, readReport } from "../codex-folder.mjs";
import { checkStartFolder, repoFromFolder, stopConfig, writeConfig } from "../config.mjs";
import { AdcraftError } from "../errors.mjs";
import { ApiClient, isLoopbackHost } from "../http.mjs";
import { loadModels } from "../models.mjs";
import { inspectStack, startStack, stopStack } from "../stack.mjs";
import { projectState, updateRequired } from "./executor.mjs";
import { projectForStatus, resolveProject } from "./projects.mjs";

// Use literal quotes for names that PowerShell or sh would expand inside double quotes.
function shellPath(path) {
  const windows = process.platform === "win32";
  if (windows) path = path.replaceAll("\\", "/");
  if (!/["$`\\“”]/.test(path)) return '"' + path + '"';
  return "'" + (windows ? path.replace(/['‘’]/g, "$&$&") : path.replaceAll("'", "'\\''")) + "'";
}

const STOP_COMMAND = `node ${shellPath(fileURLToPath(new URL("../../adcraft.mjs", import.meta.url)))} stop`;

function checkCancellation(ctx) {
  if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
}

async function report(ctx, { mock, sessionBound, stoppable, ...stack }, listModels = false, projectId) {
  const { status, api, web, prerequisites = [], missing = [], conflicts = [], note } = stack;
  ctx.reconnect?.();
  const data = { state: "needs_input", ...stack };
  const follow = (tool, args, why) => {
    data.next = [{ tool, arguments: args, why }];
  };
  const retry = (why) => follow("adcraft_status", {}, why);
  let summary;
  switch (status) {
    case "ready":
      data.state = "ready";
      summary = "AdCraft is ready at " + (web || api) + ".";
      if (web) follow("adcraft_open", { page: "projects" }, "Browse your projects.");
      else follow("adcraft_projects", {}, "Browse projects through the API.");
      break;
    case "starting":
    case "installing":
      data.state = "working";
      summary = status === "installing" ? "AdCraft dependencies are installing in the background." : "AdCraft is starting.";
      retry("Check progress in a few seconds.");
      break;
    case "not_found":
      summary = "AdCraft was not found. Ask the user where AdCraft is installed, then call adcraft_start with that folder.";
      break;
    case "port_in_use": {
      const ports = conflicts.map(({ service, port }) => service + " " + port).join(", ");
      summary = "Another program is using " + (ports || "an AdCraft port") + ". Check the listener and free the port before starting AdCraft.";
      retry("Verify the port is free before trying again.");
      break;
    }
    case "install_failed":
      data.state = "failed";
      summary = "The AdCraft dependency installer stopped early. Check the installation log before retrying.";
      follow("adcraft_start", { install: true }, "After fixing the error, ask permission to retry the download.");
      break;
    case "database_failed": {
      data.state = "failed";
      const stage = stack.stage ? ` at the ${stack.stage} stage` : "";
      const { log_file = "the API log", backup_folder = "v2/migration-backups/database in its data folder" } = stack;
      const started = data.started?.length ? "started " + data.started.join(", ") + " but " : "";
      summary = `AdCraft ${started}could not open its project database${stage}.`;
      if (stack.stage === "lock") {
        // The API takes this lock before it touches the database.
        summary += " Another process was using it, so nothing was changed. Stop AdCraft and start it again.";
        data.warnings = [`Check ${log_file} if this happens again.`];
        break;
      }
      summary += " An upgrade may already have changed the data.";
      data.warnings = [
        "Leave the data folder and its backups unchanged until someone has checked them.",
        `Check ${log_file} and the recovery steps in docs/local-maintenance.md.`,
        `Look for automatic database backups in ${backup_folder}.`,
      ];
      break;
    }
    default:
      if (note) {
        if (status === "partial") data.state = "partial";
        summary = note;
        retry("Check the configured address after correcting it.");
      } else if (prerequisites.length) {
        summary = "AdCraft needs additional system tools. " + prerequisites[0];
        retry("Recheck after installing the listed tools.");
      } else if (status === "not_installed" || missing.length) {
        data.state = "needs_confirmation";
        summary = "AdCraft is missing dependencies. Ask before downloading the packages.";
        follow("adcraft_start", { install: true }, "Install the missing dependencies with the user's permission.");
      } else if (status === "partial") {
        data.state = "partial";
        summary = "Only part of AdCraft is running.";
        follow("adcraft_start", {}, "Start the missing services.");
      } else {
        summary = "AdCraft is stopped.";
        follow("adcraft_start", {}, "Start AdCraft.");
      }
  }
  let selected, checked;
  if (api && (listModels || (status === "ready" && ctx.session?.project))) {
    const project = await projectForStatus(ctx, projectId);
    selected = project && await projectState(ctx, project);
    if (selected?.generation_executor === "codex" || selected?.nodes.some(n => n.executor === "codex")) {
      checked = await readReport(projectWork(ctx, await ctx.getApi(), project));
    }
    data.executor = selected?.generation_executor ?? null;
    data.connection = selected?.connection ?? null;
    data.abilities = checked?.abilities ?? null;
    if (project) {
      data.project = project;
      data.codex_supported = Boolean(selected);
    }
  }
  if (status === "ready" && !data.project) data.codex_supported = await supportsCodex(ctx, api);
  const zh = checked?.language === "zh" && status === "ready";
  if (selected?.generation_executor === "codex") {
    if (listModels) data.models = [];
    const connected = checked && selected.connection?.connected;
    if (zh) summary = `AdCraft 已就绪（${web || api}）。` + (connected ? "Codex 已连接。" : "等待当前 Codex 会话接手。");
    else summary += connected ? " Codex is connected." : " Waiting for this Codex session to take over.";
    follow(connected ? "adcraft_tasks" : "adcraft_takeover", { project_id: data.project.id }, connected
      ? (zh ? "查看当前任务。" : "See the current tasks.")
      : (zh ? "先检查当前会话的工具，再报告六种能力。" : "Check this session's tools and report the six abilities."));
  } else if (api && (listModels || status === "ready")) {
    try {
      const catalog = await readModels(ctx, api, listModels);
      if (listModels) addModelList(data, catalog, mock);
      const warning = setupWarning(catalog, mock, Boolean(data.project), Boolean(selected));
      if (warning) {
        data.warnings = [warning];
        if (status === "ready" && web) {
          summary = "AdCraft is running at " + web + "." + (data.project || mock ? "" : " Model providers need keys.");
          if (data.project) follow("adcraft_open", { page: "models" }, "API Space is where the user sets up provider models.");
          if (selected) {
            data.next.unshift({ tool: "adcraft_takeover", arguments: { project_id: data.project.id, use_codex: true },
              why: "Only if the user asked for Codex in this conversation. Report the six abilities with it." });
          }
        }
      }
    } catch {
      checkCancellation(ctx);
      data.warnings = ["Could not read the model catalog. Check adcraft_status again in a moment."];
    }
  }
  if (status === "ready" && (data.project ? selected?.generation_executor === "codex" : data.codex_supported)) {
    summary += zh ? "Codex 可使用本次会话的工具制作内容，无需模型服务密钥。"
      : " Codex can create content without a provider key using this conversation's tools.";
  }
  if (data.codex_supported === false) (data.warnings ??= []).push(updateRequired().message);
  if (sessionBound) {
    (data.warnings ??= []).push("AdCraft stops when this app closes. Keep this app open until AdCraft is ready.");
  } else if (ctx.mcp && data.started?.length && data.state !== "failed") {
    summary += zh ? "关闭聊天后 AdCraft 仍会运行。"
      : (data.started.includes("install") ? " Installation" : " AdCraft") + " keeps running after the chat closes.";
  }
  if (stoppable) {
    data.stop_command = STOP_COMMAND + (stack.repo ? " --folder " + shellPath(stack.repo) : "");
    // A warning would be repeated to the user on every start.
    data.stop_note = "Stopping interrupts running generations, which may still be billed. Offer to wait for them first.";
  }
  return { summary, data };
}

// Use the verified endpoint, even if the host has cached an older connection.
const verified = (ctx, origin, timeoutMs) =>
  new ApiClient({ origin, signal: ctx.signal, allowRemote: ctx.config.allowRemote, timeoutMs });

async function supportsCodex(ctx, origin) {
  try {
    await verified(ctx, origin, 850).get("/api/v2/workflows/none/codex");
  } catch (error) {
    checkCancellation(ctx);
    // An older AdCraft does not know the path. A newer one misses the project.
    if (error.status === 404) return error.code === "workflow_not_found";
  }
}

async function readModels(ctx, origin, listModels) {
  const api = verified(ctx, origin, listModels ? 3000 : 850);
  // Status also needs the runnable text models, which the media capabilities omit.
  if (listModels) return loadModels({ signal: ctx.signal, getApi: async () => api });
  const [{ data: settings }, { data: capabilities }] = await Promise.all([
    api.get("/api/v1/model-defaults"),
    api.get("/api/v2/provider-models/capabilities"),
  ]);
  if (!settings?.defaults || !Array.isArray(capabilities?.items)) throw new Error("Missing model catalog");
  return { defaults: settings.defaults, items: capabilities.items };
}

function addModelList(data, { defaults, items, textModels }, mock) {
  const usable = [...items, ...textModels].filter((model) => model.available === true &&
    (mock || (model.provider !== "fake" && !model.model_id.startsWith("fake:"))));
  data.models = usable.map(({ model_id, output_type, provider }) => ({
    model_ref: model_id, media: output_type, provider, available: true,
    default: defaults[output_type] === model_id,
    ...(defaults.agent === model_id ? { agent_default: true } : {}),
  }));
  const providers = new Set();
  for (const model of items) {
    if (!model.available && model.unavailable_reason === "provider_credentials_missing") providers.add(model.provider);
  }
  if (providers.size) data.providers_needing_keys = [...providers].sort();
}

function setupWarning({ defaults, items }, mock, providerProject, codex) {
  const placeholders = [];
  const missing = [];
  for (const [type, label] of Object.entries({ image: "pictures", video: "clips", audio: "sound" })) {
    const model = items.find((item) => item.output_type === type && item.model_id === defaults[type] && item.available === true);
    if (!model) missing.push(label);
    else if (model.provider === "fake") placeholders.push(label);
  }
  const list = new Intl.ListFormat("en");
  const issues = [];
  if (!mock && (!defaults.agent || defaults.agent.startsWith("fake:"))) issues.push("the director needs a real language model");
  if (missing.length) issues.push("no usable model is selected for " + list.format(missing));
  if (placeholders.length) {
    const reason = mock ? "test models produce only placeholders for " : "test placeholders cannot run here for ";
    issues.push(reason + list.format(placeholders));
  }
  if (!issues.length) return;
  const message = issues.length === 2 ? issues.join(", and ") : list.format(issues);
  const instruction = !providerProject ? "" : (codex ? " Codex needs no provider key. For AdCraft's providers, enter" : " Enter") +
    " a provider key in API Space and choose your default models.";
  return message[0].toUpperCase() + message.slice(1) + "." + instruction;
}

export async function status(ctx, { project_id } = {}) {
  checkCancellation(ctx);
  return report(ctx, await inspectStack(ctx), true, project_id);
}

export async function start(ctx, { folder, ...input } = {}) {
  checkCancellation(ctx);
  const warnings = [];
  if (folder !== undefined) {
    const repo = await repoFromFolder(folder, ctx);
    checkStartFolder(repo);
    checkCancellation(ctx);
    const env = { ...ctx.env, ADCRAFT_REPO: repo };
    delete env.ADCRAFT_URL;
    const saved = await writeConfig({ repo }, { env, cwd: ctx.cwd });
    if (ctx.env.ADCRAFT_REPO && ctx.config.repo !== repo) {
      warnings.push("ADCRAFT_REPO will override the saved folder on later calls.");
    }
    if (ctx.env.ADCRAFT_URL || saved.url) {
      const source = ctx.env.ADCRAFT_URL ? "ADCRAFT_URL" : "The configured URL";
      warnings.push(source + " takes priority over the saved folder on later calls.");
    }
    ctx = { ...ctx, env, config: { ...saved, url: null } };
    ctx.reconnect?.();
  }
  const result = await report(ctx, { started: [], ...await startStack(ctx, input) });
  const { data } = result;
  if (warnings.length) {
    data.warnings = [...warnings, ...(data.warnings ?? [])];
    const step = data.next?.[0];
    if (step?.tool === "adcraft_start") step.arguments.folder = ctx.config.repo;
    else delete data.next;
  }
  return result;
}

export async function stop(ctx, { folder } = {}) {
  checkCancellation(ctx);
  if (folder !== undefined) {
    const repo = await repoFromFolder(folder, ctx);
    ctx = { ...ctx, config: await stopConfig(ctx, repo) };
  }
  const { stopped, skipped, alreadyGone, preparing, external } = await stopStack(ctx);
  const messages = [];
  if (stopped.length) messages.push("Stopped " + stopped.join(", ") + ".");
  const unsafe = skipped.filter((name) => !preparing || name !== "api");
  if (unsafe.length) messages.push("Could not safely stop " + unsafe.join(", ") + ".");
  if (preparing) {
    messages.push(`AdCraft is still preparing its database, so the API (PID ${preparing}) was left running. Run stop again in a minute.`);
  }
  if (!messages.length && alreadyGone) messages.push("The services started by this skill had already stopped.");
  if (external) {
    const script = process.platform === "win32" ? "scripts/stop-native-windows.ps1" : "scripts/stop-native-linux.sh";
    const labels = { api: "API", web: "web app", agent: "agent" };
    const services = new Intl.ListFormat("en").format(external.map((name) => labels[name]));
    const single = external.length === 1;
    messages.push(`The ${services} ${single ? "is" : "are"} still running. This skill has no record of starting ${single ? "it" : "them"}. Use ${script}.`);
  }
  if (!messages.length) messages.push("No services started by the skill were stopped.");
  return { summary: messages.join(" "), data: { state: skipped.length ? "partial" : "ready", stopped, skipped } };
}

export async function open(ctx, { page = "canvas", project_id, launch = true } = {}) {
  checkCancellation(ctx);
  const { web, api } = await ctx.getEndpoints();
  if (!web) {
    throw new AdcraftError("web_unavailable", "The API is running, but AdCraft's web app is unavailable.", {
      hint: "Run adcraft_start to start the web app or set ADCRAFT_URL to its address.",
    });
  }
  let project;
  if ((page === "canvas" && (project_id || ctx.session.project)) || (page === "logs" && project_id)) {
    project = await resolveProject(ctx, project_id);
  }
  const url = pageUrl(web, page, {
    projectId: project?.id,
    workflowId: project?.workflow_id,
    allowRemote: ctx.config.allowRemote,
  });
  checkCancellation(ctx);
  const data = { state: "ready", page, url, opened: false, ...(project ? { project } : {}) };
  if (!launch) return { summary: "AdCraft page address is " + url + ".", data };
  const result = isLoopbackHost(new URL(url).hostname)
    ? await ctx.openBrowser(url)
    : { opened: false, reason: "Only loopback addresses can be opened automatically." };
  checkCancellation(ctx);
  data.opened = result.opened;
  if (result.opened && page === "canvas" && project) {
    try {
      await ctx.state.remember(api, { project, canvasOpened: true });
    } catch {
      data.warnings = ["Could not remember the open canvas. It may open again next time."];
    }
  }
  if (!result.opened) data.warnings = [result.reason || "Open the link manually."];
  return { summary: result.opened ? "Opened AdCraft in your browser." : "Open " + url + " manually.", data };
}
