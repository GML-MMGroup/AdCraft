import { describe, expect, it } from "vitest";

import { V2ApiError } from "../../../api/agentCanvasApi.ts";
import { conversationRecoveryFromError } from "./conversationRecovery.ts";

function apiError(status: number, code: string | undefined, message: string) {
  return new V2ApiError({
    status,
    code,
    message,
    details: {},
    violations: [],
    suggestedActions: [],
    payload: null,
  });
}

it("classifies Brand context changes as authority conflicts", () => {
  expect(conversationRecoveryFromError("composer", apiError(409, "brand_context_stale", "Brief changed"), { retryable: true })).toMatchObject({ action: "review" });
});

describe("conversationRecoveryFromError", () => {
  it.each([
    [409, "media_reference_stale", "Select it again"],
    [422, "media_reference_invalid", "Remove duplicate or invalid references"],
    [422, "guided_reference_model_incompatible", "This model cannot use"],
  ] as const)("requires correcting a %s %s selection before retrying", (status, code, copy) => {
    expect(conversationRecoveryFromError("composer", apiError(status, code, "Rejected"), { retryable: true }))
      .toMatchObject({ action: "none", message: expect.stringContaining(copy) });
  });

  it("keeps message-send failures concise while preserving exact technical detail", () => {
    const recovery = conversationRecoveryFromError(
      "composer",
      apiError(500, "provider_unavailable", "Request failed with status 500"),
      { retryable: true },
    );

    expect(recovery).toMatchObject({
      scope: "composer",
      title: "Response could not be submitted",
      message: "Your message is still here. Try sending it again.",
      action: "retry",
    });
    expect(JSON.parse(recovery.technicalDetail!)).toEqual({
      status: 500,
      code: "provider_unavailable",
      message: "Request failed with status 500",
    });
    expect(`${recovery.title} ${recovery.message}`).not.toMatch(/Request failed|Invalid|\[\d+\]/i);
  });

  it("offers refresh for a timeline read failure", () => {
    expect(conversationRecoveryFromError(
      "timeline",
      new Error("Invalid chatTimeline.presentation_items[0]"),
    )).toMatchObject({
      scope: "timeline",
      title: "Conversation could not be refreshed",
      action: "refresh",
      technicalDetail: "Invalid chatTimeline.presentation_items[0]",
    });
  });

  it("does not invent retries for permission and contract failures", () => {
    expect(conversationRecoveryFromError(
      "workflow",
      apiError(403, "forbidden", "Not allowed"),
    )).toMatchObject({ action: "none" });
    expect(conversationRecoveryFromError(
      "workflow",
      apiError(422, "workflow_contract_invalid", "Invalid workflow.nodes[0]"),
    )).toMatchObject({ action: "none" });
    expect(conversationRecoveryFromError(
      "composer",
      apiError(422, "chat_message_invalid", "Invalid message payload"),
      { retryable: true },
    )).toMatchObject({ action: "none" });
  });

  it("keeps structured backend diagnostics behind technical details", () => {
    const recovery = conversationRecoveryFromError("workflow", new V2ApiError({
      status: 409,
      code: "workflow_revision_conflict",
      message: "The workflow changed.",
      details: { expected_revision: 8, current_revision: 9 },
      stage: "publishing",
      violations: [{ path: "workflow.revision", message: "stale" }],
      suggestedActions: [{ action: "refresh" }],
      payload: null,
    }));

    expect(recovery.technicalDetail).toContain('"status": 409');
    expect(recovery.technicalDetail).toContain('"stage": "publishing"');
    expect(recovery.technicalDetail).toContain('"expected_revision": 8');
    expect(recovery.technicalDetail).toContain('"path": "workflow.revision"');
    expect(recovery.technicalDetail).toContain('"action": "refresh"');
  });

  it("asks the user to review refreshed authority after a stale response", () => {
    expect(conversationRecoveryFromError(
      "workflow",
      apiError(409, "guided_interaction_stale", "Revision no longer current"),
    )).toMatchObject({
      action: "review",
      title: "Conversation state changed",
    });
  });

  it("does not offer Refresh or Continue for an orphaned guided stall", () => {
    const recovery = conversationRecoveryFromError(
      "workflow",
      apiError(409, "guidance_orphaned_stall", "The active operation no longer exists."),
    );

    expect(recovery).toMatchObject({
      action: "none",
      title: "Guided step requires recovery",
    });
    expect(`${recovery.title} ${recovery.message}`).not.toMatch(/refresh|continue/i);
  });
});
