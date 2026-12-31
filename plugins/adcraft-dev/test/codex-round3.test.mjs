import assert from "node:assert/strict";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { codexMock, media } from "../codex-mock.mjs";
import { example } from "../codex-schema.mjs";
import { success } from "../harness.mjs";
import { localEditor, sha } from "../../adcraft/skills/adcraft/scripts/lib/codex-folder.mjs";

const brief = example("brief");
const abilities = example("session-report.request").abilities;
const agentModel = example("session-report.request").agent_model;
const agent = example("claim.request").agent;
const plan = example("plan.request");

async function setup(t, report = { abilities, agent_model: agentModel }) {
  const mock = await codexMock(t);
  const call = await mock.connect();
  success("takeover", await call("takeover", { project_id: brief.project_id, open: false, ...report }));
  success("plan", await call("plan", { project_id: brief.project_id, items: [plan.items[1]] }));
  success("run", await call("run", { project_id: brief.project_id, all_drafts: true, wait_seconds: 1 }));
  const tasks = success("tasks", await call("tasks", { project_id: brief.project_id })).tasks;
  return { mock, call, task: tasks[0] };
}

test("a user-owned file claim needs only file_return and sends own_file", async t => {
  const report = { abilities: { ...abilities, image: { state: "unavailable", reason: "No image generator" } }, agent_model: agentModel };
  const { mock, call, task } = await setup(t, report);
  const result = success("claim", await call("claim", {
    project_id: brief.project_id, task_ids: [task.task_id], ...agent, own_file: true,
  }));
  assert.equal(result.claims[0].task_id, task.task_id);
  assert.equal(mock.requests.findLast(request => request.path.endsWith("/claim"))?.body.own_file, true);
  assert.match(result.claims[0].subagent_prompt, /do not generate/i);
  const file = join(result.claims[0].folder, "user.png");
  await writeFile(file, media.image);
  success("submit", await call("submit", {
    project_id: brief.project_id, task_id: task.task_id, file, file_sha256: sha(media.image), method: "user_file",
    agent: { ...agent, role: "image" }, review_note: "Checked the user's file.",
  }));
});

test("media submissions require a reviewed digest and a file inside out", async t => {
  const { call, task } = await setup(t);
  const claimed = success("claim", await call("claim", { project_id: brief.project_id, task_ids: [task.task_id], ...agent })).claims[0];
  const outside = join(claimed.folder, "..", "outside.png");
  await writeFile(outside, media.image);
  const missingDigest = await call("submit", {
    project_id: brief.project_id, task_id: task.task_id, file: outside, method: "native_tool",
    tool: "image_gen", agent: { ...agent, role: "image" }, review_note: "Checked the picture.",
  });
  assert.equal(missingDigest.error.code, "invalid_arguments");
  assert.match(missingDigest.error.message, /file_sha256/i);
  const wrongFolder = await call("submit", {
    project_id: brief.project_id, task_id: task.task_id, file: outside, file_sha256: sha(media.image), method: "native_tool",
    tool: "image_gen", agent: { ...agent, role: "image" }, review_note: "Checked the picture.",
  });
  assert.equal(wrongFolder.error.code, "invalid_arguments");
  assert.match(wrongFolder.error.message, /out/i);
  const composition = await call("submit", {
    project_id: brief.project_id, task_id: task.task_id, file: join(claimed.out, "x.png"), file_sha256: sha(media.image),
    method: "local_composition", tool: "ffmpeg", agent: { ...agent, role: "image" }, review_note: "Checked the picture.",
  });
  assert.equal(composition.error.code, "codex_result_invalid");
  assert.match(composition.error.message, /method|composition/i);
  const externalFolder = join(claimed.folder, "external");
  await mkdir(externalFolder);
  const externalFile = join(externalFolder, "linked.png");
  await writeFile(externalFile, media.image);
  const linked = join(claimed.out, "external");
  await symlink(externalFolder, linked, "junction");
  const redirected = await call("submit", {
    project_id: brief.project_id, task_id: task.task_id, file: join(linked, "linked.png"), file_sha256: sha(media.image), method: "native_tool",
    tool: "image_gen", agent: { ...agent, role: "image" }, review_note: "Checked the picture.",
  });
  assert.equal(redirected.error.code, "invalid_arguments");
  assert.match(redirected.error.message, /out/i);
});

test("substituting a directory link for out does not move the assignment boundary", async t => {
  const { mock, call, task } = await setup(t);
  const [work] = success("claim", await call("claim", { task_ids: [task.task_id], ...agent })).claims;
  const other = join(work.folder, "other");
  await rename(work.out, other);
  await symlink(other, work.out, "junction");
  const file = join(work.out, "outside.png");
  await writeFile(file, media.image);
  const result = await call("submit", { task_id: task.task_id, file, file_sha256: sha(media.image),
    method: "native_tool", tool: "image_gen", agent, review_note: "Checked." });
  assert.equal(mock.submissions.length, 0);
  assert.match(result.error.message, /copy.*out/i);
});

test("a reported local editor cannot pass as an image generator under a different name", async t => {
  const { mock, call, task } = await setup(t, { agent_model: agentModel,
    abilities: { ...abilities, image: { ...abilities.image, tool: "ImageMagick" } } });
  const [work] = success("claim", await call("claim", { task_ids: [task.task_id], ...agent })).claims;
  const file = join(work.out, "image.png");
  await writeFile(file, media.image);
  const result = await call("submit", { task_id: task.task_id, file, file_sha256: sha(media.image),
    method: "native_tool", tool: "editor", agent, review_note: "Checked." });
  assert.equal(mock.submissions.length, 0);
  assert.equal(result.error.details.problems[0].code, "method_not_allowed");
});

test("an editor is recognised by the start of its name, as on the server", () => {
  for (const name of ["FF-MPEG v7.1", "ffmpeg.exe", "FFmpeg (zoompan, libx264)", " re_motion 4.0", "Python + Pillow",
    "Python script using cv2", "local composition", "本地 FFmpeg 合成", "用 FFmpeg 脚本"]) assert.ok(localEditor(name), name);
  for (const name of [undefined, "image_gen__imagegen", "Imagine with OpenCV", "image_gen, cropped with FFmpeg",
    "可灵视频（FFmpeg 裁切）"]) assert.ok(!localEditor(name), name);
});

test("user_file remains valid for an ordinary assignment", async t => {
  const { call, task } = await setup(t);
  const claimed = success("claim", await call("claim", { project_id: brief.project_id, task_ids: [task.task_id], ...agent })).claims[0];
  const file = join(claimed.folder, "user-upload.png");
  await writeFile(file, media.image);
  const result = success("submit", await call("submit", {
    project_id: brief.project_id, task_id: task.task_id, file, file_sha256: sha(media.image), method: "user_file",
    agent: { ...agent, role: "image" }, review_note: "Checked the user's file.",
  }));
  assert.equal(result.receipt.task.status, "succeeded");
});

test("an audio local composition is a mix and records contained versions", async t => {
  const mock = await codexMock(t);
  const call = await mock.connect();
  success("takeover", await call("takeover", { project_id: brief.project_id, open: false, abilities, agent_model: agentModel }));
  const musicItem = plan.items.find(item => item.purpose === "music");
  const voiceItem = { item_key: "voice", purpose: "voice", title: "Voice", prompt: "Read the approved line." };
  success("plan", await call("plan", { project_id: brief.project_id, items: [musicItem, voiceItem] }));
  success("run", await call("run", { project_id: brief.project_id, all_drafts: true, wait_seconds: 1 }));
  const tasks = success("tasks", await call("tasks", { project_id: brief.project_id })).tasks;
  const voice = tasks.find(item => item.node_id === "node_voice");
  const music = tasks.find(item => item.node_id === "node_music");
  assert.ok(voice && music, JSON.stringify(tasks));
  const claimVoice = success("claim", await call("claim", { project_id: brief.project_id, task_ids: [voice.task_id], ...agent, role: "audio" })).claims[0];
  const voiceFile = join(claimVoice.out, "voice.wav");
  await writeFile(voiceFile, media.audio);
  const voiceResult = success("submit", await call("submit", {
    project_id: brief.project_id, task_id: voice.task_id, file: voiceFile, file_sha256: sha(media.audio), method: "native_tool",
    tool: "sound.generate_audio", agent: { ...agent, role: "audio" }, review_note: "Checked the voice.",
  }));
  const voiceVersion = voiceResult.version.version_id;
  const claimMusic = success("claim", await call("claim", { project_id: brief.project_id, task_ids: [music.task_id], ...agent, role: "audio" })).claims[0];
  const musicFile = join(claimMusic.out, "music.wav");
  await writeFile(musicFile, media.audio);
  const musicResult = success("submit", await call("submit", {
    project_id: brief.project_id, task_id: music.task_id, file: musicFile, file_sha256: sha(media.audio), method: "native_tool",
    tool: "sound_generate_audio", agent: { ...agent, role: "audio" }, review_note: "Checked the music.",
  }));
  const musicVersion = musicResult.version.version_id;
  const redraw = success("redraw", await call("redraw", {
    node_id: music.node_id, mode: "replace", instruction: "Mix voice and music",
  }));
  const mixTask = redraw.tasks.find(task => task.node_id === music.node_id);
  assert.notEqual(mixTask.task_id, music.task_id);
  const claimMix = success("claim", await call("claim", { project_id: brief.project_id, task_ids: [mixTask.task_id], ...agent, role: "audio" })).claims[0];
  const mixFile = join(claimMix.out, "mix.wav");
  await writeFile(mixFile, media.audio);
  mock.versions.set("node_still", [{ kind: "image", version_id: "version_picture" }]);
  const unknown = await call("submit", {
    project_id: brief.project_id, task_id: mixTask.task_id, file: mixFile, file_sha256: sha(media.audio), method: "local_composition",
    tool: "ffmpeg", contains_version_ids: ["version_picture", "version_missing"], agent: { ...agent, role: "audio" }, review_note: "Checked the mix.",
  });
  assert.equal(unknown.error.code, "codex_result_invalid");
  assert.equal(unknown.error.details.problems.length, 2);
  assert.match(unknown.error.message, /contained|sound|version/i);
  const mix = success("submit", await call("submit", {
    project_id: brief.project_id, task_id: mixTask.task_id, file: mixFile, file_sha256: sha(media.audio), method: "local_composition",
    tool: "ffmpeg", contains_version_ids: [voiceVersion, musicVersion], agent: { ...agent, role: "audio" }, review_note: "Checked the voice and music mix.",
  }));
  assert.deepEqual(mix.receipt.task.result.contains_version_ids, [voiceVersion, musicVersion]);
  assert.equal(mix.version.version_no, 2);
  assert.doesNotMatch(mix.summary, /preview/i);
});
