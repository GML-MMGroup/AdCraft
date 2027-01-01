const messages = {
  codex_session_not_found: ["这个 Codex 会话已结束，请从新会话接手。", "This Codex session ended. Continue in a new conversation."],
  codex_task_not_found: ["没有找到这项任务，请刷新画布。", "This task could not be found. Refresh the canvas."],
  codex_ability_unchecked: ["Codex 还没有检查所需的工具，请先在对话中检查。", "Ask Codex to check the tools this task needs."],
  codex_ability_missing: ["当前 Codex 会话缺少所需的工具。", "This Codex session lacks a required tool."],
  codex_task_claimed: ["另一个 Codex 会话正在处理这项任务。", "Another Codex conversation is working on this task."],
  codex_claim_lost: ["这项任务已交给其他会话，请查看最新进度。", "This session no longer has the task. Check the latest progress."],
  codex_task_closed: ["这次任务已结束，请查看最新任务。", "This attempt has ended. Check the latest task."],
  codex_task_already_finished: ["结果已收下，如需修改请重新运行。", "The result was already accepted. Run again to make changes."],
  codex_input_version_mismatch: ["输入版本已变化，请让 Codex 读取最新任务。", "The inputs changed. Ask Codex to read the latest task."],
  codex_result_invalid: ["回传结果未通过检查，请让 Codex 修正后重新提交。", "The result failed validation. Ask Codex to fix it and submit again."],
  codex_executor_active: ["项目由 Codex 执行，请在 Codex 对话中继续。", "Codex is handling this project. Continue in your Codex conversation."],
  provider_billing_confirmation_required: ["切换到模型服务前，请先确认供应商可能收取的费用。", "Confirm possible provider charges before switching to model services."],
  film_shots_missing: ["还有镜头缺少视频，请补齐后再合成。", "Some shots still need clips. Finish them before assembling the film."],
  node_version_not_found: ["找不到这个版本，请刷新版本列表。", "This version could not be found. Refresh the version list."],
  node_version_changed: ["当前版本已变化，操作未完成。请查看最新版本后再试。", "The current version changed. The operation was not completed. Review the latest version and try again."],
  node_executor_changed: ["执行方式已更改，本次没有启动任务。请核对最新设置后再运行。", "The executor changed. Nothing started. Check the updated settings before running again."],
  execution_cancelling: ["上一次运行正在取消，请稍后再试。", "The previous run is still being cancelled. Try again in a moment."],
  editing_export_stale: ["导出期间有镜头或声音更新，请重新导出。", "A clip or sound changed during the export. Export the film again."],
  codex_plan_invalid: ["分镜计划需要修改，请让 Codex 检查后重新提交。", "Ask Codex to review the shot plan and submit it again."],
  codex_permission_denied: ["Codex 缺少权限，请在对话中检查授权。", "Check the requested permissions in your Codex conversation."],
  codex_quota_exhausted: ["Codex 额度已用完，请在恢复后重试。", "Codex has reached its usage limit. Retry when more usage is available."],
  codex_model_unavailable: ["所选模型暂不可用，请在 Codex 中选择可用模型。", "The selected model is unavailable. Choose an available model in Codex."],
  codex_content_refused: ["工具拒绝了这次请求，请调整内容后重试。", "The tool declined this request. Review the content and try again."],
  codex_input_unusable: ["输入素材无法使用，请检查或替换后重试。", "Check or replace the unusable inputs and retry."],
  codex_tool_error: ["工具未能完成这项任务，请稍后重试。", "The tool could not finish this task. Try again later."],
  codex_other: ["Codex 未能完成任务，请在对话中查看原因。", "Codex could not finish the task. Check the conversation for details."],
  image_size_differs: ["图片尺寸与首选尺寸不同，已保留结果。", "The image was accepted at a different size than requested."],
  video_size_differs: ["视频尺寸与首选尺寸不同，已保留结果。", "The clip was accepted at a different size than requested."],
  file_already_used: ["另一个节点也用了同一个文件，请确认没有放错。", "Another node uses the same file. Check that it belongs here."],
} as const;

// What AdCraft found when it checked a returned file.
const resultProblems: Record<string, readonly [string, string]> = {
  aspect_ratio_mismatch: ["画面比例不对", "wrong aspect ratio"],
  audio_silent: ["声音是静音", "silent sound"],
  audio_stream_missing: ["缺少声音", "no sound"],
  duration_missing: ["读不到时长", "unreadable length"],
  duration_too_long: ["时长过长", "too long"],
  duration_too_short: ["时长不足", "too short"],
  file_missing: ["没有收到文件", "no file"],
  file_sha256_mismatch: ["文件在检查后又变了", "changed after its review"],
  file_too_large: ["文件太大", "file too large"],
  flat_color: ["画面只有一种颜色", "a single flat colour"],
  media_decode_failed: ["文件无法完整打开", "cannot be opened completely"],
  media_type_mismatch: ["文件类型不对", "wrong file type"],
  method_not_allowed: ["生成方式不适用于这项任务", "the generation method does not match the task"],
  contained_version_unknown: ["找不到混音中使用的声音版本", "a sound version in the mix could not be found"],
  script_invalid: ["脚本格式不对", "invalid script format"],
  text_mismatch: ["正文与结构化内容不一致", "the text differs from its structured content"],
  text_empty: ["文本是空的", "empty text"],
  text_too_long: ["文本太长", "text too long"],
  video_frozen: ["画面没有动", "no motion"],
  video_stream_missing: ["文件里没有视频画面", "no picture in the file"],
};

const missingAbility = {
  video: ["当前会话没有视频生成工具。", "This conversation has no video generation tool."],
  audio: ["当前会话没有音频生成工具。", "This conversation has no audio generation tool."],
  image: ["当前会话没有图片生成工具。", "This conversation has no image generation tool."],
  text: ["当前会话无法生成文本。", "This conversation cannot generate text."],
  reference_input: ["当前会话无法读取参考素材。", "This conversation cannot read reference files."],
  file_return: ["当前会话无法回传文件。", "This conversation cannot return files."],
};

// A reason that already names the missing tool needs no introduction.
const abilityNames = {
  video: /视频|video/i, audio: /声音|音频|音乐|配音|audio|sound|music|voice/i, image: /图片|图像|image|picture/i,
  text: /文本|文字|text/i, reference_input: /参考|reference/i, file_return: /回传|文件|file/i,
};
const CHINESE = /[\u4e00-\u9fff]/;

export function codexErrorMessage(error: unknown, language: "zh" | "en"): string {
  const item = error as { code?: unknown; message?: unknown; details?: Record<string, unknown> } | null;
  const code = typeof item?.code === "string" ? item.code.trim() : "";
  const zh = language === "zh";
  const known = Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : null;
  const summary = known?.[zh ? 0 : 1] ?? (zh ? "这次操作未能完成，请重试。" : "The action could not be completed. Try again.");
  const missing = item?.details?.missing_shot_numbers;
  if (code === "film_shots_missing" && Array.isArray(missing)) {
    const shots = [...new Set(missing.filter(n => Number.isSafeInteger(n) && n > 0))];
    if (!shots.length) return summary;
    if (zh) return `第 ${shots.join("、")} 镜缺少视频。`;
    return shots.length === 1 ? `Shot ${shots[0]} needs a clip.` : `Clips are missing for shots ${shots.join(", ")}.`;
  }
  const problems = item?.details?.problems;
  if (code === "codex_result_invalid" && Array.isArray(problems)) {
    const found = [...new Set(problems.map(problem => String((problem as { code?: unknown } | null)?.code)))]
      .filter(name => Object.hasOwn(resultProblems, name)).map(name => resultProblems[name][zh ? 0 : 1]);
    if (found.length) {
      return zh ? `回传结果未通过检查：${found.join("、")}。请让 Codex 修正后重新提交。`
        : `The result failed validation: ${found.join(", ")}. Ask Codex to fix it and submit again.`;
    }
  }
  // A tool may report a more specific reason than the general error category.
  const reason = item?.details?.reason;
  const detail = (known ? [reason, item?.message] : [item?.message, reason])
    .map(value => typeof value === "string" ? value.trim() : "")
    .find(value => value && value !== code && !/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(value));
  if (code === "codex_ability_missing") {
    const ability = item?.details?.ability;
    if (typeof ability === "string" && Object.hasOwn(missingAbility, ability)) {
      const name = ability as keyof typeof missingAbility;
      const label = missingAbility[name][zh ? 0 : 1];
      if (!detail || detail !== reason || missingAbility[name].includes(detail)) return label;
      return abilityNames[name].test(detail) && CHINESE.test(detail) === zh ? detail : `${label} ${detail}`;
    }
    return detail ?? summary;
  }
  if (!detail || detail === summary) return summary;
  return !known || (code.startsWith("codex_") && !code.startsWith("codex_task_"))
    ? `${summary} ${detail}` : summary;
}
