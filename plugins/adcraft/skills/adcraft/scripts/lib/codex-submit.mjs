import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";

import { checkAgent, credit, currentClaim, localEditor, readReport, saveClaim, sha, taskPath, unnamed } from "./codex-folder.mjs";
import { isLanguageModel, sameModel } from "./codex-session.mjs";
import { taskTitle } from "./title.mjs";
import { publicField } from "./context.mjs";
import { AdcraftError } from "./errors.mjs";
import { previewFor, sniffMedia } from "./media.mjs";

function invalid(message) {
  throw new AdcraftError("invalid_arguments", message);
}

function changed() {
  return new AdcraftError("codex_file_changed",
    "The file changed after review. Open it again and supply the new file_sha256. 文件已改变，请重新检查。");
}

// A disk-backed Blob checks the underlying file on every read, including the multipart upload.
// Hash and send the same snapshot without holding a second copy of a large video in memory.
async function checkedFile(work, record, file, expected, method) {
  if (!isAbsolute(file) || /^[/\\]{2}/.test(file)) invalid("Choose an absolute local file path.");
  try {
    const actualPath = await realpath(file);
    if (method !== "user_file") {
      const output = join(record.folder, "out");
      const outside = relative(await realpath(output), actualPath);
      if (!(await lstat(record.folder)).isDirectory() || !(await lstat(output)).isDirectory() ||
          outside === ".." || outside.startsWith(".." + sep) || isAbsolute(outside)) {
        invalid("Copy the reviewed file into this assignment's out folder before submitting it.");
      }
    }
    const stat = await lstat(actualPath);
    if (!stat.isFile() || stat.size < 1) invalid("Choose a non-empty regular file.");
    if (stat.size > record.maximum_bytes) invalid(`The file exceeds the ${record.maximum_bytes} byte limit.`);
    const blob = await openAsBlob(actualPath);
    const head = Buffer.from(await blob.slice(0, 64).arrayBuffer());
    const mime = sniffMedia(head)?.mimeType ?? "application/octet-stream";
    const hash = createHash("sha256");
    for await (const chunk of blob.stream()) {
      work.signal.throwIfAborted();
      hash.update(chunk);
    }
    const digest = hash.digest("hex");
    if (expected && digest !== expected.toLowerCase()) throw changed();
    return { file_sha256: digest, blob: blob.slice(0, blob.size, mime) };
  } catch (error) {
    if (error instanceof AdcraftError || work.signal.aborted) throw error;
    if (error.name === "NotReadableError") throw changed();
    throw new AdcraftError("codex_file_unreadable", "Cannot read the output. Check its local path and permissions.");
  }
}

// The reviewed script becomes the result without being typed again. Conversations also send both.
async function scriptIn(blob, given) {
  let text = "";
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
  } catch (error) {
    if (error.name === "NotReadableError") throw changed();
  }
  if (!text.trim()) invalid("The file has no readable UTF-8 text. Save the script as UTF-8 or supply its text.");
  const words = value => value.replace(/\r\n?/g, "\n").trim();
  if (given && words(given) !== words(text)) invalid("The file and the text differ. Supply only the one that was reviewed.");
  return given ?? text;
}

function explain(problem) {
  const labels = {
    aspect_ratio_mismatch: "Wrong aspect ratio", media_type_mismatch: "Wrong file type",
    duration_too_short: "Too short", duration_too_long: "Too long", duration_missing: "The length is unreadable",
    audio_stream_missing: "The sound is missing", audio_silent: "The sound is silent",
    video_stream_missing: "The file has no picture track", video_frozen: "The clip has no motion",
    flat_color: "The picture is a single flat colour", media_decode_failed: "The file does not decode completely",
    file_missing: "The file is missing or empty", file_too_large: "The file is too large",
    file_sha256_mismatch: "The file changed after review",
    text_empty: "The text is blank", text_too_long: "The text is too long", script_invalid: "The script document is invalid",
    method_not_allowed: "This submission method is not allowed", contained_version_unknown: "A sound version in the mix is unknown",
  };
  const { code, expected, actual } = problem;
  const label = problem.message || labels[code] || String(code).replaceAll("_", " ");
  const show = value => typeof value === "string" ? value : JSON.stringify(value);
  return [label, expected != null && "expected " + show(expected), actual != null && "got " + show(actual)]
    .filter(Boolean).join(", ") + ".";
}

export async function returnResult(ctx, work, input) {
  const { task_id, file, method, model, review_note, structured_content } = input;
  // Some hosts fill every field, the unused ones with an empty string.
  const text = input.text?.trim() ? input.text : undefined;
  const tool = unnamed(input.tool) ? undefined : input.tool;
  const contains_version_ids = [...new Set(input.contains_version_ids ?? [])];
  if (!file && !text) invalid("Return one finished file or nonblank text.");
  if (!file && method === "user_file") invalid("Submit the user's own file, not its words.");
  if (!review_note.trim()) invalid("Describe what the main agent checked before submitting.");
  const record = await currentClaim(work, task_id);
  const report = await readReport(work);
  const zh = report?.language === "zh";
  const agent = credit(input.agent, zh, record.agent);
  checkAgent(record, agent);
  // A language model that calls a tool does not make the picture or sound.
  const { used, requested, available } = report?.agent_model ?? {};
  const writers = [agent.model, report?.abilities?.text?.model, used, requested, ...available ?? []].filter(Boolean);
  const writes = name => isLanguageModel(name) || writers.some(writer => sameModel(writer, name));
  if (["local_composition", "native_tool"].includes(method) && (!tool || writes(tool))) {
    const known = method === "native_tool" && record.ability_tool;
    invalid("Name the tool that made the result, not a language model." + (known ? " This session reported " + known + "." : ""));
  }
  const methods = {
    text: ["model_text", "user_file"], image: ["native_tool", "user_file"],
    video: ["native_tool", "user_file", "local_composition"],
    audio: ["native_tool", "user_file", "local_composition"],
  }[record.kind] ?? [];
  const resultProblem = (code, expected, actual, message) => {
    throw new AdcraftError("codex_result_invalid", message, {
      status: 422, retryable: true, details: { problems: [{ code, expected, actual, message }] },
    });
  };
  if (!methods.includes(method)) resultProblem("method_not_allowed", methods, method, "This submission method is not allowed for this task.");
  if (record.own_file && method !== "user_file") resultProblem("method_not_allowed", "user_file", method, "This assignment is for the user's own file. Submit it with method user_file.");
  if (method === "native_tool" && (record.local_editor || record.preview_only || localEditor(tool))) {
    resultProblem("method_not_allowed", "native_tool generator", tool, record.kind === "image"
      ? "A local editor cannot generate this picture. Use an image generator or the user's own file."
      : "An editor is not a generator. Report the mix or requested video preview as local_composition.");
  }
  if (record.kind === "audio" && method === "local_composition" && !contains_version_ids.length) {
    resultProblem("contained_version_unknown", "one or more sound version ids", [], "An audio mix must list the sound version ids it contains.");
  }
  if (record.kind !== "audio" && contains_version_ids.length) {
    resultProblem("method_not_allowed", [], "contains_version_ids", "Only an audio mix may contain sound version ids.");
  }
  if (method === "local_composition" && record.kind === "video" && !input.allow_local_composition) {
    invalid("A locally composed preview needs the user's explicit request and allow_local_composition.");
  }
  if (!record.verified) throw new AdcraftError("codex_input_unusable", "Verify the assignment inputs with adcraft_claim before submitting.");
  const script = record.kind === "text";
  if (!script && (!file || text)) invalid("Supply only the actual media file.");
  const { claim_id, input_version } = record;
  const execution = { agent, method, tool };
  const maker = method === "model_text" || (method !== "user_file" && !writes(model));
  if (maker && !unnamed(model)) execution.model = model;
  const submission = { claim_id, input_version, execution, review_note, text, structured_content, contains_version_ids };
  const form = new FormData();
  const pending = { execution: JSON.parse(JSON.stringify(execution, publicField)) };
  if (!file) {
    pending.text_sha256 = sha(text);
  } else {
    const expected = input.file_sha256 ?? record.pending?.file_sha256;
    if (!expected && !text) invalid("Supply file_sha256 for the reviewed file, or reuse the recovered pending submission.");
    const { file_sha256, blob } = await checkedFile(work, record, file, expected, method);
    Object.assign(pending, { file, file_sha256, contains_version_ids });
    if (script) submission.text = await scriptIn(blob, text);
    else {
      submission.file_sha256 = file_sha256;
      form.set("file", blob, basename(file));
    }
  }
  form.set("submission", JSON.stringify(submission));
  // Keep paths and digests, never conversation text, review notes or a copy of the submitted text.
  await saveClaim(work, { ...record, pending });
  let receipt;
  try {
    const response = await work.api.post(taskPath(work, task_id) + "/submit", { form, signal: work.signal });
    receipt = response.data;
  } catch (error) {
    if (error.code === "codex_result_invalid" && Array.isArray(error.details?.problems)) {
      const descriptions = error.details.problems.map(explain);
      throw new AdcraftError(error.code, descriptions.join(" "), {
        details: error.details, status: 422, retryable: true, hint: "Correct each problem and review again. This claim is still valid.",
      });
    }
    if (error.cause?.name === "NotReadableError") throw changed();
    throw error;
  }
  const { task } = receipt;
  const version = task.result;
  const warnings = (version?.notices ?? []).map(n => n.message);
  if (method === "local_composition" && task.kind === "video") warnings.push(zh ? "本地合成，仅供预览。" : "Locally composed preview only.");
  await saveClaim(work, { ...record, pending: null }).catch(() => warnings.push(zh ? "结果已接收，重试前请先核对回执。"
    : "Accepted. Check the receipt before retrying."));
  const preview = await previewFor(ctx, {
    assetId: version?.asset_id, versionId: version?.version_id, mediaType: task.kind, label: task.title,
  });
  const publishing = task.status === "publishing";
  const version_id = version?.version_id ?? version?.text_version_id;
  const node = { id: task.node_id, title: task.title, type: task.kind, version_id, asset_id: version?.asset_id,
    status: publishing ? "working" : "ready" };
  const title = taskTitle(task, zh);
  const no = version?.version_no;
  const saved = no ? (zh ? `已保存为第 ${no} 版。` : ` was saved as version ${no}.`) : (zh ? "已保存。" : " was saved.");
  const status = publishing ? (zh ? "已接收，正在发布。" : " was accepted and is being published.") : saved;
  const previewOnly = task.kind === "video" && method === "local_composition";
  const summary = title + status + (previewOnly ? (zh ? "仅供预览。" : " Preview only.") : "");
  return {
    summary, images: preview ? [preview] : [],
    data: {
      state: publishing ? "working" : "ready", project: work.project, nodes: [node], receipt, version,
      pending: null, ready_tasks: [], warnings,
      next: [{ tool: "adcraft_tasks", arguments: { project_id: work.project.id }, why: zh ? "查看剩余任务。" : "Check remaining work." }],
    },
  };
}
