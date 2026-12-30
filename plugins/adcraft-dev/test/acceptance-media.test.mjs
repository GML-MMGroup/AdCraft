import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { clip, music, picture, verifyFilm, verifyPicture } from "../acceptance/media.mjs";

test("one product and a three-panel screenshot have distinct, non-flat colours", async () => {
  const single = await picture({ shot: 3 });
  const screenshot = await picture({ panels: 3 });
  await verifyPicture(single, { shot: 3 });
  await verifyPicture(screenshot, { panels: 3 });
  await assert.rejects(verifyPicture(single, { shot: 2 }), /expected shot 2/);
  await assert.rejects(verifyPicture(screenshot), /Wrong picture size/);
  assert.ok(!single.equals(await picture({ shot: 3, variant: 1 })));
  for (const bad of ["truncated", "text", "flat", "ratio"]) {
    await assert.rejects(verifyPicture(await picture({ bad })), undefined, bad);
  }
});

test("clips can change rate, duration, audio and take independently", async () => {
  const options = { fps: "30000/1001", shot: 5, seconds: 1.5 };
  const first = await clip(options);
  const redo = await clip({ ...options, variant: 1 });
  assert.ok(!first.equals(redo));
  for (const bytes of [first, redo]) {
    const result = await verifyFilm(bytes, { seconds: [1.5], shots: [5], fps: options.fps, audio: false });
    assert.equal(result.hasAudio, false);
    assert.equal(result.frames, 45);
  }
  const voiced = await clip({ seconds: 2.5, audio: true, fps: 30 });
  const result = await verifyFilm(voiced, { seconds: [2.5], fps: 30 });
  assert.equal(result.frames, 75);
  assert.ok(result.hasAudio);
});

test("decode, timing, motion, aspect ratio and audible sound fail independently", async () => {
  const check = { seconds: [5], fps: 24 };
  const failures = {
    short: /Expected duration/, ratio: /16:9/, flat: /No motion/, still: /No motion/,
    silent: /Silent soundtrack/, truncated: /frame count|Command failed/,
  };
  await Promise.all(Object.entries(failures).map(async ([bad, reason]) => {
    const bytes = await clip({ bad, audio: true });
    await assert.rejects(verifyFilm(bytes, check), reason, bad);
  }));
  await assert.rejects(verifyFilm(await clip(), check), /Missing audio/);
  const valid = await clip({ audio: true });
  await assert.rejects(verifyFilm(valid, { ...check, fps: 30 }), /Expected 30 fps/);
  await assert.rejects(verifyFilm(valid, { seconds: [5 + 1 / 24] }), /frame count/);
});

function ffmpeg(args, options) {
  return execFileSync("ffmpeg", ["-v", "error", "-xerror", ...args], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    windowsHide: true, stdio: "pipe", timeout: 15_000, ...options,
  });
}

test("sound fixtures decode as PCM, including silence and short material", async () => {
  const decode = (input) => ffmpeg(["-f", "wav", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input });
  const valid = decode(await music({ seconds: 2 }));
  assert.equal(valid.length, 24000 * 2 * 2);
  assert.ok(valid.some(Boolean));
  assert.ok(!decode(await music({ seconds: 2, bad: "silent" })).some(Boolean));
  assert.equal(decode(await music({ seconds: 2, bad: "short" })).length, valid.length / 2);
  const truncated = await music({ seconds: 2, bad: "truncated" });
  assert.throws(() => decode(truncated));
});

test("measure a real 30 s stand-in export and reject swapped shots and a one-frame cut error", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "adcraft-film-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const durations = [4, 4, 5, 6, 6, 5];
  const files = await Promise.all(durations.map(async (seconds, i) => {
    const name = `shot${i + 1}.mp4`;
    await writeFile(join(cwd, name), await clip({ shot: i + 1, seconds }));
    return "file " + name;
  }));
  await writeFile(join(cwd, "cuts.txt"), files.join("\n"));
  await writeFile(join(cwd, "music.wav"), await music());
  ffmpeg(["-f", "concat", "-i", "cuts.txt", "-i", "music.wav", "-vf", "scale=640:360",
    "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-c:a", "aac", "film.mp4"], { cwd });
  const bytes = await readFile(join(cwd, "film.mp4"));
  const result = await verifyFilm(bytes);
  assert.equal(result.frames, 720);
  assert.equal(result.fps, 24);
  assert.equal(result.seconds, 30);
  assert.equal(result.samples.length, 18);
  assert.deepEqual(result.samples.slice(1, 4).map((s) => s.frame), [48, 95, 96]);
  await assert.rejects(verifyFilm(bytes, { shots: [1, 3, 2, 4, 5, 6] }), /Frame 96: expected shot 3/);
  const seconds = [4 + 1 / 24, 4 - 1 / 24, 5, 6, 6, 5];
  await assert.rejects(verifyFilm(bytes, { seconds }), /Frame 96: expected shot 1/);
});
