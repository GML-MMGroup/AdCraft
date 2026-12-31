import { setTimeout as sleep } from "node:timers/promises";

import { AdcraftError, toAdcraftError } from "../errors.mjs";
import { newIdempotencyKey } from "../http.mjs";
import { saveMedia } from "../media.mjs";
import { DEFAULT_WAIT_SECONDS } from "../tools.mjs";
import { mutateWorkflow } from "../workflow.mjs";
import { projectWork, readReport } from "../codex-folder.mjs";
import { sanitizeTitle } from "../title.mjs";
import { checkFilm, filmGuidance, filmSummary, projectState, usesCodex } from "./executor.mjs";
import { resolveProject } from "./projects.mjs";

function editingNode(workflow, id) {
  const choices = workflow.nodes.filter((n) => n.node_type === "editing" && (!id || n.node_id === id));
  if (!choices.length) {
    throw new AdcraftError("editing_node_not_found", id ? `No editing node matches ${id}.` : "There is no editing node.", {
      hint: "Check adcraft_canvas. Add an editing node and connect the video clips before exporting.",
    });
  }
  if (choices.length > 1) {
    throw new AdcraftError("editing_node_ambiguous", "This project has several editing nodes.", {
      hint: "Pass node_id for the timeline to export.",
      details: { nodes: choices.map(({ node_id, title }) => ({ id: node_id, title })) },
    });
  }
  return choices[0];
}

const problems = {
  source_not_ready: "is still pending",
  source_failed: "failed to render",
  omitted_no_output: "has no output",
  source_output_unavailable: "has no readable output",
  source_media_invalid: "has invalid media or trim points",
};

function checkInputs(workflow, node, manifest) {
  const preview = node.structured_content.preview;
  const videos = manifest.video_entries.filter((entry) => entry.enabled !== false);
  const missing = [];
  if (!videos.length) missing.push("The timeline has no enabled video clips");
  const entries = [...videos];
  if (manifest.bgm && manifest.bgm.enabled !== false) entries.push(manifest.bgm);
  for (const entry of entries) {
    const id = entry.binding_id || entry.asset_id;
    const audio = entry === manifest.bgm;
    const clip = preview?.clips?.find((item) => item.reference_id === id);
    const availability = audio ? preview?.bgm_availability : clip?.availability;
    // The server checks trim points and resolves unplaced assets in its timeline preview.
    // A new generation attempt can be pending while the previous output remains usable.
    if (availability === "available") continue;
    const binding = workflow.bindings.find((item) => item.binding_id === entry.binding_id);
    const sourceId = clip?.node_id || binding?.source.source_node_id;
    const source = workflow.nodes.find((item) => item.node_id === sourceId);
    const asset = workflow.assets.find((item) => item.asset_id === (entry.asset_id || source?.output_asset_id));
    const label = source ? `“${source.title}” (${sourceId}, ${source.status})` : id;
    let reason = problems[clip?.warning];
    if (!reason && availability) reason = availability === "failed" ? "failed to render" : "is still pending";
    if (!reason && entry.binding_id && !source) reason = "is missing its source node";
    if (!reason && source && !source.output_asset_id) reason = "has no output";
    if (!reason && !source && !asset) reason = "is missing";
    if (!reason && asset && (asset.status !== "ready" || asset.media_type !== (audio ? "audio" : "video"))) {
      reason = "has no usable media";
    }
    if (reason) missing.push(`${audio ? "Audio" : "Clip"} ${label} ${reason}`);
  }
  if (missing.length) {
    throw new AdcraftError("editing_not_ready", `Cannot export “${node.title}”. ${missing.join(". ")}.`, {
      hint: "Check the timeline, finish or reconnect the listed media, then export again.",
      details: { missing_inputs: missing },
    });
  }
}

const running = (item) => item?.status === "queued" || item?.status === "exporting";

export function edited(node) {
  const timeline = node.parameters?.cutia_editor_v1;
  return timeline != null && timeline.automatic !== true;
}

async function startExport(ctx, api, project, nodeId, checkCut) {
  const key = newIdempotencyKey("export");
  return mutateWorkflow(api, project.workflow_id, async ({ workflow }) => {
    const node = editingNode(workflow, nodeId);
    if (checkCut) {
      const film = await checkFilm(ctx, project, node.node_id);
      if (film.hand_cut) return { node, film };
    }
    const path = `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}/nodes/${encodeURIComponent(node.node_id)}`;
    const { manifest, active_export: active } = node.structured_content;
    if (running(active)) return { node, path, job: active };
    if (!Number.isInteger(manifest?.manifest_revision) || manifest.manifest_revision < 1) {
      throw new AdcraftError("editing_manifest_invalid", "Open the editing node and save its timeline before exporting.");
    }
    checkInputs(workflow, node, manifest);
    try {
      const { data: job } = await api.post(path + "/export", {
        json: { expected_manifest_revision: manifest.manifest_revision, availability_policy: "use_ready_inputs" },
        idempotencyKey: key, signal: ctx.signal,
      });
      return { node, path, job };
    } catch (error) {
      if (error.code === "editing_export_already_active") {
        const { data } = await api.get(path, { signal: ctx.signal });
        const job = data.structured_content.active_export;
        if (running(job)) return { node: data, path, job };
      }
      if (error.code === "no_exportable_media") {
        throw new AdcraftError("editing_not_ready", "The server could not read the selected clips.", {
          hint: "Check the source files and trim points in the editing node.", cause: error,
        });
      }
      throw error;
    }
  });
}

async function waitForExport(ctx, api, { node, job, path }, deadline) {
  for (;;) {
    if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "Stopped waiting for the film export.");
    let current;
    try {
      const response = await api.get(path, { signal: ctx.signal, timeoutMs: Math.max(1000, deadline - Date.now() + 1000) });
      current = response.data;
    } catch (error) {
      if (error.code === "timeout" && Date.now() >= deadline) return null;
      throw error;
    }
    const { active_export: active, last_successful_export: last } = current.structured_content;
    if (last?.export_id === job.export_id && last.status === "completed" && last.output_asset_id) {
      return { current, last };
    }
    // Failed or cancelled exports clear active_export and can leave an older result marked ready.
    if (!running(active) || active.export_id !== job.export_id || current.status === "failed") {
      const reason = active?.error?.message || current.error?.message || "The requested export stopped without a new film.";
      throw new AdcraftError("editing_export_failed", `Could not export “${node.title}”. ${reason}`, {
        hint: "Check the editing timeline and its source media, then try again.",
      });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    ctx.progress(`Exporting “${node.title}”.`);
    try {
      await sleep(Math.min(1200, remaining), undefined, { signal: ctx.signal ?? undefined });
    } catch (error) {
      throw toAdcraftError(error);
    }
  }
}

async function saveVideo(ctx, api, project, node, assetId, versionId, outputDir) {
  const file = await saveMedia(ctx, {
    assetId, versionId, mediaType: "video", project, title: node.title, outputDir, overwrite: false,
  });
  const url = new URL(`/api/v2/assets/${encodeURIComponent(assetId)}/content`, api.origin);
  if (versionId) url.searchParams.set("v", versionId);
  Object.assign(node, { status: "ready", asset_id: assetId, saved_to: file.path, media_url: url.href });
  if (versionId) node.asset_version_id = versionId;
  return { bytes: file.bytes, mime_type: file.mime_type };
}

async function handCut(ctx, api, project, node, film, zh, outputDir) {
  const { summary, data } = filmGuidance(project, film, zh);
  const { export_asset_id, export_is_current } = film.hand_cut;
  if (!export_is_current || !export_asset_id) return { summary, data };
  const file = await saveVideo(ctx, api, project, node, export_asset_id, undefined, outputDir);
  return {
    summary: zh ? "已保存手动剪辑，AdCraft 未核对。" : "Saved the hand-made cut, not checked by AdCraft.",
    data: { ...data, ...file, film_state: "preview", nodes: [node], next: [] },
  };
}

export async function exportFilm(ctx, input) {
  const deadline = Date.now() + (input.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
  const project = await resolveProject(ctx, input.project_id);
  const api = await ctx.getApi();
  const state = await projectState(ctx, project);
  const codex = usesCodex(state);
  const zh = codex && (await readReport(projectWork(ctx, api, project)))?.language === "zh";
  let started;
  try {
    started = await startExport(ctx, api, project, input.node_id, codex && !input.automatic);
  } catch (error) {
    if (codex && ["editing_not_ready", "editing_manifest_invalid"].includes(error.code)) {
      const film = await checkFilm(ctx, project, input.node_id);
      throw new AdcraftError(error.code, `${error.message} ${filmSummary(film, zh)}`, {
        details: { ...error.details, film }, hint: "Use adcraft_film to check and assemble the available shots.",
      });
    }
    throw error;
  }
  const { node, job } = started;
  const result = { id: node.node_id, type: "editing", role: node.creative_role, title: node.title, status: "working" };
  if (started.film) return handCut(ctx, api, project, result, started.film, zh, input.output_dir);
  const finished = await waitForExport(ctx, api, started, deadline);
  const warnings = (finished?.last.skipped_inputs ?? job.skipped_inputs ?? []).map((item) =>
    `Skipped ${item.node_id || item.reference_id}. The source ${problems[item.reason] || "is unavailable"}.`);
  const data = { project, nodes: [result], export_id: job.export_id, ...(warnings.length && { warnings }) };
  const excluded = zh ? "自动时间线不包含在编辑器中所做的修改。" : " The automatic timeline does not include changes made in the editor.";
  if (!finished) {
    const args = { project_id: project.id, node_id: node.node_id, wait_seconds: DEFAULT_WAIT_SECONDS };
    if (input.output_dir) args.output_dir = input.output_dir;
    if (input.automatic) args.automatic = true;
    const next = [{ tool: "adcraft_export", arguments: args, why: zh ? "等待导出完成并保存影片。" : "Wait for the export and save the film." }];
    const title = sanitizeTitle(node.title);
    const summary = zh ? `正在导出《${title}》。` : `Exporting “${title}”.`;
    return { summary: summary + (edited(node) ? excluded : ""), data: { ...data, state: "working", next } };
  }
  const { current, last } = finished;
  const version = current.output_asset_id === last.output_asset_id ? current.output_asset_version_id : null;
  const manual = edited(node) || edited(current);
  const save = () => saveVideo(ctx, api, project, result, last.output_asset_id, version, input.output_dir);
  if (!codex) {
    return {
      summary: `Saved the film “${sanitizeTitle(node.title)}”.` + (warnings.length ? " Some inputs were skipped." : "") + (manual ? excluded : ""),
      data: { ...data, state: warnings.length ? "partial" : "ready", ...await save() },
    };
  }
  try {
    data.film = await checkFilm(ctx, project, node.node_id, {
      export_id: job.export_id, version_id: version, asset_id: last.output_asset_id,
    });
    warnings.push(...data.film.problems.map((item) => item.message));
  } catch (error) {
    if (ctx.signal?.aborted || error.code === "cancelled") throw error;
    warnings.push(zh ? "尚未核实导出文件，请用 adcraft_film 检查。"
      : "The film could not be verified. Check it with adcraft_film before calling it final.");
  }
  if (data.film?.hand_cut && !input.automatic) return handCut(ctx, api, project, result, data.film, zh, input.output_dir);
  const file = await save();
  const omitted = manual || data.film?.hand_cut;
  const final = !omitted && data.film?.state === "final" && !data.film.exporting && !last.skipped_inputs?.length && !job.skipped_inputs?.length;
  data.film_state = final ? "final" : "preview";
  if (!final && !warnings.length) warnings.push(zh ? "尚未核实当前时间线的成片。" : "The timeline does not have a verified final export.");
  data.warnings = warnings;
  const title = sanitizeTitle(node.title);
  const summary = zh ? `已保存${final ? "成片" : "预览"}《${title}》。` : `Saved the ${final ? "final film" : "preview"} “${title}”.`;
  return {
    summary: summary + (omitted ? excluded : !final && data.film ? (zh ? "" : " ") + filmSummary(data.film, zh) : ""),
    data: { ...data, state: final ? "ready" : "partial", ...file },
  };
}
