import { useCallback, useEffect, useRef, useState } from "react";
import { agentCanvasApi, isV2ApiError } from "../../../../api/agentCanvasApi.ts";
import { createOperationKey } from "../../../../api/operationKey.ts";
import { useLocale } from "../../../../i18n/locale.tsx";
import { useTranslation } from "../../../../i18n/useTranslation.ts";
import type { AgentCanvasWorkflowV2, CanvasNodePatchRequestV2, CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../../types-v2.ts";
import { useEditingText } from "../editingMessages.ts";
import { FilmExportLabel } from "../FilmStatus.tsx";
import { canvasNodeDisplayName } from "../../canvas/canvasNodeDisplayName.ts";
import { useCodexCanvas } from "../../codex/context.ts";
import { AGENT_CANVAS_NODE_LABELS } from "../../model/nodeDefaults.ts";
import { ExecutionDialog } from "../../settings/ExecutionDialog.tsx";
import { CUTIA_PROJECT_KEY, automaticCutiaSnapshot, cutiaMediaFromAsset, initialCutiaSnapshot, legacyMigrationNotes, isCutiaSnapshot, savedCutiaState, savedSnapshotKey, snapshotKey, type CutiaSavedState, type CutiaSnapshot } from "./project.ts";
import { CUTIA_CHANNEL, isCutiaMessage } from "./protocol.ts";
import { CutiaSaveQueue } from "./saveQueue.ts";
import "./cutia-editor.css";

export interface AgentCanvasEditingPanelProps {
  workflow: AgentCanvasWorkflowV2;
  node: CanvasNodeV2;
  omittedNodeIds?: string[];
  patchNode: (nodeId: string, patch: CanvasNodePatchRequestV2, options?: { coalesce?: boolean; optimistic?: boolean }) => Promise<void>;
  onClose: () => void;
  onRevisionConflict?: () => Promise<unknown> | unknown;
  onAddRenderedAssetToCanvas?: (asset: ProjectAssetSummaryV2) => Promise<void> | void;
  onAssetsChanged?: () => Promise<unknown> | unknown;
}

export function CutiaEditingPanel(props: AgentCanvasEditingPanelProps) {
  const [attempt, setAttempt] = useState(0);
  const [reset, setReset] = useState<CutiaSavedState>();
  // A new iframe also creates a fresh Cutia singleton, undo history and media cache.
  return <CutiaSession key={`${props.workflow.workflow_id}:${props.node.node_id}:${attempt}`} {...props} reset={reset}
    onRetryLoading={state => { setReset(state); setAttempt(value => value + 1); }} />;
}

function CutiaSession(props: AgentCanvasEditingPanelProps & { reset?: CutiaSavedState; onRetryLoading: (state?: CutiaSavedState) => void }) {
  const t = useEditingText();
  const { isCodex } = useCodexCanvas();
  const translate = useTranslation();
  // All clips planned by Codex have the same role, so only their titles tell them apart.
  const nodeName = useCallback((node: CanvasNodeV2) => isCodex && node.title !== AGENT_CANVAS_NODE_LABELS[node.node_type]
    ? node.title : canvasNodeDisplayName(node, translate), [isCodex, translate]);
  const { locale } = useLocale();
  const callbacks = useRef(props); callbacks.current = props;
  const iframe = useRef<HTMLIFrameElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [session] = useState(() => createOperationKey("cutia-session"));
  const [initial] = useState(() => {
    try {
      const added: string[] = [];
      const saved = props.reset ?? savedCutiaState(props.node);
      const snapshot = props.reset?.snapshot ?? initialCutiaSnapshot(props.workflow, props.node, nodeName);
      const automatic = !saved || saved.automatic === true;
      const fresh = automatic ? snapshot : props.node.structured_content?.manifest
        ? automaticCutiaSnapshot(props.workflow, props.node, nodeName) : null;
      const baseline = saved?.snapshot.manifest?.timing ? saved.snapshot : snapshot;
      const prior = baseline.manifest;
      if (prior && prior !== snapshot.manifest) {
        for (const track of snapshot.project.scenes.find(scene => scene.isMain)?.tracks ?? []) {
          if (track.type === "video" && track.isMain) {
            for (const piece of track.elements) {
              if (piece.id === "video:" + piece.referenceId && !prior.clips.some(c => c.referenceId === piece.referenceId)) added.push(piece.name);
            }
          } else if (track.id === "bgm") {
            const first = track.elements[0];
            if (first && "mediaId" in first && !prior.clips.some(c => c.assetId === first.mediaId)) added.push(first.name);
          }
        }
      }
      let rendered = saved?.export && { ...saved.export, snapshotKey: savedSnapshotKey(saved.export.snapshotKey) };
      // Old exports predate versioned fingerprints. Upgrade only when the old
      // fingerprint still matches the user's unmodified saved timeline.
      if (saved && !saved.snapshot.manifest?.timing && !saved.snapshot.media.some(item => item.versionId)
        && rendered?.snapshotKey === snapshotKey(saved.snapshot)) {
        rendered = { ...rendered, snapshotKey: snapshotKey(snapshot) };
      }
      return { snapshot, baseline, rendered, automatic, autoKey: fresh && snapshotKey(fresh),
        added, notes: legacyMigrationNotes(props.workflow, props.node), error: null };
    } catch (error) {
      return { snapshot: null, baseline: null, added: [], notes: [], error: error instanceof Error ? error.message : "Unable to open the editing project." };
    }
  });
  const [loaded, setLoaded] = useState(false);
  const [loadingMedia, setLoadingMedia] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(initial.error);
  const [busy, setBusy] = useState(false);
  const [importingMedia, setImportingMedia] = useState(false);
  const [uploadingExport, setUploadingExport] = useState(false);
  const [closing, setClosing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [format, setFormat] = useState<"mp4" | "webm">("mp4");
  const [adding, setAdding] = useState(false);
  const [exportAsset, setExportAsset] = useState<ProjectAssetSummaryV2 | null>(() =>
    props.workflow.assets.find(asset => asset.asset_id === initial.rendered?.assetId) ?? null);
  const [exportStale, setExportStale] = useState(() => Boolean(initial.rendered
    && initial.snapshot && initial.rendered.snapshotKey !== snapshotKey(initial.snapshot)));
  const snapshot = useRef(initial.snapshot);
  const [automatic, setAutomatic] = useState(!!initial.automatic);
  const [confirmReset, setConfirmReset] = useState(false);
  const currentAutomatic = useRef(automatic);
  const savedState = useRef<CutiaSavedState | null>(initial.snapshot
    ? { snapshot: initial.snapshot, automatic, export: initial.rendered } : null);
  const renderedFile = useRef<File | null>(null);
  const pendingExport = useRef<{ file: File; key: string; operationKey: string; asset?: ProjectAssetSummaryV2 } | null>(null);
  const busyRef = useRef(false); busyRef.current = busy || importingMedia;
  const pendingUploads = useRef(0);
  const mounted = useRef(true);
  const queue = useRef<CutiaSaveQueue | null>(null);
  if (!queue.current && initial.baseline) queue.current = new CutiaSaveQueue(initial.baseline, async (next, isAutomatic) => {
    const { node, patchNode, onRevisionConflict } = callbacks.current;
    const state = { ...savedState.current, snapshot: next, automatic: isAutomatic };
    try {
      await patchNode(node.node_id, { parameters: { ...node.parameters, [CUTIA_PROJECT_KEY]: state } }, { coalesce: true, optimistic: false });
      savedState.current = state;
    } catch (failure) {
      if (isV2ApiError(failure) && failure.status === 409) void onRevisionConflict?.();
      throw failure;
    }
  }, (state, failure) => {
    if (!mounted.current) return;
    setSaving(state === "saving");
    if (failure) setError(failure.message);
  }, !!initial.automatic);

  useEffect(() => {
    const id = initial.rendered?.assetId;
    if (!id || exportAsset || renderedFile.current) return;
    const controller = new AbortController();
    void agentCanvasApi.listAgentCanvasProjectAssets(props.workflow.workflow_id, { signal: controller.signal })
      .then(({ assets }) => {
        if (!controller.signal.aborted && !renderedFile.current) {
          setExportAsset(assets.find(asset => asset.asset_id === id && asset.media_type === "video") ?? null);
        }
      }).catch(() => {});
    return () => controller.abort();
  }, [initial.rendered, exportAsset, props.workflow.workflow_id]);

  const post = useCallback((type: string, data: Record<string, unknown> = {}) => {
    iframe.current?.contentWindow?.postMessage({ channel: CUTIA_CHANNEL, session, type, ...data }, window.location.origin);
  }, [session]);

  const saveRenderedFile = useCallback(async () => {
    const pending = pendingExport.current;
    if (!pending || !snapshot.current) return;
    setUploadingExport(true);
    await queue.current?.flush();
    if (!pending.asset) {
      const form = new FormData(); form.append("file", pending.file);
      form.append("metadata", JSON.stringify({ media_type: "video", title: pending.file.name, metadata: { editing_node_id: props.node.node_id, editor: "cutia" } }));
      pending.asset = (await agentCanvasApi.uploadAgentCanvasAsset(props.workflow.workflow_id, form, pending.operationKey)).asset;
    }
    if (!mounted.current) return;
    const state: CutiaSavedState = { snapshot: snapshot.current, automatic: currentAutomatic.current,
      export: { assetId: pending.asset.asset_id, filename: pending.file.name, snapshotKey: pending.key } };
    await callbacks.current.patchNode(props.node.node_id, { parameters: { ...callbacks.current.node.parameters, [CUTIA_PROJECT_KEY]: state } }, { optimistic: false });
    if (!mounted.current) return;
    savedState.current = state;
    setExportAsset(pending.asset); setExportStale(pending.key !== snapshotKey(snapshot.current)); setBusy(false); setUploadingExport(false); setProgress(1);
    pendingExport.current = null;
    void Promise.resolve(callbacks.current.onAssetsChanged?.()).catch(() => undefined);
  }, [props.node.node_id, props.workflow.workflow_id]);

  useEffect(() => {
    mounted.current = true;
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const element = panel.current;
    const containKeys = (event: KeyboardEvent) => event.stopPropagation();
    const containFocus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest("dialog[open]")) return;
      if (event.target instanceof Node && !element?.contains(event.target)) element?.querySelector<HTMLElement>("button:not(:disabled), a, select, iframe")?.focus();
    };
    element?.addEventListener("keydown", containKeys);
    document.addEventListener("focusin", containFocus);
    element?.focus();
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!queue.current?.dirty && !busyRef.current && !pendingUploads.current) return;
      event.preventDefault(); event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      mounted.current = false;
      queue.current?.dispose();
      document.body.style.overflow = previousOverflow;
      element?.removeEventListener("keydown", containKeys);
      document.removeEventListener("focusin", containFocus);
      window.removeEventListener("beforeunload", beforeUnload);
      previousFocus?.focus();
    };
  }, []);

  useEffect(() => {
    if (!initial.snapshot) return;
    let timer: ReturnType<typeof setTimeout>;
    const resetLoadingTimeout = () => {
      clearTimeout(timer);
      if (!iframe.current?.dataset.loaded) timer = setTimeout(() => setError("The editor could not load. Reopen it to retry."), 120_000);
    };
    resetLoadingTimeout();
    const listener = async (event: MessageEvent) => {
      if (!isCutiaMessage(event, iframe.current?.contentWindow ?? null, session)) return;
      const data = event.data;
      const respond = (value?: unknown, failure?: string) => { if (mounted.current) post("response", { requestId: data.requestId, value, error: failure }); };
      try {
        if (data.type === "ready") post("init", { snapshot: initial.snapshot, language: locale.startsWith("zh") ? "zh" : "en" });
        else if (data.type === "loaded") { clearTimeout(timer); setLoaded(true); if (iframe.current) iframe.current.dataset.loaded = "true"; }
        else if (data.type === "loading-media" && typeof data.loading === "string") { resetLoadingTimeout(); setLoadingMedia(data.loading); }
        else if (data.type === "snapshot" || data.type === "flush") {
          if (!isCutiaSnapshot(data.snapshot) || data.snapshot.project.metadata.id !== initial.snapshot!.project.metadata.id) throw new Error("Invalid editing project.");
          // The iframe edits the native project. Only the host knows which
          // manifest was loaded, even if a newer one arrives during the edit.
          const key = snapshotKey(data.snapshot);
          if (snapshot.current && key !== snapshotKey(snapshot.current)) {
            currentAutomatic.current = key === initial.autoKey;
            setAutomatic(currentAutomatic.current);
          }
          snapshot.current = { ...data.snapshot, manifest: initial.snapshot!.manifest };
          queue.current?.enqueue(snapshot.current, currentAutomatic.current);
          setExportStale(Boolean(savedState.current?.export && savedState.current.export.snapshotKey !== key));
          if (data.type === "flush") { await queue.current?.flush(); respond(); }
        } else if (data.type === "upload") {
          if (!(data.file instanceof Blob) || typeof data.mediaId !== "string") throw new Error("Invalid media upload.");
          const file = data.file as File;
          const mediaType = file.type.split("/")[0];
          if (!["video", "audio", "image"].includes(mediaType)) throw new Error("Choose a video, audio or image file.");
          const form = new FormData(); form.append("file", file);
          form.append("metadata", JSON.stringify({ media_type: mediaType, title: file.name, metadata: { editing_node_id: props.node.node_id } }));
          pendingUploads.current++;
          let result;
          try { result = await agentCanvasApi.uploadAgentCanvasAsset(props.workflow.workflow_id, form, createOperationKey("cutia-media")); }
          finally { pendingUploads.current--; }
          if (!mounted.current) return;
          respond({ media: cutiaMediaFromAsset(result.asset, { id: data.mediaId, nodes: callbacks.current.workflow.nodes, nodeName }) });
          void Promise.resolve(callbacks.current.onAssetsChanged?.()).catch(() => undefined);
        } else if (data.type === "media-imported") setImportingMedia(false);
        else if (data.type === "progress") setProgress(Math.max(0, Math.min(1, Number(data.progress) || 0)));
        else if (data.type === "exported") {
          if (!(data.buffer instanceof ArrayBuffer) || !snapshot.current) throw new Error("The exported video is invalid.");
          if (data.snapshotKey !== snapshotKey(snapshot.current)) throw new Error("The edit changed during export. Please export again.");
          const file = new File([data.buffer], String(data.filename || "AdCraft.mp4"), { type: String(data.mimeType || "video/mp4") });
          renderedFile.current = file;
          pendingExport.current = { file, key: String(data.snapshotKey), operationKey: createOperationKey("cutia-export") };
          setExportAsset(null);
          await saveRenderedFile();
          respond();
        } else if (data.type === "export-cancelled") { setBusy(false); setProgress(0); }
        else if (data.type === "closed") callbacks.current.onClose();
        else if (data.type === "error") { clearTimeout(timer); setError(String(data.error)); setBusy(false); setClosing(false); setImportingMedia(false); }
      } catch (failure) {
        if (!mounted.current) return;
        const message = failure instanceof Error ? failure.message : "The editing operation failed.";
        setError(message); setBusy(false); setUploadingExport(false); setClosing(false);
        if (data.requestId) respond(undefined, message);
      }
    };
    window.addEventListener("message", listener);
    return () => { clearTimeout(timer); window.removeEventListener("message", listener); };
  }, [initial, locale, props.node.node_id, props.workflow.workflow_id, session, post, saveRenderedFile, nodeName]);

  async function restoreAutomatic() {
    if (busy || closing || !isCodex) return;
    setConfirmReset(false);
    setClosing(true);
    post("lock", { busy: true });
    try {
      await queue.current?.flush();
      const { node, workflow, patchNode } = callbacks.current;
      const state = { automatic: true, snapshot: automaticCutiaSnapshot(workflow, node, nodeName),
        export: savedState.current?.export };
      await patchNode(node.node_id, { parameters: { ...node.parameters, [CUTIA_PROJECT_KEY]: state } }, { optimistic: false });
      if (mounted.current) props.onRetryLoading(state);
    } catch (failure) {
      if (isV2ApiError(failure) && failure.status === 409) void props.onRevisionConflict?.();
      setClosing(false);
      post("lock", { busy: false });
      setError(failure instanceof Error ? failure.message : t("Could not restore the automatic timeline."));
    }
  }

  async function download() {
    try {
      let blob: Blob | null = renderedFile.current;
      let filename = renderedFile.current?.name || savedState.current?.export?.filename || "AdCraft.mp4";
      if (!blob && exportAsset) {
        const response = await agentCanvasApi.downloadAgentCanvasAsset(exportAsset.asset_id);
        blob = response.blob; filename = response.filename || filename;
      }
      if (!blob) return;
      const url = URL.createObjectURL(blob); const link = document.createElement("a");
      link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Download failed."); }
  }

  const availableMedia = props.workflow.assets
    .filter(asset => asset.status === "ready" && !snapshot.current?.media.some(media => media.assetId === asset.asset_id))
    .map(asset => cutiaMediaFromAsset(asset, { nodes: props.workflow.nodes, nodeName }));
  return <section className="cutia-editor-panel" role="dialog" aria-modal="true" aria-label={t("Editing studio")} ref={panel} tabIndex={-1}>
    <header className="cutia-editor-header">
      <div className="cutia-editor-title"><strong>{props.node.title || t("Editing studio")}</strong><span role="status">{error ? t("Action needed") : saving ? t("Saving changes") : loaded ? t("Saved") : loadingMedia || t("Loading editor")}</span></div>
      <div className="cutia-editor-actions">
        {availableMedia.length ? <select aria-label={t("Add project media")} value="" disabled={!loaded || busy || importingMedia || closing} onChange={event => {
          const media = availableMedia.find(media => media.assetId === event.currentTarget.value);
          if (media) { setImportingMedia(true); post("import-media", { media }); }
        }}><option value="">{t(importingMedia ? "Loading media" : "Add project media")}</option>{availableMedia.map(media => <option key={media.assetId} value={media.assetId}>{media.name}</option>)}</select> : null}
        {exportStale ? <span>{t("Changes not exported")}</span> : null}
        {isCodex && !automatic && initial.autoKey && <button type="button" disabled={!loaded || busy || closing || importingMedia || !!error}
          onClick={() => setConfirmReset(true)}>{t("Use the automatic timeline")}</button>}
        {exportAsset && <FilmExportLabel node={props.node} exportAssetId={exportAsset.asset_id}
          handCut={!automatic} exportVersionId={exportAsset.version_id} stale={exportStale || saving} />}
        {exportAsset || renderedFile.current ? <button type="button" aria-label={t("Download exported video")} onClick={() => void download()}>{t("Download")}</button> : null}
        {exportAsset && props.onAddRenderedAssetToCanvas ? <button type="button" disabled={adding || busy || importingMedia || closing || exportStale || saving || Boolean(error)} onClick={async () => { setAdding(true); try { await props.onAddRenderedAssetToCanvas?.(exportAsset); } catch (failure) { setError(String(failure)); } finally { setAdding(false); } }}>{t(adding ? "Adding" : "Add to Canvas")}</button> : null}
        <select aria-label={t("Format")} value={format} disabled={busy} onChange={(event) => setFormat(event.currentTarget.value as "mp4" | "webm")}><option value="mp4">MP4</option><option value="webm">WebM</option></select>
        {busy ? <button type="button" disabled={uploadingExport} onClick={() => post("cancel-export")}>{uploadingExport ? t("Uploading video") : `${t("Cancel")} ${Math.round(progress * 100)}%`}</button> : <button className="cutia-export-button" type="button" disabled={!loaded || closing || importingMedia || Boolean(error)} onClick={() => { setBusy(true); setProgress(0); setError(null); post("export", { format }); }}>{t("Export")}</button>}
        <button type="button" className="cutia-close-button" aria-label={t("Close editor")} disabled={busy || closing || importingMedia} onClick={() => { if (!loaded) { props.onClose(); return; } setClosing(true); post("close"); }}>×</button>
      </div>
    </header>
    {confirmReset && isCodex && <ExecutionDialog title={t("Use the automatic timeline?")} onDismiss={() => setConfirmReset(false)}>
      <p>{t("This replaces your manual edits with the current assembly. Your previous export is kept.")}</p>
      <footer>
        <button type="button" onClick={() => setConfirmReset(false)}>{t("Keep my cut")}</button>
        <button type="button" className="is-primary" onClick={() => void restoreAutomatic()}>{t("Use the automatic timeline")}</button>
      </footer>
    </ExecutionDialog>}
    {initial.notes.map(note => <p className="cutia-editor-notice" key={note}>{t(note)}</p>)}
    {initial.added.length > 0 && <p role="status" className="cutia-editor-notice">
      {locale.startsWith("zh") ? `已添加「${initial.added.join("」、「")}」到时间轴。`
        : `Added ${initial.added.join(", ")} to the timeline.`}
    </p>}
    {props.omittedNodeIds?.length ? <p className="cutia-editor-notice">{t("Some source videos are not ready and have not been added to this timeline.")}</p> : null}
    {error ? <div className="cutia-editor-error" role="alert"><span>{error}</span>{loaded ? <><button type="button" disabled={busy} onClick={async () => {
      setError(null);
      try {
        await queue.current?.retry();
        if (pendingExport.current) { setBusy(true); post("lock", { busy: true }); await saveRenderedFile(); }
      } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
      finally { setBusy(false); setUploadingExport(false); post("lock", { busy: false }); }
    }}>{t(pendingExport.current ? "Retry upload" : queue.current?.dirty ? "Retry saving" : "Dismiss")}</button><button type="button" onClick={props.onClose}>{t("Close without saving")}</button></> : initial.snapshot ? <button type="button" onClick={() => props.onRetryLoading()}>{t("Retry loading")}</button> : null}</div> : null}
    {initial.snapshot ? <iframe ref={iframe} title={t("Editing studio")} className="cutia-editor-frame" src={`${import.meta.env.BASE_URL}cutia-editor.html#${encodeURIComponent(session)}`} allow="fullscreen; autoplay; clipboard-read; clipboard-write" /> : null}
  </section>;
}
