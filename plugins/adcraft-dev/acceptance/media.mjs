import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const colours = ["de4040", "32b56e", "3876e4", "f1c52a", "b342cc", "26c8ce"];

async function command(tool, args) {
  const { stdout } = await run(tool, ["-v", "error", ...args], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    windowsHide: true, timeout: 30_000,
  });
  return stdout;
}

async function scratch(work) {
  const dir = await mkdtemp(join(tmpdir(), "adcraft-media-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function encode(ext, args, bad) {
  return scratch(async (dir) => {
    const path = join(dir, "fixture." + ext);
    await command("ffmpeg", ["-xerror", ...args, "-threads", "1", path]);
    const bytes = await readFile(path);
    return bad === "truncated" ? bytes.subarray(0, Math.floor(bytes.length / 3) | 1) : bytes;
  });
}

function colour(shot) {
  assert.ok(Number.isInteger(shot) && shot >= 1 && shot <= 60);
  return colours[(shot - 1) % colours.length];
}

const box = (x, y, w, h, c) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:t=fill:c=${c}`;

// Seven-segment labels avoid a dependency on host fonts and fontconfig.
function shotLabel(shot) {
  const digits = ["abcdef", "bc", "abdeg", "abcdg", "bcfg", "acdfg", "acdefg", "abc", "abcdefg", "abcdfg"];
  const segments = {
    a: [2, 0, 14, 2], b: [16, 2, 2, 14], c: [16, 18, 2, 14], d: [2, 32, 14, 2],
    e: [0, 18, 2, 14], f: [0, 2, 2, 14], g: [2, 16, 14, 2],
  };
  return [...String(shot)].flatMap((digit, i) => [...digits[digit]].map((letter) => {
    const [x, y, w, h] = segments[letter];
    return box((shot < 10 ? 23 : 12) + i * 22 + x, 56 + y, w, h, "white");
  }));
}

// Leave a band of untouched colour above the bottle for sampling after re-encoding.
function scene({ shot, variant, seconds, fps, bad }) {
  assert.ok(Number.isInteger(variant) && variant >= 0);
  assert.match(String(fps), /^\d+(?:[./]\d+)?$/);
  assert.ok(Number.isFinite(seconds) && seconds > 0);
  const rate = `r=${fps}:d=${seconds}`;
  const tint = "0x" + colour(shot);
  const bg = `color=c=${tint}:s=${bad === "ratio" ? 180 : 320}x180:${rate}`;
  if (bad === "flat") return bg;
  const bottle = [
    `color=c=${tint}:s=64x128:${rate}`, box(18, 0, 28, 24, "white"),
    box(16, 0, 32, 12, "0x203040"), box(6, 22, 52, 8, "white"),
    box(0, 30, 64, 98, "white"), box(4, 44, 56, 56, "0x203040"),
    box(4, 106, 56, 10, variant % 2 ? "0xf4bd28" : tint), ...shotLabel(shot),
  ].join(",");
  const x = "(W-w)/2" + (bad === "still" ? "" : `+0.25*W*sin(2.5*t+${variant})`);
  return `${bg}[bg];${bottle}[b];[bg][b]overlay=x='${x}':y=30:shortest=1`;
}

export async function picture({ shot = 1, variant = 0, panels = 1, bad } = {}) {
  assert.ok([undefined, "text", "truncated", "flat", "ratio"].includes(bad));
  if (bad === "text") return Buffer.from("This is plain text with a .png filename.");
  assert.ok(panels === 1 || panels === 3);
  const args = [];
  for (let i = 0; i < panels; i++) {
    const source = scene({ shot: shot + i, variant, seconds: 1, fps: 1, bad });
    args.push("-f", "lavfi", "-i", source);
  }
  if (panels === 3) args.push("-filter_complex", "hstack=inputs=3");
  return encode("png", [...args, "-frames:v", "1", "-c:v", "png", "-update", "1"], bad);
}

function tone(seconds, silent) {
  assert.ok(Number.isFinite(seconds) && seconds > 0);
  // An original pulsing chord makes a silent or missing track measurable.
  const wave = silent ? "0" :
    "(0.12*sin(2*PI*220*t)+0.06*sin(2*PI*330*t)+0.04*sin(2*PI*550*t))*(0.7+0.3*cos(4*PI*t))";
  return ["-f", "lavfi", "-i", `aevalsrc='${wave}':s=24000:d=${seconds}`];
}

export async function music({ seconds = 30, bad } = {}) {
  assert.ok([undefined, "short", "silent", "truncated"].includes(bad));
  const input = tone(bad === "short" ? seconds / 2 : seconds, bad === "silent");
  return encode("wav", [...input, "-c:a", "pcm_s16le"], bad);
}

export async function clip({ shot = 1, variant = 0, seconds = 5, fps = 24, audio = false, bad } = {}) {
  assert.ok([undefined, "ratio", "short", "flat", "still", "silent", "truncated"].includes(bad));
  if (bad === "short") seconds /= 2;
  const input = scene({ shot, variant, seconds, fps, bad });
  const sound = audio || bad === "silent" ? [...tone(seconds, bad === "silent"), "-c:a", "aac"] : ["-an"];
  return encode("mp4", ["-f", "lavfi", "-i", input, ...sound, "-c:v", "libx264",
    "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", "-movflags", "+faststart"], bad);
}

function assertColour(pixels, shot, label) {
  const expected = Buffer.from(colour(shot), "hex");
  // Allow RGB / YUV conversion and lossy compression, well below the palette separation.
  assert.ok(expected.every((v, i) => Math.abs(v - pixels[i]) < 35),
    `${label}: expected shot ${shot} #${colour(shot)}, found #${pixels.toString("hex", 0, 3)}`);
}

export async function verifyPicture(bytes, { shot = 1, panels = 1 } = {}) {
  return scratch(async (dir) => {
    const path = join(dir, "image.png");
    const rgb = join(dir, "pixels");
    await writeFile(path, bytes);
    await command("ffmpeg", ["-xerror", "-f", "image2pipe", "-c:v", "png", "-i", path,
      "-pix_fmt", "rgb24", "-f", "rawvideo", rgb]);
    const pixels = await readFile(rgb);
    assert.equal(bytes.readUInt32BE(16), 320 * panels, "Wrong picture size");
    assert.equal(bytes.readUInt32BE(20), 180, "Wrong picture size");
    assert.equal(pixels.length, 320 * panels * 180 * 3, "Wrong picture size");
    for (let i = 0; i < panels; i++) {
      assertColour(pixels.subarray(i * 320 * 3), shot + i, `Panel ${i + 1}`);
      const centre = 3 * 320 * (panels * 90 + i);
      const row = pixels.subarray(centre, centre + 320 * 3);
      assert.ok(row.some((v, j) => Math.abs(row[j % 3] - v) > 50), "Flat picture");
    }
  });
}

const frameSize = 32 * 18 * 3;

function sampleShots(pixels, fps, shots, seconds) {
  const samples = [];
  let endSeconds = 0;
  for (const [i, shot] of shots.entries()) {
    const start = Math.round(endSeconds * fps);
    endSeconds += seconds[i];
    const end = Math.round(endSeconds * fps);
    const frame = (n) => pixels.subarray(n * frameSize, (n + 1) * frameSize);
    for (const n of [start, Math.floor((start + end) / 2), end - 1]) {
      const sample = frame(n).subarray((32 + 16) * 3);
      assertColour(sample, shot, `Frame ${n}`);
      samples.push({ frame: n, shot, rgb: sample.toString("hex", 0, 3) });
    }
    const first = frame(start);
    let moving = false;
    for (let n = start + 1; n < end && !moving; n++) {
      const delta = frame(n).reduce((sum, v, j) => sum + Math.abs(v - first[j]), 0);
      moving = delta / frameSize > 2;
    }
    assert.ok(moving, `No motion in shot ${shot}`);
  }
  return samples;
}

function frameRate(value) {
  const [numerator, denominator = 1] = String(value).split("/").map(Number);
  const rate = numerator / denominator;
  assert.ok(Number.isFinite(rate) && rate > 0, `Invalid frame rate ${value}`);
  return rate;
}

export async function verifyFilm(bytes, {
  seconds = [4, 4, 5, 6, 6, 5], shots = seconds.map((_, i) => i + 1), audio = true, fps: expectedRate,
} = {}) {
  assert.equal(seconds.length, shots.length);
  const target = seconds.reduce((a, b) => a + b, 0);
  return scratch(async (dir) => {
    const path = join(dir, "export.mp4");
    const rgb = join(dir, "pixels");
    const pcm = join(dir, "samples");
    await writeFile(path, bytes);
    const input = ["-threads", "1", "-f", "mov", "-i", path];
    const { streams, format } = JSON.parse(await command("ffprobe",
      ["-count_frames", "-show_streams", "-show_format", "-of", "json", ...input]));
    const video = streams.find((s) => s.codec_type === "video");
    assert.ok(video, "Missing video stream");
    assert.equal(video.width * 9, video.height * 16, "Expected 16:9");
    const fps = frameRate(video.r_frame_rate);
    assert.ok(Math.abs(frameRate(video.avg_frame_rate) - fps) <= 0.001, "Inconsistent frame rate");
    if (expectedRate != null) {
      assert.ok(Math.abs(fps - frameRate(expectedRate)) <= 0.001, `Expected ${expectedRate} fps, got ${fps}`);
    }
    for (const duration of [video.duration, format.duration]) {
      assert.ok(Math.abs(Number(duration) - target) <= 1 / fps + 1e-6,
        `Expected duration ${target}s within one frame, got ${duration}s`);
    }
    const frames = Number(video.nb_read_frames);
    assert.equal(frames, Math.round(target * fps), "Wrong decoded frame count");
    if (video.nb_frames) assert.equal(Number(video.nb_frames), frames, "Wrong declared frame count");
    const track = streams.find((s) => s.codec_type === "audio");
    const hasAudio = Boolean(track);
    if (audio) {
      assert.ok(track, "Missing audio stream");
      assert.ok(Math.abs(Number(track.duration) - target) <= 1 / fps + 1e-6, "Wrong audio duration");
    }
    const sound = hasAudio ? ["-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", pcm] : [];
    await command("ffmpeg", ["-xerror", ...input, "-map", "0:v:0", "-vf", "scale=32:18:flags=area",
      "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", rgb, ...sound]);
    if (audio) {
      const samples = await readFile(pcm);
      let power = 0;
      for (let i = 0; i < samples.length; i += 2) power += samples.readInt16LE(i) ** 2;
      assert.ok(Math.sqrt(power / (samples.length / 2)) > 32, "Silent soundtrack");
    }
    const pixels = await readFile(rgb);
    assert.equal(pixels.length, frames * frameSize, "Missing decoded pixels");
    const samples = sampleShots(pixels, fps, shots, seconds);
    return { seconds: Number(format.duration), frames, fps, hasAudio, samples };
  });
}
