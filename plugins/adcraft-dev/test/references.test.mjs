import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveReferences } from "../../adcraft/skills/adcraft/scripts/lib/ops/references.mjs";

const project = { workflow_id: "wf_1" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFUlEQVR4nGNg+P+fNDSqYVTD8NUAACHE/hB8pgd4AAAAAElFTkSuQmCC", "base64");
const asset = {
  asset_id: "asset_1", version_id: "v1", media_type: "image", display_name: "picture", status: "ready",
  checksum: createHash("sha256").update(png).digest("hex"),
};

async function mockContext(t, { nodes = [], assets = [] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "adcraft-reference-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const calls = [];
  const api = {
    async get(path) {
      if (path.endsWith("/assets")) return { data: { assets } };
      return { data: { nodes, assets: [] } };
    },
    async post(path, options) {
      calls.push({ path, options });
      return { data: { asset } };
    },
  };
  return { cwd, getApi: async () => api, calls, signal: new AbortController().signal };
}

test("upload content once despite different filenames and use the actual format in multipart fields", async (t) => {
  const ctx = await mockContext(t);
  const paths = ["asset_茶 瓶.jpg", "node_written.png"];
  for (const file of paths) await writeFile(join(ctx.cwd, file), png);
  const refs = await resolveReferences(ctx, project, paths);
  assert.equal(refs.length, 2);
  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(refs[0], refs[1]);
  const { path, options } = ctx.calls[0];
  assert.equal(path, "/api/v2/workflows/wf_1/assets/upload");
  assert.ok(options.idempotencyKey);
  const file = options.form.get("file");
  assert.equal(file.type, "image/png");
  assert.equal(file.name, "asset_茶 瓶.png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.deepEqual(JSON.parse(options.form.get("metadata")), { title: "asset_茶 瓶", media_type: "image", metadata: {} });
});

test("resolve a pinned node version separately from the latest asset and reuse a project checksum", async (t) => {
  const nodes = [{
    node_id: "node_1", title: "Shot 1", status: "ready", output_asset_id: "asset_1", output_asset_version_id: "v1",
  }];
  const ctx = await mockContext(t, { nodes, assets: [asset, { ...asset, version_id: "v2", checksum: "different" }] });
  await writeFile(join(ctx.cwd, "alias.png"), png);
  const refs = await resolveReferences(ctx, project, ["node_1", "asset_1", "alias.png"]);
  assert.deepEqual(refs.map((ref) => ref.asset_version_id), ["v1", "v2", "v1"]);
  assert.equal(refs[0].node_id, "node_1");
  assert.equal(ctx.calls.length, 0);
  nodes[0].output_asset_version_id = "v3";
  await assert.rejects(resolveReferences(ctx, project, ["node_1"]), { code: "asset_not_ready" });
});

test("invalid files and missing outputs are rejected before any upload in the batch", async (t) => {
  const ctx = await mockContext(t, { nodes: [{ node_id: "node_1", title: "Draft", status: "draft" }] });
  await writeFile(join(ctx.cwd, "good.png"), png);
  await writeFile(join(ctx.cwd, "renamed.png"), "plain text");
  await writeFile(join(ctx.cwd, "short.png"), png.subarray(0, -1));
  for (const [ref, code] of [
    ["renamed.png", "invalid_media"], ["short.png", "invalid_media"], ["missing.png", "file_not_found"],
    ["node_1", "node_output_not_ready"], ["node_2", "node_not_found"], ["asset_2", "asset_not_found"],
  ]) {
    await assert.rejects(resolveReferences(ctx, project, ["good.png", ref]), { code });
  }
  assert.equal(ctx.calls.length, 0);
  ctx.cwd = null;
  await assert.rejects(resolveReferences(ctx, project, ["good.png"]), { code: "invalid_path" });
  ctx.signal = AbortSignal.abort();
  await assert.rejects(resolveReferences(ctx, project, ["good.png"]), { code: "cancelled" });
});

test("enforce each size limit from the header before hashing or uploading", async (t) => {
  const ctx = await mockContext(t);
  for (const [header, limit] of [
    [png, 20],
    [Buffer.from("RIFF....WAVE"), 100],
    [Buffer.from("\0\0\0\x18ftypmp42"), 500],
  ]) {
    const file = join(ctx.cwd, "large.dat");
    await writeFile(file, header);
    await truncate(file, limit * 1024 * 1024 + 1);
    await assert.rejects(resolveReferences(ctx, project, [file]), { code: "file_too_large" });
  }
  assert.equal(ctx.calls.length, 0);
});

test("unsupported phone photos identify their format by content before any uploads", async (t) => {
  const ctx = await mockContext(t);
  await writeFile(join(ctx.cwd, "good.png"), png);
  for (const [brand, format] of [["heic", "HEIC"], ["mif1", "HEIF"], ["avif", "AVIF"]]) {
    const name = "photo.jpg";
    const header = Buffer.from("\0\0\0\x18ftyp" + brand + "\0\0\0\0" + brand + "mif1");
    await writeFile(join(ctx.cwd, name), header);
    await assert.rejects(resolveReferences(ctx, project, ["good.png", name]), (error) => {
      assert.equal(error.code, "invalid_media");
      const help = error.message + " " + error.hint;
      assert.ok(help.includes(format), help);
      assert.match(help, /JPEG or PNG/);
      return true;
    });
  }
  await writeFile(join(ctx.cwd, "photo.jpg"), "ordinary text");
  await assert.rejects(resolveReferences(ctx, project, ["photo.jpg"]), {
    code: "invalid_media", message: /Unrecognized media/, hint: /MP4/,
  });
  assert.equal(ctx.calls.length, 0);
});

test("a complete PNG can have trailing metadata and uploads with all bytes preserved", async (t) => {
  const ctx = await mockContext(t);
  const bytes = Buffer.concat([png, Buffer.from("trailing metadata")]);
  await writeFile(join(ctx.cwd, "photo.png"), bytes);
  await resolveReferences(ctx, project, ["photo.png"]);
  const posted = ctx.calls[0].options.form.get("file");
  assert.deepEqual(Buffer.from(await posted.arrayBuffer()), bytes);
});
