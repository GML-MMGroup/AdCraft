import { join } from "node:path";

import { AdcraftError } from "../errors.mjs";
import { newIdempotencyKey } from "../http.mjs";
import { withFileLock } from "../state.mjs";
import { sanitizeTitle } from "../title.mjs";
import { mutateWorkflow } from "../workflow.mjs";

const MAX_PAGES = 10;
const PAGE_SIZE = 100;

export async function projectRef(ctx, { projectId, workflowId, name }) {
  const { web } = await ctx.getEndpoints();
  return {
    id: projectId,
    workflow_id: workflowId,
    name,
    canvas_url: web ? `${web}/workflow/${encodeURIComponent(projectId)}` : null,
  };
}

async function launchCanvas(ctx, project, again) {
  const { origin } = await ctx.getApi();
  if (!again && await ctx.state.canvasRecentlyOpened(origin, project.id).catch(() => false)) return [];
  ctx.signal?.throwIfAborted();
  const { opened, reason } = await ctx.openBrowser(project.canvas_url);
  ctx.signal?.throwIfAborted();
  if (!opened) return [reason || "Open the canvas address in your browser."];
  // A history write failure only costs an extra tab later.
  await ctx.state.remember(origin, { project, canvasOpened: true }).catch(() => {});
  return [];
}

/** Open the canvas unless it was opened within the past hour. Returns warnings for the user. */
export async function showCanvas(ctx, project, { again = false } = {}) {
  if (!project.canvas_url) return ["Only the AdCraft API is running. Start the web app to see the canvas."];
  try {
    ctx.signal?.throwIfAborted();
    const launch = () => launchCanvas(ctx, project, again);
    if (!ctx.config?.dir) return await launch();
    // Serialize the check and launch across hosts without holding the state writer lock.
    return await withFileLock(join(ctx.config.dir, "canvas-open"), launch, { signal: ctx.signal, timeoutMs: 3500 });
  } catch (error) {
    if (ctx.signal?.aborted || error.code === "cancelled") throw new AdcraftError("cancelled", "Opening was cancelled.");
    return ["Could not open the canvas. Open its link in your browser."];
  }
}

async function refFromRecord(ctx, { project_id, workflow_id, name, mode }) {
  const ref = await projectRef(ctx, { projectId: project_id, workflowId: workflow_id, name });
  // Brand projects ask their questions through routes of their own.
  return mode === "brand" ? { ...ref, mode } : ref;
}

// Neither catalog has server-side text search. Keep the server's sort order and bound sparse searches.
async function collect(ctx, path, filters, limit, matches) {
  const api = await ctx.getApi();
  const items = [];
  let cursor;
  let scanned = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data } = await api.get(path, { query: { ...filters, cursor, limit: PAGE_SIZE }, signal: ctx.signal });
    for (const item of data.items) {
      scanned++;
      if (matches(item)) items.push(item);
      if (items.length === limit) return { items };
    }
    cursor = data.next_cursor;
    if (!cursor) return { items };
  }
  return { items, warning: `Search stopped after ${scanned} records, so more matches may be missing.` };
}

export async function listProjects(ctx, { query = "", limit = 20 }) {
  const text = query.trim().toLowerCase();
  const matches = (item) => item.status !== "trashed" && !item.deleted_at &&
    (item.name.toLowerCase().includes(text) || item.project_id.toLowerCase() === text);
  const { items, warning } = await collect(ctx, "/api/v2/projects", { status: "active" }, limit, matches);
  const projects = await Promise.all(items.map(async (item) => ({
    ...await refFromRecord(ctx, item),
    updated_at: item.updated_at,
    mode: item.mode,
  })));
  return {
    summary: `Found ${projects.length} active project${projects.length === 1 ? "" : "s"}.${warning ? ` ${warning}` : ""}`,
    data: { state: "ready", projects, ...(warning && { warnings: [warning] }) },
  };
}

export async function styles(ctx, { query = "", category, limit = 20 }) {
  const text = query.trim().toLowerCase();
  const matches = (item) => item.title.toLowerCase().includes(text) || item.summary.toLowerCase().includes(text);
  const { items, warning } = await collect(ctx, "/api/v2/video-skills", { category }, limit, matches);
  const styles = items.map(({ skill_id, version, title, summary, category }) => ({
    style_id: skill_id, version, title, summary, category,
  }));
  return {
    summary: `Found ${styles.length} video style${styles.length === 1 ? "" : "s"}.${warning ? ` ${warning}` : ""}`,
    data: { state: "ready", styles, ...(warning && { warnings: [warning] }) },
  };
}

async function lookup(ctx, api, path, id) {
  if (!id || id === "." || id === ".." || id.includes("/")) return null;
  try {
    const { data } = await api.get(`${path}/${encodeURIComponent(id)}`, { signal: ctx.signal });
    return data;
  } catch (error) {
    if (error.status === 404 || error.status === 410) return null;
    throw error;
  }
}

async function findStyle(ctx, api, id) {
  const style = await lookup(ctx, api, "/api/v2/video-skills", id);
  if (style) return style;
  throw new AdcraftError("style_not_found", "That video style is unavailable.", {
    hint: "Use adcraft_styles to choose a valid style_id.",
  });
}

export async function remember(ctx, api, project) {
  if (ctx.session.project?.id !== project.id) ctx.session.lastNodeIds = [];
  ctx.session.project = project;
  // History only serves a later project_id "last". A failure here must not hide a project that exists.
  await ctx.state.remember(api.origin, { project }).catch(() => {});
  return project;
}

async function findProject(ctx, api, id, explicit) {
  const record = await lookup(ctx, api, "/api/v2/projects", id);
  if (record && record.status !== "trashed" && !record.deleted_at) return refFromRecord(ctx, record);
  if (!explicit) return null;
  if (record) {
    throw new AdcraftError("project_trashed", "That project is in the trash.", {
      hint: "Restore it in AdCraft or choose another project with adcraft_projects.",
    });
  }
  throw new AdcraftError("project_not_found", "That project could not be found. It may have been deleted.", {
    hint: "Use adcraft_projects to choose an existing project.",
  });
}

// Status must not change the conversation's project or another process's last project.
export async function projectForStatus(ctx, projectId) {
  if (!projectId) return ctx.session?.project ?? null;
  const api = await ctx.getApi();
  if (projectId === "last") return await ctx.state.project(api.origin) ?? ctx.session?.project ?? null;
  return findProject(ctx, api, projectId, true);
}

export async function resolveProject(ctx, projectId, { create } = {}) {
  const api = await ctx.getApi();
  if (projectId != null && projectId !== "last") {
    return remember(ctx, api, await findProject(ctx, api, projectId, true));
  }
  const last = projectId === "last" ? await ctx.state.project(api.origin) : null;
  for (const id of new Set([last?.id, ctx.session.project?.id])) {
    if (!id) continue;
    const project = await findProject(ctx, api, id, false);
    if (project) return remember(ctx, api, project);
    if (ctx.session.project?.id === id) {
      ctx.session.project = null;
      ctx.session.lastNodeIds = [];
    }
  }
  if (create) return (await newProject(ctx, { name: create.name, open: false })).data.project;
  throw new AdcraftError("no_project", "There is no current project.", {
    hint: 'Choose a project from adcraft_projects, use project_id "last", or create one with adcraft_new_project.',
  });
}

// Some servers always start with the platform default, even when the create request specifies a style.
// The initial skill run is a precondition so a later choice in the browser wins.
async function activateStyle(ctx, api, created, style) {
  const active = created.active_style_skill;
  if (active?.skill_id === style.skill_id && active.skill_version === style.version) return;
  const source = created.active_style_skill_run_id ?? active?.skill_run_id;
  if (!source) throw new AdcraftError("style_missing", "AdCraft did not return the initial project style.");
  const key = newIdempotencyKey("style");
  await mutateWorkflow(api, created.workflow_id, async ({ workflow }) => {
    if (workflow.active_style_skill?.skill_run_id !== source) {
      throw new AdcraftError("style_changed", "The project style changed during creation.");
    }
    await api.post(`/api/v2/workflows/${encodeURIComponent(workflow.workflow_id)}/skill-runs`, {
      json: { skill_id: style.skill_id, skill_version: style.version, source_skill_run_id: source },
      idempotencyKey: key,
      signal: ctx.signal,
    });
  });
}

export async function newProject(ctx, { name, description = "", style_id, open = true, request_key }) {
  const api = await ctx.getApi();
  const style = style_id == null ? null : await findStyle(ctx, api, style_id);
  const { data: created } = await api.post("/api/v2/projects", {
    json: {
      name,
      description,
      mode: "creation",
      ...(style && { video_skill_id: style.skill_id, video_skill_version: style.version }),
    },
    idempotencyKey: request_key ?? newIdempotencyKey("project"),
    signal: ctx.signal,
  });
  const project = await remember(ctx, api, await refFromRecord(ctx, { ...created, name }));
  ctx.session.accepted++;
  const warnings = [];
  let state = "ready";
  if (style) {
    try {
      await activateStyle(ctx, api, created, style);
    } catch (error) {
      if (error.code === "cancelled" || error.name === "AbortError" || ctx.signal?.aborted) throw error;
      state = "partial";
      warnings.push("The requested style could not be confirmed. Check the style on the new canvas.");
    }
  }
  if (open) warnings.push(...await showCanvas(ctx, project));
  return {
    summary: `Created project “${sanitizeTitle(name)}”.${state === "partial" ? " Check its style on the canvas." : ""}`,
    data: { state, project, ...(warnings.length > 0 && { warnings }) },
  };
}
