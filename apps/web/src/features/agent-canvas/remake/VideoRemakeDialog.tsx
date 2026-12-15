import { UploadProgress } from "../../../components/UploadProgress";
import { createOperationKey } from "../../../api/operationKey";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Clapperboard, FolderOpen, Library, MapPin, Package, Play, Upload, UserRound, X } from "lucide-react";
import type { CanvasBindingSourceWriteV2, AgentCanvasWorkflowV2, CanvasNodeV2, CanvasPositionV2, ProjectAssetSummaryV2 } from "../../../types-v2";
import { v2Api, isNetworkError, isV2ApiError } from "../../../api/v2Client";
import { useUiLocale } from "../../../i18n/locale";
import { useTranslation } from "../../../i18n/useTranslation";
import { VideoRemakeIcon } from "../../../icons";
import { useAgentCanvasAssets } from "../assets/useAgentCanvasAssets";
import { canvasAuthoringErrorMessage, localizeCanvasError } from "../canvas/canvasErrorMessage";
import { findAvailableCanvasPosition } from "../canvas/canvasGraphModel";
import { createDefaultCanvasNodeRequest } from "../model/nodeDefaults";
import type { useAgentCanvasSession } from "../session/useAgentCanvasSession";
import { toImageBindingSource, toProjectAssetBrowserItem, toReferenceSelection, type AgentAssetBrowserItem } from "../assets/assetSelection";
import { readRemakeDraft, writeRemakeDraft } from "./remakeDraft";
import { RemakeAssetPicker } from "./RemakeAssetPicker";
import { newSegmentProgress, prepareSegmentedRemake } from "./prepareSegmentedRemake";
import { useRemakeVideoDuration } from "./useRemakeVideoDuration";
import { remakeAssetKey, remakePrompt, remakeSlots, type RemakeSlot } from "./remakePrompt";
import "./video-remake.css";

type AuthoringActions = Pick<ReturnType<typeof useAgentCanvasSession>["actions"], "createNode" | "patchNode" | "createBinding">;
type Props = {
  workflow: AgentCanvasWorkflowV2;
  actions: AuthoringActions;
  origin: () => CanvasPositionV2;
  onClose: () => void;
  onDraftReady: (node: CanvasNodeV2) => void;
  onSubmissionChange: (state: "pending" | "failed" | "submitted") => void;
  onProgress?: (message: string) => void;
  onGenerate: (node: CanvasNodeV2, batch?: { nodes: CanvasNodeV2[]; operationId: string }) => Promise<void>;
};
const slotLabels = { video: "Reference video", product: "Product image", character: "Character image", scene: "Scene reference" } as const;

const slotIcons = { video: Clapperboard, product: Package, character: UserRound, scene: MapPin };

export function VideoRemakeDialog({ workflow, actions, origin, onClose, onDraftReady, onSubmissionChange, onGenerate, onProgress }: Props) {
  const t = useTranslation();
  const chinese = useUiLocale() === "zh-CN";
  const dialog = useRef<HTMLDialogElement>(null);
  const { uploadFiles } = useAgentCanvasAssets({ workflowId: workflow.workflow_id, scope: "project", enabled: false });
  const workflowId = workflow.workflow_id;
  const [form, setForm] = useState(() => readRemakeDraft(workflowId));
  const { selected, direction, mode, segment, operationId } = form;
  const scriptMode = mode === "script";
  const { checking, plan, error: planError, retry } = useRemakeVideoDuration(workflowId, scriptMode ? undefined : selected.video);
  const segmented = plan && plan.segments.length > 1;
  const batch = useRef({ key: "", progress: newSegmentProgress() });
  function updateDraft(patch: Partial<typeof form>) {
    setForm(current => ({ ...current, ...patch, operationId: createOperationKey("remake") }));
  }
  useEffect(() => { writeRemakeDraft(workflowId, form); }, [workflowId, form]);

  function select(slot: RemakeSlot, item?: AgentAssetBrowserItem) {
    setForm(current => ({ ...current, operationId: createOperationKey("remake"), selected: { ...current.selected, [slot]: item } }));
  }
  const [picker, setPicker] = useState<RemakeSlot | null>(null);
  const lastPicker = useRef<RemakeSlot | null>(null);
  const pickerTriggers = useRef<Partial<Record<RemakeSlot, HTMLButtonElement | null>>>({});
  const backButton = useRef<HTMLButtonElement | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState<{ slot: RemakeSlot; name: string; percent: number | null } | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [started, setStarted] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const progress = useRef({ script: null as CanvasNodeV2 | null, target: null as CanvasNodeV2 | null, connected: new Set<string>(), sources: new Map<string, CanvasNodeV2>() });
  const keys: Partial<Record<RemakeSlot, string>> = {};
  for (const slot of remakeSlots) {
    const item = selected[slot];
    if (item) keys[slot] = remakeAssetKey(item);
  }
  const brief = remakePrompt(scriptMode ? { ...keys, video: undefined } : keys, direction, chinese);
  const prompt = scriptMode ? [t("Follow the connected shot script."), brief].filter(Boolean).join(" ") : brief;
  const canSubmit = scriptMode ? Boolean(selected.video?.identity.versionId) : Boolean(prompt) && (!selected.video || Boolean(plan));
  useEffect(() => {
    if (picker) backButton.current?.focus();
    else if (lastPicker.current) pickerTriggers.current[lastPicker.current]?.focus();
  }, [picker]);
  useEffect(() => {
    mounted.current = true;
    const element = dialog.current;
    element?.showModal();
    return () => { mounted.current = false; element?.close(); };
  }, []);

  async function upload(slot: RemakeSlot, file: File) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const type = slot === "video" ? "video" : "image";
      if (!file.type.startsWith(type + "/")) throw new Error(t("Choose a file matching this reference type."));
      setUploading({ slot, name: file.name, percent: 0 });
      const [asset] = await uploadFiles([file], {
        onUploadProgress: percent => setUploading({ slot, name: file.name, percent }),
      });
      if (!asset) throw new Error(t("Reference upload failed."));
      select(slot, toProjectAssetBrowserItem(asset));
    } catch (failure) {
      const message = failure instanceof Error && !isNetworkError(failure) ? failure.message : "Reference upload failed.";
      setError(message);
    } finally {
      setUploading(null);
      pending.current = false;
      setBusy(false);
    }
  }

  async function generate() {
    if (pending.current || !canSubmit) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const draft = progress.current;
    if (!scriptMode) {
      // Release the native modal immediately, but keep this workflow's async work and retry state alive.
      dialog.current?.close();
      onSubmissionChange("pending");
    }
    try {
      if (!mounted.current) return;

      const occupied = [...workflow.nodes];
      const base = origin();
      const create = async (type: "video" | "image" | "script" | "editing", title: string, position: CanvasPositionV2,
        asset?: ProjectAssetSummaryV2, content?: Record<string, unknown>, sourceAssetId?: string) => {
        const available = findAvailableCanvasPosition(occupied, position, { assets: workflow.assets, candidateNodeType: type, candidateDimensions: asset });
        const node = await actions.createNode({
          ...createDefaultCanvasNodeRequest(type, available), title,
          source_asset_id: sourceAssetId ?? asset?.asset_id, structured_content: content,
          ...(type === "video" && plan && !asset && !sourceAssetId
            ? { model_selection_mode: "explicit", model_ref: plan.model_ref } : {}),
        });
        if (!node || !mounted.current) throw new Error(t("The node could not be created."));
        occupied.push(node);
        return node;
      };
      const saveVideo = async (target: CanvasNodeV2, video?: AgentAssetBrowserItem,
        parameters?: Record<string, unknown>, row = 0) => {
        for (const [order, slot] of remakeSlots.entries()) {
          if (!mounted.current) throw new Error("The active workflow changed.");
          const item = slot === "video" ? video : selected[slot];
          if (!item || (scriptMode && slot === "video")) continue;
          const key = remakeAssetKey(item);
          const connection = target.node_id + ":" + key;
          if (draft.connected.has(connection)) continue;
          let bindingSource: CanvasBindingSourceWriteV2;
          if (item.projectAsset || scriptMode) {
            const asset = item.projectAsset;
            let source = draft.sources.get(key) ?? workflow.nodes.find(node =>
              node.status === "ready" && node.output_asset_id === item.assetId
              && (!node.output_asset_version_id || node.output_asset_version_id === item.identity.versionId)
              && (node.execution_mode === "source_only" || !node.generation_prompt));
            if (!source) {
              const clip = segmented && slot === "video";
              const title = clip ? t("Reference {index}/{count}", { index: row + 1, count: plan.segments.length })
                : scriptMode ? t(slotLabels[slot]) : item.displayName;
              source = await create(slot === "video" ? "video" : "image", title, {
                x: base.x - (segmented && slot !== "video" ? 960 : 480),
                y: base.y + (slot === "video" ? row * 440 : order * 270),
              }, asset ?? undefined, clip ? {
                remake_source: true, remake_index: row, remake_count: plan.segments.length,
              } : undefined, item.assetId);
              draft.sources.set(key, source);
            }
            if (item.identity.versionId && source.output_asset_version_id
              && source.output_asset_version_id !== item.identity.versionId) {
              throw new Error(t("This reference version changed. Reopen the panel and select the image again."));
            }
            if (workflow.bindings.some(b => b.target_node_id === target.node_id
              && b.source.kind === "node_output" && b.source.source_node_id === source.node_id)) continue;
            bindingSource = { kind: "node_output", source_node_id: source.node_id };
          } else {
            const reference = toReferenceSelection(item);
            if (!reference) throw new Error(t("Choose a file matching this reference type."));
            if (workflow.bindings.some(b => b.target_node_id === target.node_id && b.source.kind === "image_asset"
              && b.source.source_asset_id === item.assetId && b.source.source_asset_version_id === item.identity.versionId)) continue;
            bindingSource = toImageBindingSource(reference);
          }
          const binding = await actions.createBinding({
            source: bindingSource,
            target_node_id: target.node_id,
            input_role: slot === "video" ? "video_reference" : "image_reference",
            order,
            label: t(slotLabels[slot]),
          });
          if (!binding) throw new Error(t("Reference upload failed."));
          draft.connected.add(connection);
        }
        if (!mounted.current) throw new Error("The active workflow changed.");
        let saved = target;
        await actions.patchNode(saved.node_id, { generation_prompt: prompt, ...(parameters ? { parameters } : {}) }, { onSaved: node => { saved = node; } });
        return saved;
      };
      if (segmented && selected.video) {
        const key = JSON.stringify([operationId, plan]);
        if (batch.current.key !== key) batch.current = { key, progress: newSegmentProgress() };
        const prepared = await prepareSegmentedRemake({
          workflow, plan, source: selected.video, operationId, progress: batch.current.progress, base, t,
          create, saveVideo, createBinding: actions.createBinding, onProgress, isCurrent: () => mounted.current,
        });
        if (!prepared || !mounted.current) return;
        await onGenerate(prepared.editor, { nodes: prepared.nodes, operationId });
        if (!mounted.current) return;
        writeRemakeDraft(workflowId, null);
        onSubmissionChange("submitted");
        return;
      }
      let parameters: Record<string, unknown> | undefined;
      if (scriptMode && selected.video?.identity.versionId) {
        const clip = selected.video;
        const images = remakeSlots.filter(slot => slot !== "video").flatMap(role => {
          const image = selected[role];
          return image?.identity.versionId ? [{ role, asset_id: image.assetId, version_id: image.identity.versionId }] : [];
        });
        setAnalyzing(true);
        const result = await v2Api.analyzeRemakeScript(workflowId, {
          asset_id: clip.assetId, version_id: selected.video.identity.versionId, segment,
          locale: chinese ? "zh-CN" : "en", images, direction,
        });
        if (!mounted.current) return;
        setAnalyzing(false);
        setStarted(true);
        const match = (type: "script" | "video") => workflow.nodes.find(node =>
          node.node_type === type && node.structured_content.remake_operation_id === operationId);
        draft.script ??= match("script") ?? await create("script", t("Remake shot script"),
          { x: base.x - 480, y: base.y }, undefined, {
            content: result.content, remake_operation_id: operationId, source_asset_id: clip.assetId,
            source_version_id: clip.identity.versionId, source_start_seconds: result.source_start_seconds,
            duration_seconds: result.duration_seconds,
          });
        draft.target ??= match("video") ?? await create("video", t("Script remake"), base, undefined,
          { remake_operation_id: operationId });
        if (!draft.connected.has("script") && !workflow.bindings.some(b => b.target_node_id === draft.target!.node_id
          && b.source.kind === "node_output" && b.source.source_node_id === draft.script!.node_id)) {
          const link = await actions.createBinding({ source: { kind: "node_output", source_node_id: draft.script.node_id },
            target_node_id: draft.target.node_id, input_role: "text_context", order: 0, label: t("Remake shot script") });
          if (!link) throw new Error(t("The node could not be created."));
          draft.connected.add("script");
        }
        parameters = { duration_seconds: Math.max(4, Math.round(result.duration_seconds)), aspect_ratio: result.aspect_ratio, generate_audio: true };
      } else {
        setStarted(true);
        draft.target ??= await create("video", t("Remake a video"), base);
        if (plan) parameters = { duration_seconds: plan.segments[0].output_seconds, aspect_ratio: plan.aspect_ratio };
      }
      const saved = await saveVideo(draft.target, selected.video, parameters);
      if (!mounted.current) return;
      if (scriptMode) {
        writeRemakeDraft(workflowId, null);
        onDraftReady(saved);
      } else {
        await onGenerate(saved);
        if (!mounted.current) return;
        writeRemakeDraft(workflowId, null);
        onSubmissionChange("submitted");
      }
    } catch (failure) {
      if (!mounted.current) return;
      setError(canvasAuthoringErrorMessage(failure));
      if (!scriptMode) {
        if (isV2ApiError(failure) && failure.code === "remake_changed") retry();
        setStarted(Boolean(draft.target || batch.current.progress.targets.size));
        onSubmissionChange("failed");
        dialog.current?.showModal();
      }
    } finally {
      setAnalyzing(false);
      pending.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="video-remake" aria-labelledby="video-remake-title"
    onCancel={event => {
      // File inputs also emit a bubbling cancel when their native picker is dismissed.
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      if (picker) setPicker(null);
      else if (!pending.current) onClose();
    }}>
    <header className="video-remake__header">
      {picker ? <button className="video-remake__icon-btn" type="button" ref={backButton}
        onClick={() => setPicker(null)} aria-label={t("Back to references")}><ArrowLeft size={18} /></button>
        : <span className="video-remake__mark" aria-hidden="true"><VideoRemakeIcon width={20} height={20} /></span>}
      <h2 id="video-remake-title">{picker ? t(slotLabels[picker]) : t("Remake a video")}</h2>
      <button type="button" className="video-remake__icon-btn" disabled={busy} aria-label={t("Close")} onClick={onClose}><X size={18} /></button>
    </header>
    {picker ? <RemakeAssetPicker key={picker} slot={picker} workflowId={workflow.workflow_id} selected={selected[picker]}
      onSelect={item => { select(picker, item); setError(""); setPicker(null); }} />
      : <>
        <fieldset disabled={busy || started}>
          <div className="video-remake__scopes video-remake__modes" role="group" aria-label={t("Remake mode")}>
            <button type="button" aria-pressed={!scriptMode} onClick={() => updateDraft({ mode: "direct" })}>{t("Direct remake")}</button>
            <button type="button" aria-pressed={scriptMode} onClick={() => updateDraft({ mode: "script" })}>{t("Script remake")}</button>
          </div>
          <p className="video-remake__hint">{t(scriptMode
            ? "Choose a video to break down. You can edit the shots on the canvas before generating."
            : "Add any references you want to use.")}</p>
          {scriptMode && <label className="video-remake__segment">{t("Clip to analyze")}
            <select value={segment} onChange={event => updateDraft({ segment: event.target.value === "opening" ? "opening" : "ending" })}>
              <option value="ending">{t("Last 14 seconds")}</option><option value="opening">{t("First 14 seconds")}</option>
            </select></label>}
          <div className="video-remake__slots">
            {remakeSlots.map(slot => {
              const item = selected[slot];
              const transfer = uploading?.slot === slot ? uploading : null;
              const fileName = transfer?.name ?? item?.displayName;
              const Icon = slotIcons[slot];
              const library = slot === "character" || slot === "scene";
              const sourceLabel = t(library ? "Asset Library" : "Project Assets");
              const slotLabel = t(slotLabels[slot]);
              return <div className="video-remake__slot" key={slot} role="group" aria-label={slotLabel}>
                <div className="video-remake__identity">
                  <span className="video-remake__thumbnail" aria-hidden="true">
                    {!transfer && item?.previewUrl ? <img src={item.previewUrl} alt="" /> : <Icon size={21} />}
                  </span>
                  <div><strong>{slotLabel}</strong><small title={fileName}>{fileName ?? t("No reference")}</small></div>
                  {!transfer && item && <button type="button" className="video-remake__remove" aria-label={t("Remove {name}", { name: slotLabel })}
                    onClick={() => select(slot)}><X size={14} /></button>}
                </div>
                {transfer ? <UploadProgress label={slotLabel} percent={transfer.percent}
                  status={transfer.percent === 100 ? t(slot === "video" ? "Processing video…" : "Processing image…") : t("Uploading")} />
                : <div className="video-remake__actions">
                  <button type="button" ref={el => { pickerTriggers.current[slot] = el; }}
                    onClick={() => { lastPicker.current = slot; setPicker(slot); }}>
                    {library ? <Library size={14} /> : <FolderOpen size={14} />}{sourceLabel}<ChevronRight size={13} />
                  </button>
                  <label className="video-remake__upload"><Upload size={14} />{t("Upload")}
                    <input aria-label={`${t("Upload")} · ${slotLabel}`} type="file" accept={slot === "video" ? "video/*" : "image/*"}
                      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void upload(slot, file); }} />
                  </label>
                </div>}
              </div>;
            })}
          </div>
          {checking && <span role="status" className="video-remake__hint">{t("Checking reference video duration…")}</span>}
          {planError && uploading?.slot !== "video" && <div className="video-remake__plan" role="alert">
            <span>{localizeCanvasError(planError, t)}</span>
            <button type="button" onClick={retry}>{t("Retry")}</button>
          </div>}
          {plan && uploading?.slot !== "video" && <div className="video-remake__plan" role="status">
            <span>{t("{duration}s reference · {model} · up to {limit}s per segment", {
              duration: Number(plan.duration.toFixed(2)), model: plan.model, limit: plan.limit,
            })}</span>
            <strong>{segmented ? t("{count} segments · {count} model calls", { count: plan.segments.length })
              : t("1 segment · 1 model call")}</strong>
            {segmented && <span>{t("Each segment is billed separately. Editing will join them in order.")}</span>}
          </div>}
          <label className="video-remake__direction">{t("Creative direction")}
            <textarea rows={2} value={direction} onChange={event => { const value = event.currentTarget.value; updateDraft({ direction: value }); }} />
          </label>
        </fieldset>
        {!scriptMode && prompt && <div className="video-remake__prompt"><strong>{t("Generation prompt")}</strong><p>{prompt}</p></div>}
        {error && <p role="alert">{localizeCanvasError(error, t)}</p>}
        <footer><button className="video-remake__generate" type="button" disabled={busy || !canSubmit} onClick={() => void generate()}>
          <Play size={14} />{busy && !uploading ? t(analyzing ? "Analyzing the clip…" : "Working…") : t(scriptMode ? "Break down into script" : segmented ? "Generate segments" : "Generate video")}
        </button></footer>
      </>}
  </dialog>;
}
