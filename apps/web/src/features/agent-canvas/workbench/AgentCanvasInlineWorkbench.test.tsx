import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderModelSummaryV1 } from "../../../api/providerRegistry.ts";
import { V2ApiError } from "../../../api/v2Client.ts";
import { SaveIcon } from "../../../icons.tsx";
import type {
  AgentCanvasWorkflowV2,
  CanvasNodeTypeV2,
  CanvasNodeV2,
  CanvasRuntimeSnapshotV2,
  NodeRuntimeV2,
  PresentationStreamEventV1,
} from "../../../types-v2.ts";
import { AgentCanvasInlineWorkbench } from "./AgentCanvasInlineWorkbench.tsx";
import { CodexCanvasContext, emptyCodexCanvas } from "../codex/context.ts";
import { normalizeCodexProjectStateV1 } from "../codex/wire.ts";
import projectState from "../codex/fixtures/project-state.json";
import { hasPromptReadyDraft } from "../model/promptPreparation.ts";
import { useNodeWorkbenchDraft } from "./useNodeWorkbenchDraft.ts";
import * as presentationStreams from "../runtime/useAgentCanvasPresentationStreams.ts";
import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";
import { inputManifestAuditFromEvent } from "../runtime/inputManifestAudit.ts";
import { normalizeCanvasRuntimeEventV2 } from "../model/normalizers.ts";
import { LocaleProvider } from "../../../i18n/locale.tsx";

function makeNode(type: CanvasNodeTypeV2, status: CanvasNodeV2["status"] = "draft"): CanvasNodeV2 {
  return {
    node_id: `${type}-node`,
    workflow_id: "workflow-1",
    node_type: type,
    creative_role: type === "text" ? "general_text" : type === "script" ? "script" : type === "image" ? "general_image" : type === "video" ? "general_video" : type === "audio" ? "general_audio" : "editing",
    role_contract_version: "ad-media-role-v1",
    title: `${type} node`,
    status,
    summary_prompt: null,
    generation_prompt: type === "editing" ? null : `Prepare the ${type} node.`,
    structured_content: type === "text" ? { content: "Initial brief" } : type === "script" ? { script_text: "Open on dawn." } : {},
    model_id: null,
    parameters: {},
    prompt_context_snapshot_id: null,
    output_asset_id: null,
    position: { x: 120, y: 140 },
    revision: 1,
    error: null,
    prompt_preparation: type === "editing" ? null : {
      status: "ready",
      operation_id: `prepare-${type}`,
      attempt_no: 1,
      context_snapshot_id: `snapshot-${type}`,
      prompt_digest: "a".repeat(64),
      role_variant: null,
      recipe_id: null,
      recipe_version: null,
      recipe_digest: null,
      requirement_revision_id: null,
      requirement_revision_no: null,
      document_revisions: {},
      binding_digest: null,
      style_projection_digest: null,
      brief_digest: null,
      parameter_origins: [],
      attempt_stage: "ready",
      error: null,
      updated_at: "2026-07-31T00:00:00Z",
    },
    created_at: "2026-07-31T00:00:00Z",
    updated_at: "2026-07-31T00:00:00Z",
  };
}

function makeWorkflow(node: CanvasNodeV2): AgentCanvasWorkflowV2 {
  return {
    workflow_id: "workflow-1",
    project_id: "project-1",
    workflow_schema_version: 2,
    canvas_model: "agent_canvas_v1",
    revision: 1,
    layout_revision: 1,
    nodes: [node],
    bindings: [],
    assets: [],
  };
}

function makeReferenceWorkflow(target: CanvasNodeV2): AgentCanvasWorkflowV2 {
  const source = {
    ...makeNode("image", "ready"),
    node_id: "source-image",
    title: "Character board",
    output_asset_id: "source-image-asset",
    output_asset_version_id: "source-version",
  };
  return {
    ...makeWorkflow(target),
    nodes: [source, target],
    bindings: [{
      binding_id: "source-binding",
      workflow_id: "workflow-1",
      source: { kind: "node_output", source_node_id: source.node_id },
      target_node_id: target.node_id,
      input_role: "image_reference",
      enabled: true,
      order: 0,
      label: null,
      metadata: {},
      created_at: "2026-07-31T00:00:00Z",
      updated_at: "2026-07-31T00:00:00Z",
    }],
    assets: [{
      asset_id: "source-image-asset",
      version_id: "source-version",
      project_id: "project-1",
      workflow_id: "workflow-1",
      media_type: "image",
      source_type: "generated",
      display_name: "Character board",
      mime_type: "image/webp",
      status: "ready",
      size_bytes: 0,
      storage_key: null,
      preview_url: "/assets/character-board.webp",
      media_url: "/assets/character-board.webp",
      width: 1024,
      height: 1024,
      duration_seconds: null,
      checksum: "source-image-checksum",
      source_semantic_role: null,
      source_node_id: source.node_id,
      source_execution_id: null,
      provider: null,
      model_id: null,
      prompt_provenance: {},
      quality_metadata: {},
      created_at: "2026-07-31T00:00:00Z",
    }],
  } as AgentCanvasWorkflowV2;
}

function makeTextReferenceWorkflow(target: CanvasNodeV2): AgentCanvasWorkflowV2 {
  const source = {
    ...makeNode("text", "ready"),
    node_id: "source-text",
    title: "World Setting",
    structured_content: { content: "A calm morning in a riverside park." },
  };
  return {
    ...makeWorkflow(target),
    nodes: [source, target],
    bindings: [{
      binding_id: "text-binding",
      workflow_id: "workflow-1",
      source: { kind: "node_output", source_node_id: source.node_id },
      target_node_id: target.node_id,
      input_role: "text_context",
      enabled: true,
      order: 0,
      label: null,
      metadata: {},
      created_at: "2026-07-31T00:00:00Z",
      updated_at: "2026-07-31T00:00:00Z",
    }],
    assets: [],
  } as AgentCanvasWorkflowV2;
}

function renderWorkbench(node: CanvasNodeV2, overrides: Record<string, unknown> = {}) {
  const props = {
    workflow: makeWorkflow(node),
    node,
    patchNode: vi.fn().mockResolvedValue(undefined),
    patchBinding: vi.fn().mockResolvedValue(undefined),
    deleteBinding: vi.fn().mockResolvedValue(undefined),
    onRun: vi.fn().mockResolvedValue(undefined),
    onSaveImageToLibrary: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    onOpenEditing: vi.fn(),
    onOpenAssets: vi.fn(),
    onUploadReferences: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  const view = render(<AgentCanvasInlineWorkbench {...props} />);
  return { ...props, view };
}

function failedRuntime(node: CanvasNodeV2): NodeRuntimeV2 {
  return {
    node_id: node.node_id,
    visible_status: "failed",
    phase: null,
    execution_id: "execution-accepted",
    provider_task_id: null,
    run_intent_snapshot_id: "intent-accepted",
    parameter_compilation_snapshot_id: null,
    effective_parameters: {},
    normalizations: [],
    omitted_optional_inputs: [],
    waiting_for_node_ids: [],
    blocked_by_node_ids: [],
    attempt_no: 1,
    updated_at: "2026-10-25T08:00:01Z",
    error: {
      code: "provider_generation_failed",
      message: "429 SetLimitExceeded: Safe Experience Mode usage limit reached.",
      retryable: false,
    },
  };
}

function generatedWorkflow(run: string, omissions?: unknown[]) {
  const node = {
    ...makeNode("image", "ready"), output_asset_id: "beach", output_asset_version_id: `version-${run}`,
  };
  const workflow = makeReferenceWorkflow(node);
  workflow.assets.push({
    ...workflow.assets[0], asset_id: "beach", version_id: node.output_asset_version_id,
    source_node_id: node.node_id, source_execution_id: run,
    generation_provenance: omissions ? { omitted_optional_inputs: omissions } : {},
  });
  return workflow;
}

const noPicture = { binding_id: "source-binding", source_node_id: "source-image", reason_code: "omitted_no_output" };

function privacyError(index: number | null) {
  return `media_api_failed:\nprovider=volcengine\nresponse_body=${JSON.stringify({ error: {
    code: "InputImageSensitiveContentDetected.PrivacyInformation",
    message: `The input image ${index === null ? "" : `'content[${index}]' `}may contain real person.`,
    param: index === null ? null : `content[${index}]`,
  } })}\npayload={"prompt":"Private campaign prompt"}`;
}

function privacyManifest(node: CanvasNodeV2) {
  return {
    node_id: node.node_id, execution_id: "execution-accepted", input_manifest_id: "privacy-manifest",
    node_run_id: "node-run", text_inputs: [], world_setting_inputs: [], omitted_optional_inputs: [],
    media_inputs: ["other-image", "other-video", "source-image-asset"].map((id, index) => ({
      binding_id: index === 2 ? "source-binding" : `other-${index}`,
      source_node_id: index === 2 ? "source-image" : null,
      asset_id: id, media_type: index === 1 ? "video" as const : "image" as const,
      input_role: "image_reference" as const, source_semantic_role: null,
      transport_type: "data_url", display_order: index, checksum: index === 2 ? "source-image-checksum" : null,
    })),
  };
}

function failedAttempt(runtime: NodeRuntimeV2): NonNullable<CanvasNodeV2["latest_attempt"]> {
  return {
    execution_id: runtime.execution_id!,
    member_id: "member-accepted",
    run_intent_snapshot_id: runtime.run_intent_snapshot_id,
    status: "failed",
    created_at: "2026-10-25T08:00:00Z",
    updated_at: runtime.updated_at,
    error: runtime.error,
  };
}

const descriptorVideoModel: ProviderModelSummaryV1 = {
  model_ref: "volcengine_ark:doubao-seedance-2-0-260128",
  provider_id: "volcengine_ark",
  provider_model_id: "doubao-seedance-2-0-260128",
  display_name: "Seedance 2.0",
  capability: "video",
  capability_metadata: {},
  availability: "available",
  unavailable_reason: null,
  catalog_revision: 4,
  adapter_id: "ark-video-v1",
  transport_kind: "ark_video_native",
  release_tier: "default",
  conformance_status: "compatible",
  accepted_input_modes: ["text"],
  parameter_schema_id: "ark-video-v1",
  parameter_descriptors: [{
    name: "duration_seconds",
    value_type: "integer",
    allowed_values: [],
    minimum: 1,
    maximum: 30,
    default: 5,
  }],
  reference_policy: null,
};

function withDescriptorVideoModel(node: CanvasNodeV2): CanvasNodeV2 {
  return {
    ...node,
    model_summary: {
      model_ref: descriptorVideoModel.model_ref,
      provider_id: descriptorVideoModel.provider_id,
      display_name: descriptorVideoModel.display_name,
      capability: "video",
      availability: "available",
      unavailable_reason: null,
      catalog_revision: descriptorVideoModel.catalog_revision,
    },
  };
}

const audioVideoModel: ProviderModelSummaryV1 = {
  ...descriptorVideoModel,
  parameter_descriptors: [
    ...descriptorVideoModel.parameter_descriptors!,
    { name: "generate_audio", value_type: "boolean", allowed_values: [], minimum: null, maximum: null, default: true },
  ],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentCanvasInlineWorkbench", () => {
  it.each(["checking", "unavailable"] as const)("blocks single-node handoff when executors are %s", executorStatus => {
    const node = makeNode("video");
    const refresh = vi.fn();
    const onRun = vi.fn();
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, executorStatus, refresh }}>
      <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node} patchNode={vi.fn()}
        onRun={onRun} onClose={vi.fn()} />
    </CodexCanvasContext.Provider>);
    const run = screen.getByRole("button", { name: "Hand to Codex" }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    fireEvent.click(run);
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Choose model")).toBeNull();
    expect(screen.queryByText("Execution and versions")).toBeNull();
  });

  it("offers only a retry while it is unknown who works on the project", () => {
    const node = makeNode("video");
    const refresh = vi.fn();
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, executorStatus: "unavailable", refresh }}>
      <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node} patchNode={vi.fn()}
        onRun={vi.fn()} onClose={vi.fn()} />
    </CodexCanvasContext.Provider>);
    expect(screen.getByText("Could not verify who will run each node.")).toBeTruthy();
    const [retry, ...others] = screen.getAllByRole("button");
    expect(others).toEqual([]);
    fireEvent.click(retry);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each(["draft", "failed"] as const)("passes fresh consent for each paid %s run inside a Codex project", async status => {
    const node = makeNode("image", status);
    if (status === "failed") node.error = {
      code: "provider_delivery_failed", message: "Try again", retryable: true,
      actionable_failure: { failure_class: "external", retry_scope: "execution", user_action: "retry", retryable: true },
    };
    const state = normalizeCodexProjectStateV1({ ...projectState, nodes: [
      { node_id: node.node_id, executor: "provider", executor_source: "node" },
    ] });
    const onRun = vi.fn().mockResolvedValue(undefined);
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, state }}>
      <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node}
        patchNode={vi.fn()} onRun={onRun} onClose={vi.fn()} />
    </CodexCanvasContext.Provider>);
    const run = screen.getByRole("button", { name: status === "failed" ? "Retry image node" : "Run image node" });
    fireEvent.click(run);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onRun).not.toHaveBeenCalled();
    for (const count of [1, 2]) {
      fireEvent.click(run);
      expect(onRun).toHaveBeenCalledTimes(count - 1);
      fireEvent.click(screen.getByRole("button", { name: "Allow provider charges" }));
      await waitFor(() => expect(onRun).toHaveBeenCalledTimes(count));
      expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ node_id: node.node_id }), "provider", {});
    }
  });

  describe("a paid run belongs to the work shown in its question", () => {
    function paidWorkbench(initial = makeNode("video"), workflow = makeReferenceWorkflow(initial)) {
      const onRun = vi.fn().mockResolvedValue(undefined);
      const patchNode = vi.fn().mockResolvedValue(undefined);
      const props = {
        workflow, node: initial, patchNode, onRun, onClose: vi.fn(), providerDefaultModelRef: "first",
        providerModels: [audioVideoModel], onSaveImageToLibrary: vi.fn(), onDelete: vi.fn(), onOpenEditing: vi.fn(),
      };
      const renderPaid = (overrides = {}, codex = false) => (
        <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, usesCodex: () => codex }}>
          <AgentCanvasInlineWorkbench {...props} {...overrides} />
        </CodexCanvasContext.Provider>
      );
      const view = render(renderPaid());
      const ask = () => fireEvent.click(screen.getByRole("button", { name: /^(Run|Retry|Regenerate) .* node$/ }));
      const approve = () => screen.getByRole("button", { name: "Allow provider charges" });
      function expectExpired() {
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.getByText(/changed.*Nothing started/)).toBeTruthy();
        expect(onRun).not.toHaveBeenCalled();
      }
      return { ask, approve, expectExpired, patchNode, onRun, workflow,
        rerender: (overrides = {}, codex = false) => view.rerender(renderPaid(overrides, codex)) };
    }

    it.each(["draft", "failed", "ready"] as const)("closes on a new revision of a %s video and asks again", async status => {
      const node = { ...makeNode("video", status), parameters: { duration_seconds: 5 } };
      const panel = paidWorkbench(node);
      panel.ask();
      const oldAnswer = panel.approve();
      const next = { ...node, revision: 2, parameters: { duration_seconds: 10 } };
      panel.rerender({ node: next, workflow: makeReferenceWorkflow(next) });
      fireEvent.click(oldAnswer);
      panel.expectExpired();
      expect(panel.patchNode).not.toHaveBeenCalled();
      panel.ask();
      fireEvent.click(panel.approve());
      await waitFor(() => expect(panel.onRun).toHaveBeenCalledOnce());
      expect(panel.onRun).toHaveBeenCalledWith(expect.objectContaining({ revision: 2 }), "provider", expect.any(Object));
    });

    it.each(["image", "script", "text", "audio"] as const)("closes on a distant prompt edit in a %s node", type => {
      const node = { ...makeNode(type), generation_prompt: "A".repeat(400) + " morning" };
      const panel = paidWorkbench(node);
      panel.ask();
      panel.approve();
      panel.rerender({ node: { ...node, generation_prompt: "A".repeat(400) + " evening", revision: 2 } });
      panel.expectExpired();
    });

    it.each(["binding", "version", "asset", "text", "model", "executor", "draft", "revision"] as const)(
      "withdraws the question on a %s change even without a new workflow revision", change => {
        const node = makeNode("video");
        const panel = paidWorkbench(node, change === "text" ? makeTextReferenceWorkflow(node) : makeReferenceWorkflow(node));
        panel.ask();
        panel.approve();
        const workflow = structuredClone(panel.workflow);
        if (change === "binding") workflow.bindings[0].enabled = false;
        if (change === "version") workflow.nodes[0].output_asset_version_id = "replacement";
        if (change === "asset") workflow.assets[0].version_id = "replacement";
        if (change === "text") workflow.nodes[0].structured_content.content = "Different world";
        if (change === "draft") fireEvent.change(screen.getByLabelText("Generation prompt"), { target: { value: "Local edit" } });
        else if (change === "model") panel.rerender({ providerDefaultModelRef: "second" });
        else if (change === "revision") panel.rerender({ node: { ...node, revision: 2 } });
        else panel.rerender({ workflow }, change === "executor");
        panel.expectExpired();
        expect(panel.patchNode).not.toHaveBeenCalled();
        panel.rerender();
        expect(screen.queryByRole("dialog")).toBeNull();
      });

    it("does not revive an open question after an older workflow arrives and is replaced", () => {
      const node = { ...makeNode("video"), revision: 3 };
      const panel = paidWorkbench(node);
      panel.ask();
      panel.approve();
      const older = { ...node, revision: 2 };
      panel.rerender({ node: older, workflow: makeReferenceWorkflow(older) });
      panel.rerender();
      panel.expectExpired();
    });

    it("withdraws approval if an unresolved binding switches to another input", () => {
      const node = makeNode("image");
      const workflow = makeReferenceWorkflow(node);
      workflow.nodes = [node];
      const panel = paidWorkbench(node, workflow);
      panel.ask();
      panel.approve();
      const next = structuredClone(workflow);
      next.bindings[0].source = { kind: "node_output", source_node_id: "new-source" };
      panel.rerender({ workflow: next });
      panel.expectExpired();
    });

    it("checks pinned asset versions while ignoring other nodes and unselected versions", async () => {
      const node = makeNode("video");
      const workflow = makeReferenceWorkflow(node);
      workflow.bindings[0].source = { kind: "image_asset", source_asset_id: "source-image-asset", source_asset_version_id: "pinned" };
      const panel = paidWorkbench(node, workflow);
      panel.ask();
      const newer = structuredClone(workflow);
      newer.revision++;
      newer.nodes[0].revision++;
      newer.assets[0].version_id = "other";
      panel.rerender({ workflow: newer });
      panel.approve();
      const replaced = structuredClone(newer);
      replaced.bindings[0].source = { ...workflow.bindings[0].source, source_asset_version_id: "replacement" };
      panel.rerender({ workflow: replaced });
      panel.expectExpired();
      panel.ask();
      fireEvent.click(panel.approve());
      await waitFor(() => expect(panel.onRun).toHaveBeenCalledOnce());
      expect(panel.onRun).toHaveBeenCalledWith(expect.objectContaining({ revision: 1 }), "provider", { [replaced.bindings[0].binding_id]: [null, "replacement"] });
    });

    it("finishes saving a local prompt before asking and runs that acknowledged revision without another patch", async () => {
      const node = makeNode("image");
      const panel = paidWorkbench(node);
      const saved = { ...node, revision: 2, generation_prompt: "New prompt" };
      const pending = Promise.withResolvers<void>();
      panel.patchNode.mockImplementation(async (_id, _patch, options) => {
        await pending.promise;
        options.onSaved(saved);
      });
      fireEvent.change(screen.getByLabelText("Generation prompt"), { target: { value: saved.generation_prompt } });
      panel.ask();
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(async () => { pending.resolve(); });
      panel.rerender({ node: saved, workflow: makeReferenceWorkflow(saved) });
      fireEvent.click(panel.approve());
      await waitFor(() => expect(panel.onRun).toHaveBeenCalledOnce());
      expect(panel.onRun).toHaveBeenCalledWith(expect.objectContaining({ revision: 2, generation_prompt: "New prompt" }), "provider", expect.any(Object));
      expect(panel.patchNode).toHaveBeenCalledOnce();
    });

    it("names the inputs it showed and asks again if the server finds newer ones", async () => {
      const node = makeNode("video");
      const workflow = makeTextReferenceWorkflow(node);
      Object.assign(workflow.nodes[0], { revision: 7, output_asset_version_id: null });
      const panel = paidWorkbench(node, workflow);
      const refresh = vi.fn();
      panel.rerender({ onWorkflowRefresh: refresh });
      // Another tab changed the script, and this page has not heard of it yet.
      panel.onRun.mockRejectedValueOnce(new V2ApiError({ status: 412, code: "node_revision_conflict", message: "Changed", details: {}, payload: {} }));
      panel.ask();
      fireEvent.click(panel.approve());
      await waitFor(() => expect(screen.getByText(/changed.*Nothing started/)).toBeTruthy());
      expect(panel.onRun).toHaveBeenCalledWith(expect.anything(), "provider", { [workflow.bindings[0].binding_id]: [7, null] });
      expect(refresh).toHaveBeenCalledOnce();
      panel.ask();
      expect(panel.approve()).toBeTruthy();
    });

    it("consumes each answer once, including when another question for the same node opens", async () => {
      const node = makeNode("image");
      const onRun = vi.fn();
      const { result } = renderHook(() => useNodeWorkbenchDraft({
        node, workflow: makeWorkflow(node), onRun, patchNode: vi.fn(), onSaveImageToLibrary: vi.fn(),
      }), { wrapper: ({ children }) => (
        <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true }}>{children}</CodexCanvasContext.Provider>
      ) });
      await act(async () => result.current.run());
      const dismissed = result.current.confirmRun;
      act(() => result.current.cancelRunConfirmation());
      await act(async () => result.current.run());
      const answer = result.current.confirmRun;
      await act(async () => dismissed());
      expect(onRun).not.toHaveBeenCalled();
      await act(async () => answer());
      await act(async () => answer());
      expect(onRun).toHaveBeenCalledOnce();
      expect(onRun.mock.calls[0][0]).not.toBe(node);
    });

    it.each(["parameter", "model", "prompt"] as const)("cannot reuse an earlier answer after a local %s edit", async field => {
      const node = makeNode("video");
      const onRun = vi.fn();
      const { result } = renderHook(() => useNodeWorkbenchDraft({
        node, workflow: makeWorkflow(node), onRun, patchNode: vi.fn(), onSaveImageToLibrary: vi.fn(),
      }), { wrapper: ({ children }) => (
        <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true }}>{children}</CodexCanvasContext.Provider>
      ) });
      await act(async () => { await result.current.run(); });
      const answer = result.current.confirmRun;
      act(() => {
        if (field === "parameter") result.current.setParameters({ duration_seconds: 12 });
        if (field === "model") result.current.setModelSelection("explicit", "other");
        if (field === "prompt") result.current.setPrompt("Another ending");
        answer();
      });
      await act(async () => answer());
      expect(onRun).not.toHaveBeenCalled();
      expect(result.current.confirmingRun).toBe(false);
    });
  });

  it("keeps the clicked executor when the node changes to paid while saving", async () => {
    const node = makeNode("image");
    const onRun = vi.fn().mockResolvedValue(undefined);
    const saving = Promise.withResolvers<void>();
    const patchNode = vi.fn(() => saving.promise);
    const panel = (executor: "provider" | "codex") => {
      const state = normalizeCodexProjectStateV1({ ...projectState, nodes: [
        { node_id: node.node_id, executor, executor_source: "node" },
      ] });
      return <CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, state }}>
        <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node}
          patchNode={patchNode} onRun={onRun} onClose={vi.fn()} />
      </CodexCanvasContext.Provider>;
    };
    const view = render(panel("codex"));
    fireEvent.change(screen.getByLabelText("Generation prompt"), { target: { value: "A blue sky" } });
    fireEvent.click(screen.getByRole("button", { name: "Hand to Codex" }));
    await waitFor(() => expect(patchNode).toHaveBeenCalledOnce());
    view.rerender(panel("provider"));
    await act(async () => saving.resolve());
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ generation_prompt: "A blue sky" }), "codex");
  });

  it.each(["image", "video", "audio", "text", "script"] as const)("hands %s to Codex without model or prompt preparation", async type => {
    const node = makeNode(type);
    node.prompt_preparation!.status = "queued";
    node.parameters = { requested_duration_seconds: 4 };
    const onRun = vi.fn().mockResolvedValue(undefined);
    const patchNode = vi.fn();
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, usesCodex: () => true }}>
      <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node}
        patchNode={patchNode} onRun={onRun} onClose={vi.fn()} providerModelsError="Unavailable catalog" />
    </CodexCanvasContext.Provider>);
    expect(hasPromptReadyDraft([node], () => true)).toBe(true);
    expect(hasPromptReadyDraft([node])).toBe(false);
    expect(screen.getByText("Handled by Codex")).toBeTruthy();
    expect(screen.queryByText("Unavailable catalog")).toBeNull();
    expect(screen.queryByText("Prompt is being prepared...")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hand to Codex" }));
    await waitFor(() => expect(onRun).toHaveBeenCalledOnce());
    expect(patchNode).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps a note editable without offering a handoff in the workbench or details", async () => {
    const node = { ...makeNode("text", "ready"), generation_prompt: null };
    const state = normalizeCodexProjectStateV1({ ...projectState, nodes: [
      { node_id: node.node_id, executor: "codex", executor_source: "project" },
    ] });
    vi.spyOn(agentCanvasApi, "getNodeVersions").mockResolvedValue({
      workflow_id: node.workflow_id, node_id: node.node_id, versions: [],
    });
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, state }}>
      <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node}
        patchNode={vi.fn()} onRun={vi.fn()} onClose={vi.fn()} />
    </CodexCanvasContext.Provider>);
    fireEvent.change(screen.getByLabelText("Text content"), { target: { value: "Updated brief" } });
    expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", false);
    expect(screen.queryByText("Hand to Codex")).toBeNull();
    expect(screen.queryByText("Handled by Codex")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Execution and versions" }));
    await screen.findByText("This node has no saved versions yet.");
    expect(screen.queryByText(/Hand to Codex/)).toBeNull();
  });

  it("can redo a clip from its summary when a provider prompt has never been prepared", async () => {
    const node = { ...makeNode("video", "ready"), generation_prompt: null, summary_prompt: "Pan to the bowl" };
    const onRun = vi.fn().mockResolvedValue(undefined);
    const patchNode = vi.fn();
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, usesCodex: () => true }}>
      <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node}
        patchNode={patchNode} onRun={onRun} onClose={vi.fn()} />
    </CodexCanvasContext.Provider>);
    expect(screen.getByDisplayValue("Pan to the bowl")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hand to Codex" }));
    await waitFor(() => expect(onRun).toHaveBeenCalledOnce());
    expect(patchNode).not.toHaveBeenCalled();
  });

  it("waits for enabled references instead of offering to skip missing inputs", () => {
    const node = makeNode("video");
    const workflow = makeReferenceWorkflow(node);
    workflow.nodes[0].output_asset_id = null;
    workflow.nodes[0].output_asset_version_id = null;
    render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex: true, usesCodex: () => true }}>
      <AgentCanvasInlineWorkbench workflow={workflow} node={node} patchNode={vi.fn()} onRun={vi.fn()} onClose={vi.fn()} />
    </CodexCanvasContext.Provider>);
    expect(screen.getByText("Waiting for Character board")).toBeTruthy();
    expect(screen.queryByText(/will be skipped/)).toBeNull();
  });

  it("disables Send for a persisted queued video and releases it after cancellation", () => {
    const node = makeNode("video");
    node.latest_attempt = {
      execution_id: "execution-queued", member_id: "member-queued", run_intent_snapshot_id: null,
      status: "queued", error: null, created_at: node.created_at, updated_at: node.updated_at,
    };
    const onRun = vi.fn();
    const props = { workflow: makeWorkflow(node), node, patchNode: vi.fn(), onRun, onClose: vi.fn() };
    const view = render(<AgentCanvasInlineWorkbench {...props} />);
    const send = screen.getByRole("button", { name: "Run video node" });
    expect(send).toHaveProperty("disabled", true);
    fireEvent.click(send);
    expect(onRun).not.toHaveBeenCalled();
    view.rerender(<AgentCanvasInlineWorkbench {...props} node={{
      ...node, latest_attempt: { ...node.latest_attempt, status: "cancelled" },
    }} />);
    expect(send).toHaveProperty("disabled", false);
  });

  it("starts node feedback before saving a prompt, blocks repeat clicks, and releases it on save failure", async () => {
    let rejectSave!: (error: Error) => void;
    const release = vi.fn();
    const onRunStart = vi.fn(() => release);
    const props = renderWorkbench(makeNode("image"), {
      onRunStart,
      patchNode: vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSave = reject; })),
    });
    fireEvent.change(screen.getByLabelText("Generation prompt"), { target: { value: "New product image" } });
    const send = screen.getByRole("button", { name: "Run image node" });
    fireEvent.click(send);
    expect(onRunStart).toHaveBeenCalledOnce();
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(send);
    expect(props.onRun).not.toHaveBeenCalled();
    await act(async () => { rejectSave(new Error("Prompt could not be saved")); });
    expect(release).toHaveBeenCalledOnce();
    expect(props.onRun).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Prompt could not be saved");
    expect((send as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Generation prompt") as HTMLTextAreaElement).value).toBe("New product image");
  });

  it("keeps feedback active while saving generation parameters before submitting", async () => {
    let finishSave!: () => void;
    const release = vi.fn();
    const onRunStart = vi.fn(() => release);
    const node = { ...makeNode("video"), parameters: { duration_seconds: 8, generate_audio: false, generate_subtitles: false } };
    const props = renderWorkbench(node, {
      onRunStart,
      providerModels: [audioVideoModel], providerDefaultModelRef: audioVideoModel.model_ref,
      patchNode: vi.fn((_id, patch, options) => new Promise<void>((resolve) => {
        finishSave = () => { options?.onSaved?.({ ...node, ...patch, revision: 2 }); resolve(); };
      })),
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate subtitles" }));
    const send = screen.getByRole("button", { name: "Run video node" });
    fireEvent.click(send);
    expect(onRunStart).toHaveBeenCalledOnce();
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledOnce());
    expect((send as HTMLButtonElement).disabled).toBe(true);
    expect(props.onRun).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    await act(async () => finishSave());
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      parameters: { duration_seconds: 8, generate_audio: false, generate_subtitles: true },
    }), "provider");
    expect(release).toHaveBeenCalledOnce();
  });
  it.each(["image", "video"] as const)("shows a %s provider failure arriving after a run was accepted without retrying", async (type) => {
    const node = makeNode(type);
    const props = renderWorkbench(node);
    fireEvent.click(screen.getByRole("button", { name: `Run ${type} node` }));
    await waitFor(() => expect(props.onRun).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();

    const runtime = failedRuntime(node);
    const queuedNode = {
      ...node,
      latest_attempt: {
        ...failedAttempt(runtime),
        status: "queued" as const,
        updated_at: "2026-10-25T08:00:00Z",
        error: null,
      },
    };
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} node={queuedNode} workflow={makeWorkflow(queuedNode)} runtime={runtime} />);

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("SetLimitExceeded");
    expect(alert.textContent).toMatch(/check.*usage limit/i);
    expect(alert.textContent).not.toContain(runtime.error!.code);
    expect(alert.querySelector("button")).toBeNull();
    expect(node.status).toBe("draft");
    expect(props.onRun).toHaveBeenCalledTimes(1);
    expect(props.patchNode).not.toHaveBeenCalled();
  });

  it.each(["image", "video"] as const)("clears the previous %s failure when a newer runtime starts and succeeds", (type) => {
    const original = makeNode(type);
    const failed = failedRuntime(original);
    const node = { ...original, latest_attempt: failedAttempt(failed), error: failed.error };
    const props = renderWorkbench(node, { runtime: failed });
    expect(screen.getByRole("alert").textContent).toContain("SetLimitExceeded");

    const running: NodeRuntimeV2 = {
      ...failed,
      execution_id: "execution-next",
      visible_status: "working",
      phase: "running",
      updated_at: "2026-10-25T08:00:02Z",
      error: null,
    };
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtime={running} />);
    expect(screen.queryByRole("alert")).toBeNull();
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtime={{
      ...running,
      visible_status: "ready",
      phase: null,
      updated_at: "2026-10-25T08:00:03Z",
    }} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "succeeded", "cancelled"] as const)("ignores an older runtime failure after a newer attempt is %s", (status) => {
    const original = makeNode("video");
    const runtime = failedRuntime(original);
    const node = {
      ...original,
      latest_attempt: {
        ...failedAttempt(runtime),
        execution_id: "execution-next",
        status,
        created_at: "2026-10-25T08:00:02Z",
        updated_at: "2026-10-25T08:00:03Z",
        error: null,
      },
    };
    const props = renderWorkbench(node, { runtime });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("shows the latest regeneration failure while a Ready image retains its previous output", () => {
    const original = makeNode("image", "ready");
    const failed = failedRuntime(original);
    const node = {
      ...original,
      output_asset_id: "previous-image",
      latest_attempt: failedAttempt(failed),
    };
    const props = renderWorkbench(node, { runtime: {
      ...failed,
      visible_status: "ready",
      phase: null,
      error: null,
    } });
    expect(screen.getByRole("alert").textContent).toContain("SetLimitExceeded");
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it.each(["image", "video"] as const)("hides the previous %s failure when a new execution is queued with the old output still Ready", (type) => {
    const original = makeNode(type, "ready");
    const failed = failedRuntime(original);
    const node = {
      ...original,
      output_asset_id: `previous-${type}`,
      updated_at: "2026-10-25T08:00:00Z",
      latest_attempt: failedAttempt(failed),
    };
    const props = renderWorkbench(node, { runtime: {
      ...failed,
      visible_status: "ready",
      phase: null,
      updated_at: node.updated_at,
      error: null,
    } });
    expect(screen.getByRole("alert").textContent).toContain("SetLimitExceeded");

    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtime={{
      ...failed,
      execution_id: "execution-next",
      visible_status: "ready",
      phase: "queued",
      updated_at: node.updated_at,
      error: null,
    }} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(props.onRun).not.toHaveBeenCalled();
    expect(props.patchNode).not.toHaveBeenCalled();
  });

  it.each(["image", "video"] as const)("hides the inherited %s error while a new execution is queued on a Failed node", (type) => {
    const original = makeNode(type, "failed");
    const failed = failedRuntime(original);
    const node = {
      ...original,
      updated_at: failed.updated_at,
      error: failed.error,
      latest_attempt: failedAttempt(failed),
    };
    const props = renderWorkbench(node, { runtime: {
      ...failed,
      execution_id: "execution-next",
      phase: "queued",
    } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(props.onRun).not.toHaveBeenCalled();
    expect(props.patchNode).not.toHaveBeenCalled();
  });

  it("keeps a distinct current execution error visible while its previous attempt is stale", () => {
    const original = makeNode("video", "failed");
    const failed = failedRuntime(original);
    const node = { ...original, latest_attempt: failedAttempt(failed), error: failed.error };
    renderWorkbench(node, { runtime: {
      ...failed,
      execution_id: "execution-next",
      phase: "queued",
      error: { code: "provider_delivery_failed", message: "The current video could not be downloaded.", retryable: true },
    } });
    expect(screen.getByRole("alert").textContent).toContain("The current video could not be downloaded.");
  });

  it("shows a newer failed attempt instead of the previous runtime failure", () => {
    const original = makeNode("video");
    const runtime = failedRuntime(original);
    const node = {
      ...original,
      latest_attempt: {
        ...failedAttempt(runtime),
        execution_id: "execution-next",
        created_at: "2026-10-25T08:00:02Z",
        updated_at: "2026-10-25T08:00:03Z",
        error: { code: "provider_delivery_failed", message: "The newer video could not be downloaded.", retryable: true },
      },
    };
    renderWorkbench(node, { runtime });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(node.latest_attempt.error.message);
    expect(alert.textContent).not.toContain(runtime.error!.message);
  });

  it("shows a failed node error before a runtime snapshot is available", () => {
    const original = makeNode("video", "failed");
    const runtime = failedRuntime(original);
    renderWorkbench({ ...original, error: runtime.error });
    expect(screen.getByRole("alert").textContent).toContain("SetLimitExceeded");
  });

  it("identifies a video privacy rejection separately from an image rejection", () => {
    const node = makeNode("video", "failed");
    const runtime = failedRuntime(node);
    runtime.error = { ...runtime.error!, message: privacyError(1).replace("input image", "input video") };
    renderWorkbench(node, { runtime });
    expect(screen.getByRole("alert").textContent).toContain("reference video as possibly containing a real person");
  });

  it.each(["15.2", "10"])("explains a %s second reference limit in both languages without exposing the request", limit => {
    const node = makeNode("video", "failed");
    const runtime = failedRuntime(node);
    runtime.error = { ...runtime.error!, message: [
      "media_api_failed:",
      "provider=volcengine",
      "status=400",
      `response_body=${JSON.stringify({ error: {
        code: "InvalidParameter", param: "content[1]",
        message: "The parameter `content[1]` specified in the request is not valid: the parameter video duration (seconds) specified in the request must be less than or equal to " + limit + " for model doubao-seedance-2-0-fast in r2v. Request id: private-request",
      } })}`,
      'payload={"prompt":"private prompt"}',
    ].join("\n") };
    const props = renderWorkbench(node, { runtime });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(`Trim the reference video to ${limit} seconds or less`);
    expect(alert.textContent).not.toMatch(/private|provider settings|response_body/);
    props.view.rerender(<LocaleProvider initialLocale="zh-CN"><AgentCanvasInlineWorkbench {...props} /></LocaleProvider>);
    expect(screen.getByRole("alert").textContent).toBe(`参考视频过长。当前模型最多支持 ${limit} 秒。请在「爆款视频复刻」中分段复刻，或裁剪后重新上传。`);
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("does not interpret a duration limit in the submitted prompt as a provider error", () => {
    const node = makeNode("video", "failed");
    const runtime = failedRuntime(node);
    runtime.error = { ...runtime.error!, message: 'media_api_failed:\nstatus=500\nresponse_body=Unavailable\npayload={"prompt":"video duration (seconds) specified in the request must be less than or equal to 15.2 for model X in r2v."}' };
    renderWorkbench(node, { runtime });
    expect(screen.getByRole("alert").textContent).not.toMatch(/15\.2|Trim the reference video|prompt/);
  });

  it("shows the provider's reference resolution limit without exposing the request payload", () => {
    const node = makeNode("video", "failed");
    const runtime = failedRuntime(node);
    runtime.error = {
      ...runtime.error!,
      message: "media_api_failed:\nstatus=400\nresponse_body=The parameter video pixel count specified in the request must be greater than or equal to 407696 for the model.\npayload=private prompt",
    };
    renderWorkbench(node, { runtime });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("407696");
    expect(alert.textContent).not.toContain("private prompt");
  });

  it.each(["image", "video"] as const)("summarizes a wrapped %s quota rejection without rendering the provider payload", (type) => {
    const node = makeNode(type);
    const runtime = failedRuntime(node);
    runtime.error = {
      ...runtime.error!,
      message: [
        "media_api_failed:",
        "user_action=The provider rate limit or quota was hit. Wait a moment and retry, or check your plan quota.",
        "provider=volcengine",
        "endpoint=https://provider.example/generations",
        "status=429",
        'response_body={"error":{"code":"SetLimitExceeded","message":"Safe Experience Mode usage limit reached for account sample-account-123."}}',
        `payload=${JSON.stringify({ prompt: "Private campaign prompt ".repeat(200), model: "sample-model" })}`,
      ].join("\n"),
    };
    const props = renderWorkbench(node, { runtime });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("SetLimitExceeded");
    expect(alert.textContent).toMatch(/check.*usage limit/i);
    expect(alert.textContent!.length).toBeLessThan(400);
    expect(alert.textContent).not.toContain("sample-account-123");
    expect(alert.textContent).not.toContain("provider.example");
    expect(alert.textContent).not.toContain("Private campaign prompt");
    expect(alert.textContent).not.toContain("response_body=");
    expect(alert.textContent).not.toContain("payload=");
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it.each(["InputImageSensitiveContentDetected.PrivacyInformation", "[redacted-base64].PrivacyInformation"])(
    "explains a reference-image privacy rejection (%s) without suggesting a provider configuration failure",
    (code) => {
      const node = makeNode("video");
      const runtime = failedRuntime(node);
      runtime.error = {
        ...runtime.error!,
        code: "provider_generation_failed",
        message: [
          "media_api_failed:",
          "provider=volcengine",
          "endpoint=https://provider.example/generations",
          "status=400",
          `response_body=${JSON.stringify({ error: {
            code,
            message: "The request failed because the input image 'content[1]' may contain real person. Request id: private-request-id",
          } })}`,
          'payload={"prompt":"Private campaign prompt"}',
        ].join("\n"),
      };
      const props = renderWorkbench(node, { runtime });
      const message = screen.getByRole("alert").textContent!;
      expect(message).toContain("reference image");
      expect(message).toContain("real person");
      expect(message).toContain("provider may be mistaken");
      expect(message).toContain("retry a few times");
      expect(message).not.toContain("Check the provider settings");
      expect(message).not.toContain("private-request-id");
      expect(message).not.toContain("provider.example");
      expect(message).not.toContain("Private campaign prompt");
      expect(props.onRun).not.toHaveBeenCalled();
    },
  );

  it("highlights only the rejected image from the failed request, and clears it for a new run", () => {
    const node = makeNode("video");
    const runtime = failedRuntime(node);
    runtime.input_manifest_id = "privacy-manifest";
    runtime.error = { ...runtime.error!, message: privacyError(3) };
    const workflow = makeReferenceWorkflow(node);
    // The provider includes text at content[0], then ALL media, including video.
    const inputManifest = privacyManifest(node);
    const props = renderWorkbench(node, { workflow, runtime, inputManifest });
    const image = screen.getByRole("img", { name: "Character board reference" });
    expect(image.closest("article")?.classList.contains("is-rejected")).toBe(true);
    expect(screen.getByRole("article").getAttribute("aria-label")).toContain("flagged by the provider");
    expect(props.onRun).not.toHaveBeenCalled();
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtime={{
      ...runtime, execution_id: "next-run", visible_status: "working", phase: "queued",
    }} />);
    expect(image.closest("article")?.classList.contains("is-rejected")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtime={{
      ...runtime, visible_status: "ready", error: null,
    }} />);
    expect(image.closest("article")?.classList.contains("is-rejected")).toBe(false);
  });

  it.each(["changed asset", "changed checksum", "changed version", "disabled", "wrong execution", "wrong manifest", "missing index"])(
    "keeps the reminder without misidentifying a reference: %s", (scenario) => {
      const node = makeNode("video");
      const runtime = failedRuntime(node);
      runtime.input_manifest_id = "privacy-manifest";
      runtime.error = { ...runtime.error!, message: privacyError(scenario === "missing index" ? null : 3) };
      const workflow = makeReferenceWorkflow(node);
      const inputManifest = privacyManifest(node);
      if (scenario === "changed asset") workflow.nodes[0].output_asset_id = "new-image";
      if (scenario === "changed checksum") inputManifest.media_inputs[2].checksum = "old-content-checksum";
      if (scenario === "changed version") workflow.bindings[0].source = {
        kind: "image_asset", source_asset_id: "source-image-asset", source_asset_version_id: "replacement-version",
      };
      if (scenario === "disabled") workflow.bindings[0].enabled = false;
      if (scenario === "wrong execution") inputManifest.execution_id = "previous-run";
      if (scenario === "wrong manifest") inputManifest.input_manifest_id = "old-manifest";
      const request = vi.spyOn(agentCanvasApi, "agentCanvasEvents").mockResolvedValue({ events: [], next_cursor: 0 });
      renderWorkbench(node, { workflow, runtime, inputManifest });
      expect(screen.getByRole("article").classList.contains("is-rejected")).toBe(false);
      expect(screen.getByRole("alert").textContent).toContain("retry a few times");
      if (scenario === "missing index") expect(request).not.toHaveBeenCalled();
    },
  );

  it("highlights a failed regeneration on a ready node using its latest attempt", () => {
    const node = makeNode("video", "ready");
    const runtime = failedRuntime(node);
    runtime.error = { ...runtime.error!, message: privacyError(3) };
    node.latest_attempt = failedAttempt(runtime);
    node.error = null;
    renderWorkbench(node, { workflow: makeReferenceWorkflow(node), inputManifest: privacyManifest(node) });
    expect(screen.getByRole("article").classList.contains("is-rejected")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("provider may be mistaken");
  });

  it("recovers the exact failed input audit after a reload across paginated events", async () => {
    const node = makeNode("video");
    const runtime = failedRuntime(node);
    runtime.input_manifest_id = "privacy-manifest";
    runtime.error = { ...runtime.error!, message: privacyError(3) };
    const audit = privacyManifest(node);
    const event = normalizeCanvasRuntimeEventV2({
      sequence_no: 201, workflow_id: node.workflow_id, node_id: node.node_id,
      execution_id: runtime.execution_id, event_type: "provider_inputs_resolved",
      created_at: "2026-10-25T08:00:00Z",
      payload: audit,
    });
    const unrelated = { ...event, node_id: "other-node", execution_id: "other-run" };
    const request = vi.spyOn(agentCanvasApi, "agentCanvasEvents")
      .mockResolvedValueOnce({ events: Array.from({ length: 200 }, () => unrelated), next_cursor: 200 })
      .mockResolvedValueOnce({ events: [event], next_cursor: 201 });
    expect(inputManifestAuditFromEvent(event)).not.toBeNull();
    const props = renderWorkbench(node, { workflow: makeReferenceWorkflow(node), runtime });
    await waitFor(() => expect(screen.getByRole("article").classList.contains("is-rejected")).toBe(true));
    expect(request).toHaveBeenNthCalledWith(2, node.workflow_id, 200, 200, expect.any(AbortSignal));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("shows the requested Chinese reminder without generating automatically", () => {
    const node = makeNode("video");
    const runtime = failedRuntime(node);
    runtime.error = { ...runtime.error!, message: privacyError(3) };
    const props = renderWorkbench(node, { runtime, inputManifest: privacyManifest(node) });
    props.view.rerender(<LocaleProvider initialLocale="zh-CN"><AgentCanvasInlineWorkbench {...props} /></LocaleProvider>);
    expect(screen.getByRole("alert").textContent).toBe("供应商提示参考图可能包含真人。供应商可能误报，可以多重试几次。");
    expect(props.onRun).not.toHaveBeenCalled();
    localStorage.removeItem("adcraft.locale");
  });

  it("does not classify a reference-image rejection from text in the submitted prompt", () => {
    const node = makeNode("video");
    const runtime = failedRuntime(node);
    runtime.error = {
      ...runtime.error!,
      code: "provider_generation_failed",
      message: [
        "media_api_failed:",
        "status=500",
        'response_body={"error":{"code":"InternalError","message":"Service unavailable"}}',
        'payload={"prompt":"InputImageSensitiveContentDetected.PrivacyInformation: input image may contain real person"}',
      ].join("\n"),
    };
    renderWorkbench(node, { runtime });
    expect(screen.getByRole("alert").textContent).not.toContain("real person");
  });

  it("defaults subtitles on and saves the disabled setting before running a video", async () => {
    const node = { ...makeNode("video"), parameters: { duration_seconds: 8, generate_audio: false } };
    const patchNode = vi.fn(async (_id, patch, options) => { options.onSaved({ ...node, ...patch, revision: 2 }); });
    const props = renderWorkbench(node, {
      providerModels: [audioVideoModel], providerDefaultModelRef: audioVideoModel.model_ref,
      patchNode,
    });
    const toggle = screen.getByRole("button", { name: "Generate subtitles" });
    expect(toggle.closest("footer")).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(props.patchNode).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
      parameters: { duration_seconds: 8, generate_audio: false, generate_subtitles: false },
    }), expect.any(Object)));
    await waitFor(() => expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      parameters: { duration_seconds: 8, generate_audio: false, generate_subtitles: false },
    }), "provider"));
  });

  it("restores disabled subtitles and persists enabling them independently of audio", async () => {
    const node = { ...makeNode("video"), parameters: { generate_subtitles: false, generate_audio: true } };
    const props = renderWorkbench(node, {
      providerModels: [audioVideoModel], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    const toggle = screen.getByRole("button", { name: "Generate subtitles" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
      parameters: { generate_subtitles: true, generate_audio: true },
    }), expect.any(Object)));
  });

  it.each(["image", "audio"] as const)("does not offer subtitles for %s nodes", (type) => {
    renderWorkbench(makeNode(type));
    expect(screen.queryByRole("button", { name: "Generate subtitles" })).toBeNull();
  });

  it("moves video audio generation to the footer and preserves the default without writing it", async () => {
    const node = { ...makeNode("video"), parameters: { duration_seconds: 8 } };
    const props = renderWorkbench(node, {
      providerModels: [audioVideoModel], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    const toggle = screen.getByRole("button", { name: "Generate audio" });
    expect(toggle.closest("footer")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Generate audio" })).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(props.patchNode).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
      parameters: { duration_seconds: 8, generate_audio: false },
    }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) })));
  });

  it.each([false, true])("uses explicit video audio %s rather than the model default", (value) => {
    renderWorkbench({ ...makeNode("video"), parameters: { generate_audio: value } }, {
      providerModels: [audioVideoModel], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    const toggle = screen.getByRole("button", { name: "Generate audio" });
    expect(toggle.getAttribute("aria-pressed")).toBe(String(value));
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe(String(!value));
  });

  it("does not materialize an untouched audio default when running", async () => {
    const node = { ...makeNode("video"), parameters: { duration_seconds: 8 } };
    const props = renderWorkbench(node, {
      providerModels: [audioVideoModel], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));
    await waitFor(() => expect(props.onRun).toHaveBeenCalledOnce());
    expect(props.patchNode).not.toHaveBeenCalled();
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({ parameters: { duration_seconds: 8 } }), "provider");
  });

  it.each([
    { providerModels: [descriptorVideoModel] },
    { providerModels: [audioVideoModel], providerModelsLoading: true },
    { providerModels: [audioVideoModel], providerModelsError: "Unavailable" },
  ])("keeps unsupported or unknown audio capabilities disabled (%j)", (overrides) => {
    const props = renderWorkbench(makeNode("video"), {
      providerDefaultModelRef: descriptorVideoModel.model_ref, ...overrides,
    });
    const toggle = screen.getByRole("button", { name: "Generate audio" }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(props.patchNode).not.toHaveBeenCalled();
  });

  it("uses the current default model's audio support, not a previous output's model summary", () => {
    const unsupported = { ...descriptorVideoModel, model_ref: "mock:no-audio", display_name: "Silent model" };
    renderWorkbench(withDescriptorVideoModel(makeNode("video")), {
      providerModels: [audioVideoModel, unsupported], providerDefaultModelRef: unsupported.model_ref,
    });
    expect((screen.getByRole("button", { name: "Generate audio" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps audio draft values when switching to an unsupported model and back", () => {
    const unsupported = { ...descriptorVideoModel, model_ref: "mock:no-audio", display_name: "Silent model" };
    renderWorkbench({ ...makeNode("video"), parameters: { generate_audio: true } }, {
      providerModels: [audioVideoModel, unsupported], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    const toggle = screen.getByRole("button", { name: "Generate audio" }) as HTMLButtonElement;
    fireEvent.click(screen.getByLabelText("Choose model"));
    fireEvent.click(screen.getByRole("option", { name: "Silent model", exact: true }));
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByLabelText("Choose model"));
    fireEvent.click(screen.getByRole("option", { name: "Seedance 2.0", exact: true }));
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });

  it.each(["image", "audio"] as const)("does not move %s audio descriptors to the video toolbar", (type) => {
    renderWorkbench(makeNode(type), {
      providerModels: [{ ...audioVideoModel, capability: type }], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    expect(screen.queryByRole("button", { name: "Generate audio" })).toBeNull();
    expect(Boolean(screen.queryByRole("checkbox", { name: "Generate audio" }))).toBe(type === "audio");
  });

  it("keeps image parameters out of the panel without rewriting them or disabling Run for hidden inputs", async () => {
    const node = { ...makeNode("image"), parameters: { duration_seconds: 999, generate_audio: true } };
    const props = renderWorkbench(node, {
      providerModels: [{ ...audioVideoModel, capability: "image" }], providerDefaultModelRef: audioVideoModel.model_ref,
    });
    expect(screen.queryByLabelText("Duration seconds")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Generate audio" })).toBeNull();
    expect(screen.queryByText(/Prompt ready/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run image node" }));
    await waitFor(() => expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({ parameters: node.parameters }), "provider"));
    expect(props.patchNode).not.toHaveBeenCalled();
  });

  it("preserves real image Run errors outside the fixed editor layout", async () => {
    renderWorkbench(makeNode("image"), { onRun: vi.fn().mockRejectedValue(new Error("Provider request failed")) });
    fireEvent.click(screen.getByRole("button", { name: "Run image node" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Provider request failed"));
    expect(screen.getByRole("alert").closest(".agent-node-workbench__feedback")).toBeTruthy();
    expect(screen.getByLabelText("Generation prompt")).toBeTruthy();
  });

  it.each(["image", "text"] as const)("preserves %s prompt text and conflict recovery without adding status rows", async (type) => {
    const patchNode = vi.fn().mockRejectedValueOnce(new V2ApiError({
      status: 412, code: "workflow_state_conflict", message: "Workflow changed elsewhere.",
      details: {}, violations: [], suggestedActions: [], payload: null,
    })).mockResolvedValue(undefined);
    const props = renderWorkbench(makeNode(type), { patchNode });
    const editor = screen.getByLabelText(type === "image" ? "Generation prompt" : "Text prompt") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Keep my local prompt" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("changed elsewhere"));
    expect(editor.value).toBe("Keep my local prompt");
    expect(screen.getByRole("alert").closest(".agent-node-workbench__feedback")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry local prompt" }));
    await waitFor(() => expect(patchNode).toHaveBeenCalledTimes(2));
    const savedNode = { ...props.node, generation_prompt: "Keep my local prompt", revision: 2 };
    render(<AgentCanvasInlineWorkbench {...props} node={savedNode} workflow={makeWorkflow(savedNode)} />, {
      container: editor.closest("section")!.parentElement!,
    });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(editor.value).toBe("Keep my local prompt");
    expect(screen.queryByText(/Prompt ready/)).toBeNull();
  });

  it.each(["image", "video", "audio"] as const)("shares the monochrome model picker between image and video nodes (%s)", (type) => {
    renderWorkbench(makeNode(type));
    const trigger = screen.getByLabelText("Choose model");
    const footer = trigger.closest("footer");
    expect(footer?.classList.contains("agent-node-workbench__footer--image")).toBe(type === "image");
    expect(Boolean(trigger.closest(".agent-node-workbench__model-picker--monochrome"))).toBe(type !== "audio");
  });

  it("uses a solid black-gray surface without gradients or backdrop blur", () => {
    const cssPath = resolve(process.cwd(), "src/features/agent-canvas/workbench/agent-canvas-inline-workbench.css");
    const css = readFileSync(cssPath, "utf8");
    const shellRule = css.match(/^\.agent-node-workbench\s*\{([\s\S]*?)\n\}/m)?.[1];

    expect(shellRule).toContain("background: #2a2a2a");
    expect(shellRule).not.toContain("gradient");
    expect(shellRule).toContain("backdrop-filter: none");
  });

  it("expands the outer panel and keeps overflow scrolling inside the prompt editor", () => {
    const cssPath = resolve(process.cwd(), "src/features/agent-canvas/workbench/agent-canvas-inline-workbench.css");
    const css = readFileSync(cssPath, "utf8");
    const shellRule = css.match(/^\.agent-node-workbench\s*\{([\s\S]*?)\n\}/m)?.[1];

    expect(shellRule).toBeDefined();
    expect(shellRule).toContain("height: auto;");
    expect(shellRule).toContain("min-height: 283px;");
    expect(shellRule).toContain("overflow: visible;");
    expect(shellRule).not.toMatch(/overflow-[xy]:\s*(auto|scroll)/);

    const editorRule = css.match(/\.agent-node-workbench__prompt-editor\s*\{([\s\S]*?)\n\}/)?.[1];
    expect(editorRule).toContain("height: 154px;");
    expect(editorRule).toContain("overflow-y: auto;");
  });

  it("keeps all prompt editors on the shared workbench font and line height", () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/features/agent-canvas/workbench/agent-canvas-inline-workbench.css"),
      "utf8",
    );
    const promptEditorRule = css.match(
      /\.agent-node-workbench__prompt-editor\s*\{([\s\S]*?)\n\}/,
    )?.[1];

    expect(promptEditorRule).toBeTruthy();
    expect(promptEditorRule).not.toContain("font-family");
    expect(promptEditorRule).toContain("line-height: 22px;");
  });

  it.each<[CanvasNodeTypeV2, string]>([
    ["text", "Text prompt"],
    ["image", "Generation prompt"],
  ])("uses a compact prompt composer for %s without node name chrome", (nodeType, textareaLabel) => {
    const node = makeNode(nodeType);
    renderWorkbench(node);

    expect(screen.getByLabelText(textareaLabel)).toBeTruthy();
    expect(screen.queryByText("Name")).toBeNull();
    expect(screen.queryByText(node.title)).toBeNull();
    expect(screen.queryByText(nodeType.toUpperCase())).toBeNull();
  });

  it("does not expose generation controls for a source-only Video node", () => {
    const node = {
      ...makeNode("video", "ready"),
      execution_mode: "source_only" as const,
      generation_prompt: "This prompt must not become an editable source-only control.",
      output_asset_id: "editing-export-asset",
    };

    renderWorkbench(node);

    expect(screen.queryByLabelText("Generation prompt")).toBeNull();
    expect(screen.queryByLabelText("Choose model")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run video node" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Generate video variation" })).toBeNull();
  });

  it("does not expose generation controls for a source-only Product node", () => {
    const node = {
      ...makeNode("image", "ready"),
      creative_role: "product" as const,
      execution_mode: "source_only" as const,
      generation_prompt: "This source provenance is not a generation prompt.",
      output_asset_id: "product-source-asset",
    };

    renderWorkbench(node);

    expect(screen.queryByLabelText("Generation prompt")).toBeNull();
    expect(screen.queryByLabelText("Choose model")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run image node" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Generate image variation" })).toBeNull();
  });

  it("keeps a guided Draft visible while its generation prompt is being prepared and disables only that node Run action", () => {
    const node = {
      ...makeNode("image"),
      summary_prompt: "A warm product portrait for the campaign opening.",
      generation_prompt: null,
      prompt_preparation: {
        status: "working",
        operation_id: "prompt-operation-1",
        attempt_no: 1,
        context_snapshot_id: "snapshot-1",
        prompt_digest: null,
        error: null,
        updated_at: "2026-08-11T10:00:00Z",
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(screen.queryByText("A warm product portrait for the campaign opening.")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("Generation prompt")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Run image node" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the looping preparing copy inside a video prompt editor instead of a status banner", () => {
    const baseNode = makeNode("video");
    const node = {
      ...baseNode,
      summary_prompt: "A warm product portrait for the campaign opening.",
      generation_prompt: null,
      prompt_preparation: {
        ...baseNode.prompt_preparation!,
        status: "working" as const,
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(screen.queryByLabelText("Prompt preparation status")).toBeNull();
    expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeTruthy();
    const editor = screen.getByLabelText("Generation prompt") as HTMLTextAreaElement;
    expect(editor.value).toBe("");
    fireEvent.change(editor, { target: { value: "Keep the user's direction." } });
    expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
  });

  describe.each(["image", "video", "audio", "text", "script"] as const)("%s preparing prompt", (nodeType) => {
    it.each(["queued", "working"] as const)("shows a single inline loop while %s without writes or a banner", (status) => {
      const base = makeNode(nodeType);
      const node = {
        ...base,
        generation_prompt: null,
        prompt_preparation: { ...base.prompt_preparation!, status },
      };
      const props = renderWorkbench(node);
      const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(document.querySelectorAll(".agent-node-workbench__preparing-prompt")).toHaveLength(1);
      expect(editor.value).toBe("");
      expect(editor.getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByLabelText("Prompt preparation status")).toBeNull();
      expect(props.patchNode).not.toHaveBeenCalled();
      expect(props.onRun).not.toHaveBeenCalled();
    });

    it.each(["ready", "failed", "waiting_user", "superseded", "not_applicable", null] as const)(
      "does not animate an empty prompt when preparation is %s", (status) => {
        const base = makeNode(nodeType);
        renderWorkbench({
          ...base,
          generation_prompt: null,
          prompt_preparation: status ? { ...base.prompt_preparation!, status } : null,
        });
        expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
        expect(screen.getByRole("textbox").getAttribute("aria-busy")).toBe("false");
      },
    );

    it("hides on local input and restores on clear while preparation remains active", () => {
      const base = makeNode(nodeType);
      renderWorkbench({
        ...base, generation_prompt: " \n ",
        prompt_preparation: { ...base.prompt_preparation!, status: "working" },
      });
      const editor = screen.getByRole("textbox");
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeTruthy();
      fireEvent.change(editor, { target: { value: "User direction" } });
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
      fireEvent.change(editor, { target: { value: "" } });
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeTruthy();
    });

    it("does not cover an existing prompt even if preparation is still working", () => {
      const base = makeNode(nodeType);
      renderWorkbench({ ...base, prompt_preparation: { ...base.prompt_preparation!, status: "working" } });
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(base.generation_prompt);
    });

    it.each(["ready", "failed"] as const)("exits queued → working → %s without a remount", (status) => {
      const base = makeNode(nodeType);
      const node = { ...base, generation_prompt: null, prompt_preparation: { ...base.prompt_preparation!, status: "queued" as const } };
      const { view, ...props } = renderWorkbench(node);
      view.rerender(<AgentCanvasInlineWorkbench {...props} node={{ ...node, prompt_preparation: { ...node.prompt_preparation, status: "working" } }} />);
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeTruthy();
      view.rerender(<AgentCanvasInlineWorkbench {...props} node={{ ...node, prompt_preparation: { ...node.prompt_preparation, status } }} />);
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
      expect(props.patchNode).not.toHaveBeenCalled();
    });

    it("keeps source-only nodes out of the prompt workbench", () => {
      const base = makeNode(nodeType);
      const { view } = renderWorkbench({
        ...base, execution_mode: "source_only", generation_prompt: null,
        prompt_preparation: { ...base.prompt_preparation!, status: "working" },
      });
      expect(view.container.childElementCount).toBe(0);
    });
  });

  describe.each(["text", "script"] as const)("%s body editor", (nodeType) => {
    it.each([
      ["ready", "Existing content"], ["ready", ""], ["working", "Existing content"], ["working", ""],
    ] as const)("does not animate status %s content %j", (status, content) => {
      const base = makeNode(nodeType, status);
      renderWorkbench({
        ...base, generation_prompt: null, structured_content: { content },
        prompt_preparation: { ...base.prompt_preparation!, status: "working" },
      });
      expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(content);
      expect(screen.getByRole("textbox").getAttribute("aria-label")).toBe(nodeType === "text" ? "Text content" : "Script content");
    });
  });

  it("excludes an empty World Setting body even when the preparation status is active", () => {
    const base = makeNode("text");
    renderWorkbench({
      ...base, creative_role: "world_setting", generation_prompt: null, structured_content: {},
      prompt_preparation: { ...base.prompt_preparation!, status: "working" },
    });
    expect(screen.getByLabelText("World Setting content")).toBeTruthy();
    expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
  });

  it.each(["video", "audio", "script"] as const)("keeps hidden %s preparation subscribed and refreshes once on stream completion", (nodeType) => {
    const base = makeNode(nodeType);
    const node = {
      ...base, generation_prompt: null,
      prompt_preparation: { ...base.prompt_preparation!, status: "working" as const, presentation_stream_id: "prompt-stream" },
    };
    const event: PresentationStreamEventV1 = {
      schema_version: 1, stream_id: "prompt-stream", workflow_id: node.workflow_id,
      stream_kind: "node_prompt", event_type: "committed", sequence_no: 3,
      turn_id: null, node_id: node.node_id, generation_id: "generation-1", response_locale: null,
      node_revision: 1, delta: null, authoritative_id: node.node_id, content_digest: null,
      error_code: null, reset: null,
    };
    const subscribe = vi.spyOn(presentationStreams, "useAgentCanvasPresentationStreams").mockReturnValue({});
    const refresh = vi.fn();
    const { view, ...props } = renderWorkbench(node, { onWorkflowRefresh: refresh });
    expect(subscribe).toHaveBeenCalledWith(node.workflow_id, ["prompt-stream"]);
    expect(screen.queryByLabelText("Prompt preparation status")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    subscribe.mockReturnValue({
      "prompt-stream": {
        stream_id: "prompt-stream", status: "completed", text: "Prepared prompt", last_sequence_no: 3,
        stream_kind: "node_prompt", turn_id: null, node_id: node.node_id, authoritative_id: node.node_id,
        error_code: null, protocol_error: null, last_event_type: "committed", last_event: event,
      },
    });
    view.rerender(<AgentCanvasInlineWorkbench {...props} />);
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender(<AgentCanvasInlineWorkbench {...props} node={{ ...node, revision: 2 }} />);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Prompt preparation status")).toBeNull();
  });

  it("removes the preparing copy as soon as a real video prompt is available or edited", () => {
    const baseNode = makeNode("video");
    const node = {
      ...baseNode,
      generation_prompt: "Create a warm product portrait for the campaign opening.",
      prompt_preparation: {
        ...baseNode.prompt_preparation!,
        status: "ready" as const,
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
    const editor = screen.getByLabelText("Generation prompt") as HTMLTextAreaElement;
    expect(editor.value).toBe(node.generation_prompt);
  });

  it.each(["image", "video", "audio", "text", "script"] as const)("adopts an authoritative %s prompt without writing it back on blur or close", async (nodeType) => {
    const baseNode = makeNode(nodeType);
    const props = renderWorkbench({
      ...baseNode,
      generation_prompt: null,
      prompt_preparation: { ...baseNode.prompt_preparation!, status: "working" },
    });

    props.view.rerender(<AgentCanvasInlineWorkbench {...props} node={{
      ...baseNode,
      generation_prompt: "Prepared by the agent",
      prompt_preparation: { ...baseNode.prompt_preparation!, status: "ready" },
    }} />);

    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Prepared by the agent"));
    expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
    fireEvent.blur(screen.getByRole("textbox"));
    props.view.unmount();
    expect(props.patchNode).not.toHaveBeenCalled();
  });

  it("preserves a just-saved local prompt until the workflow acknowledges the save", async () => {
    const node = makeNode("image");
    const { view, ...props } = renderWorkbench(node);
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Saved local direction" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledTimes(1));
    view.rerender(<AgentCanvasInlineWorkbench {...props} node={{ ...node, revision: 2 }} />);
    expect(editor.value).toBe("Saved local direction");
    view.rerender(<AgentCanvasInlineWorkbench {...props} node={{ ...node, generation_prompt: "Saved local direction", revision: 3 }} />);
    expect(editor.value).toBe("Saved local direction");
    fireEvent.blur(editor);
    view.unmount();
    expect(props.patchNode).toHaveBeenCalledTimes(1);
  });

  it("protects unsaved local input when a prepared prompt arrives", () => {
    const base = makeNode("image");
    const node = { ...base, generation_prompt: null, prompt_preparation: { ...base.prompt_preparation!, status: "working" as const } };
    const { view, ...props } = renderWorkbench(node);
    const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Unsaved local direction" } });
    view.rerender(<AgentCanvasInlineWorkbench {...props} node={{ ...node, generation_prompt: "Remote direction" }} />);
    expect(editor.value).toBe("Unsaved local direction");
    expect(document.querySelector(".agent-node-workbench__preparing-prompt")).toBeNull();
  });

  it.each([
    ["queued", "Preparing generation prompt"],
    ["working", "Preparing generation prompt"],
    ["failed", "Prompt preparation needs attention"],
    ["superseded", "Prompt preparation was replaced"],
  ] as const)(
    "keeps the generation prompt editable while preparation is %s",
    (preparationStatus, expectedLabel) => {
      const node = {
        ...makeNode("image"),
        generation_prompt: "Keep this user prompt",
        prompt_preparation: {
          status: preparationStatus,
          operation_id: "prompt-operation-1",
          attempt_no: 1,
          context_snapshot_id: "snapshot-1",
          prompt_digest: null,
          error: preparationStatus === "failed"
            ? { code: "prompt_preparation_failed", message: "Preparation failed.", retryable: true }
            : null,
          updated_at: "2026-08-11T10:00:00Z",
        },
      } as CanvasNodeV2;

      renderWorkbench(node);

      const editor = screen.getByLabelText("Generation prompt") as HTMLTextAreaElement;
      expect(editor.value).toBe("Keep this user prompt");
      expect(editor.disabled).toBe(false);
      expect(screen.queryByLabelText("Prompt preparation status")).toBeNull();
      expect(screen.queryByText(expectedLabel)).toBeNull();
    },
  );

  it("keeps a blank manual Draft editable while it waits for user input", () => {
    const node = {
      ...makeNode("image"),
      generation_prompt: null,
      prompt_preparation: {
        status: "waiting_user",
        operation_id: null,
        attempt_no: 0,
        context_snapshot_id: null,
        prompt_digest: null,
        error: null,
        updated_at: "2026-08-11T10:00:00Z",
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect((screen.getByLabelText("Generation prompt") as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Run image node" })).toBeTruthy();
  });

  it("keeps a waiting-user media node editable without presenting a provider failure", () => {
    const node = {
      ...makeNode("video"),
      summary_prompt: "Please enter a prompt for this generated video.",
      generation_prompt: null,
      prompt_preparation: {
        status: "waiting_user",
        operation_id: null,
        presentation_stream_id: null,
        attempt_no: 0,
        context_snapshot_id: null,
        occurrence_id: null,
        character_phase: null,
        prompt_digest: null,
        role_variant: null,
        recipe_id: null,
        recipe_version: null,
        recipe_digest: null,
        requirement_revision_id: null,
        requirement_revision_no: null,
        document_revisions: {},
        binding_digest: null,
        style_projection_digest: null,
        brief_digest: null,
        parameter_origins: [],
        compaction_policy_version: null,
        compaction_policy_digest: null,
        compaction_decisions: [],
        assertion_evidence: null,
        attempt_stage: null,
        error: null,
        updated_at: "2026-08-31T10:00:00Z",
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(screen.getByLabelText("Generation prompt")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Prompt input needed");
    expect(screen.getByRole("status").textContent).toContain("Enter a prompt to continue.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not show a prompt hint for a manually created blank Draft", () => {
    const node = {
      ...makeNode("image"),
      summary_prompt: null,
      generation_prompt: null,
      prompt_preparation: {
        status: "waiting_user",
        operation_id: null,
        presentation_stream_id: null,
        attempt_no: 0,
        context_snapshot_id: null,
        occurrence_id: null,
        character_phase: null,
        prompt_digest: null,
        role_variant: null,
        recipe_id: null,
        recipe_version: null,
        recipe_digest: null,
        requirement_revision_id: null,
        requirement_revision_no: null,
        document_revisions: {},
        binding_digest: null,
        style_projection_digest: null,
        brief_digest: null,
        parameter_origins: [],
        compaction_policy_version: null,
        compaction_policy_digest: null,
        compaction_decisions: [],
        assertion_evidence: null,
        attempt_stage: null,
        error: null,
        updated_at: "2026-08-31T10:00:00Z",
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(screen.getByLabelText("Generation prompt")).toBeTruthy();
    expect(screen.queryByText("Prompt input needed")).toBeNull();
    expect(screen.queryByText("Enter a prompt to continue.")).toBeNull();
  });

  it("keeps a new V2 Text node editable without a preparation warning", () => {
    const node = {
      ...makeNode("text"),
      prompt_preparation: null,
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("Text prompt")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Run text node" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("renders the prepared generation prompt and enables the existing Run action once preparation is ready", () => {
    const node = {
      ...makeNode("image"),
      summary_prompt: "A warm product portrait for the campaign opening.",
      generation_prompt: "Create a warm product portrait for the campaign opening.",
      prompt_preparation: {
        status: "ready",
        operation_id: "prompt-operation-1",
        attempt_no: 1,
        context_snapshot_id: "snapshot-1",
        prompt_digest: "a".repeat(64),
        error: null,
        updated_at: "2026-08-11T10:00:00Z",
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect((screen.getByLabelText("Generation prompt") as HTMLTextAreaElement).value).toBe(
      "Create a warm product portrait for the campaign opening.",
    );
    expect((screen.getByRole("button", { name: "Run image node" }) as HTMLButtonElement).disabled).toBe(false);
  });

  describe("interrupted provider prompt preparation", () => {
    function interrupted(type: CanvasNodeTypeV2, code = "codex_executor_active") {
      const node = makeNode(type);
      node.summary_prompt = "Pan to the bowl";
      node.generation_prompt = null;
      node.prompt_preparation = {
        ...node.prompt_preparation!, status: "failed", prompt_digest: null,
        error: { code, message: "Internal interruption", retryable: false },
      };
      return node;
    }

    it.each(["image", "video", "audio", "text", "script"] as const)(
      "continues only the interrupted %s operation once and refreshes after admission", async type => {
        const node = interrupted(type);
        const refresh = vi.fn();
        const request = Promise.withResolvers<Response>();
        const post = vi.spyOn(globalThis, "fetch").mockReturnValue(request.promise);
        const { onRun } = renderWorkbench(node, { onWorkflowRefresh: refresh });
        expect(post).not.toHaveBeenCalled();
        const button = screen.getByRole("button", { name: "Continue preparing" });
        expect(button.closest(".agent-node-workbench__feedback")).toBeNull();
        expect(screen.getByText(/paused.*Codex/)).toBeTruthy();
        expect(screen.queryByText("Internal interruption")).toBeNull();
        fireEvent.click(button);
        fireEvent.click(button);
        expect(post).toHaveBeenCalledOnce();
        expect(post).toHaveBeenCalledWith(
          `/api/v2/workflows/workflow-1/nodes/${type}-node/prompt-preparation/retry`,
          expect.objectContaining({ method: "POST", body: JSON.stringify({ operation_id: `prepare-${type}` }) }),
        );
        await act(async () => request.resolve(Response.json({ operation_id: "new", status: "queued" }, { status: 202 })));
        expect(refresh).toHaveBeenCalledOnce();
        expect(onRun).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Continue preparing" })).toBeNull();
      },
    );

    it.each([
      ["prompt_preparation_revision_conflict", "This node changed. Check its latest prompt before continuing."],
      ["prompt_preparation_dispatch_stale", "A newer prompt request replaced this one. Check the node for updates."],
      ["codex_executor_active", "Codex is handling this node. You can run it without a prepared prompt."],
      ["node_already_working", "This node is already running. Wait for it to finish."],
    ])("reloads and explains %s after one request, even if the prompt is now ready", async (code, message) => {
      const refresh = vi.fn();
      const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
        detail: { code, message: "Server detail" },
      }, { status: 409 }));
      const { view, ...props } = renderWorkbench(interrupted("video", "provider_billing_confirmation_required"),
        { onWorkflowRefresh: refresh });
      expect(screen.getByText(/paused.*provider charges/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Continue preparing" }));
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      expect(screen.getByRole("alert").textContent).toContain(message);
      expect(screen.queryByRole("button", { name: "Continue preparing" })).toBeNull();
      view.rerender(<AgentCanvasInlineWorkbench {...props} node={makeNode("video")} />);
      expect(screen.getByRole("alert").textContent).toContain(message);
      expect(screen.getByRole("alert").closest(".agent-node-workbench__feedback")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(post).toHaveBeenCalledOnce();
      expect(screen.queryByRole("button", { name: "Continue preparing" })).toBeNull();
    });

    it("localizes the interruption and continuation and leaves a network failure for explicit retry", async () => {
      const post = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
      const { view, ...props } = renderWorkbench(interrupted("image", "provider_billing_confirmation_required"));
      view.rerender(<LocaleProvider initialLocale="zh-CN"><AgentCanvasInlineWorkbench {...props} /></LocaleProvider>);
      expect(screen.getByText(/供应商费用/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "继续准备提示词" }));
      expect((await screen.findByRole("alert")).textContent).toContain("未能继续准备提示词");
      expect(post).toHaveBeenCalledOnce();
      expect((screen.getByRole("button", { name: "继续准备提示词" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("keeps the interrupted prompt editor and the adjacent controls in Chinese", () => {
      const { view, ...props } = renderWorkbench(interrupted("video"));
      view.rerender(<LocaleProvider initialLocale="zh-CN"><AgentCanvasInlineWorkbench {...props} /></LocaleProvider>);
      expect(screen.getByRole("textbox").getAttribute("placeholder")).toBe("描述你想创建的视频。");
      expect(screen.getByRole("region", { name: "视频节点工作台" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "运行视频节点" })).toBeTruthy();
    });

    it("prevents resubmission while reloading the workflow after a refusal", async () => {
      const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
        detail: { code: "prompt_preparation_revision_conflict" },
      }, { status: 409 }));
      const reload = Promise.withResolvers<void>();
      const refresh = vi.fn(() => reload.promise);
      renderWorkbench(interrupted("video"), { onWorkflowRefresh: refresh });
      const button = screen.getByRole("button", { name: "Continue preparing" });
      fireEvent.click(button);
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      fireEvent.click(button);
      await act(async () => reload.resolve());
      expect(post).toHaveBeenCalledOnce();
    });

    it("keeps the admission visible and prevents a duplicate post when refreshing fails", async () => {
      const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ operation_id: "prepare-image", status: "queued" }, { status: 202 }),
      );
      renderWorkbench(interrupted("image"), { onWorkflowRefresh: vi.fn().mockRejectedValue(new Error("Offline")) });
      fireEvent.click(screen.getByRole("button", { name: "Continue preparing" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Prompt preparation queued. Refresh");
      expect(screen.queryByRole("button", { name: "Continue preparing" })).toBeNull();
      expect(post).toHaveBeenCalledOnce();
    });

    it("allows a later interruption of the same operation to be resumed explicitly", async () => {
      const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ operation_id: "prepare-image", status: "queued" }, { status: 202 }),
      );
      const refresh = vi.fn();
      const { view, ...props } = renderWorkbench(interrupted("image"), { onWorkflowRefresh: refresh });
      fireEvent.click(screen.getByRole("button", { name: "Continue preparing" }));
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      const next = interrupted("image");
      next.prompt_preparation!.attempt_no++;
      view.rerender(<AgentCanvasInlineWorkbench {...props} node={next} />);
      expect(screen.getByRole("button", { name: "Continue preparing" })).toBeTruthy();
      expect(post).toHaveBeenCalledOnce();
    });

    it.each([[true, true], [false, true], [true, false]])(
      "never asks to resume for Codex project %s and Codex node %s", async (isCodex, usesCodex) => {
        const post = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
        const node = interrupted("video");
        const onRun = vi.fn();
        render(<CodexCanvasContext.Provider value={{ ...emptyCodexCanvas, isCodex, usesCodex: () => usesCodex }}>
          <AgentCanvasInlineWorkbench workflow={makeWorkflow(node)} node={node}
            patchNode={vi.fn()} onRun={onRun} onClose={vi.fn()} />
        </CodexCanvasContext.Provider>);
        expect(screen.queryByRole("button", { name: "Continue preparing" })).toBeNull();
        expect(screen.queryByText("Prompt preparation needs attention")).toBeNull();
        if (usesCodex) {
          expect(screen.queryByRole("alert")).toBeNull();
          fireEvent.click(screen.getByRole("button", { name: "Hand to Codex" }));
          await waitFor(() => expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ generation_prompt: "Pan to the bowl" }), "codex"));
        }
        expect(post).not.toHaveBeenCalled();
      },
    );

    it("never offers to resume a missing operation", () => {
      const node = interrupted("video");
      node.prompt_preparation!.operation_id = null;
      renderWorkbench(node);
      expect(screen.queryByRole("button", { name: "Continue preparing" })).toBeNull();
    });
  });

  it("keeps preparation error presentation for video nodes", () => {
    const node = {
      ...makeNode("video"),
      summary_prompt: "A warm product portrait for the campaign opening.",
      generation_prompt: null,
      prompt_preparation: {
        status: "failed",
        operation_id: "prompt-operation-1",
        attempt_no: 2,
        context_snapshot_id: "snapshot-1",
        prompt_digest: null,
        error: {
          code: "prompt_preparation_failed",
          message: "Node prompt preparation failed.",
          retryable: true,
        },
        updated_at: "2026-08-11T10:00:00Z",
      },
    } as CanvasNodeV2;

    renderWorkbench(node);

    expect(screen.getByRole("alert").textContent).toContain("Node prompt preparation failed.");
    expect(screen.getByRole("alert").textContent).not.toContain("Retryable");
    expect(screen.queryByRole("button", { name: "Retry image node" })).toBeNull();
  });

  it("saves a Draft Script prompt without materializing content before running it", async () => {
    const node = {
      ...makeNode("script"),
      generation_prompt: "Write a concise launch script.",
      structured_content: {},
    } as CanvasNodeV2;
    const props = renderWorkbench(node);

    expect((screen.getByLabelText("Script prompt") as HTMLTextAreaElement).value)
      .toBe("Write a concise launch script.");

    fireEvent.change(screen.getByLabelText("Script prompt"), {
      target: { value: "Write a quiet office story before the first meeting." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run script node" }));

    await waitFor(() => expect(props.patchNode).toHaveBeenCalled());
    const patch = (props.patchNode as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect(patch).toEqual(expect.objectContaining({
      generation_prompt: "Write a quiet office story before the first meeting.",
    }));
    expect(patch).not.toHaveProperty("structured_content");
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      node_id: node.node_id,
      generation_prompt: "Write a quiet office story before the first meeting.",
    }), "provider");
  });

  it("waits for the manual prompt PATCH before running a Draft media node", async () => {
    let resolvePatch!: () => void;
    const patchNode = vi.fn(() => new Promise<void>((resolve) => {
      resolvePatch = resolve;
    }));
    const node = {
      ...makeNode("image"),
      generation_prompt: null,
      prompt_preparation: null,
    } as CanvasNodeV2;
    const props = renderWorkbench(node, { patchNode });

    fireEvent.change(screen.getByLabelText("Generation prompt"), {
      target: { value: "A clean studio product shot" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run image node" }));

    await waitFor(() => expect(patchNode).toHaveBeenCalledTimes(1));
    expect(props.onRun).not.toHaveBeenCalled();
    resolvePatch();
    await waitFor(() => expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      generation_prompt: "A clean studio product shot",
    }), "provider"));
  });

  it("saves a ready Script node without running it again", async () => {
    const node = {
      ...makeNode("script", "ready"),
      structured_content: {
        document_kind: "script",
        script_text: "Open on dawn.",
        authoring_provenance: { source_option_id: "option-script-1" },
      },
    } as CanvasNodeV2;
    const props = renderWorkbench(node);

    fireEvent.change(screen.getByLabelText("Script content"), {
      target: { value: "A refined ready script." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save script node" }));

    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(
      node.node_id,
      expect.objectContaining({
        structured_content: {
          document_kind: "script",
          script_text: "Open on dawn.",
          authoring_provenance: { source_option_id: "option-script-1" },
          content: "A refined ready script.",
        },
      }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }),
    ));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("uses the persisted Working status to prevent editing a Script", () => {
    const node = makeNode("script", "working");
    const props = renderWorkbench(node);

    expect(screen.getByLabelText("Script content")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Script node is working" }))
      .toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Script node is working" }));

    expect(props.patchNode).not.toHaveBeenCalled();
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("uses the persisted Ready status when saving a Script", async () => {
    const node = {
      ...makeNode("script", "ready"),
      structured_content: {},
    } as CanvasNodeV2;
    const props = renderWorkbench(node);

    fireEvent.change(screen.getByLabelText("Script content"), {
      target: { value: "A recovered Script result." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save script node" }));

    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(
      node.node_id,
      expect.objectContaining({
        structured_content: { content: "A recovered Script result." },
      }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }),
    ));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("uses the persisted Failed status when retrying a Script", async () => {
    const node = {
      ...makeNode("script", "failed"),
      structured_content: {},
      error: {
        code: "provider_timeout",
        message: "The provider timed out.",
        retryable: true,
        actionable_failure: {
          failure_class: "external",
          retry_scope: "execution",
          user_action: "retry",
          retryable: true,
        },
      },
    } as CanvasNodeV2;
    const props = renderWorkbench(node);

    fireEvent.click(screen.getByRole("button", { name: "Retry script node" }));

    await waitFor(() => expect(props.onRun).toHaveBeenCalledWith(
      expect.objectContaining({
        node_id: node.node_id,
        status: "failed",
      }),
      "provider",
    ));
  });

  it("keeps video Prompt Preparation revision actions", () => {
    const node = {
      ...makeNode("video", "draft"),
      prompt_preparation: {
        ...makeNode("image", "draft").prompt_preparation!,
        status: "failed" as const,
        attempt_stage: "failed",
        error: {
          code: "node_prompt_role_contract_invalid",
          message: "Revise the role-specific prompt.",
          retryable: false,
          actionable_failure: {
            failure_class: "deterministic" as const,
            retry_scope: "none" as const,
            user_action: "revise" as const,
            retryable: false,
          },
        },
      },
    } as CanvasNodeV2;
    renderWorkbench(node);

    fireEvent.click(screen.getByRole("button", { name: "Revise generation prompt" }));

    expect(document.activeElement).toBe(screen.getByLabelText("Generation prompt"));
  });

  it("does not invent a Prompt Preparation retry endpoint", () => {
    const node = {
      ...makeNode("image", "draft"),
      prompt_preparation: {
        ...makeNode("image", "draft").prompt_preparation!,
        status: "failed" as const,
        attempt_stage: "failed",
        error: {
          code: "prompt_preparation_failed",
          message: "Prompt preparation failed transiently.",
          retryable: true,
          actionable_failure: {
            failure_class: "external" as const,
            retry_scope: "prompt_preparation" as const,
            user_action: "retry" as const,
            retryable: true,
          },
        },
      },
    } as CanvasNodeV2;
    renderWorkbench(node);

    expect(screen.queryByRole("button", { name: /retry prompt preparation/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revise generation prompt" })).toBeNull();
  });

  it("regenerates the same failed Node when the typed action requests regeneration", async () => {
    const node = {
      ...makeNode("image", "failed"),
      error: {
        code: "generated_result_rejected",
        message: "Generate a new result.",
        retryable: false,
        actionable_failure: {
          failure_class: "deterministic" as const,
          retry_scope: "none" as const,
          user_action: "regenerate" as const,
          retryable: false,
        },
      },
    } as CanvasNodeV2;
    const props = renderWorkbench(node);

    fireEvent.click(screen.getByRole("button", { name: "Regenerate image node" }));

    await waitFor(() => expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      node_id: node.node_id,
    }), "provider"));
  });

  it("prefers exact Execution retry over generic Ready-node regeneration", async () => {
    const node = {
      ...makeNode("video", "ready"),
      output_asset_id: "asset-previous-video",
      latest_attempt: {
        execution_id: "execution-regeneration-2",
        attempt_no: 2,
        status: "failed" as const,
        error: {
          code: "provider_delivery_failed",
          message: "The latest regeneration failed.",
          retryable: true,
          actionable_failure: {
            failure_class: "external" as const,
            retry_scope: "execution" as const,
            user_action: "retry" as const,
            retryable: true,
          },
        },
        updated_at: "2026-09-05T00:00:00Z",
      },
    } as CanvasNodeV2;
    const props = renderWorkbench(node);

    fireEvent.click(screen.getByRole("button", { name: "Retry video node" }));

    await waitFor(() => expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      node_id: node.node_id,
      output_asset_id: "asset-previous-video",
    }), "provider"));
  });

  it("saves structured text before running a Text node", async () => {
    const node = makeNode("text");
    const props = renderWorkbench(node);

    fireEvent.change(screen.getByLabelText("Text prompt"), {
      target: { value: "A revised campaign brief" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run text node" }));

    await waitFor(() => {
      expect(props.patchNode).toHaveBeenCalledWith(node.node_id, {
        generation_prompt: "A revised campaign brief",
      }, expect.objectContaining({ coalesce: true, expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }));
    });
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      node_id: node.node_id,
      generation_prompt: "A revised campaign brief",
    }), "provider");
  });

  it.each(["draft", "failed"] as const)("uses a save icon but still generates a %s Text node after flushing", async (status) => {
    const node = makeNode("text", status);
    const props = renderWorkbench(node);
    const button = screen.getByRole("button", { name: "Run text node" });
    expect(button.innerHTML).toBe(renderToStaticMarkup(<SaveIcon />));
    fireEvent.change(screen.getByLabelText("Text prompt"), { target: { value: "Updated text prompt" } });
    fireEvent.click(button);
    await waitFor(() => expect(props.onRun).toHaveBeenCalledTimes(1));
    expect(props.patchNode).toHaveBeenCalledWith(node.node_id, { generation_prompt: "Updated text prompt" }, expect.objectContaining({ coalesce: true, expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }));
    expect(props.patchNode.mock.invocationCallOrder[0]).toBeLessThan(props.onRun.mock.invocationCallOrder[0]);
  });

  it("uses a save icon and only saves content for ready Text", async () => {
    const node = makeNode("text", "ready");
    const props = renderWorkbench(node);
    const button = screen.getByRole("button", { name: "Save text changes" });
    expect(button.innerHTML).toBe(renderToStaticMarkup(<SaveIcon />));
    fireEvent.change(screen.getByLabelText("Text content"), { target: { value: "Updated content" } });
    fireEvent.click(button);
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
      structured_content: { content: "Updated content" },
    }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) })));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it.each(["queued", "working", "failed", "superseded"] as const)("keeps Text preparation %s out of the editable panel", (status) => {
    const node = makeNode("text");
    renderWorkbench({ ...node, prompt_preparation: { ...node.prompt_preparation!, status } });
    expect(screen.queryByLabelText("Prompt preparation status")).toBeNull();
    expect((screen.getByLabelText("Text prompt") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("uses the image model menu appearance and default label for Text", () => {
    const model = { ...descriptorVideoModel, capability: "text" as const, display_name: "Text model" };
    renderWorkbench(makeNode("text"), { providerModels: [model], providerDefaultModelRef: model.model_ref });
    const trigger = screen.getByLabelText("Choose model");
    expect(trigger.closest(".agent-node-workbench__model-picker--monochrome")).toBeTruthy();
    expect(trigger.textContent).toBe("Default model · Text model");
    fireEvent.click(trigger);
    expect(screen.getByRole("listbox").classList.contains("agent-node-workbench__model-menu--monochrome")).toBe(true);
    expect(screen.getByRole("option", { name: "Text model" }).querySelector("small")).toBeNull();
  });

  it("keeps real Text Run errors outside the fixed panel body", async () => {
    renderWorkbench(makeNode("text"), { onRun: vi.fn().mockRejectedValue(new Error("Text generation failed")) });
    fireEvent.click(screen.getByRole("button", { name: "Run text node" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Text generation failed"));
    expect(screen.getByRole("alert").closest(".agent-node-workbench__feedback")).toBeTruthy();
  });

  it("edits a World Setting in place without model or Run controls", async () => {
    const provenance = {
      source_proposal_id: "proposal-world-1",
      source_option_id: "option-world-1",
      materialization_run_id: "materialization-1",
      style_skill_run_id: "style-run-1",
      creative_direction_snapshot_id: "direction-1",
    };
    const core = {
      premise: "Living craft quietly shapes modern life.",
      era_and_place: "A contemporary coastal city.",
      world_rules: ["Technology remains visually unobtrusive."],
      visual_continuity: ["Pale stone and warm practical light recur."],
    };
    const node: CanvasNodeV2 = {
      ...makeNode("text", "ready"),
      node_id: "world-setting-node",
      creative_role: "world_setting",
      title: "World Setting",
      structured_content: {
        document_kind: "world_setting",
        contract_version: "world-setting-v2",
        content: "A quiet contemporary city.",
        core,
        authoring_provenance: provenance,
      },
    };
    const props = renderWorkbench(node);

    expect(screen.queryByLabelText("Choose model")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run text node" })).toBeNull();
    expect(screen.getByRole("button", { name: "Save World Setting changes" }).innerHTML).toBe(renderToStaticMarkup(<SaveIcon />));
    fireEvent.change(screen.getByLabelText("World Setting content"), {
      target: { value: "A quiet contemporary city shaped by living craft traditions." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save World Setting changes" }));

    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(
      "world-setting-node",
      expect.objectContaining({
        structured_content: {
          document_kind: "world_setting",
          contract_version: "world-setting-v2",
          content: "A quiet contemporary city shaped by living craft traditions.",
          core,
          authoring_provenance: provenance,
        },
      }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }),
    ));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("flushes a ready media prompt before regenerating the same node", async () => {
    const node = makeNode("image", "ready");
    const props = renderWorkbench(node);

    fireEvent.change(screen.getByLabelText("Generation prompt"), {
      target: { value: "A cinematic amber fragrance film" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate image node" }));

    await waitFor(() => {
      expect(props.patchNode).toHaveBeenCalledWith(node.node_id, {
        generation_prompt: "A cinematic amber fragrance film",
      }, expect.objectContaining({ coalesce: true, expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }));
    });
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({
      node_id: node.node_id,
      generation_prompt: "A cinematic amber fragrance film",
    }), "provider");
  });

  it("keeps a ready media node non-runnable while its result is publishing", () => {
    const node = makeNode("image", "ready");
    const runtime: NodeRuntimeV2 = {
      node_id: node.node_id,
      visible_status: "working",
      phase: "publishing",
      execution_id: "execution-rerun",
      provider_task_id: null,
      run_intent_snapshot_id: "snapshot-rerun",
      parameter_compilation_snapshot_id: null,
      effective_parameters: {},
      normalizations: [],
      omitted_optional_inputs: [],
      waiting_reason: null,
      missing_required_source_node_ids: [],
      waiting_for_node_ids: [],
      blocked_by_node_ids: [],
      attempt_no: 2,
      updated_at: "2026-09-04T00:00:00Z",
      error: null,
    };
    const props = renderWorkbench(node, { runtime });

    const regenerate = screen.getByRole("button", { name: "Regenerate image node" });
    expect((regenerate as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(regenerate);
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("keeps a working media prompt editable and autosaves without allowing another run", async () => {
    const node = makeNode("video", "working");
    const props = renderWorkbench(node);
    const editor = screen.getByLabelText("Generation prompt");

    expect((editor as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Run video node" }) as HTMLButtonElement).disabled)
      .toBe(true);

    fireEvent.change(editor, {
      target: { value: "Keep the prior framing and add a slower camera move." },
    });
    fireEvent.blur(editor);

    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, {
      generation_prompt: "Keep the prior framing and add a slower camera move.",
    }, expect.objectContaining({ coalesce: true, expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) })));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("pins a catalog model through canonical selection fields without sending model_id", async () => {
    const node = makeNode("image");
    const props = renderWorkbench(node, {
      providerModels: [{
        model_ref: "siliconflow:stable-image",
        provider_id: "siliconflow",
        provider_model_id: "stable-image",
        display_name: "Stable Image",
        capability: "image",
        capability_metadata: {},
        availability: "available",
        unavailable_reason: null,
        catalog_revision: 4,
      }],
    });

    fireEvent.click(screen.getByLabelText("Choose model"));
    fireEvent.click(screen.getByRole("option", { name: /Stable Image/ }));
    fireEvent.click(screen.getByRole("button", { name: "Run image node" }));

    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
      model_selection_mode: "explicit",
      model_ref: "siliconflow:stable-image",
    }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) })));
    const request = (props.patchNode as ReturnType<typeof vi.fn>).mock.calls[0][1] as Record<string, unknown>;
    expect(request).not.toHaveProperty("model_id");
  });

  it("explains unsupported parameter combinations before allowing a video request", () => {
    const node = withDescriptorVideoModel({ ...makeNode("video"), parameters: { duration_seconds: 10, resolution: "1080p" } });
    const props = renderWorkbench(node, {
      providerModels: [{
        ...descriptorVideoModel,
        parameter_descriptors: [
          ...descriptorVideoModel.parameter_descriptors!,
          { name: "resolution", value_type: "enum", required: false, allowed_values: ["720p", "1080p"], minimum: null, maximum: null, default: null },
        ],
        parameter_legal_combinations: [
          { duration_seconds: 10, resolution: "720p" },
          { duration_seconds: 5, resolution: "1080p" },
        ],
      }],
    });
    expect(screen.getByText("This combination of model parameters is not supported.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("opens the shared assets browser from the media workbench", () => {
    const props = renderWorkbench(makeNode("video"));

    fireEvent.click(screen.getByRole("button", { name: "Choose asset references" }));

    expect(props.onOpenAssets).toHaveBeenCalledOnce();
  });

  it("groups video duration, resolution and ratio beside assets without moving other parameters", async () => {
    const node = withDescriptorVideoModel({ ...makeNode("video"), parameters: { audio_mode: "native" } });
    const props = renderWorkbench(node, {
      providerModels: [{
        ...descriptorVideoModel,
        parameter_descriptors: [
          ...descriptorVideoModel.parameter_descriptors!,
          { name: "resolution", value_type: "enum", allowed_values: ["720p", "1080p"], minimum: null, maximum: null, default: null },
          { name: "aspect_ratio", value_type: "enum", allowed_values: ["16:9", "9:16"], minimum: null, maximum: null, default: null },
          { name: "audio_mode", value_type: "enum", allowed_values: ["native", "silent"], minimum: null, maximum: null, default: null },
        ],
      }],
    });
    const toolbar = screen.getByRole("button", { name: "Choose asset references" }).closest(".agent-node-workbench__video-toolbar");
    expect(toolbar).toBeTruthy();
    const model = screen.getByLabelText("Choose model");
    expect(toolbar?.contains(model)).toBe(true);
    expect(model.compareDocumentPosition(screen.getByLabelText("Duration seconds")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const name of ["Duration seconds", "Resolution", "Aspect ratio"]) {
      expect(screen.getAllByLabelText(name)).toHaveLength(1);
      expect(toolbar?.contains(screen.getByLabelText(name))).toBe(true);
    }
    expect(screen.getByLabelText("Audio mode").closest("footer")).toBeNull();
    fireEvent.change(screen.getByLabelText("Duration seconds"), { target: { value: "8" } });
    fireEvent.click(screen.getByLabelText("Resolution"));
    fireEvent.click(screen.getByRole("option", { name: "1080p" }));
    fireEvent.click(screen.getByLabelText("Aspect ratio"));
    fireEvent.click(screen.getByRole("option", { name: "9:16" }));
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));
    await waitFor(() => expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
      parameters: { duration_seconds: 8, resolution: "1080p", aspect_ratio: "9:16", audio_mode: "native" },
    }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) })));
  });

  it("migrates legacy video duration parameters before running an existing node", async () => {
    const node = withDescriptorVideoModel({
      ...makeNode("video"),
      generation_prompt: "Animate the supplied references.",
      parameters: {
        requested_duration_seconds: 0,
        effective_duration_seconds: 15,
      },
    });
    const props = renderWorkbench(node, { providerModels: [descriptorVideoModel] });

    expect((screen.getByLabelText("Duration seconds") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));

    await waitFor(() => {
      expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
        parameters: {},
      }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }));
    });
    expect(props.onRun).toHaveBeenCalledWith(node, "provider");
  });

  it("preserves requested video durations above the provider limit under the canonical key", async () => {
    const node = withDescriptorVideoModel({
      ...makeNode("video"),
      generation_prompt: "Animate the supplied references.",
      parameters: { requested_duration_seconds: 30 },
    });
    const props = renderWorkbench(node, { providerModels: [descriptorVideoModel] });
    const duration = screen.getByLabelText("Duration seconds");

    expect((duration as HTMLInputElement).value).toBe("30");
    fireEvent.change(duration, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Run video node" }));

    await waitFor(() => {
      expect(props.patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({
        parameters: { duration_seconds: 20 },
      }), expect.objectContaining({ expectedNodeRevision: expect.any(Number), onSaved: expect.any(Function) }));
    });
    expect(props.onRun).toHaveBeenCalledWith(node, "provider");
  });

  it("preserves a fractional integer parameter for correction and blocks the run", async () => {
    const node = withDescriptorVideoModel({
      ...makeNode("video"),
      generation_prompt: "Animate the supplied references.",
    });
    const props = renderWorkbench(node, { providerModels: [descriptorVideoModel] });
    const duration = screen.getByLabelText("Duration seconds");

    fireEvent.change(duration, { target: { value: "20.5" } });
    const run = screen.getByRole("button", { name: "Run video node" });

    expect(screen.getByText("Enter a whole number.")).toBeTruthy();
    expect(run).toHaveProperty("disabled", true);
    expect(props.patchNode).not.toHaveBeenCalled();
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("does not invent a duration control when the selected model declares no descriptor", () => {
    const node = makeNode("video");
    renderWorkbench(node, { providerModels: [] });

    expect(screen.queryByLabelText("Duration seconds")).toBeNull();
    expect(screen.queryByLabelText("Requested video duration")).toBeNull();
  });

  it("uses the authoritative installation default to render model descriptors", () => {
    renderWorkbench(makeNode("video"), {
      providerModels: [descriptorVideoModel],
      providerDefaultModelRef: descriptorVideoModel.model_ref,
    });

    expect(screen.getByLabelText("Duration seconds")).toBeTruthy();
  });

  it.each(["image", "video", "audio"] as const)("omits model reference policy information from the %s workbench", (type) => {
    const node = makeNode(type);
    const model: ProviderModelSummaryV1 = {
      ...descriptorVideoModel,
      capability: type,
      reference_policy: {
        max_images: 0,
        modes: [{ mode: "text_only", max_references: 0, allowed_roles: [] }],
      },
    };
    renderWorkbench(node, {
      workflow: makeReferenceWorkflow(node),
      providerModels: [model],
      providerDefaultModelRef: model.model_ref,
    });

    expect(screen.queryByRole("region", { name: "Model reference policy" })).toBeNull();
    expect(screen.queryByText("Reference inputs")).toBeNull();
    expect(screen.queryByText("Text only")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Generation prompt" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Character board reference" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose asset references" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Run ${type} node` })).toBeTruthy();
    expect(Boolean(screen.queryByLabelText("Duration seconds"))).toBe(type !== "image");
  });

  it.each(["draft", "failed"] as const)("warns before running with a %s reference and no output", (status) => {
    const node = makeNode("image");
    const workflow = makeReferenceWorkflow(node);
    const source = workflow.nodes[0];
    source.status = status;
    source.output_asset_id = source.output_asset_version_id = null;
    const props = renderWorkbench(node, { workflow });

    const chip = screen.getByRole("article", { name: /Character board.*will be skipped/ });
    expect(chip.querySelector(".agent-node-workbench__reference-warning")).toBeTruthy();
    expect(screen.getByText("Character board is not ready and will be skipped.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run image node" }).hasAttribute("disabled")).toBe(false);
    expect(props.onRun).not.toHaveBeenCalled();

    workflow.bindings[0].enabled = false;
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} workflow={workflow} />);
    expect(screen.queryByText(/will be skipped/)).toBeNull();
    expect(chip.querySelector(".agent-node-workbench__reference-warning")).toBeNull();
  });

  it.each(["working", "queued", "waiting", "running"] as const)(
    "does not predict a skip for a %s source in the workflow", (activity) => {
      const node = makeNode("image");
      const workflow = makeReferenceWorkflow(node);
      const source = workflow.nodes[0];
      source.output_asset_id = source.output_asset_version_id = null;
      source.status = activity === "working" ? "working" : "draft";
      if (activity !== "working") {
        source.latest_attempt = {
          execution_id: "run", member_id: "source", run_intent_snapshot_id: null,
          status: activity, error: null, created_at: source.created_at, updated_at: source.updated_at,
        };
      }
      renderWorkbench(node, { workflow });
      expect(screen.queryByText(/will be skipped/)).toBeNull();
      expect(screen.getByRole("article", { name: source.title }).title).toBe(source.title);
    },
  );

  it.each(["draft", "failed"] as const)("tracks a %s reference through the queue, an upstream wait and generation", (status) => {
    const node = makeNode("image");
    const workflow = makeReferenceWorkflow(node);
    const source = workflow.nodes[0];
    source.status = status;
    source.output_asset_id = source.output_asset_version_id = null;
    const props = renderWorkbench(node, { workflow });
    const failed = failedRuntime(source);
    const snapshot = (phase: NodeRuntimeV2["phase"]): CanvasRuntimeSnapshotV2 => ({
      workflow_id: workflow.workflow_id, active_execution_id: failed.execution_id, execution_status: "running",
      node_runtime: { [source.node_id]: phase ? {
        ...failed, visible_status: status, phase, error: status === "failed" ? failed.error : null,
        waiting_for_node_ids: phase === "waiting_for_input" ? ["upstream"] : [],
      } : failed },
      queued_node_ids: phase === "queued" ? [source.node_id] : [],
      waiting_node_ids: phase === "waiting_for_input" ? [source.node_id] : [],
      working_node_ids: [], ready_node_ids: [], failed_node_ids: phase && status === "draft" ? [] : [source.node_id],
      events_cursor: 1, updated_at: failed.updated_at,
    });
    for (const phase of ["queued", "waiting_for_input", "running"] as const) {
      props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtimeSnapshot={snapshot(phase)} />);
      expect(screen.queryByText(/will be skipped/)).toBeNull();
      const chip = screen.getByRole("article", { name: source.title });
      expect(chip.title).toBe(source.title);
      expect(chip.querySelector(".agent-node-workbench__reference-warning")).toBeNull();
      expect(chip.querySelector("button")?.hasAttribute("aria-description")).toBe(false);
    }
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtimeSnapshot={snapshot(null)} />);
    expect(screen.getByText("Character board is not ready and will be skipped.")).toBeTruthy();
    const blocked = snapshot("blocked_by_upstream");
    blocked.node_runtime[source.node_id].blocked_by_node_ids = ["upstream"];
    const inactive = { ...snapshot("queued"), active_execution_id: null, execution_status: null };
    for (const stale of [blocked, inactive, { ...snapshot("queued"), active_execution_id: "another-run" }]) {
      props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtimeSnapshot={stale} />);
      expect(screen.getByText(/will be skipped/)).toBeTruthy();
    }
  });

  it("ties the note to the displayed output through a failed retry and clears it on successful regeneration", () => {
    const workflow = generatedWorkflow("first", [noPicture]);
    const request = vi.spyOn(agentCanvasApi, "agentCanvasEvents");
    const node = workflow.nodes[1];
    const props = renderWorkbench(node, { workflow });
    const note = "Not used: Character board. No picture was available when this was generated.";
    expect(screen.getByText(note).closest(".agent-node-workbench__references")).toBeTruthy();
    expect(screen.queryByText(/will be skipped/)).toBeNull();
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} runtime={failedRuntime(node)} />);
    expect(screen.getByText(note)).toBeTruthy();
    const next = generatedWorkflow("second");
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} node={next.nodes[1]} workflow={workflow} />);
    expect(screen.queryByText(/Not used/)).toBeNull();
    next.assets.push(workflow.assets[1]);
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} workflow={next} />);
    expect(screen.getByText(note)).toBeTruthy();
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} node={next.nodes[1]} workflow={next} />);
    expect(screen.queryByText(/Not used/)).toBeNull();
    expect(screen.queryByText(/will be skipped/)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("groups missing pictures by title and keeps the output note when one becomes ready", () => {
    const workflow = generatedWorkflow("first", [
      noPicture, { ...noPicture, binding_id: "bike-binding", source_node_id: "bike" },
    ]);
    const [source, node] = workflow.nodes;
    const bike = { ...source, node_id: "bike", title: "Source bike" };
    workflow.nodes.push(bike);
    workflow.bindings[0].label = "Required main reference"; // guided drafts label the role, not the node
    workflow.bindings.push({
      ...workflow.bindings[0], binding_id: "bike-binding", source: { kind: "node_output", source_node_id: "bike" },
    });
    for (const item of [source, bike]) {
      item.status = "draft";
      item.output_asset_id = item.output_asset_version_id = null;
    }
    const props = renderWorkbench(node, { workflow });
    expect(screen.getByText("Character board and Source bike are not ready and will be skipped.")).toBeTruthy();
    const updated = { ...workflow, nodes: [makeReferenceWorkflow(node).nodes[0], node, bike] };
    props.view.rerender(<AgentCanvasInlineWorkbench {...props} workflow={updated} />);
    expect(screen.getByText("Source bike is not ready and will be skipped.")).toBeTruthy();
    expect(screen.getByText("Not used: Character board and Source bike. No picture was available when this was generated.")).toBeTruthy();
  });

  it("keeps the saved title after a rename, deletion and reload without requesting events", () => {
    const workflow = generatedWorkflow("first", [
      { ...noPicture, source_title: "Source bike", source_node_type: "image" },
    ]);
    const node = workflow.nodes[1];
    const request = vi.spyOn(agentCanvasApi, "agentCanvasEvents");
    const props = renderWorkbench(node, { workflow });
    const note = "Not used: Source bike. No picture was available when this was generated.";
    expect(screen.getByText(note)).toBeTruthy();
    props.view.unmount();
    renderWorkbench(node, { workflow: { ...workflow, nodes: [node], bindings: [] }, runtime: failedRuntime(node) });
    expect(screen.getByText(note)).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });

  it("ignores runtime omissions for older outputs without saved provenance", () => {
    const workflow = generatedWorkflow("first");
    const node = workflow.nodes[1];
    const request = vi.spyOn(agentCanvasApi, "agentCanvasEvents");
    renderWorkbench(node, { workflow, runtime: {
      ...failedRuntime(node), execution_id: "first", visible_status: "ready", error: null, omitted_optional_inputs: [noPicture],
    } });
    expect(screen.queryByText(/Not used/)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("uses saved model limits, ignores unknown entries and translates the note", () => {
    const workflow = generatedWorkflow("first", [
      { binding_id: "asset-binding", asset_id: "source-image-asset", reason_code: "omitted_provider_reference_limit" },
      { ...noPicture, reason_code: "unknown" }, null,
    ]);
    const props = renderWorkbench(workflow.nodes[1], { workflow });
    expect(screen.getByText(/The model reached its reference limit/)).toBeTruthy();
    props.view.rerender(<LocaleProvider initialLocale="zh-CN"><AgentCanvasInlineWorkbench {...props} /></LocaleProvider>);
    expect(screen.getByRole("status").textContent).toBe("未使用「Character board」，参考素材数量已达模型上限。请减少参考素材后重试。");
  });

  it("renders upstream media as removable thumbnails without generic workbench chrome", () => {
    const node = makeNode("image");
    const props = renderWorkbench(node, { workflow: makeReferenceWorkflow(node) });

    expect(screen.getByRole("img", { name: "Character board reference" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Character board reference" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete node" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close node workbench" })).toBeNull();
    expect(screen.queryByText("References")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove Character board reference" }));
    expect(props.deleteBinding).toHaveBeenCalledWith("source-binding");
  });

  it("uses the asset library as the only visible reference entry point", () => {
    renderWorkbench(makeNode("image"));

    expect(screen.getByRole("button", { name: "Choose asset references" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Upload image reference" })).toBeNull();
  });

  it("renders upstream text as a generic document SVG without exposing its content", () => {
    const node = makeNode("image");
    renderWorkbench(node, { workflow: makeTextReferenceWorkflow(node) });

    const reference = screen.getByLabelText("World Setting text reference");
    expect(reference.querySelector("svg")).toBeTruthy();
    expect(reference.textContent).toBe("");
    expect(document.body.textContent).not.toContain("A calm morning in a riverside park.");
  });

  it("wraps upstream references without a constrained scrolling strip", () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/features/agent-canvas/workbench/agent-canvas-inline-workbench.css"),
      "utf8",
    );
    const referencesRule = css.match(
      /\.agent-node-workbench__references\s*\{([\s\S]*?)\n\}/,
    )?.[1];
    const listRule = css.match(
      /\.agent-node-workbench__reference-list\s*\{([\s\S]*?)\n\}/,
    )?.[1];

    expect(referencesRule).toContain("align-items: flex-start");
    expect(listRule).toContain("flex-wrap: wrap");
    expect(listRule).toContain("overflow: visible");
    expect(listRule).not.toContain("overflow-x: auto");
  });

  it("keeps the Text node model control in the composer footer", () => {
    const props = {
      workflow: makeWorkflow(makeNode("text")),
      node: makeNode("text"),
      patchNode: vi.fn().mockResolvedValue(undefined),
      patchBinding: vi.fn().mockResolvedValue(undefined),
      deleteBinding: vi.fn().mockResolvedValue(undefined),
      onRun: vi.fn().mockResolvedValue(undefined),
      onSaveImageToLibrary: vi.fn().mockResolvedValue(undefined),
      onDelete: vi.fn().mockResolvedValue(undefined),
      onOpenEditing: vi.fn(),
      onOpenAssets: vi.fn(),
      onUploadReferences: vi.fn(),
      onClose: vi.fn(),
    };
    const { container } = render(<AgentCanvasInlineWorkbench {...props} />);

    expect(container.querySelector(
      ".agent-node-workbench__footer .agent-node-workbench__model-picker",
    )).toBeTruthy();
  });
});


it("rebases a local parameter edit over a background status update", async () => {
  const node = { ...makeNode("video"), parameters: { duration_seconds: 8 } };
  const refreshed = { ...node, revision: 2, status: "ready" as const, output_asset_id: "new-output" };
  const patchNode = vi.fn(async (_id, patch, options) => { options.onSaved({ ...refreshed, ...patch, revision: 3 }); });
  const onRun = vi.fn();
  const { result, rerender } = renderHook(({ current }) => useNodeWorkbenchDraft({
    workflow: makeWorkflow(current), node: current, patchNode, onRun, onSaveImageToLibrary: vi.fn(),
  }), { initialProps: { current: node } });
  act(() => result.current.setParameters({ duration_seconds: 9 }));
  rerender({ current: refreshed });
  await act(async () => { await result.current.run(); });
  expect(patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({ parameters: { duration_seconds: 9 } }), expect.objectContaining({ expectedNodeRevision: 2 }));
  expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ revision: 3, parameters: { duration_seconds: 9 }, output_asset_id: "new-output" }), "provider");
});

it("retains the draft revision when a concurrent same-node update arrives", async () => {
  const node = { ...makeNode("video"), parameters: { duration_seconds: 8 } };
  const patchNode = vi.fn(async () => { throw new V2ApiError({ status: 412, code: "node_revision_conflict", message: "Node changed", details: {}, payload: {} }); });
  const onRun = vi.fn();
  const { result, rerender } = renderHook(({ current }) => useNodeWorkbenchDraft({
    workflow: makeWorkflow(current), node: current, patchNode, onRun, onSaveImageToLibrary: vi.fn(),
  }), { initialProps: { current: node } });
  act(() => result.current.setParameters({ duration_seconds: 9 }));
  rerender({ current: { ...node, revision: 2, parameters: { duration_seconds: 10 } } });
  await act(async () => { await result.current.run(); });
  expect(patchNode).toHaveBeenCalledWith(node.node_id, expect.objectContaining({ parameters: { duration_seconds: 9 } }), expect.objectContaining({ expectedNodeRevision: 1 }));
  expect(onRun).not.toHaveBeenCalled();
});

it("runs the revision acknowledged by save before React receives the new node", async () => {
  const node = { ...makeNode("video"), parameters: { duration_seconds: 8 } };
  const patchNode = vi.fn(async (_id, patch, options) => { options.onSaved({ ...node, ...patch, revision: 2 }); });
  const onRun = vi.fn();
  const { result } = renderHook(() => useNodeWorkbenchDraft({
    workflow: makeWorkflow(node), node, patchNode, onRun, onSaveImageToLibrary: vi.fn(),
  }));
  act(() => result.current.setParameters({ duration_seconds: 9 }));
  await act(async () => { await result.current.run(); });
  expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ revision: 2, parameters: { duration_seconds: 9 } }), "provider");
});
