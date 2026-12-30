import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { AdcraftError } from "../../adcraft/skills/adcraft/scripts/lib/errors.mjs";
import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { previewFor } from "../../adcraft/skills/adcraft/scripts/lib/media.mjs";
import { mutateWorkflow } from "../../adcraft/skills/adcraft/scripts/lib/workflow.mjs";
import { upload } from "../../adcraft/skills/adcraft/scripts/lib/ops/assets.mjs";
import { exportFilm } from "../../adcraft/skills/adcraft/scripts/lib/ops/film.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";

function context(api, cwd) {
  return {
    getApi: async () => api,
    getEndpoints: async () => ({ web: null, api: api.origin }),
    session: { project: null, lastNodeIds: [] },
    state: { remember: async () => {} },
    signal: new AbortController().signal,
    config: { outputDir: cwd },
    cwd,
    progress: () => {},
  };
}

function timeline(content = {}) {
  return {
    node_id: "node_edit", node_type: "editing", creative_role: "editing", title: "Timeline", status: "draft",
    structured_content: {
      manifest: { manifest_revision: 1, video_entries: [{ asset_id: "asset_clip" }] },
      ...content,
    },
  };
}

function fake(nodes, { bindings = [], current = nodes[0] } = {}) {
  const assets = [{ asset_id: "asset_clip", media_type: "video", status: "ready" }];
  const api = {
    posts: [],
    async get(path) {
      if (path.endsWith("/codex")) throw new AdcraftError("http_404", "Not found", { status: 404 });
      if (path.endsWith("/projects/proj_1")) {
        return { data: { project_id: "proj_1", workflow_id: "wf_1", name: "Film", status: "active" } };
      }
      if (path.endsWith("/workflows/wf_1")) return { data: { nodes, bindings, assets } };
      if (path.endsWith("/nodes/node_edit")) return { data: current };
      assert.fail("Unexpected GET " + path);
    },
    async post(path, options) {
      this.posts.push({ path, ...options });
      return { data: { export_id: "export_new", status: "queued" } };
    },
  };
  return { ctx: context(api), api };
}

const input = { project_id: "proj_1", wait_seconds: 0 };

test("missing or ambiguous editing node needs a precise selection", async () => {
  await assert.rejects(exportFilm(fake([]).ctx, input), { code: "editing_node_not_found" });
  const other = { ...timeline(), node_id: "node_other" };
  const { ctx } = fake([timeline(), other]);
  await assert.rejects(exportFilm(ctx, input), { code: "editing_node_ambiguous" });
  await assert.rejects(exportFilm(ctx, { ...input, node_id: "node_missing" }), { code: "editing_node_not_found" });
});

test("an unfinished clip blocks even a partially usable timeline and identifies the source", async () => {
  const edit = timeline({
    manifest: { manifest_revision: 1, video_entries: [{ asset_id: "asset_clip" }, { binding_id: "bind_wait" }] },
  });
  const video = { node_id: "node_video", node_type: "video", title: "Coffee shot", status: "working" };
  const { ctx, api } = fake([edit, video], { bindings: [{
    binding_id: "bind_wait", target_node_id: "node_edit", input_role: "video_reference",
    source: { kind: "node_output", source_node_id: "node_video" },
  }] });
  await assert.rejects(exportFilm(ctx, input), { code: "editing_not_ready", message: /Coffee shot.*node_video.*working/ });
  assert.equal(api.posts.length, 0);
});

test("canonical preview catches invalid trims even on a ready asset", async () => {
  const edit = timeline({
    preview: { clips: [{ reference_id: "asset_clip", warning: "source_media_invalid", availability: "pending" }] },
  });
  await assert.rejects(exportFilm(fake([edit]).ctx, input), { code: "editing_not_ready", message: /asset_clip.*trim/ });
});

const old = { export_id: "export_old", status: "completed", output_asset_id: "asset_old" };
const active = { export_id: "export_new", status: "exporting" };

test("join an active export without saving an older success, and keep the requested folder", async () => {
  const { ctx, api } = fake([timeline({ active_export: active, last_successful_export: old })]);
  const result = await exportFilm(ctx, { ...input, output_dir: "Cut" });
  assert.equal(result.data.state, "working");
  assert.equal(result.data.export_id, "export_new");
  assert.equal(result.data.next[0].arguments.output_dir, "Cut");
  assert.equal(api.posts.length, 0);
});

test("the server can clear a failed export and restore an older ready result", async () => {
  const current = { ...timeline({ last_successful_export: old }), status: "ready" };
  const { ctx, api } = fake([timeline()], { current });
  await assert.rejects(exportFilm(ctx, input), { code: "editing_export_failed" });
  assert.equal(api.posts[0].json.expected_manifest_revision, 1);
  assert.ok(api.posts[0].idempotencyKey);
});

test("abort interrupts the polling delay", async () => {
  const { ctx } = fake([timeline({ active_export: active })]);
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.progress = () => controller.abort();
  await assert.rejects(exportFilm(ctx, { ...input, wait_seconds: 30 }), { code: "cancelled" });
});

const origin = process.env.ADCRAFT_TEST_URL;
test("live empty timeline, then render an unplaced MP4 and save the actual exported bytes", {
  skip: !origin, timeout: 180_000,
}, async (t) => {
  const api = new ApiClient({ origin });
  const dir = await mkdtemp(join(tmpdir(), "adcraft film "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = context(api, dir);
  const { data: { project } } = await newProject(ctx, { name: "电影 导出测试", open: false });
  const nodes = "/api/v2/workflows/" + project.workflow_id + "/nodes";
  const { data: { node } } = await mutateWorkflow(api, project.workflow_id, ({ etag }) => api.post(nodes, {
    json: { node_type: "editing", creative_role: "editing", title: "最终 电影", position: { x: 0, y: 0 } },
    ifMatch: etag,
  }));
  await assert.rejects(exportFilm(ctx, { wait_seconds: 0 }), { code: "editing_not_ready", message: /no enabled video/ });

  const clip = join(dir, "蓝色 片段.mp4");
  execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=64x64:d=1", "-c:v", "libx264", clip,
  ], { windowsHide: true });
  const { data: { assets } } = await upload(ctx, { paths: [clip], place_on_canvas: false });
  const video_entries = [{ asset_id: assets[0].asset_id }];
  await mutateWorkflow(api, project.workflow_id, ({ etag }) => api.patch(nodes + "/" + node.node_id, {
    json: { structured_content: { manifest: { video_entries, timeline_duration_seconds: 1 } } }, ifMatch: etag,
  }));
  const { data } = await exportFilm(ctx, { node_id: node.node_id, wait_seconds: 25, output_dir: "完成" });
  assert.equal(data.state, "ready");
  const [film] = data.nodes;
  const bytes = await readFile(film.saved_to);
  assert.equal(basename(film.saved_to), "最终 电影.mp4");
  assert.equal(bytes.length, data.bytes);
  assert.equal(data.mime_type, "video/mp4");
  assert.ok(film.asset_version_id);
  const original = await api.get("/api/v2/assets/" + film.asset_id + "/content", {
    query: { v: film.asset_version_id }, as: "bytes",
  });
  assert.deepEqual(bytes, original.data);
  const poster = await previewFor(ctx, { assetId: film.asset_id, versionId: film.asset_version_id, mediaType: "video" });
  assert.equal(poster?.mimeType, "image/jpeg");
  const duration = execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", film.saved_to,
  ], { windowsHide: true, encoding: "utf8" });
  assert.ok(Math.abs(Number(duration) - 1) < 0.1);
  t.diagnostic(JSON.stringify({
    project: project.id, export_id: data.export_id, bytes: bytes.length, seconds: Number(duration),
    file: basename(film.saved_to), poster_bytes: poster.data.length,
  }));
});
