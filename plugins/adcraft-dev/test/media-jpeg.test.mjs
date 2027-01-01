import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { isCompleteImage, previewFor } from "../../adcraft/skills/adcraft/scripts/lib/media.mjs";

// Pillow 13, 17x13 RGB. The progressive image restarts every MCU. The packed image
// has 16-bit and 8-bit DQTs together, plus four Huffman tables in a single DHT.
const progressive = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAx" +
  "NDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy" +
  "MjIyMjIyMjL/wgARCAANABEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAABP/EABUBAQEAAAAAAAAAAAAAAAAAAAMF/90A" +
  "BAAB/9oADAMBAAIQAxAAAAFrTf/Qa03/0WtN/9JrTf/Ta03/1GtN/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//9B/" +
  "/9F//9J//9N//9R//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//9B//9F//9J//9N//9R//8QAFBEBAAAAAAAAAAAA" +
  "AAAAAAAAAP/aAAgBAgEBPwF//9B//9F//9J//9N//9R//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//9B//9F//9J/" +
  "/9N//9R//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9B//9F//9J//9N//9R//9oADAMBAAIAAwAAABAf/9Af/9Ef" +
  "/9If/9Mf/9Qf/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//9B//9F//9J//9N//9R//8QAFBEBAAAAAAAAAAAAAAAA" +
  "AAAAAP/aAAgBAgEBPxB//9B//9F//9J//9N//9R//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9B//9F//9J//9N/" +
  "/9R//9k=", "base64");
const packed = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wDEEAEAAQEBCAEQAQkBAgEDAQoBEQEYASABGQESAQsBBAEFAQwBEwEaASEBKAEwASkBIgEb" +
  "ARQBDQEGAQcBDgEVARwBIwEqATEBOAE5ATIBKwEkAR0BFgEPARcBHgElASwBMwE6ATsBNAEtASYBHwEnAS4BNQE8AT0BNgEvATcB" +
  "PgE/ARQVHCQdFhceJSw0LSYfGBkgJy41PEQ9Ni8oIRobIikwNz5FTE1GPzgxKiMrMjlAR05PSEE6MztCSVBRSkNLUlP/wQARCAAN" +
  "ABEDASIAAhEBAxEB/8QATQABAQAAAAAAAAAAAAAAAAAAAAEQAQAAAAAAAAAAAAAAAAAAAAABAQEBAAAAAAAAAAAAAAAAAAADBREB" +
  "AAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AoCzPAAf/2Q==", "base64");
const cmyk = Buffer.from(
  "/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwAIBgYHBgUIBwcHCQkICgwUDQwLCwwZEhMPFB0aHx4dGhwcICQuJyAiLCMcHCg3KSwwMTQ0" +
  "NB8nOT04MjwuMzQy/8AAFAgADQARBEMRAE0RAFkRAEsRAP/EABYAAQEBAAAAAAAAAAAAAAAAAAAGB//EABQQAQAAAAAAAAAAAAAA" +
  "AAAAAAD/2gAOBEMATQBZAEsAAD8An1msm/gAAAAAA//Z", "base64");
const mpf = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/4gBoTVBGAElJKgAIAAAAAwAAsAcABAAAADAxMDABsAQAAQAAAAIAAAACsAcAIAAAADIAAAAA" +
  "AAAAAAADAIwBAAAAAAAAAAAAAAAAAACiAAAAcAEAAAAAAAAgICAgICAgICAgICAgICAg/9sAQwAIBgYHBgUIBwcHCQkICgwUDQwL" +
  "CwwZEhMPFB0aHx4dGhwcICQuJyAiLCMcHCg3KSwwMTQ0NB8nOT04MjwuMzQy/9sAQwEJCQkMCwwYDQ0YMiEcITIyMjIyMjIyMjIy" +
  "MjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy/8AAEQgADQARAwEiAAIRAQMRAf/EABUAAQEAAAAAAAAAAAAA" +
  "AAAAAAAF/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABYBAQEBAAAAAAAAAAAAAAAAAAAEBv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/" +
  "2gAMAwEAAhEDEQA/ALQCxmwAH//Z/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRof" +
  "Hh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAANABEBAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAU" +
  "EAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/ALQAP//Z", "base64");

function ffmpeg(...args) {
  return execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=96x80:r=8", ...args, "pipe:1"], {
    windowsHide: true, timeout: 6000,
  });
}

async function check(bytes, label) {
  const api = { get: async () => ({ data: new Response(bytes) }) };
  const result = await previewFor({ getApi: async () => api }, { assetId: "image", versionId: "1", mediaType: "image", label });
  assert.equal(result?.mimeType, "image/jpeg", label);
  assert.equal(isCompleteImage(bytes), true, label);
}

test("accept progressive restart scans, mixed-precision packed tables and CMYK", async () => {
  for (const [name, bytes] of Object.entries({ progressive, packed, cmyk })) {
    await check(bytes, name);
    assert.equal(isCompleteImage(bytes.subarray(0, -1)), false);
  }
  const invalid = Buffer.from(packed);
  const second = invalid.indexOf(Buffer.from([0xff, 0xdb])) + 4 + 129;
  assert.equal(invalid[second], 1);
  invalid[second] = 0x21;
  assert.equal(isCompleteImage(invalid, { preview: true }), false);
});

test("accept 48 real FFmpeg frames across 4:4:4, 4:2:2 and 4:2:0", async () => {
  for (const [index, format] of ["yuvj444p", "yuvj422p", "yuvj420p"].entries()) {
    const stream = ffmpeg("-frames:v", "16", "-pix_fmt", format, "-c:v", "mjpeg",
      "-q:v", String(2 + index * 4), "-f", "image2pipe");
    let start = 0;
    for (let i = 0; i < 16; i++) {
      const end = stream.indexOf(Buffer.from([0xff, 0xd9]), start);
      assert.ok(end > start);
      await check(stream.subarray(start, end + 2), format + " frame " + i);
      start = end + 2;
    }
    assert.equal(start, stream.length);
  }
});

test("a complete primary photo may be followed by another MPF image, video or metadata", async () => {
  const video = ffmpeg("-frames:v", "2", "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4");
  assert.equal(video.toString("latin1", 4, 8), "ftyp");
  await check(mpf, "Pillow MPO");
  await check(Buffer.concat([progressive, video]), "appended MP4");
  await check(Buffer.concat([cmyk, Buffer.from("trailing metadata")]), "metadata");
  // APP segments may contain an embedded thumbnail with its own EOI.
  const app = Buffer.from([0xff, 0xe1, 0, 4, 0xff, 0xd9]);
  assert.equal(isCompleteImage(Buffer.concat([cmyk.subarray(0, 2), app, cmyk.subarray(2, -2)])), false);
  assert.equal(isCompleteImage(Buffer.concat([progressive.subarray(0, -2), cmyk])), false);
});
