import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative, isAbsolute, sep } from "node:path";
import { original } from "./harness.mjs";

function ffmpeg(args, input) {
  const result = spawnSync("ffmpeg", ["-v", "error", "-xerror", ...args], {
    input, windowsHide: true, timeout: 6000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr.toString().split(/\r?\n/).slice(0, 2).join("\n"));
  return result.stdout;
}

export function fixture(dir, color) {
  const file = join(dir, "参考 image (" + color + ").png");
  ffmpeg(["-f", "lavfi", "-i", "color=c=" + color + ":size=320x256", "-frames:v", "1", "-threads", "1", file]);
  return file;
}

export function preview(result) {
  assert.equal(result.images.length, 1, "Expected an inline image for the single ready image");
  const [{ data, mimeType }] = result.images;
  const format = { "image/jpeg": "mjpeg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" }[mimeType];
  assert.ok(format, "Unsupported preview MIME type");
  const bytes = Buffer.from(data, "base64");
  assert.equal(bytes.toString("base64"), data, "Invalid base64");
  assert.ok(bytes.length > 0 && bytes.length <= 1_000_000);
  // Force the decoder corresponding to the advertised MIME type and insist on actual pixels.
  const pixels = ffmpeg(["-err_detect", "explode", "-f", "image2pipe", "-c:v", format, "-i", "pipe:0",
    "-frames:v", "1", "-vf", "scale=8:8", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], bytes);
  assert.equal(pixels.length, 8 * 8 * 3);
}

async function inside(dir, path) {
  assert.ok(path && isAbsolute(path), "Missing saved file path");
  const local = relative(await realpath(dir), await realpath(path));
  assert.ok(!isAbsolute(local) && local.split(sep)[0] !== "..", "Saved outside output folder");
}

// The command line writes previews to a temporary folder. Only originals belong in the output folder.
export async function cliPreview({ images }) {
  assert.equal(images.length, 1);
  const [file] = images;
  await inside(tmpdir(), file);
  const mimeType = "image/" + extname(file).slice(1).toLowerCase().replace(/^jpg$/, "jpeg");
  preview({ images: [{ data: (await readFile(file)).toString("base64"), mimeType }] });
  await rm(file);
}

export async function checkSaved(dir, path, node) {
  await inside(dir, path);
  const bytes = await original(node.output_asset_id, node.output_asset_version_id);
  assert.ok(bytes.length > 0);
  assert.ok(bytes.equals(await readFile(path)), "File differs from versioned asset content");
  return bytes;
}
