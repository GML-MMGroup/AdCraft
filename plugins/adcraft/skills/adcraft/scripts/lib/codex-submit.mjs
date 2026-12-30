import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";

import { currentClaim, saveClaim, sha, taskPath } from "./codex-folder.mjs";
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
async function checkedFile(work, record, file, expected) {
  if (!isAbsolute(file) || /^[/\\]{2}/.test(file)) invalid("Choose an absolute local file path.");
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size < 1) invalid("Choose a non-empty regular file.");
    if (stat.size > record.maximum_bytes) invalid(`The file exceeds the ${record.maximum_bytes} byte limit.`);
    const blob = await openAsBlob(file);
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
  };
  const { code, expected, actual } = problem;
  const label = problem.message || labels[code] || String(code).replaceAll("_", " ");
  const show = value => typeof value === "string" ? value : JSON.stringify(value);
  return [label, expected != null && "expected " + show(expected), actual != null && "got " + show(actual)]
    .filter(Boolean).join(", ") + ".";
}

export async function returnResult(ctx, work, input) {
  const { task_id, file, text, method, tool, model, agent, review_note, structured_content } = input;
  if (file ? text !== undefined : !text?.trim()) invalid("Return one finished file or nonblank text.");
  if (!review_note.trim()) invalid("Describe what the main agent checked before submitting.");
  if (["local_composition", "native_tool"].includes(method) && !tool?.trim()) invalid("Name the tool that made the result.");
  if (method === "local_composition" && !input.allow_local_composition) {
    invalid("A locally composed preview needs the user's explicit request and allow_local_composition.");
  }
  const record = await currentClaim(work, task_id);
  if (!record.verified) throw new AdcraftError("codex_input_unusable", "Verify the assignment inputs with adcraft_claim before submitting.");
  if (record.kind === "text" && file) invalid("Supply the finished text.");
  if (record.kind !== "text" && !file) invalid("Supply the actual media file.");
  if (method === "local_composition" && record.kind !== "video") invalid("Local composition is only for video previews.");
  if (record.preview_only && method === "native_tool") invalid("A local composition must be reported as a preview.");
  const { claim_id, input_version } = record;
  const execution = { agent, method, tool, model };
  const submission = { claim_id, input_version, execution, review_note, text, structured_content };
  const form = new FormData();
  const pending = { execution: JSON.parse(JSON.stringify(execution, publicField)) };
  if (file) {
    const expected = input.file_sha256 ?? record.pending?.file_sha256;
    const { file_sha256, blob } = await checkedFile(work, record, file, expected);
    submission.file_sha256 = file_sha256;
    Object.assign(pending, { file, file_sha256 });
    form.set("file", blob, basename(file));
  } else {
    pending.text_sha256 = sha(text);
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
  if (method === "local_composition") warnings.push("Locally composed preview only. 本地合成，仅供预览。");
  await saveClaim(work, { ...record, pending: null }).catch(() => warnings.push("Accepted. Check the receipt before retrying."));
  const preview = await previewFor(ctx, {
    assetId: version?.asset_id, versionId: version?.version_id, mediaType: task.kind, label: task.title,
  });
  const publishing = task.status === "publishing";
  const version_id = version?.version_id ?? version?.text_version_id;
  const node = { id: task.node_id, title: task.title, type: task.kind, version_id, asset_id: version?.asset_id,
    status: publishing ? "working" : "ready" };
  const status = publishing ? "Accepted and publishing" : receipt.replayed ? "Already stored" : "Stored";
  const summary = `${status} ${version_id ?? task.title}.${method === "local_composition" ? " Preview only." : ""}`;
  return {
    summary, images: preview ? [preview] : [],
    data: {
      state: publishing ? "working" : "ready", project: work.project, nodes: [node], receipt, version,
      pending: null, ready_tasks: [], warnings,
      next: [{ tool: "adcraft_tasks", arguments: { project_id: work.project.id }, why: "Check remaining work." }],
    },
  };
}
