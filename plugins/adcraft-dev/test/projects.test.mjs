import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { createStateStore } from "../../adcraft/skills/adcraft/scripts/lib/state.mjs";
import {
  listProjects, newProject, projectRef, resolveProject, showCanvas, styles,
} from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";

const origin = "http://127.0.0.1:12345";

function context(api, web = api.origin) {
  let last = null;
  let shown = null;
  return {
    signal: new AbortController().signal,
    getApi: async () => api,
    getEndpoints: async () => ({ web, api: api.origin }),
    session: { project: null, lastNodeIds: [] },
    state: {
      async remember(key, { project, canvasOpened }) {
        assert.equal(key, api.origin);
        last = project;
        if (canvasOpened) shown = project.id;
      },
      canvasRecentlyOpened: async (key, id) => key === api.origin && id === shown,
      async project(key) {
        assert.equal(key, api.origin);
        return last;
      },
    },
  };
}

function fake(handle) {
  return context(new ApiClient({ origin, fetchImpl: async (url, options) => {
    const value = await handle(url, options);
    return value instanceof Response ? value : Response.json(value);
  } }));
}

function record(id, name = id, status = "active") {
  return { project_id: id, workflow_id: "wf_" + id, name, status };
}

function missing(status = 404) {
  return Response.json({ detail: { code: "project_not_found" } }, { status });
}

test("project summaries limit titles to one safe line without renaming the project", async () => {
  const name = "Cloud\n\u001b" + "茶".repeat(130);
  const ctx = fake(() => record("1", name));
  const { summary, data } = await newProject(ctx, { name, open: false });
  assert.equal(data.project.name, name);
  assert.equal(summary, "Created project “Cloud " + "茶".repeat(114) + "”.");
});

test("a damaged history does not hide the project that was just created", async () => {
  const ctx = fake(() => record("1", "Lemonade"));
  ctx.state.remember = async () => { throw new Error("damaged"); };
  const { data } = await newProject(ctx, { name: "Lemonade", open: false });
  assert.equal(data.project.id, "1");
  assert.equal(ctx.session.project.id, "1");
});

test("name search follows cursors in order, excludes trash, and stops at the requested count", async () => {
  const ctx = fake(({ pathname, searchParams }) => {
    assert.equal(pathname, "/api/v2/projects");
    assert.equal(searchParams.get("status"), "active");
    assert.equal(searchParams.has("query"), false);
    const cursor = searchParams.get("cursor");
    if (!cursor) {
      return { items: [record("1", "绿茶 A", "trashed"), record("2", "水"), record("3", "绿茶 A")], next_cursor: "+1" };
    }
    assert.equal(cursor, "+1");
    return { items: [record("4", "绿茶 aa"), record("5", "绿茶 ab")], next_cursor: "+2" };
  });
  const { data } = await listProjects(ctx, { query: "绿茶 a", limit: 2 });
  assert.deepEqual(data.projects.map(({ id }) => id), ["3", "4"]);
  assert.equal(data.projects[1].canvas_url, origin + "/workflow/4");
  assert.equal(data.warnings, undefined);
  assert.equal(await ctx.state.project(origin), null);
});

test("bounded searches explicitly disclose a partial scan", async () => {
  let pages = 0;
  const ctx = fake(() => ({ items: [record("1")], next_cursor: String(++pages) }));
  const result = await listProjects(ctx, { query: "not present" });
  assert.equal(pages, 10);
  assert.match(result.data.warnings[0], /Search stopped/);
  assert.match(result.summary, /missing/);
});

test("styles search both title and summary and forward category on each page", async () => {
  const ctx = fake(({ pathname, searchParams }) => {
    assert.equal(pathname, "/api/v2/video-skills");
    assert.equal(searchParams.get("category"), "film");
    const entry = { skill_id: "a", version: "3", category: "film", title: "Snow", summary: "ice" };
    if (!searchParams.has("cursor")) return { items: [entry], next_cursor: "next" };
    return { items: [{ ...entry, skill_id: "b", title: "Rain", summary: "snowfall" }] };
  });
  const { data } = await styles(ctx, { category: "film", query: "SNOW" });
  assert.deepEqual(data.styles.map(({ style_id }) => style_id), ["a", "b"]);
});

test("explicit id wins, 'last' uses persisted history, omission uses only the conversation", async () => {
  const ctx = fake(({ pathname }) => record(pathname.split("/").pop(), "New name"));
  await assert.rejects(resolveProject(ctx), { code: "no_project" });
  const first = await resolveProject(ctx, "one");
  assert.deepEqual(first, { id: "one", name: "New name", workflow_id: "wf_one", canvas_url: origin + "/workflow/one" });
  assert.deepEqual(ctx.session.project, first);
  assert.deepEqual(await ctx.state.project(origin), first);
  ctx.session.lastNodeIds = ["node_old"];
  await ctx.state.remember(origin, { project: { id: "two" } });
  assert.deepEqual(await resolveProject(ctx), first);
  assert.deepEqual(ctx.session.lastNodeIds, ["node_old"]);
  await ctx.state.remember(origin, { project: { id: "two" } });
  assert.equal((await resolveProject(ctx, "last")).id, "two");
  assert.deepEqual(ctx.session.lastNodeIds, []);
  assert.equal((await resolveProject(ctx, "three")).id, "three");
  assert.equal((await ctx.state.project(origin)).id, "three");
});

test("a resolved brand project says so", async () => {
  const ctx = fake(({ pathname }) => {
    const id = pathname.split("/").pop();
    return { ...record(id), mode: id === "brand" ? "brand" : "creation" };
  });
  assert.equal((await resolveProject(ctx, "brand")).mode, "brand");
  assert.equal((await resolveProject(ctx, "ordinary")).mode, undefined);
});

test("deleted and trashed projects fail explicitly and fall through silently when remembered", async () => {
  const ctx = fake(({ pathname }, { method, body }) => {
    if (method === "POST") return record("created", JSON.parse(body).name);
    if (pathname.endsWith("/trash")) return record("trash", "Old", "trashed");
    if (pathname.endsWith("/exists")) return record("exists");
    return missing();
  });
  await resolveProject(ctx, "exists");
  const create = { name: "苏打 水" };
  await assert.rejects(resolveProject(ctx, "trash", { create }), { code: "project_trashed" });
  await assert.rejects(resolveProject(ctx, "gone", { create }), { code: "project_not_found" });
  await ctx.state.remember(origin, { project: { id: "gone" } });
  assert.equal((await resolveProject(ctx, "last")).id, "exists");
  await ctx.state.remember(origin, { project: { id: "trash" } });
  ctx.session.project = { id: "gone" };
  await assert.rejects(resolveProject(ctx, "last"), { code: "no_project" });
  assert.equal(ctx.session.project, null);
  const project = await resolveProject(ctx, "last", { create });
  assert.equal(project.name, create.name);
  assert.equal((await ctx.state.project(origin)).id, "created");
});

test("transient failures and cancellations never create fallback projects", async () => {
  const ctx = fake((url, { method }) => {
    assert.equal(method, "GET");
    return Response.json({}, { status: 503 });
  });
  ctx.session.project = { id: "remembered" };
  await assert.rejects(resolveProject(ctx, undefined, { create: { name: "x" } }), { status: 503 });
  const api = new ApiClient({ origin, fetchImpl: async (url, { signal }) => signal.throwIfAborted() });
  const stopped = context(api);
  stopped.signal = AbortSignal.abort();
  await assert.rejects(listProjects(stopped, {}), { code: "cancelled" });
});

test("new projects require a known style and send the exact version with the creation request", async () => {
  const calls = [];
  const ctx = fake(({ pathname }, { method, body, headers }) => {
    if (pathname === "/api/v2/video-skills/missing") return missing();
    if (pathname === "/api/v2/video-skills/snow") return { skill_id: "snow", version: "2.1" };
    assert.equal(method, "POST");
    assert.equal(pathname, "/api/v2/projects");
    assert.ok(headers["idempotency-key"]);
    calls.push(JSON.parse(body));
    return { ...record("new"), active_style_skill: { skill_id: "snow", skill_version: "2.1" } };
  });
  ctx.openBrowser = async (url) => {
    assert.equal(url, origin + "/workflow/new");
    return { opened: false, reason: "No desktop." };
  };
  await assert.rejects(newProject(ctx, { name: "A", style_id: "missing" }), { code: "style_not_found", hint: /adcraft_styles/ });
  assert.equal(calls.length, 0);
  const { data } = await newProject(ctx, { name: "A", style_id: "snow" });
  assert.deepEqual(calls, [{ name: "A", description: "", mode: "creation", video_skill_id: "snow", video_skill_version: "2.1" }]);
  assert.equal(data.project.name, "A");
  assert.deepEqual(data.warnings, ["No desktop."]);
  assert.equal((await ctx.state.project(origin)).id, "new");
});

test("a concurrent style change is left intact and the new project is still available", async () => {
  const calls = [];
  const ctx = fake(({ pathname }) => {
    calls.push(pathname);
    if (pathname.endsWith("/snow")) return { skill_id: "snow", version: "2.1" };
    if (pathname.endsWith("/projects")) return { ...record("new"), active_style_skill_run_id: "original" };
    return { active_style_skill: { skill_run_id: "changed" } };
  });
  const { data } = await newProject(ctx, { name: "A", style_id: "snow", open: false });
  assert.equal(data.state, "partial");
  assert.equal(data.project.id, "new");
  assert.equal(calls.length, 3);
});

test("a canvas opens once per project unless the user asks again, and a failed launch is retried", async () => {
  const ctx = context({ origin });
  const opened = [];
  let desktop = false;
  ctx.openBrowser = async (url) => {
    opened.push(url);
    return desktop ? { opened: true } : { opened: false, reason: "No desktop." };
  };
  const [one, two] = await Promise.all(["one", "two"].map((id) => projectRef(ctx, { projectId: id, workflowId: id, name: id })));
  assert.deepEqual(await showCanvas(ctx, one), ["No desktop."]);
  desktop = true;
  for (const [project, options] of [[one], [one], [one, { again: true }], [one], [two], [two]]) {
    assert.deepEqual(await showCanvas(ctx, project, options), []);
  }
  assert.deepEqual(opened.map((url) => url.slice(-3)), ["one", "one", "one", "two"]);
  assert.match((await showCanvas(ctx, { ...one, canvas_url: null }))[0], /web app/);
});

test("an API-only project does not point the browser to an API route", async () => {
  const ctx = context({ origin }, null);
  assert.equal((await projectRef(ctx, { projectId: "x", workflowId: "w", name: "n" })).canvas_url, null);
});

async function canvasFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-canvas-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = context({ origin });
  const project = await projectRef(ctx, { projectId: "one", workflowId: "wf_one", name: "One" });
  ctx.config = { dir };
  ctx.state = createStateStore(ctx.config);
  ctx.session.project = project;
  await ctx.state.remember(origin, { project, lastNodeIds: ["node_one"] });
  return { ctx, project, file: join(dir, "state.json") };
}

test("concurrent callers share the launch and the next session honors the one-hour window", async (t) => {
  const { ctx, project, file } = await canvasFixture(t);
  let opens = 0;
  ctx.openBrowser = async () => {
    opens++;
    await delay(40);
    return { opened: true };
  };
  const other = { ...ctx, state: createStateStore(ctx.config) };
  assert.deepEqual(await Promise.all([showCanvas(ctx, project), showCanvas(other, project)]), [[], []]);
  assert.equal(opens, 1);
  assert.deepEqual(await other.state.lastNodeIds(origin), ["node_one"]);
  const saved = JSON.parse(await readFile(file, "utf8"));
  for (const [minutes, expected] of [[59, 1], [61, 2]]) {
    saved.origins[origin].canvases[project.id] = new Date(Date.now() - minutes * 60_000).toISOString();
    await writeFile(file, JSON.stringify(saved));
    assert.deepEqual(await showCanvas(other, project), []);
    assert.equal(opens, expected);
  }
});

test("returning to an open canvas after another project does not launch another tab", async (t) => {
  const { ctx, project } = await canvasFixture(t);
  const next = await projectRef(ctx, { projectId: "two", workflowId: "wf_two", name: "Two" });
  const opened = [];
  ctx.openBrowser = async (url) => {
    opened.push(url);
    return { opened: true };
  };
  const other = { ...ctx, state: createStateStore(ctx.config), session: { project: next, lastNodeIds: [] } };
  for (const [host, selected] of [[ctx, project], [other, next], [ctx, project]]) {
    await host.state.remember(origin, { project: selected });
    assert.deepEqual(await showCanvas(host, selected), []);
  }
  assert.deepEqual(opened, [project.canvas_url, next.canvas_url]);
});

test("a slow browser launch cannot replace a newer remembered project or clear its nodes", async (t) => {
  const { ctx, project } = await canvasFixture(t);
  const next = await projectRef(ctx, { projectId: "two", workflowId: "wf_two", name: "Two" });
  const other = createStateStore(ctx.config);
  ctx.openBrowser = async () => {
    await other.remember(origin, { project: next, lastNodeIds: ["node_two"] });
    return { opened: true };
  };
  assert.deepEqual(await showCanvas(ctx, project), []);
  assert.deepEqual(await other.project(origin), next);
  assert.deepEqual(await other.lastNodeIds(origin), ["node_two"]);
  assert.equal(await other.canvasRecentlyOpened(origin, next.id), false);
  assert.equal(await other.canvasRecentlyOpened(origin, project.id), true);
});

test("an unreadable history cannot turn showing an existing canvas into a failed operation", async (t) => {
  const { ctx, project, file } = await canvasFixture(t);
  await writeFile(file, "{bad history");
  let opens = 0;
  ctx.openBrowser = async () => {
    opens++;
    return { opened: true };
  };
  assert.deepEqual(await showCanvas(ctx, project), []);
  assert.equal(opens, 1);
  assert.equal(await readFile(file, "utf8"), "{bad history");
});

test("a cancelled display request never launches the browser or records an open", async (t) => {
  const { ctx, project } = await canvasFixture(t);
  ctx.signal = AbortSignal.abort();
  ctx.openBrowser = () => assert.fail("cancelled launch");
  await assert.rejects(showCanvas(ctx, project), { code: "cancelled" });
  assert.equal(await ctx.state.canvasRecentlyOpened(origin, project.id), false);
});

test("cancellation during a launch is propagated and leaves the canvas eligible for retry", async (t) => {
  const { ctx, project } = await canvasFixture(t);
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.openBrowser = async () => {
    controller.abort();
    return { opened: false, reason: "Opening the browser was cancelled." };
  };
  await assert.rejects(showCanvas(ctx, project), { code: "cancelled" });
  assert.equal(await ctx.state.canvasRecentlyOpened(origin, project.id), false);
});

const testUrl = process.env.ADCRAFT_TEST_URL;
test("live styled project is empty, listed and skipped once trashed", { skip: !testUrl }, async (t) => {
  const api = new ApiClient({ origin: testUrl });
  const ctx = context(api);
  const { data: catalog } = await styles(ctx, { limit: 50 });
  const selected = catalog.styles.find((style) => style.style_id !== "platform-default");
  assert.ok(selected);
  const name = ("测试 绿茶  " + randomUUID() + " 长标题".repeat(32)).slice(0, 120);
  const { data } = await newProject(ctx, { name, style_id: selected.style_id, open: false });
  assert.equal(data.state, "ready");
  const { id, workflow_id } = data.project;
  const { data: workflow } = await api.get("/api/v2/workflows/" + workflow_id);
  assert.equal(workflow.active_style_skill.skill_id, selected.style_id);
  assert.equal(workflow.active_style_skill.skill_version, selected.version);
  assert.deepEqual(workflow.nodes, []);
  assert.equal((await resolveProject(ctx, "last")).name, name);
  assert.equal((await listProjects(ctx, { query: name })).data.projects[0].id, id);
  const path = "/api/v2/projects/" + id;
  const { etag } = await api.get(path);
  await api.request("DELETE", path, { ifMatch: etag });
  await assert.rejects(resolveProject(ctx, id), { code: "project_trashed" });
  await assert.rejects(resolveProject(ctx, "last"), { code: "no_project" });
  await assert.rejects(resolveProject(ctx, "proj_" + randomUUID()), { code: "project_not_found" });
  assert.deepEqual((await listProjects(ctx, { query: name })).data.projects, []);
  t.diagnostic(JSON.stringify({ id, style_id: selected.style_id, version: selected.version, name_length: name.length, trashed: true }));
});
