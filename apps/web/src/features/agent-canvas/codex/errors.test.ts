import { describe, expect, it } from "vitest";
import { codexErrorMessage } from "./errors.ts";

const contractCodes = [
  "codex_session_not_found", "codex_task_not_found", "codex_ability_unchecked",
  "codex_ability_missing", "codex_task_claimed", "codex_claim_lost", "codex_task_closed",
  "codex_task_already_finished", "codex_input_version_mismatch", "codex_result_invalid",
  "codex_executor_active", "provider_billing_confirmation_required", "film_shots_missing",
  "node_version_not_found", "node_version_changed", "node_executor_changed", "codex_plan_invalid",
  "execution_cancelling", "editing_export_stale",
  "codex_permission_denied", "codex_quota_exhausted", "codex_model_unavailable",
  "codex_content_refused", "codex_input_unusable", "codex_tool_error", "codex_other",
  "image_size_differs", "video_size_differs", "file_already_used",
];

describe("Codex error messages", () => {
  it.each(contractCodes)("explains %s in both languages without exposing codes", code => {
    const zh = codexErrorMessage({ code }, "zh");
    const en = codexErrorMessage({ code }, "en");
    expect(zh).toMatch(/[\u4e00-\u9fff].*。$/);
    expect(en).toMatch(/^[A-Z].*\.$/);
    expect(zh).not.toBe(codexErrorMessage(null, "zh"));
    expect(en).not.toBe(codexErrorMessage(null, "en"));
    expect(zh + en).not.toContain(code);
  });

  it("shows the concrete reason once when a required tool is missing", () => {
    const code = "codex_ability_missing";
    const message = "当前会话没有视频生成工具。";
    const reason = "This conversation has no video tool.";
    expect(codexErrorMessage({ code, message }, "zh")).toBe(message);
    expect(codexErrorMessage({ code, message, details: { ability: "video" } }, "en"))
      .toBe("This conversation has no video generation tool.");
    expect(codexErrorMessage({ code, message, details: { ability: "video", reason: "No access here." } }, "en"))
      .toBe("This conversation has no video generation tool. No access here.");
    const own = { code, details: { ability: "image", reason: "当前会话没有图像生成工具" } };
    expect(codexErrorMessage(own, "zh")).toBe("当前会话没有图像生成工具");
    expect(codexErrorMessage(own, "en"))
      .toBe("This conversation has no image generation tool. 当前会话没有图像生成工具");
    expect(codexErrorMessage({ code, message, details: { reason } }, "en")).toBe(reason);
    expect(codexErrorMessage({ code, message, details: { reason: " " } }, "zh")).toBe(message);
    expect(codexErrorMessage({ code, message: code }, "en")).toBe("This Codex session lacks a required tool.");
  });

  it("names what was wrong with a refused file", () => {
    const refused = (...codes: unknown[]) => ({
      code: "codex_result_invalid", message: "The submitted result does not meet the task requirements.",
      details: { problems: codes.map(code => ({ code, expected: "16:9", actual: "1254x1254" })) },
    });
    expect(codexErrorMessage(refused("aspect_ratio_mismatch", "video_frozen", "video_frozen"), "zh"))
      .toBe("回传结果未通过检查：画面比例不对、画面没有动。请让 Codex 修正后重新提交。");
    expect(codexErrorMessage(refused("aspect_ratio_mismatch", "video_frozen"), "en"))
      .toBe("The result failed validation: wrong aspect ratio, no motion. Ask Codex to fix it and submit again.");
    const mix = refused("method_not_allowed", "contained_version_unknown");
    expect(codexErrorMessage(mix, "zh")).toMatch(/生成方式.*混音.*声音版本/);
    expect(codexErrorMessage(mix, "en")).toMatch(/generation method.*sound version.*mix/);
    // Codes from a newer server or malformed entries fall back to the general sentence.
    expect(codexErrorMessage(refused("future_check", null, "constructor"), "zh"))
      .toMatch(/^回传结果未通过检查，请让 Codex 修正后重新提交。/);
  });

  it("preserves the server message after a localized explanation for unknown errors", () => {
    const error = { code: "future_error", message: "Check the file.", details: { reason: "other" } };
    expect(codexErrorMessage(error, "zh")).toBe("这次操作未能完成，请重试。 Check the file.");
    expect(codexErrorMessage(error, "en")).toBe("The action could not be completed. Try again. Check the file.");
  });

  it("tolerates malformed codes and detail fields", () => {
    for (const code of [42, null, {}, [], false, "__proto__", "constructor", ["codex_tool_error"]]) {
      expect(codexErrorMessage({ code, message: 5, details: { reason: [] } }, "en"))
        .toBe(codexErrorMessage(null, "en"));
    }
  });

  it("does not call a rejected submission a restore", () => {
    expect(codexErrorMessage({ code: "node_version_changed" }, "zh"))
      .toBe("当前版本已变化，操作未完成。请查看最新版本后再试。");
    expect(codexErrorMessage({ code: "node_version_changed" }, "en"))
      .toBe("The current version changed. The operation was not completed. Review the latest version and try again.");
  });

  it("names each missing shot once and ignores invalid numbers", () => {
    const missing = (numbers: unknown[]) => ({
      code: "film_shots_missing", details: { missing_shot_numbers: numbers },
    });
    const error = missing([3, 5, 3, 0, -1, 0.5, null, "bad", {}]);
    expect(codexErrorMessage(error, "zh")).toBe("第 3、5 镜缺少视频。");
    expect(codexErrorMessage(error, "en")).toBe("Clips are missing for shots 3, 5.");
    expect(codexErrorMessage(missing([3]), "en")).toBe("Shot 3 needs a clip.");
    expect(codexErrorMessage(missing([null]), "zh")).toBe("还有镜头缺少视频，请补齐后再合成。");
  });
});
