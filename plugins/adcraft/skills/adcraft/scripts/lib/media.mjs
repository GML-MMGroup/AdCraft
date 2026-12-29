import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, copyFile, link, lstat, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inflateSync } from "node:zlib";

import { AdcraftError } from "./errors.mjs";

const MAX_PREVIEW_BYTES = 1_000_000;
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

function format(mimeType, extension) {
  return { mediaType: mimeType.split("/")[0], mimeType, extension };
}

/** Identify the container from a prefix. A signature alone does not make a usable preview. */
export function sniffMedia(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null;
  const tag = (at, length = 4) => buffer.toString("latin1", at, at + length);
  if (buffer.subarray(0, 8).equals(PNG)) return format("image/png", "png");
  if (tag(0, 3) === "\xff\xd8\xff") return format("image/jpeg", "jpg");
  if (/^GIF8[79]a$/.test(tag(0, 6))) return format("image/gif", "gif");
  if (tag(0) === "RIFF") {
    if (tag(8) === "WEBP") return format("image/webp", "webp");
    if (tag(8) === "WAVE") return format("audio/wav", "wav");
  }
  if (tag(4) === "ftyp") {
    const brand = tag(8);
    if (brand === "qt  ") return format("video/quicktime", "mov");
    if (/^M4[ABP] $/.test(brand)) return format("audio/mp4", "m4a");
    if (/^(isom|iso[2-9]|mp4[12]|M4V |avc1|dash|MSNV|mp71|F4V )$/.test(brand)) return format("video/mp4", "mp4");
  }
  if (tag(0) === "\x1a\x45\xdf\xa3" && buffer.subarray(4, 256).includes("webm")) return format("video/webm", "webm");
  if (tag(0) === "OggS" && buffer[4] === 0) return format("audio/ogg", "ogg");
  if (tag(0) === "fLaC") return format("audio/flac", "flac");
  const mp3Frame = buffer[0] === 0xff && (buffer[1] & 0xe6) === 0xe2 && (buffer[1] & 0x18) !== 8
    && (buffer[2] & 0xf0) !== 0xf0 && (buffer[2] & 0x0c) !== 0x0c;
  if (mp3Frame || (tag(0, 3) === "ID3" && buffer[3] >= 2 && buffer[3] <= 4)) return format("audio/mpeg", "mp3");
  return null;
}

// The file type box carries a major brand, a minor version, then compatible brands.
// An AVIF or HEIC can carry the generic HEIF brand first.
function photoFormat(buffer) {
  if (buffer.toString("latin1", 4, 8) !== "ftyp") return null;
  const end = Math.min(buffer.readUInt32BE(0) || buffer.length, buffer.length);
  let format = null;
  for (let pos = 8; pos + 4 <= end; pos += 4) {
    if (pos === 12) continue;
    const brand = buffer.toString("latin1", pos, pos + 4);
    if (brand === "avif" || brand === "avis") return "AVIF";
    if (/^he(ic|ix|vc|vx|im|is|vm|vs)$/.test(brand)) return "HEIC";
    if (brand === "mif1" || brand === "msf1" || brand === "heif") format = "HEIF";
  }
  return format;
}

export function unsupportedMedia(name, buffer) {
  const format = photoFormat(buffer);
  if (format) {
    return new AdcraftError("invalid_media", `AdCraft cannot read ${format} photos. Export ${name} as JPEG or PNG.`);
  }
  return new AdcraftError("invalid_media", `Unrecognized media in ${name}.`, {
    hint: "Choose a PNG, JPEG, WebP, GIF, MP4, MOV, WebM, MP3, WAV, M4A, OGG or FLAC file.",
  });
}

// Node 20 does not have zlib.crc32.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

// The API scales previews to 640px. Cap decoded dimensions even for a tiny compressed file.
function validSize(width, height, preview) {
  return width > 0 && height > 0 && (!preview || (width <= 4096 && height <= 4096));
}

function validPng(b, preview) {
  if (b.length < 57 || b.readUInt32BE(8) !== 13 || b.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const depth = b[24];
  const channels = [1, 0, 3, 1, 2, 0, 4][b[25]];
  if (!validSize(width, height, preview) || !channels || b[26] || b[27] || b[28] > 1) return false;
  if (![1, 2, 4, 8, 16].includes(depth) || (channels > 1 && depth < 8) || (b[25] === 3 && depth > 8)) return false;
  const parts = [];
  let palette = false;
  for (let pos = 8; pos + 12 <= b.length;) {
    const size = b.readUInt32BE(pos);
    const type = b.toString("latin1", pos + 4, pos + 8);
    const end = pos + 8 + size;
    if (end + 4 > b.length) return false;
    let crc = 0xffffffff;
    for (let i = pos + 4; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ b[i]) & 255];
    if ((~crc >>> 0) !== b.readUInt32BE(end)) return false;
    if (type === "PLTE") palette = size > 0 && size <= 768 && size % 3 === 0;
    if (type === "IDAT" && size) parts.push(b.subarray(pos + 8, end));
    if (type === "IEND") {
      if (size || !parts.length || (b[25] === 3 && !palette)) return false;
      if (!preview) return true;
      // Renditions are small. Bound decompression even if a server returns hostile dimensions.
      if (b[28] !== 0) return false;
      const row = 1 + Math.ceil(width * depth * channels / 8);
      const pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: Math.min(row * height, 16_777_216) });
      if (pixels.length !== row * height) return false;
      for (let i = 0; i < pixels.length; i += row) if (pixels[i] > 4) return false;
      return true;
    }
    pos = end + 4;
  }
  return false;
}

// JPEG T.81 B.2.4 allows several tables in one DQT or DHT segment.
function readQuantizers(segment, tables) {
  if (!segment.length) return false;
  for (let pos = 0; pos < segment.length;) {
    const selector = segment[pos++];
    const width = 1 + (selector >> 4);
    const id = selector & 15;
    if (width > 2 || id > 3 || pos + width * 64 > segment.length) return false;
    for (let i = 0; i < 64; i++, pos += width) {
      if (!segment.readUIntBE(pos, width)) return false;
    }
    tables.add(id);
  }
  return true;
}

function readHuffman(segment, tables) {
  if (!segment.length) return false;
  for (let pos = 0; pos < segment.length;) {
    const selector = segment[pos++];
    if ((selector >> 4) > 1 || (selector & 15) > 3 || pos + 16 > segment.length) return false;
    let count = 0;
    let free = 1;
    for (let i = 0; i < 16; i++) {
      const codes = segment[pos++];
      count += codes;
      free = 2 * free - codes;
      if (free <= 0) return false; // The all-ones code is reserved for padding.
    }
    if (!count || count > 256 || pos + count > segment.length) return false;
    for (let i = 0; i < count; i++) {
      const symbol = segment[pos++];
      if (selector < 16 ? symbol > 11 : (symbol & 15) > 10) return false;
    }
    tables.add(selector);
  }
  return true;
}

function validScan(segment, { components, progressive, quantizers, huffman, scanned }) {
  const count = segment[0];
  if (!count || count > 4 || segment.length !== 4 + 2 * count) return false;
  const first = segment.at(-3);
  const last = segment.at(-2);
  const refinement = segment.at(-1) >> 4;
  if (progressive) {
    if (first > last || last > 63 || (first === 0 ? last !== 0 : count !== 1)) return false;
  } else if (first !== 0 || last !== 63 || segment.at(-1) !== 0) return false;
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const id = segment[1 + 2 * i];
    const selector = segment[2 + 2 * i];
    const dc = selector >> 4;
    const ac = selector & 15;
    if (seen.has(id) || !quantizers.has(components.get(id)) || dc > 3 || ac > 3) return false;
    // Progressive DC refinement transmits raw bits; an AC scan only needs the AC table.
    if (first === 0 && !refinement && !huffman.has(dc)) return false;
    if (last > 0 && !huffman.has(0x10 | ac)) return false;
    if (first === 0 && !refinement) scanned.add(id);
    seen.add(id);
  }
  return true;
}

function validJpeg(b, preview) {
  const frame = {
    components: new Map(), progressive: false, quantizers: new Set(), huffman: new Set(), scanned: new Set(),
  };
  let pos = 2;
  while (pos < b.length) {
    if (b[pos++] !== 0xff) return false;
    while (b[pos] === 0xff) pos++;
    const marker = b[pos++];
    // Motion photos and MPF files carry more data after the first EOI.
    if (marker === 0xd9) return frame.scanned.size > 0 && frame.scanned.size === frame.components.size;
    if (!marker || marker === 0xd8 || pos + 2 > b.length) return false;
    const size = b.readUInt16BE(pos);
    if (size < 2 || pos + size > b.length) return false;
    const segment = b.subarray(pos + 2, pos + size);
    pos += size;
    if (marker === 0xdb && !readQuantizers(segment, frame.quantizers)) return false;
    if (marker === 0xc4 && !readHuffman(segment, frame.huffman)) return false;
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (frame.components.size || size < 11 || size !== 8 + 3 * segment[5] || segment[0] !== 8) return false;
      if (!validSize(segment.readUInt16BE(3), segment.readUInt16BE(1), preview)) return false;
      frame.progressive = marker === 0xc2;
      for (let i = 6; i < segment.length; i += 3) {
        const id = segment[i];
        const x = segment[i + 1] >> 4;
        const y = segment[i + 1] & 15;
        if (frame.components.has(id) || !x || !y || x > 4 || y > 4 || segment[i + 2] > 3) return false;
        frame.components.set(id, segment[i + 2]);
      }
    }
    if (marker !== 0xda) continue;
    if (!validScan(segment, frame)) return false;
    // Skip entropy data, escaped FF bytes and restart markers, including progressive scans.
    const start = pos;
    while (pos < b.length) {
      if (b[pos] !== 0xff) pos++;
      else if (b[pos + 1] === 0 || (b[pos + 1] >= 0xd0 && b[pos + 1] <= 0xd7)) pos += 2;
      else break;
    }
    if (pos === start) return false;
  }
  return false;
}

function validGif(b, preview) {
  if (b.length < 14 || !validSize(b.readUInt16LE(6), b.readUInt16LE(8), preview)) return false;
  const palette = (flags) => flags & 0x80 ? 6 << (flags & 7) : 0;
  let pos = 13 + palette(b[10]);
  let frame = false;
  while (pos < b.length) {
    const block = b[pos++];
    if (block === 0x3b) return frame && pos === b.length;
    if (block === 0x21) pos++;
    else if (block === 0x2c) {
      if (pos + 9 >= b.length || !validSize(b.readUInt16LE(pos + 4), b.readUInt16LE(pos + 6), preview)) return false;
      if (!palette(b[10]) && !palette(b[pos + 8])) return false;
      pos += 9 + palette(b[pos + 8]);
      if (b[pos] < 2 || b[pos] > 8 || !b[pos + 1]) return false;
      pos++;
      frame = true;
    } else return false;
    while (pos < b.length && b[pos]) pos += 1 + b[pos];
    pos++;
  }
  return false;
}

function webpFrame(b, pos, end, preview, nested = false) {
  let frame = false;
  while (pos + 8 <= end) {
    const type = b.toString("latin1", pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + size > end) return false;
    if (type === "VP8 ") {
      if (size <= 10 || b.readUIntBE(pos + 3, 3) !== 0x9d012a) return false;
      const width = b.readUInt16LE(pos + 6) & 0x3fff;
      const height = b.readUInt16LE(pos + 8) & 0x3fff;
      if (!validSize(width, height, preview)) return false;
      frame = true;
    } else if (type === "VP8L") {
      if (size <= 5 || b[pos] !== 0x2f || (b[pos + 4] & 0xe0)) return false;
      const bits = b.readUInt32LE(pos + 1);
      if (!validSize(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff), preview)) return false;
      frame = true;
    } else if (type === "VP8X") {
      if (size !== 10 || !validSize(1 + b.readUIntLE(pos + 4, 3), 1 + b.readUIntLE(pos + 7, 3), preview)) return false;
    } else if (type === "ANMF") {
      if (nested || size < 16 || !webpFrame(b, pos + 16, pos + size, preview, true)) return false;
      frame = true;
    }
    pos += size + (size & 1);
  }
  return frame && pos === end;
}

export function isCompleteImage(buffer, { preview = false } = {}) {
  try {
    switch (sniffMedia(buffer)?.extension) {
      case "png": return validPng(buffer, preview);
      case "jpg": return validJpeg(buffer, preview);
      case "gif": return validGif(buffer, preview);
      case "webp": return buffer.readUInt32LE(4) + 8 === buffer.length && webpFrame(buffer, 12, buffer.length, preview);
      default: return false;
    }
  } catch {
    return false;
  }
}

// Always request the derived picture. Never send the original video or a failed rendition to the host.
export async function previewFor(ctx, { assetId, versionId, mediaType, label }) {
  if (!assetId || !versionId || !["image", "video"].includes(mediaType) || ctx.signal?.aborted) return null;
  try {
    const api = await ctx.getApi();
    const kind = mediaType === "video" ? "poster" : "preview";
    const { data: response } = await api.get(`/api/v2/assets/${encodeURIComponent(assetId)}/${kind}`, {
      query: { v: versionId, size: 640 }, as: "response", signal: ctx.signal, timeoutMs: 3500,
    });
    const length = Number(response.headers.get("content-length"));
    if (length > MAX_PREVIEW_BYTES) {
      await response.body.cancel();
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_PREVIEW_BYTES || ctx.signal?.aborted) return null;
      chunks.push(chunk);
    }
    if (length && length !== size) return null;
    const data = Buffer.concat(chunks);
    if (!isCompleteImage(data, { preview: true })) return null;
    return { data, mimeType: sniffMedia(data).mimeType, label: label || assetId };
  } catch {
    return null;
  }
}

function safeName(value, maxBytes) {
  const cleaned = value.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "_").trim();
  let name = "";
  for (const character of cleaned) {
    if (Buffer.byteLength(name + character) > maxBytes) break;
    name += character;
  }
  name = name.replace(/[. ]+$/, "") || "AdCraft";
  if (/^(con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)) name = "_" + name;
  return name;
}

async function outputFolder(ctx, project, outputDir) {
  const folder = outputDir || ctx.config.outputDir;
  if (!folder || (!path.isAbsolute(folder) && !ctx.cwd)) {
    throw new AdcraftError("invalid_path", "Choose an absolute output folder when the working folder is unknown.");
  }
  const base = path.resolve(ctx.cwd || "", folder);
  const dir = outputDir ? base : path.join(base, safeName(project.name, 72) + "-" + safeName(project.id, 32));
  await mkdir(dir, { recursive: true });
  if (!outputDir && (await lstat(dir)).isSymbolicLink()) {
    throw new AdcraftError("invalid_path", "The project output folder is a symbolic link. Choose a different output folder.");
  }
  return dir;
}

async function publishExclusive(temp, file) {
  try {
    await link(temp, file);
    return;
  } catch (error) {
    if (error.code === "EEXIST") throw error;
  }
  // exFAT and some network shares do not support hard links. The error varies by drive.
  // A failed copy may report a permissions error before it checks for a name collision.
  const wasMissing = await lstat(file).then(() => false, (error) => error.code === "ENOENT");
  try {
    await copyFile(temp, file, constants.COPYFILE_EXCL);
  } catch (cause) {
    if (cause.code === "EEXIST") throw cause;
    if (wasMissing) await unlink(file).catch(() => {});
    let message = "Could not copy the file to the output folder.";
    if (cause.code === "ENOSPC") message = "There is not enough space to copy the file.";
    if (["EPERM", "EACCES"].includes(cause.code)) message = "Permission to copy the file was denied.";
    throw new AdcraftError("save_failed", message, { hint: "Choose a writable folder with enough space.", cause });
  }
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Saving a result again must not fill the folder with numbered copies of it. */
async function alreadySaved(temp, file) {
  const [ours, theirs] = await Promise.all([stat(temp), lstat(file)]);
  return theirs.isFile() && ours.size === theirs.size && await digest(temp) === await digest(file);
}

async function publishFile(temp, dir, title, extension, { overwrite, signal, usedPaths }) {
  const maxBytes = process.platform === "win32" ? Math.max(24, Math.min(130, 240 - dir.length)) : 130;
  const stem = safeName(title.replace(/\.(?:png|jpe?g|webp|gif|mov|mp4|webm|mp3|wav|m4a|ogg|flac)$/i, ""), maxBytes);
  for (let n = 1; ; n++) {
    signal?.throwIfAborted();
    const file = path.join(dir, `${stem}${n === 1 ? "" : " (" + n + ")"}.${extension}`);
    // Overwrite applies to earlier saves, never to another result in the same batch.
    const key = file.normalize("NFC").toLowerCase();
    if (usedPaths?.has(key)) continue;
    try {
      if (overwrite) await rename(temp, file);
      else await publishExclusive(temp, file);
      usedPaths?.add(key);
      return file;
    } catch (error) {
      if (overwrite || error.code !== "EEXIST") throw error;
      // An existing file that cannot be read counts as a different one.
      if (await alreadySaved(temp, file).catch(() => false)) {
        usedPaths?.add(key);
        return file;
      }
    }
  }
}

function incomplete(cause) {
  return new AdcraftError("download_incomplete", "AdCraft did not return the complete media file.", {
    hint: "Try saving it again.", retryable: true, cause,
  });
}

async function download(api, signal, assetId, versionId, handle, temp, expectedBytes) {
  const content = (download) => api.get(`/api/v2/assets/${encodeURIComponent(assetId)}/content`, {
    query: { v: versionId, download }, as: "response", signal, headers: { "accept-encoding": "identity" },
  });
  // On Windows the server may be unable to guess an attachment filename for WebP or FLAC.
  // The inline response contains the identical original without Content-Disposition.
  let response;
  try {
    const result = await content(true).catch((error) => {
      if (error.code !== "asset_extension_unsupported") throw error;
      return content(false);
    });
    response = result.data;
  } catch (cause) {
    if (cause.status || cause.code === "cancelled") throw cause;
    throw incomplete(cause);
  }
  const declared = response.headers.get("content-length");
  const length = declared === null ? expectedBytes : Number(declared);
  if (response.status !== 200 || !response.body || (expectedBytes != null && length !== expectedBytes)) {
    await response.body?.cancel().catch(() => {});
    throw incomplete();
  }
  let bytes = 0;
  const prefix = Buffer.alloc(4096);
  async function* readBody({ signal }) {
    try {
      for await (const chunk of Readable.fromWeb(response.body, { signal })) {
        if (bytes < prefix.length) prefix.set(chunk.subarray(0, prefix.length - bytes), bytes);
        bytes += chunk.length;
        if (length != null && bytes > length) break;
        yield chunk;
      }
    } catch (cause) {
      throw incomplete(cause);
    }
    if (!bytes || (length != null && bytes !== length)) throw incomplete();
  }
  await pipeline(readBody, handle.createWriteStream(), { signal });
  if ((await stat(temp)).size !== bytes) {
    throw new AdcraftError("save_failed", "Could not write the full file. Check the space on the drive.");
  }
  return { bytes, media: sniffMedia(prefix.subarray(0, bytes)) };
}

export async function saveMedia(ctx, options) {
  const { assetId, versionId, mediaType, project, title, outputDir, overwrite, expectedBytes, usedPaths } = options;
  let temp;
  let handle;
  try {
    ctx.signal?.throwIfAborted();
    const api = await ctx.getApi();
    const dir = await outputFolder(ctx, project, outputDir);
    temp = path.join(dir, `.adcraft-${randomUUID()}.part`);
    handle = await open(temp, "wx", 0o600);
    const { bytes, media } = await download(api, ctx.signal, assetId, versionId, handle, temp, expectedBytes);
    if (!media || (mediaType && media.mediaType !== mediaType)) {
      throw new AdcraftError("invalid_media", "AdCraft returned an unexpected file type. Check the result on the canvas.");
    }
    const file = await publishFile(temp, dir, title || assetId, media.extension, {
      overwrite, signal: ctx.signal, usedPaths,
    });
    if (overwrite) temp = null;
    return { path: file, bytes, mime_type: media.mimeType };
  } catch (cause) {
    if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "The save was cancelled.");
    if (cause instanceof AdcraftError) throw cause;
    throw new AdcraftError("save_failed", "The file could not be saved.", {
      hint: "Check disk space and choose a writable output folder on a local drive.", cause,
    });
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
      if (temp) await unlink(temp).catch(() => {});
    }
  }
}
