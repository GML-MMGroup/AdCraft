import { AdcraftError } from "../errors.mjs";
import { assertAllowedOrigin } from "../http.mjs";
import { previewFor } from "../media.mjs";
import { resolveProject } from "./projects.mjs";

const workflowPath = (project) => `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}`;
const legacy = new WeakSet();

export function updateRequired() {
  return new AdcraftError("adcraft_update_required", "Update AdCraft to use the Codex workbench. 需要更新 AdCraft。");
}

// Older servers have no Codex routes. Do not treat a connection failure as permission to use a provider.
export async function projectState(ctx, project) {
  const api = await ctx.getApi();
  if (legacy.has(api)) return null;
  try {
    const { data } = await api.get(workflowPath(project) + "/codex", { signal: ctx.signal });
    if (!["provider", "codex"].includes(data?.generation_executor) || !Array.isArray(data.nodes)) {
      throw new AdcraftError("unexpected_response", "AdCraft did not identify the project executor.");
    }
    return data;
  } catch (error) {
    if ([404, 405].includes(error.status) && (!error.code || error.code === `http_${error.status}`)) {
      // Only cache a missing route for this client. A fresh connection can see an upgraded server.
      legacy.add(api);
      return null;
    }
    throw error;
  }
}

export function executorFor(state, id) {
  return state?.nodes.find((node) => node.node_id === id)?.executor ?? state?.generation_executor ?? "provider";
}

export async function changeProjectExecutor(ctx, project, executor, confirmCost = false) {
  const api = await ctx.getApi();
  assertAllowedOrigin(api.origin);
  const path = workflowPath(project) + "/agent-settings";
  const { data, etag } = await api.get(path, { signal: ctx.signal });
  if (!data.generation_executor || !etag) throw updateRequired();
  if (data.generation_executor === executor) return data;
  if (executor === "provider" && !confirmCost) {
    throw new AdcraftError("provider_billing_confirmation_required", "Ask the user before allowing provider billing.");
  }
  return (await api.patch(path, {
    ifMatch: etag, signal: ctx.signal,
    json: { generation_executor: executor, confirm_provider_billing: executor === "provider" && confirmCost },
  })).data;
}

async function workbench(ctx, projectId) {
  const api = await ctx.getApi();
  assertAllowedOrigin(api.origin);
  const project = await resolveProject(ctx, projectId);
  const state = await projectState(ctx, project);
  if (!state) throw updateRequired();
  return { api, project, state };
}

function details(project, fields) {
  return { state: "ready", project, nodes: [], pending: null, next: [], warnings: [], ...fields };
}

export async function executor(ctx, input) {
  const { node_id, executor: choice, confirm_cost = false } = input;
  if (!node_id && choice !== "provider") {
    throw new AdcraftError("node_required", "Use adcraft_takeover to switch a project to Codex. Only nodes can inherit.");
  }
  const { api, project, state } = await workbench(ctx, input.project_id);
  const target = choice === "inherit" ? state.generation_executor : choice;
  if (target === "provider" && executorFor(state, node_id) === "codex" && !confirm_cost) {
    return {
      summary: "Ask the user before switching to the configured provider. It may charge the user's account. No change was made.",
      data: details(project, {
        state: "needs_confirmation", executor: "codex",
        next: [{ tool: "adcraft_executor", arguments: { ...input, project_id: project.id, confirm_cost: true },
          why: "Only after the user explicitly accepts provider billing." }],
      }),
    };
  }
  let executor;
  if (node_id) {
    const path = `${workflowPath(project)}/nodes/${encodeURIComponent(node_id)}/executor`;
    const { data } = await api.request("PUT", path, {
      json: { executor: choice, confirm_provider_billing: target === "provider" && confirm_cost }, signal: ctx.signal,
    });
    executor = data.executor;
  } else {
    executor = (await changeProjectExecutor(ctx, project, choice, confirm_cost)).generation_executor;
  }
  return {
    summary: `Future work on ${node_id || project.name} uses ${executor}. Existing tasks are unchanged.`,
    data: details(project, { node_id, choice, executor, nodes: node_id ? [{ id: node_id, executor }] : [] }),
  };
}

export async function versions(ctx, input) {
  const { node_id, version_id, action = "list", expected_current_version_id } = input;
  if (action !== "list" && !version_id) throw new AdcraftError("version_required", "Choose a version_id from adcraft_versions.");
  if (action === "restore" && !expected_current_version_id) {
    throw new AdcraftError("current_version_required", "List versions first. Pass the current id as expected_current_version_id.");
  }
  const { api, project } = await workbench(ctx, input.project_id);
  const path = `${workflowPath(project)}/nodes/${encodeURIComponent(node_id)}/versions`;
  let versions, changed;
  if (action === "restore") {
    const { data } = await api.post(`${path}/${encodeURIComponent(version_id)}/restore`, {
      json: { expected_current_version_id }, signal: ctx.signal,
    });
    versions = data.versions.versions;
    changed = data.changed;
  } else {
    versions = (await api.get(path, { signal: ctx.signal })).data.versions;
  }
  const current = versions.find((item) => item.is_current);
  const shown = action === "show" ? versions.find((item) => item.version_id === version_id) : current;
  if (action === "show" && !shown) throw new AdcraftError("node_version_not_found", "That version is not on this node.");
  const data = details(project, {
    node_id, current_version_id: current?.version_id, nodes: [{ id: node_id, version_id: current?.version_id }],
    versions: versions.map(({ prompt, text, ...item }) => item),
  });
  if (action === "list") return { summary: `Found ${versions.length} versions.`, data };
  data.version = shown;
  if (action === "restore") data.changed = changed;
  const preview = await previewFor(ctx, {
    assetId: shown.asset_id, versionId: shown.version_id, mediaType: shown.kind, label: `Version ${shown.version_no}`,
  });
  const summary = action === "show" ? `Showing version ${shown.version_no}.` : changed
    ? `Restored ${version_id} as version ${shown.version_no}.` : "That version is already current.";
  return { summary, data, images: preview ? [preview] : [] };
}

// A competing export may complete between saving the file and checking the timeline.
function verifiedFilm(film, saved) {
  if (film.state !== "final") return film;
  const output = film.export;
  const issues = [...film.problems];
  const problem = (code, message) => {
    if (!issues.some((entry) => entry.code === code)) issues.push({ code, message, severity: "blocking" });
  };
  if (!output?.is_current || (saved && ["export_id", "asset_id", "version_id"].some((key) =>
    output[key] && saved[key] !== output[key]))) {
    problem("export_outdated", "The saved file does not match the current export.");
  }
  const target = film.target_seconds ?? film.planned_seconds;
  if (output?.seconds != null && Math.abs(output.seconds - target) > (output.frame_rate ? 1 / output.frame_rate : 0) + 1e-6) {
    problem("export_length_wrong", `The export lasts ${output.seconds}s. Expected ${target}s.`);
  }
  if (film.shots.some((shot) => shot.clip_method === "local_composition")) {
    problem("clip_is_local_composition", "Clips composed from still images are previews only.");
  }
  if (!issues.some((entry) => entry.severity === "blocking")) return film;
  return { ...film, state: output ? "preview" : "incomplete", problems: issues };
}

export async function checkFilm(ctx, project, editing_node_id, saved) {
  const api = await ctx.getApi();
  const { data } = await api.get(workflowPath(project) + "/film", {
    query: { editing_node_id }, signal: ctx.signal,
  });
  return verifiedFilm(data, saved);
}

export function filmSummary(film) {
  const label = {
    final: "Final film", preview: "Preview only", incomplete: "Incomplete film", ready_to_export: "Ready to export",
  }[film.state];
  const target = film.target_seconds ?? film.planned_seconds;
  const issues = film.problems.map((item) => item.message);
  return [`${label}. Timeline ${film.timeline_seconds}s of ${target}s.`, ...issues].join(" ");
}

export async function film(ctx, input) {
  const { api, project } = await workbench(ctx, input.project_id);
  const { action = "check", editing_node_id, allow_incomplete = false } = input;
  let film, changed;
  if (action === "assemble") {
    const { data } = await api.post(workflowPath(project) + "/film/assemble", {
      json: { editing_node_id, allow_incomplete }, signal: ctx.signal,
    });
    ({ film, changed } = data);
    film = verifiedFilm(film);
  } else film = await checkFilm(ctx, project, editing_node_id);
  const state = ["final", "ready_to_export"].includes(film.state) ? "ready" : "partial";
  const nodes = film.editing_node_id ? [{ id: film.editing_node_id, type: "editing" }] : [];
  const data = details(project, { state, nodes, film, changed, warnings: film.problems.map((issue) => issue.message) });
  if (film.state === "ready_to_export") {
    data.next = [{ tool: "adcraft_export", arguments: { project_id: project.id, node_id: film.editing_node_id },
      why: "Render the checked timeline and inspect the export." }];
  } else if (film.missing_shot_numbers.length) {
    data.next = [{ tool: "adcraft_tasks", arguments: { project_id: project.id }, why: "Finish the missing shots." }];
  }
  return { summary: filmSummary(film), data };
}
