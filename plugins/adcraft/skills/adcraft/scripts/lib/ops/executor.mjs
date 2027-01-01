import { AdcraftError } from "../errors.mjs";
import { projectWork, readReport } from "../codex-folder.mjs";
import { assertAllowedOrigin } from "../http.mjs";
import { previewFor } from "../media.mjs";
import { resolveProject } from "./projects.mjs";

export const workflowPath = (project) => `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}`;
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
    // The nodes of one plan have no order of their own. People follow the shots, then the sound.
    const place = ({ task, queued }) => {
      const { shot_number, kind } = queued ?? task ?? {};
      return shot_number ?? (kind === "audio" ? 1e6 : 0);
    };
    data.nodes.sort((a, b) => place(a) - place(b));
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
  if (state?.provider_node_ids?.includes(id)) return "provider";
  return state?.nodes.find((node) => node.node_id === id)?.executor ?? state?.generation_executor ?? "provider";
}

export const usesCodex = state => state?.generation_executor === "codex" || state?.nodes.some(n => n.executor === "codex");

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

export async function changeNodeExecutor(ctx, project, node_id, executor, confirmCost = false) {
  const api = await ctx.getApi();
  return (await api.request("PUT", `${workflowPath(project)}/nodes/${encodeURIComponent(node_id)}/executor`, {
    json: { executor, confirm_provider_billing: confirmCost }, signal: ctx.signal,
  })).data;
}

async function workbench(ctx, projectId) {
  const api = await ctx.getApi();
  assertAllowedOrigin(api.origin);
  const project = await resolveProject(ctx, projectId);
  const state = await projectState(ctx, project);
  if (!state) throw updateRequired();
  return { api, project, state, zh: (await readReport(projectWork(ctx, api, project)))?.language === "zh" };
}

function details(project, fields) {
  return { state: "ready", project, nodes: [], pending: null, next: [], warnings: [], ...fields };
}

export async function executor(ctx, input) {
  const { node_id, executor: choice, confirm_cost = false } = input;
  if (!node_id && choice !== "provider") {
    throw new AdcraftError("node_required", "Use adcraft_takeover to switch a project to Codex. Only nodes can inherit.");
  }
  const { project, state, zh } = await workbench(ctx, input.project_id);
  const target = choice === "inherit" ? state.generation_executor : choice;
  if (target === "provider" && executorFor(state, node_id) === "codex" && !confirm_cost) {
    return {
      summary: zh ? "切换到模型服务可能产生费用。请先征得用户同意，当前设置未改变。"
        : "Ask the user before switching to the configured provider. It may charge the user's account. No change was made.",
      data: details(project, {
        state: "needs_confirmation", executor: "codex",
        next: [{ tool: "adcraft_executor", arguments: { project_id: project.id, node_id, executor: choice },
          why: zh ? "用户明确同意模型服务费用后再加上 confirm_cost。" : "Add confirm_cost only after the user explicitly accepts provider billing." }],
      }),
    };
  }
  const executor = node_id
    ? (await changeNodeExecutor(ctx, project, node_id, choice, target === "provider" && confirm_cost)).executor
    : (await changeProjectExecutor(ctx, project, choice, confirm_cost)).generation_executor;
  return {
    summary: zh ? `${node_id ? "此节点" : "此项目"}后续使用${executor === "codex" ? " Codex" : "模型服务"}，现有任务不变。`
      : `Future work on this ${node_id ? "node" : "project"} uses ${executor === "codex" ? "Codex" : "the provider"}. Existing tasks are unchanged.`,
    data: details(project, { node_id, choice, executor, nodes: node_id ? [{ id: node_id, executor }] : [] }),
  };
}

export async function versions(ctx, input) {
  const { node_id, version_id, action = "list", expected_current_version_id } = input;
  if (action !== "list" && !version_id) throw new AdcraftError("version_required", "Choose a version_id from adcraft_versions.");
  if (action === "restore" && !expected_current_version_id) {
    throw new AdcraftError("current_version_required", "List versions first. Pass the current id as expected_current_version_id.");
  }
  const { api, project, zh } = await workbench(ctx, input.project_id);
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
  if (action === "list") return { summary: zh ? `共 ${versions.length} 个版本。`
    : `Found ${versions.length} version${versions.length === 1 ? "" : "s"}.`, data };
  data.version = shown;
  if (action === "restore") data.changed = changed;
  const preview = await previewFor(ctx, {
    assetId: shown.asset_id, versionId: shown.version_id, mediaType: shown.kind, label: `Version ${shown.version_no}`,
  });
  const no = shown.version_no;
  const summary = action === "show" ? (zh ? `正在显示第 ${no} 版。` : `Showing version ${no}.`)
    : changed ? (zh ? `已恢复为第 ${no} 版。` : `Restored as version ${no}.`)
      : (zh ? "这已经是当前版本。" : "That version is already current.");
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

export function filmSummary(film, zh = false) {
  if (film.hand_cut) {
    const current = film.hand_cut.export_is_current && film.hand_cut.export_asset_id;
    const cut = current ? (zh ? "手动剪辑已有最新导出文件，可直接保存，AdCraft 未核对。" : "The current hand-made cut can be saved. AdCraft has not checked it.")
      : (zh ? "手动剪辑尚无最新导出文件。" : "The hand-made cut has no current export.");
    return cut + (zh ? "请在编辑器中导出，或明确要求导出不含手动修改的自动时间线。"
      : " Export in the editor or explicitly request the automatic timeline without those edits.");
  }
  if (film.exporting) return zh ? "正在导出，请稍候。" : "Exporting the film.";
  const label = zh ? {
    final: "成片", preview: "仅供预览", incomplete: "影片尚未完成", ready_to_export: "可以导出",
  }[film.state] : {
    final: "Final film", preview: "Preview only", incomplete: "Incomplete film", ready_to_export: "Ready to export",
  }[film.state];
  const target = film.target_seconds ?? film.planned_seconds;
  const issues = [zh ? `${label}。时间线 ${film.timeline_seconds} 秒，计划 ${target} 秒。`
    : `${label}. Timeline ${film.timeline_seconds}s of ${target}s.`];
  if (film.missing_shot_numbers.length) {
    const numbers = film.missing_shot_numbers.join(zh ? "、" : ", ");
    const plural = film.missing_shot_numbers.length > 1;
    issues.push(zh ? `缺少第 ${numbers} 镜。` : `Shot${plural ? "s" : ""} ${numbers} ${plural ? "are" : "is"} missing.`);
  }
  for (const code of new Set(film.problems.map(p => p.code))) {
    const warning = {
      voice_missing: zh ? "旁白尚未确认。" : "The voice track needs verification.",
      music_missing: zh ? "配乐尚未确认。" : "The music track needs verification.",
      sound_missing: zh ? "缺少声音。" : "Sound is missing.",
      clip_is_local_composition: zh ? "本地合成的视频仅供预览。" : "Locally composed clips are previews only.",
      clip_outdated: zh ? "部分视频使用了旧版关键帧。" : "Some clips use earlier keyframes.",
      export_outdated: zh ? "导出文件已过期。" : "The export is out of date.",
      export_length_wrong: zh ? "导出时长与计划不符。" : "The export length differs from the plan.",
    }[code];
    if (warning) issues.push(warning);
  }
  return issues.join(zh ? "" : " ");
}

export async function film(ctx, input) {
  const { api, project, zh } = await workbench(ctx, input.project_id);
  const { action = "check", editing_node_id, allow_incomplete = false } = input;
  let film, changed;
  if (action === "assemble") {
    try {
      const { data } = await api.post(workflowPath(project) + "/film/assemble", {
        json: { editing_node_id, allow_incomplete }, signal: ctx.signal,
      });
      ({ film, changed } = data);
    } catch (error) {
      if (error.code !== "film_shots_missing") throw error;
      const summary = filmSummary(await checkFilm(ctx, project, editing_node_id), zh);
      throw new AdcraftError(error.code, (zh ? "时间线未更新。" : "The timeline was not changed. ") + summary, {
        details: error.details, hint: "Finish these shots first. Use allow_incomplete only for a requested preview.",
      });
    }
    film = verifiedFilm(film);
  } else film = await checkFilm(ctx, project, editing_node_id);
  return filmGuidance(project, film, zh, changed);
}

export function filmGuidance(project, film, zh, changed) {
  const state = film.hand_cut ? "partial" : film.exporting ? "working" : ["final", "ready_to_export"].includes(film.state) ? "ready" : "partial";
  const nodes = film.editing_node_id ? [{ id: film.editing_node_id, type: "editing" }] : [];
  const data = details(project, { state, nodes, film, changed, warnings: film.problems.map((issue) => issue.message) });
  const blockers = film.problems.filter(issue => issue.severity === "blocking").map(issue => issue.code);
  // An old render may also have the wrong duration even when the cut is correct.
  const needsExport = film.state === "ready_to_export" || blockers.includes("export_outdated") || blockers.includes("export_missing");
  const canExport = film.editing_node_id && !film.missing_shot_numbers.length &&
    blockers.every(code => ["export_outdated", "export_missing", "export_length_wrong"].includes(code));
  if (film.hand_cut) {
    if (film.hand_cut.export_is_current && film.hand_cut.export_asset_id) {
      data.next = [{ tool: "adcraft_export", arguments: { project_id: project.id, node_id: film.editing_node_id },
        why: zh ? "保存编辑器导出的手动剪辑，AdCraft 未核对。" : "Save the hand-made cut from the editor, not checked by AdCraft." }];
    } else {
      data.state = "needs_input";
      data.pending = { question: zh ? "要在编辑器中导出手动剪辑，还是导出自动时间线？"
        : "Export the hand-made cut in the editor or use the automatic timeline?" };
    }
  } else if (film.missing_shot_numbers.length || blockers.includes("clip_missing")) {
    data.next = [{ tool: "adcraft_tasks", arguments: { project_id: project.id },
      why: zh ? "先补齐缺少的镜头。" : "Finish the missing shots." }];
  } else if (blockers.some(code => ["voice_missing", "music_missing", "sound_missing"].includes(code))) {
    data.next = [{ tool: "adcraft_tasks", arguments: { project_id: project.id },
      why: zh ? "先补齐所需的声音，核对混音。" : "Complete the required sound and check the mix." }];
  } else if (film.exporting || (needsExport && canExport)) {
    data.next = [{ tool: "adcraft_export", arguments: { project_id: project.id, node_id: film.editing_node_id },
      why: film.exporting ? (zh ? "等待本次导出完成并保存文件。" : "Wait for the current export and save it.")
        : (zh ? "导出并检查影片。" : "Render the checked timeline and inspect the export.") }];
  }
  return { summary: filmSummary(film, zh), data };
}
