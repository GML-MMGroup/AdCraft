import { useContext, useState } from "react";
import { useUiLocale } from "../../../i18n/locale.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import { assembleFilm } from "../codex/api.ts";
import { useCodexCanvas } from "../codex/context.ts";
import { codexErrorMessage } from "../codex/errors.ts";
import { filmProblems, isFinalFilm } from "./filmMessages.ts";
import { FilmChecksContext } from "./useFilmChecks.ts";
import "./film-status.css";

export function FilmExportLabel({ node, exportAssetId, exportVersionId, editingExport, stale, handCut }: {
  handCut?: boolean;
  node: CanvasNodeV2;
  exportAssetId?: string;
  exportVersionId?: string | null;
  editingExport?: boolean;
  stale?: boolean;
}) {
  const { checks, exportSource } = useContext(FilmChecksContext);
  const { isCodex } = useCodexCanvas();
  const t = useTranslation();
  if (!isCodex) return null;
  const source = exportSource(node.node_id);
  const film = exportAssetId ? checks.get(node.node_id)
    : source ? checks.get(source.editingNodeId)
    : [...checks.values()].find(item => item?.export && (item.export.node_id === node.node_id
      || (node.output_asset_id && item.export.asset_id === node.output_asset_id)));
  if (!exportAssetId && !editingExport && !source && !film) return null;
  const assetId = exportAssetId ?? node.output_asset_id ?? source?.assetId;
  const pinned = node.metadata?.source_version_id;
  const versionId = exportAssetId ? exportVersionId : node.output_asset_version_id
    ?? (typeof pinned === "string" ? pinned : source?.versionId);
  const matchesSource = !source || (source.editingNodeId === film?.editing_node_id
    && (!source.assetId || source.assetId === assetId) && (!source.versionId || source.versionId === versionId));
  const manual = handCut ?? (assetId && film?.hand_cut?.export_asset_id === assetId);
  const final = !manual && !stale && film && matchesSource && (exportAssetId || (assetId && versionId))
    && isFinalFilm(film, assetId, versionId);
  return <span className="film-export-label" data-final={Boolean(final)}>
    {t(manual ? "Hand-made cut, not checked" : final ? "Finished film" : "Preview, unfinished")}
  </span>;
}

export function FilmStatus({ node, onOpen }: { node: CanvasNodeV2; onOpen?: () => void }) {
  const { checks, retry, update } = useContext(FilmChecksContext);
  const { reloadWorkflow } = useCodexCanvas();
  const film = checks.get(node.node_id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const t = useTranslation();
  const zh = useUiLocale().startsWith("zh");
  const problems = film ? filmProblems(film, zh) : [];
  const canAssemble = film?.shots.some(shot => shot.clip_state === "ready");
  async function placeClips() {
    if (busy || !canAssemble) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await assembleFilm(node.workflow_id, node.node_id);
      update(node.node_id, result.film);
      setNotice(t(result.changed ? "Finished clips are on the timeline." : "The timeline is up to date."));
      if (result.changed) await reloadWorkflow();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="film-status nodrag nopan nowheel" aria-label={t("Film check")}>
      <header>
        <strong role="status">{t(film?.exporting ? "Exporting" : film?.state === "ready_to_export" ? "Ready to export" : "Film check")}</strong>
        {(film?.hand_cut || film?.export) && !film.exporting && <span className="film-export-label" data-final={isFinalFilm(film)}>
          {t(film.hand_cut ? "Hand-made cut, not checked" : isFinalFilm(film) ? "Finished film" : "Preview, unfinished")}
        </span>}
      </header>
      <div role="status" className="film-status__issues">
        {film === undefined && t("Checking the film…")}
        {film === null && <>{t("The film could not be checked.")} <button type="button" onClick={retry}>{t("Retry")}</button></>}
        {notice && <p>{notice}</p>}
        {error != null && <p role="alert">{codexErrorMessage(error, zh ? "zh" : "en")}</p>}
        {problems.map((problem, index) => <p key={index}>{problem}</p>)}
      </div>
      <footer>
        {film && <button type="button" disabled={busy || !canAssemble}
          onClick={() => void placeClips()}>{t("Place finished clips")}</button>}
        <button type="button" disabled={busy || !onOpen} aria-label={t("Open editing editor")}
          onClick={onOpen}>{t("Editing")}</button>
      </footer>
    </section>
  );
}
