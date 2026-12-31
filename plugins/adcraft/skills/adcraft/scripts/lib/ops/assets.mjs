import path from "node:path";

import { AdcraftError } from "../errors.mjs";
import { projectWork, readReport } from "../codex-folder.mjs";
import { saveMedia } from "../media.mjs";
import { sanitizeTitle } from "../title.mjs";
import { loadWorkflow, mutateWorkflow } from "../workflow.mjs";
import { mediaUrl, summarizeNodes } from "./canvas.mjs";
import { checkFilm, filmSummary, projectState, usesCodex } from "./executor.mjs";
import { edited } from "./film.mjs";
import { resolveProject } from "./projects.mjs";
import { resolveReferences } from "./references.mjs";

// Match the web app's createReadySourceNode and sourceAssetStructuredContent.
function sourceContent(ref, asset) {
  if (ref.media_type !== "audio") return {};
  return {
    music_summary: ref.title,
    duration_seconds: Math.max(0.1, asset?.duration_seconds ?? 30),
    pace: "Moderate",
    energy_curve: "Balanced progression supporting the advertisement",
    instrumentation: "Contemporary instrumental arrangement",
    mood: "Cinematic and brand appropriate",
    instrumental_only: true,
    no_vocals: true,
  };
}

function nextPosition(nodes) {
  // The widest canvas card is 360 units. Leave the same 68-unit gap as nodeGeometry.ts.
  let x = 180;
  for (const { position } of nodes) x = Math.max(x, position.x + 360 + 68);
  return { x, y: 160 };
}

async function addSource(ctx, api, project, ref) {
  return mutateWorkflow(api, project.workflow_id, async ({ workflow, etag }) => {
    const asset = workflow.assets.find((item) => item.asset_id === ref.asset_id);
    const { data } = await api.post(`/api/v2/workflows/${encodeURIComponent(project.workflow_id)}/nodes`, {
      ifMatch: etag,
      signal: ctx.signal,
      json: {
        node_type: ref.media_type,
        creative_role: `general_${ref.media_type}`,
        role_contract_version: "ad-media-role-v2",
        title: ref.title,
        structured_content: sourceContent(ref, asset),
        position: nextPosition(workflow.nodes),
        source_asset_id: ref.asset_id,
      },
    });
    return data.node;
  });
}

export async function upload(ctx, { project_id, paths, place_on_canvas = true }) {
  const absolute = paths.map((file) => {
    if (!ctx.cwd && !path.isAbsolute(file)) {
      throw new AdcraftError("invalid_path", "Use absolute file paths when the working folder is unknown.");
    }
    return path.resolve(ctx.cwd || "", file);
  });
  const project = await resolveProject(ctx, project_id);
  const api = await ctx.getApi();
  const assets = await resolveReferences(ctx, project, absolute);
  const created = [];
  const warnings = [];
  if (place_on_canvas) {
    for (const ref of assets) {
      try {
        created.push(await addSource(ctx, api, project, ref));
      } catch (error) {
        if (!(error instanceof AdcraftError) || error.code === "cancelled" || ctx.signal?.aborted) throw error;
        warnings.push(`Could not place “${ref.title}”. Use Add node in Project Assets. ${error.message}`);
      }
    }
    if (created.length) {
      ctx.session.lastNodeIds = created.map((node) => node.node_id);
      await ctx.state.remember(api.origin, { project, lastNodeIds: ctx.session.lastNodeIds });
    }
  }
  const nodes = summarizeNodes({ nodes: created }, null, { endpoints: await ctx.getEndpoints() });
  const placed = place_on_canvas ? ` Added ${nodes.length} to the canvas.` : "";
  return {
    summary: `${assets.length} file${assets.length === 1 ? " is" : "s are"} available in “${sanitizeTitle(project.name)}”.${placed}`,
    data: { state: warnings.length ? "partial" : "ready", project, assets, nodes, ...(warnings.length && { warnings }) },
  };
}

async function selectResults(ctx, api, project, { node_ids, asset_ids }, zh) {
  const { workflow } = await loadWorkflow(api, project.workflow_id);
  const endpoints = await ctx.getEndpoints();
  const assets = new Map(workflow.assets.map((asset) => [asset.asset_id, asset]));
  if (asset_ids?.length) {
    // Unplaced uploads do not appear in workflow.assets.
    const { data } = await api.get(`/api/v2/workflows/${encodeURIComponent(project.workflow_id)}/assets`, {
      signal: ctx.signal,
    });
    for (const asset of data.assets) assets.set(asset.asset_id, asset);
  }
  const all = node_ids === undefined && asset_ids === undefined;
  const selected = summarizeNodes(workflow, null, {
    nodeIds: all ? undefined : node_ids ?? [],
    endpoints,
  });
  const codex = selected.some((node) => node.type === "editing") && usesCodex(await projectState(ctx, project));
  const nodes = [];
  const results = new Map();
  const warnings = [];
  const notes = [];
  // An editing node's output is the automatic render, even after the user edits the cut.
  async function replaceByHandCut(node) {
    const title = sanitizeTitle(node.title);
    if (!codex) {
      const source = workflow.nodes.find((item) => item.node_id === node.id);
      if (node.asset_id && edited(source)) {
        notes.push(`“${title}” is the automatic timeline. It does not include changes made in the editor.`);
      }
      return;
    }
    const film = await checkFilm(ctx, project, node.id);
    if (!film.hand_cut) return;
    const { export_asset_id: id, export_is_current: current } = film.hand_cut;
    for (const key of ["asset_id", "asset_version_id", "media_url"]) delete node[key];
    if (!current || !id) return filmSummary(film, zh);
    Object.assign(node, { status: "ready", asset_id: id, media_url: mediaUrl(endpoints, id) });
    notes.push(zh ? `《${title}》是手动剪辑，AdCraft 未核对。` : `“${title}” is the hand-made cut, not checked by AdCraft.`);
  }
  function include(id, version, title, mediaType, node) {
    const key = id + "@" + version;
    if (!results.has(key)) {
      const asset = assets.get(id);
      results.set(key, {
        assetId: id, versionId: version, title, mediaType, nodes: [],
        expectedBytes: asset?.version_id === version ? asset?.size_bytes : undefined,
      });
    }
    if (node) results.get(key).nodes.push(node);
  }
  for (const node of selected) {
    const unexported = node.type === "editing" && await replaceByHandCut(node);
    if (!node.asset_id) {
      if (unexported) warnings.push(unexported);
      else if (!all) warnings.push(`No finished media for ${node.title || node.id}. ${node.error ?? "Check adcraft_canvas."}`);
      continue;
    }
    const asset = assets.get(node.asset_id);
    node.asset_version_id ??= asset?.version_id;
    const mediaType = asset?.media_type ?? (node.type === "editing" ? "video" : node.type);
    include(node.asset_id, node.asset_version_id, node.title, mediaType, node);
    nodes.push(node);
  }
  for (const id of new Set(asset_ids)) {
    const asset = assets.get(id);
    if (!asset || asset.status !== "ready") {
      warnings.push(`Asset ${id} is missing or unavailable in this project.`);
      continue;
    }
    include(id, asset.version_id, asset.display_name, asset.media_type);
  }
  return { nodes, results, warnings, notes };
}

export async function save(ctx, input) {
  const project = await resolveProject(ctx, input.project_id);
  const api = await ctx.getApi();
  const zh = (await readReport(projectWork(ctx, api, project)))?.language === "zh";
  const { nodes, results, warnings, notes } = await selectResults(ctx, api, project, input, zh);
  if (!results.size) {
    throw new AdcraftError("no_ready_media", warnings[0] || "This project has no finished media to save.", {
      hint: "Check adcraft_canvas for ready results or specify an uploaded asset_id.", details: { warnings },
    });
  }
  const files = [];
  const usedPaths = new Set();
  let failure;
  for (const { nodes: sources, ...asset } of results.values()) {
    try {
      const file = await saveMedia(ctx, {
        ...asset, project, outputDir: input.output_dir, overwrite: input.overwrite, usedPaths,
      });
      for (const node of sources) node.saved_to = file.path;
      files.push({ ...file, asset_id: asset.assetId, asset_version_id: asset.versionId });
    } catch (error) {
      if (!(error instanceof AdcraftError) || error.code === "cancelled" || ctx.signal?.aborted) throw error;
      failure ??= error;
      warnings.push(`Could not save “${asset.title}”. ${error.message}`);
    }
  }
  if (!files.length) throw failure;
  const name = sanitizeTitle(project.name);
  const issues = [...warnings, ...notes];
  const summary = [zh ? `已从《${name}》保存 ${files.length} 个文件。` : `Saved ${files.length} file${files.length === 1 ? "" : "s"} from “${name}”.`];
  if (warnings.length) summary.push(zh ? "部分结果暂不可用。" : "Some results were unavailable.");
  return {
    summary: [...summary, ...notes].join(zh ? "" : " "),
    data: { state: issues.length ? "partial" : "ready", project, nodes, files, ...(issues.length && { warnings: issues }) },
  };
}
