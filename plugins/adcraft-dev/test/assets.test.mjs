import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { previewFor, saveMedia } from "../../adcraft/skills/adcraft/scripts/lib/media.mjs";
import { upload, save } from "../../adcraft/skills/adcraft/scripts/lib/ops/assets.mjs";
import { newProject } from "../../adcraft/skills/adcraft/scripts/lib/ops/projects.mjs";
import { resolveReferences } from "../../adcraft/skills/adcraft/scripts/lib/ops/references.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFUlEQVR4nGNg+P+fNDSqYVTD8NUAACHE/hB8pgd4AAAAAElFTkSuQmCC", "base64");

function silence() {
  const wav = Buffer.alloc(1644);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

async function context(t, api) {
  const cwd = await mkdtemp(join(tmpdir(), "adcraft assets "));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return {
    cwd, signal: new AbortController().signal, config: { outputDir: join(cwd, "out") },
    session: { project: null, lastNodeIds: [] },
    state: { async remember(origin, value) { this.latest = value; } },
    getApi: async () => api,
    getEndpoints: async () => ({ api: api.origin, web: api.origin }),
  };
}

test("a stale revision recomputes placement and a missing result does not discard a good save", async (t) => {
  const nodes = [];
  const assets = [];
  const requests = [];
  const ctx = await context(t, {
    origin: "http://127.0.0.1:12345",
    async get(path) {
      if (path.includes("/projects/")) return { data: { project_id: "proj_one", workflow_id: "wf", name: "Example" } };
      if (path.endsWith("/content")) return { data: new Response(png) };
      return { data: { nodes, assets }, etag: "rev" + nodes.length };
    },
    async post(path, { json, ifMatch }) {
      if (path.endsWith("/upload")) {
        const asset = {
          asset_id: "asset_one", version_id: "v1", display_name: "海报", media_type: "image", status: "ready",
        };
        assets.push(asset);
        return { data: { asset } };
      }
      requests.push(ifMatch);
      if (!nodes.length) {
        nodes.push({ node_id: "node_other", title: "Editing", position: json.position });
        throw Object.assign(new Error("conflict"), { code: "workflow_revision_conflict" });
      }
      assert.ok(json.position.x >= nodes[0].position.x + 360);
      assert.equal(json.source_asset_id, "asset_one");
      const node = {
        ...json, node_id: "node_one", output_asset_id: "asset_one", output_asset_version_id: "v1", status: "ready",
      };
      nodes.push(node);
      return { data: { node } };
    },
  });
  await writeFile(join(ctx.cwd, "海报.png"), png);
  const result = await upload(ctx, { project_id: "proj_one", paths: ["海报.png"] });
  assert.deepEqual(requests, ["rev0", "rev1"]);
  assert.equal(result.data.nodes[0].asset_id, "asset_one");
  assert.deepEqual(ctx.state.latest.lastNodeIds, ["node_one"]);
  const saved = await save(ctx, { node_ids: ["node_one", "node_missing"], asset_ids: ["asset_one"] });
  assert.equal(saved.data.state, "partial");
  assert.match(saved.data.warnings[0], /node_missing/);
  assert.equal(saved.data.files.length, 1);
  assert.deepEqual(await readFile(saved.data.nodes[0].saved_to), png);
  await assert.rejects(save(ctx, { asset_ids: ["asset_absent"] }), { code: "no_ready_media" });
  ctx.cwd = null;
  await assert.rejects(upload(ctx, { paths: ["image.png"] }), { code: "invalid_path" });
});

test("overwrite can replace an old file but never another result from the same batch", async (t) => {
  const next = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const nodes = ["one", "two"].map((id) => ({
    node_id: "node_" + id, title: "Same", node_type: "image", status: "ready",
    output_asset_id: "asset_" + id, output_asset_version_id: "version_" + id,
  }));
  const ctx = await context(t, {
    origin: "http://127.0.0.1:12345",
    async get(path) {
      if (path.includes("/projects/")) return { data: { project_id: "proj_one", workflow_id: "wf", name: "Example" } };
      if (path.endsWith("/content")) return { data: new Response(path.includes("asset_one") ? png : next) };
      return { data: { nodes, assets: [] } };
    },
  });
  await writeFile(join(ctx.cwd, "Same.png"), "previous");
  const { data } = await save(ctx, { project_id: "proj_one", output_dir: ctx.cwd, overwrite: true });
  assert.equal(data.files.length, 2);
  assert.equal(data.files[0].path, join(ctx.cwd, "Same.png"));
  assert.deepEqual(await readFile(data.nodes[0].saved_to), png);
  assert.deepEqual(await readFile(data.nodes[1].saved_to), next);
});

const origin = process.env.ADCRAFT_TEST_URL;
test("live uploads reuse content, survive a real concurrent edit and save versioned originals", {
  skip: !origin, timeout: 180_000,
}, async (t) => {
  const browser = new ApiClient({ origin });
  let competing;
  let uploadCount = 0;
  let conflicts = 0;
  const api = new ApiClient({ origin, fetchImpl: async (url, options) => {
    if (url.pathname.endsWith("/assets/upload")) uploadCount++;
    if (url.pathname.endsWith("/nodes") && options.method === "POST" && !competing) {
      const { position } = JSON.parse(options.body);
      const { data } = await browser.post(url.pathname, {
        json: { node_type: "text", creative_role: "general_text", title: "保留这张卡片", position },
        ifMatch: options.headers["if-match"],
      });
      competing = data.node;
    }
    const response = await fetch(url, options);
    if (response.status === 412) conflicts++;
    return response;
  } });
  const ctx = await context(t, api);
  const { data: { project } } = await newProject(ctx, { name: "茶饮 测试 " + "长".repeat(110), open: false });
  const path = "/api/v2/workflows/" + project.workflow_id;
  const picture = "新 茶 " + "汉字".repeat(34) + ".png";
  for (const [file, bytes] of [["伪装.png", "this is text"], ["截断.png", png.subarray(0, -4)]]) {
    await writeFile(join(ctx.cwd, file), bytes);
    await assert.rejects(upload(ctx, { paths: [file] }), { code: "invalid_media" });
  }
  assert.equal(uploadCount, 0);
  await writeFile(join(ctx.cwd, picture), png);
  await writeFile(join(ctx.cwd, "静音 片段.wav"), silence());
  const { data: first } = await upload(ctx, { paths: [picture, "静音 片段.wav"] });
  assert.equal(first.state, "ready", JSON.stringify(first.warnings));
  assert.equal(first.nodes.length, 2);
  assert.equal(conflicts, 1);
  assert.deepEqual(first.nodes.map((n) => [n.status, n.role]), [["ready", "general_image"], ["ready", "general_audio"]]);
  const { data: second } = await upload(ctx, { paths: [picture], place_on_canvas: false });
  assert.equal(second.assets[0].asset_id, first.assets[0].asset_id);
  assert.equal(uploadCount, 2);
  assert.deepEqual(second.nodes, []);
  const { data: workflow } = await api.get(path);
  assert.equal(workflow.nodes.length, 3);
  assert.deepEqual(workflow.nodes.find((n) => n.node_id === competing.node_id).position, competing.position);
  const xs = workflow.nodes.map((n) => n.position.x).sort((a, b) => a - b);
  assert.ok(xs[1] - xs[0] >= 360 && xs[2] - xs[1] >= 360);
  assert.equal((await api.get(path + "/assets")).data.assets.length, 2);
  const [image, audio] = first.nodes;
  const [one, two] = await resolveReferences(ctx, project, [image.id, audio.asset_id]);
  assert.equal(one.node_id, image.id);
  assert.equal(one.asset_version_id, image.asset_version_id);
  assert.equal(two.asset_version_id, audio.asset_version_id);
  const request = { project, assetId: image.asset_id, versionId: image.asset_version_id, mediaType: "image" };
  const preview = await previewFor(ctx, request);
  assert.equal(preview?.mimeType, "image/jpeg");
  const reserved = await saveMedia(ctx, { ...request, title: "CON" });
  assert.equal(basename(reserved.path), "_CON.png");
  assert.deepEqual(await readFile(reserved.path), png);
  const saved = await save(ctx, {});
  assert.equal(saved.data.state, "ready", JSON.stringify(saved.data.warnings));
  assert.equal(saved.data.files.length, 2);
  for (const node of saved.data.nodes) {
    assert.deepEqual(await readFile(node.saved_to), node.type === "image" ? png : silence());
  }
  const only = await save(ctx, { asset_ids: [image.asset_id], output_dir: "指定 目录" });
  assert.deepEqual(await readFile(only.data.files[0].path), png);
  assert.equal((await readdir(join(ctx.cwd, "指定 目录"))).length, 1);
  t.diagnostic(JSON.stringify({
    id: project.id, conflicts, uploads: uploadCount, reused: one.asset_id, jpeg_bytes: preview.data.length,
    saved: saved.data.files.map((f) => [basename(f.path), f.bytes]), reserved: basename(reserved.path),
  }));
});

test("live originals for all 12 formats match local bytes and every preview decodes to pixels", {
  skip: !origin, timeout: 180_000,
}, async (t) => {
  const ctx = await context(t, new ApiClient({ origin }));
  const { data: { project } } = await newProject(ctx, { name: "十二种媒体 产品照片", open: false });
  const formats = {
    image: ["png", "jpg", "gif", "webp"],
    video: ["mp4", "mov", "webm"],
    audio: ["wav", "mp3", "ogg", "flac", "m4a"],
  };
  const originals = new Map();
  for (const [type, extensions] of Object.entries(formats)) {
    const paths = [];
    for (const ext of extensions) {
      const file = join(ctx.cwd, "测试 素材 " + ext + "." + ext);
      const source = type === "audio" ? "anullsrc=r=44100:cl=mono" : "color=skyblue:size=80x64";
      const duration = type === "image" ? ["-frames:v", "1"] : ["-t", "0.5"];
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, ...duration, file], { windowsHide: true });
      paths.push(file);
    }
    const { data } = await upload(ctx, { paths, place_on_canvas: false });
    assert.equal(data.nodes.length, 0);
    for (const [i, ref] of data.assets.entries()) {
      assert.equal(ref.media_type, type);
      originals.set(ref.asset_id, paths[i]);
      if (type === "audio") continue;
      const image = await previewFor(ctx, {
        assetId: ref.asset_id, versionId: ref.asset_version_id, mediaType: type, label: ref.title,
      });
      assert.equal(image?.mimeType, "image/jpeg", extensions[i]);
      const pixels = execFileSync("ffmpeg", [
        "-v", "error", "-xerror", "-err_detect", "explode", "-f", "image2pipe", "-c:v", "mjpeg",
        "-i", "pipe:0", "-frames:v", "1", "-vf", "scale=8:8", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
      ], { input: image.data, windowsHide: true });
      assert.equal(pixels.length, 8 * 8 * 3);
    }
  }
  const { data } = await save(ctx, { asset_ids: Array.from(originals.keys()) });
  assert.equal(data.state, "ready", JSON.stringify(data.warnings));
  assert.equal(data.files.length, 12);
  for (const file of data.files) {
    assert.deepEqual(await readFile(file.path), await readFile(originals.get(file.asset_id)));
  }
  t.diagnostic(JSON.stringify({ id: project.id, formats: data.files.map((file) => file.mime_type) }));
});
