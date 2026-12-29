import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs, { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { ApiClient } from "../../adcraft/skills/adcraft/scripts/lib/http.mjs";
import { previewFor, saveMedia, sniffMedia, unsupportedMedia } from "../../adcraft/skills/adcraft/scripts/lib/media.mjs";

const images = {
  png: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFUlEQVR4nGNg+P+fNDSqYVTD8NUAACHE/hB8pgd4AAAAAElFTkSuQmCC",
  jpeg: "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABggQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCzAK0/v//Z",
  webp: "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoQABAAAgA0JaACdLoB+AADsAD+8EXf/xu3GG/Bd/8jj+Rx/I4/+QyAAAA=",
  gif: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
};
const png = Buffer.from(images.png, "base64");
const asset = { assetId: "asset_image", versionId: "v1", mediaType: "image", label: "产品图" };
const project = { id: "proj_media", name: "测试 绿茶" };

function context(fetchImpl, signal) {
  const api = new ApiClient({ origin: "http://127.0.0.1:12345", fetchImpl, signal });
  return { signal, getApi: async () => api };
}

async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "adcraft 媒体 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("identify audio and video headers, distinguishing the ftyp brands", () => {
  for (const [header, mime, ext] of [
    ["\x00\x00\x00\x18ftypisom", "video/mp4", "mp4"],
    ["\0\0\0\x14ftypqt  ", "video/quicktime", "mov"],
    ["\0\0\0\x18ftypM4A ", "audio/mp4", "m4a"],
    ["\x1a\x45\xdf\xa3\x9f\x42\x82\x84webm", "video/webm", "webm"],
    ["ID3\x04\x00\x00\x00\x00\x00\x10", "audio/mpeg", "mp3"],
    ["\xff\xfb\x90\x64", "audio/mpeg", "mp3"],
    ["RIFF\0\0\0\0WAVE", "audio/wav", "wav"],
    ["OggS\0\x02", "audio/ogg", "ogg"],
    ["fLaC", "audio/flac", "flac"],
  ]) {
    assert.deepEqual(sniffMedia(Buffer.from(header, "latin1")), {
      mediaType: mime.split("/")[0], mimeType: mime, extension: ext,
    });
  }
  for (const header of ["", "image.png", "ID3 text", "RIFF....TEXT", "....ftypavif", "....ftypheic", "\x1a\x45\xdf\xa3matroska"]) {
    assert.equal(sniffMedia(Buffer.from(header, "latin1")), null);
  }
});

test("preview accepts intact images only, including the last byte and valid dimensions", async () => {
  for (const [type, encoded] of Object.entries(images)) {
    const full = Buffer.from(encoded, "base64");
    const preview = (bytes) => previewFor(context(async () => new Response(bytes)), asset);
    const image = await preview(full);
    assert.equal(image?.mimeType, "image/" + type);
    assert.deepEqual(image.data, full);
    assert.equal(image.label, asset.label);
    assert.equal(await preview(full.subarray(0, -1)), null);
    assert.equal(await preview(full.subarray(0, 12)), null);
    const invalid = Buffer.from(full);
    const start = { png: 16, gif: 6, jpeg: full.indexOf(Buffer.from([0xff, 0xc0])) + 5, webp: 26 }[type];
    invalid.fill(0, start, start + 4);
    assert.equal(await preview(invalid), null);
  }
  const bad = Buffer.from(png);
  bad[69] ^= 1;
  assert.equal(await previewFor(context(async () => new Response(bad)), asset), null);
});

test("video uses a pinned poster, refuses bad responses and never requests audio previews", async () => {
  let calls = 0;
  const ctx = context(async (url) => {
    calls++;
    assert.equal(url.pathname, "/api/v2/assets/asset_image/poster");
    assert.equal(url.searchParams.get("v"), "v1");
    return new Response(png);
  });
  assert.equal((await previewFor(ctx, { ...asset, mediaType: "video" })).mimeType, "image/png");
  assert.equal(await previewFor(ctx, { ...asset, mediaType: "audio" }), null);
  assert.equal(calls, 1);
  const bad = [
    new Response("not a png", { headers: { "content-type": "image/png" } }),
    new Response("", { status: 503 }),
    new Response(png, { headers: { "content-length": "2000000" } }),
    new Response(Buffer.alloc(1_100_000)),
    new Response(png, { headers: { "content-length": String(png.length + 1) } }),
  ];
  for (const response of bad) assert.equal(await previewFor(context(async () => response), asset), null);
  assert.equal(await previewFor(context(async () => new Response(png), AbortSignal.abort()), asset), null);
});

test("stream large downloads without arrayBuffer and count bytes across split headers", async (t) => {
  const dir = await folder(t);
  let remaining = 128;
  const payload = Buffer.alloc(131072);
  const size = 12 + remaining * payload.length;
  const response = new Response(new ReadableStream({
    start(c) {
      c.enqueue(Buffer.from("\0\0\0\x18"));
      c.enqueue(Buffer.from("ftypisom"));
    },
    pull(c) { if (remaining--) c.enqueue(payload); else c.close(); },
  }), { headers: { "content-length": String(size) } });
  response.arrayBuffer = () => assert.fail("must stream");
  const saved = await saveMedia(context(async (url) => {
    assert.equal(url.searchParams.get("download"), "true");
    assert.equal(url.searchParams.get("v"), "v1");
    return response;
  }), { ...asset, mediaType: "video", title: "测试 片名", outputDir: dir });
  assert.equal(saved.mime_type, "video/mp4");
  assert.equal(saved.bytes, size);
  assert.equal((await stat(saved.path)).size, size);
  assert.equal(path.basename(saved.path), "测试 片名.mp4");
});

test("short, excessive, wrong or cancelled bodies leave previous files intact and no .part", async (t) => {
  const dir = await folder(t);
  const args = { ...asset, outputDir: dir, title: "present", overwrite: true };
  const original = path.join(dir, "present.png");
  await writeFile(original, "original");
  for (const length of [png.length + 1, png.length - 1]) {
    const ctx = context(async () => new Response(png, { headers: { "content-length": String(length) } }));
    await assert.rejects(saveMedia(ctx, args), { code: "download_incomplete" });
  }
  await assert.rejects(saveMedia(context(async () => new Response("text")), args), { code: "invalid_media" });
  const controller = new AbortController();
  const ctx = context(async () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(png);
      setTimeout(() => controller.abort(), 5);
    },
  })), controller.signal);
  await assert.rejects(saveMedia(ctx, args), { code: "cancelled" });
  assert.equal(await readFile(original, "utf8"), "original");
  assert.deepEqual(await readdir(dir), ["present.png"]);
  await saveMedia(context(async () => new Response(png)), args);
  assert.deepEqual(await readFile(original), png);
});

test("names are safe inside the output folder on Windows and byte-limited filesystems", async (t) => {
  const dir = await folder(t);
  const ctx = { ...context(async () => new Response(png)), config: { outputDir: dir } };
  for (const title of ["CON", "Aux.txt", "lpt¹", "NUL.png", "com3 .data", "测试 绿茶".repeat(120), "../..\\x:o*?", "...."]) {
    const result = await saveMedia(ctx, { ...asset, project, title });
    const name = path.basename(result.path);
    assert.equal(path.dirname(path.dirname(result.path)), dir);
    assert.ok(Buffer.byteLength(name) < 255);
    assert.doesNotMatch(name, /[\\/:?*]|^(?:con|aux|lpt¹|nul|com3) *\./i);
    assert.deepEqual(await readFile(result.path), png);
  }
  await assert.rejects(saveMedia(ctx, { ...asset, project, outputDir: "relative" }), { code: "invalid_path" });
});

test("two separate Node processes publish the same name without overwriting each other", async (t) => {
  const dir = await folder(t);
  const module = new URL("../../adcraft/skills/adcraft/scripts/lib/media.mjs", import.meta.url).href;
  const program = [
    "import {saveMedia} from " + JSON.stringify(module) + ";",
    "const data = Buffer.from(process.argv[1], 'base64');",
    "const ctx = { getApi: async () => ({ get: async () => ({data:new Response(data)}) }) };",
    "await saveMedia(ctx, {assetId:'asset_1',mediaType:'image',outputDir:process.argv[2],title:'same'});",
  ].join("\n");
  const second = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await Promise.all([images.png, second].map((bytes) => promisify(execFile)(process.execPath, [
    "--input-type=module", "-e", program, bytes, dir,
  ], { windowsHide: true })));
  const names = await readdir(dir);
  assert.deepEqual(names.sort(), ["same (2).png", "same.png"]);
  const contents = await Promise.all(names.map((name) => readFile(path.join(dir, name), "base64")));
  assert.deepEqual(contents.sort(), [images.png, second].sort());
});

test("saving a result again returns the first file, and a file the user changed stays as it is", async (t) => {
  const outputDir = await folder(t);
  const store = () => saveMedia(context(async () => new Response(png)), { ...asset, outputDir, title: "poster" });
  const first = await store();
  assert.deepEqual(await store(), first);
  assert.deepEqual(await readdir(outputDir), ["poster.png"]);
  const edited = Buffer.from(png).fill(0, png.length - 4);
  await writeFile(first.path, edited);
  const second = await store();
  assert.equal(path.basename(second.path), "poster (2).png");
  assert.deepEqual(await store(), second);
  assert.deepEqual(await readFile(first.path), edited);
  assert.equal((await readdir(outputDir)).length, 2);
  const usedPaths = new Set();
  const batch = () => saveMedia(context(async () => new Response(png)), { ...asset, outputDir, title: "pair", usedPaths });
  assert.notEqual((await batch()).path, (await batch()).path, "two results of one batch need two files");
});

test("unsupported photos are identified by ftyp brands, independent of the file extension", () => {
  for (const [brand, expected] of [
    ["heic", "HEIC"], ["heix", "HEIC"], ["avif", "AVIF"], ["avis", "AVIF"], ["mif1", "HEIF"],
    ["msf1", "HEIF"], ["heif", "HEIF"], ["mif1\0\0\0\0heic", "HEIC"], ["mif1\0\0\0\0avif", "AVIF"],
  ]) {
    const bytes = Buffer.from("\0\0\0\x18ftyp" + brand);
    assert.equal(sniffMedia(bytes), null);
    const error = unsupportedMedia("photo.jpg", bytes);
    assert.equal(error.code, "invalid_media");
    assert.match(error.message, new RegExp(expected));
    assert.match(error.message + " " + error.hint, /JPEG or PNG/);
  }
  const unknown = unsupportedMedia("fake.avif", Buffer.from("plain text"));
  assert.match(unknown.message, /Unrecognized media/);
  assert.match(unknown.hint, /PNG.*FLAC/);
});

test("JPEG previews reject broken tables and scans referring to absent tables", async () => {
  const jpeg = Buffer.from(images.jpeg, "base64");
  const start = (marker) => jpeg.indexOf(Buffer.from([0xff, marker])) + 4;
  const q = start(0xdb);
  const h = start(0xc4);
  const sof = start(0xc0);
  const sos = start(0xda);
  for (const [name, pos, value] of [
    ["bad quantization precision", q, 0x20],
    ["short 16-bit quantization table", q, 0x10],
    ["quantization id out of range", q, 4],
    ["zero quantizer", q + 1, 0],
    ["invalid Huffman class", h, 0x20],
    ["invalid Huffman id", h, 4],
    ["oversubscribed Huffman tree", h + 1, 3],
    ["Huffman tree consumes the all-ones code", h + 1, 2],
    ["truncated Huffman symbols", h + 16, 200],
    ["invalid DC category", h + 17, 0xff],
    ["invalid second table in a DHT segment", h + 19, 0x21],
    ["missing quantization table", sof + 8, 3],
    ["missing DC table", sos + 2, 0x30],
    ["missing AC table", sos + 2, 0x03],
    ["absent component", sos + 1, 42],
  ]) {
    const bytes = Buffer.from(jpeg);
    bytes[pos] = value;
    assert.equal(await previewFor(context(async () => new Response(bytes)), asset), null, name);
  }
});

for (const close of ["disconnect before headers", "destroy", "end"]) {
  test("real HTTP download is retryable with no files left after " + close, async (t) => {
    const outputDir = await folder(t);
    const half = Buffer.concat([png, Buffer.alloc(256 * 1024)]);
    const server = createServer((request, response) => {
      if (close === "disconnect before headers") return response.destroy();
      response.writeHead(200, { "content-type": "image/png", "content-length": half.length * 2 });
      response.write(half, () => {
        if (close === "destroy") response.socket.destroy();
        else response.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const api = new ApiClient({ origin: "http://127.0.0.1:" + server.address().port, timeoutMs: 2000 });
    await assert.rejects(saveMedia({ getApi: async () => api }, { ...asset, outputDir }), {
      code: "download_incomplete", retryable: true,
    });
    assert.deepEqual(await readdir(outputDir), []);
  });
}

function replaceFs(t, operation, replacement) {
  const method = t.mock.method(fs, operation, replacement);
  syncBuiltinESMExports();
  t.after(() => {
    method.mock.restore();
    syncBuiltinESMExports();
  });
  return method;
}

test("disk write failure after network data arrives is a save failure", async (t) => {
  const outputDir = await folder(t);
  const open = fs.open;
  replaceFs(t, "open", async (path, flags, mode) => {
    const created = await open(path, flags, mode);
    await created.close();
    return open(path, "r");
  });
  const ctx = context(async () => new Response(png));
  await assert.rejects(saveMedia(ctx, { ...asset, outputDir }), { code: "save_failed", retryable: false });
  assert.deepEqual(await readdir(outputDir), []);
});

test("a drive rejecting hard links falls back to exclusive copy, preserving existing files", async (t) => {
  const outputDir = await folder(t);
  const original = path.join(outputDir, "photo.png");
  await writeFile(original, "keep");
  const links = replaceFs(t, "link", async () => { throw Object.assign(new Error(), { code: "EPERM" }); });
  const ctx = context(async () => new Response(png));
  const file = await saveMedia(ctx, { ...asset, outputDir, title: "photo" });
  assert.ok(links.mock.callCount() >= 1);
  assert.equal(file.path, path.join(outputDir, "photo (2).png"));
  assert.deepEqual(await readFile(file.path), png);
  assert.equal(await readFile(original, "utf8"), "keep");
  assert.equal((await readdir(outputDir)).length, 2);
  const pictures = [png, Buffer.concat([png, png])];
  const copies = await Promise.all(pictures.map((bytes) =>
    saveMedia(context(async () => new Response(bytes)), { ...asset, outputDir, title: "race" })));
  assert.deepEqual(copies.map((copy) => path.basename(copy.path)).sort(), ["race (2).png", "race.png"]);
  for (const [i, copy] of copies.entries()) assert.deepEqual(await readFile(copy.path), pictures[i]);
});

test("a failed exclusive copy removes its partial destination and reports the copy failure", async (t) => {
  const outputDir = await folder(t);
  replaceFs(t, "link", async () => { throw Object.assign(new Error(), { code: "ENOTSUP" }); });
  const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  replaceFs(t, "copyFile", async (_source, destination, flags) => {
    assert.equal(flags, fs.constants.COPYFILE_EXCL);
    await writeFile(destination, "partial", { flag: "wx" });
    throw full;
  });
  const ctx = context(async () => new Response(png));
  await assert.rejects(saveMedia(ctx, { ...asset, outputDir }), (error) => {
    assert.equal(error.code, "save_failed");
    assert.equal(error.cause, full);
    assert.match(error.message, /copy/i);
    assert.match(error.toJSON().message, /space|full/i);
    return true;
  });
  assert.deepEqual(await readdir(outputDir), []);
});

test("a copy error before creating a destination cannot remove an existing file", async (t) => {
  const outputDir = await folder(t);
  const original = path.join(outputDir, "photo.png");
  await writeFile(original, "keep");
  replaceFs(t, "link", async () => { throw Object.assign(new Error(), { code: "EPERM" }); });
  replaceFs(t, "copyFile", async () => { throw Object.assign(new Error(), { code: "EACCES" }); });
  const ctx = context(async () => new Response(png));
  await assert.rejects(saveMedia(ctx, { ...asset, outputDir, title: "photo" }), {
    code: "save_failed", message: /permission|denied/i,
  });
  assert.equal(await readFile(original, "utf8"), "keep");
});
