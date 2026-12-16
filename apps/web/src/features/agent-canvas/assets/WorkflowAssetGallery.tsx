import { FileX2, ImageOff } from "lucide-react";
import { memo, useState, type PointerEvent, type ReactElement } from "react";
import { useTranslation } from "../../../i18n/useTranslation";
import type { V2AssetLibraryCategory, V2AssetLibraryScope } from "../../../types-v2";
import { StableMediaPreview } from "../../../workflow/StableMediaPreview";
import { toSourceNodeSelection, type AgentAssetBrowserItem, type AgentAssetSourceNodeSelection } from "./assetSelection";
import { useAgentCanvasAssets } from "./useAgentCanvasAssets";
import { AssetLoadingIndicator } from "./AssetLoadingIndicator";

const emptyMessages = {
  characters: "No character assets yet",
  scenes: "No scene assets yet",
  props: "No prop assets yet",
} as const;

type AssetCardActions = {
  pendingAssetId: string | null;
  onAdd: (selection: AgentAssetSourceNodeSelection) => void;
  onStartDrag: (event: PointerEvent<HTMLElement>, selection: AgentAssetSourceNodeSelection, image: ReactElement) => void;
};

type CoverProps = { asset: AgentAssetBrowserItem; category: V2AssetLibraryCategory };

function WorkflowAssetCover({ asset, category }: CoverProps) {
  const t = useTranslation();
  const thumbnail = asset.previewUrl || asset.mediaUrl;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // Each scene preview in the recommended v1 catalog is a three-by-three contact sheet.
  const sceneSheet = asset.source === "recommended" && asset.identity.entityId?.startsWith("recommended-v1-scene-");
  return (
    <span className={`workflow-asset-cover${sceneSheet ? " is-scene-sheet" : ""}`} data-category={category}>
      {thumbnail && thumbnail !== failedSrc ? (
        <StableMediaPreview src={thumbnail} alt="" loading="lazy" decoding="async" draggable={false}
          onError={() => setFailedSrc(thumbnail)} />
      ) : (
        <span className="workflow-asset-missing"><ImageOff size={20} aria-hidden="true" />{t("Cover unavailable")}</span>
      )}
    </span>
  );
}

function WorkflowAssetCard({ asset, category, pendingAssetId, onAdd, onStartDrag }: AssetCardActions & CoverProps) {
  const t = useTranslation();
  const selection = toSourceNodeSelection(asset);
  const enabled = selection !== null && !pendingAssetId;
  const cover = <WorkflowAssetCover asset={asset} category={category} />;
  return (
    <figure className="workflow-asset-card" data-draggable={enabled}
      onPointerDown={event => {
        if (enabled && !(event.target instanceof Element && event.target.closest("button"))) onStartDrag(event, selection, cover);
      }}>
      {cover}
      <figcaption className="workflow-asset-caption">
        <span title={asset.displayName}>{asset.displayName}</span>
        <button type="button" disabled={!enabled} onClick={() => { if (selection) onAdd(selection); }}>
          {pendingAssetId === asset.assetId ? t("Adding") : selection ? t("Add as node") : t("Unavailable")}
        </button>
      </figcaption>
    </figure>
  );
}

export const WorkflowAssetGallery = memo(function WorkflowAssetGallery({ scope, category, ...actions }: AssetCardActions & {
  scope: V2AssetLibraryScope;
  category: V2AssetLibraryCategory;
}) {
  const t = useTranslation();
  const { items, loading, error, retry } = useAgentCanvasAssets({ scope, category, mediaType: "image" });

  if (loading) return <AssetLoadingIndicator label={t("Loading assets")} />;
  if (error) return (
    <div className="workflow-asset-empty" role="alert">
      <p>{t("Unable to load assets.")}</p>
      <button type="button" onClick={() => void retry()}>{t("Retry")}</button>
    </div>
  );
  if (!items.length) return (
    <div className="workflow-asset-empty" role="status">
      <FileX2 size={30} strokeWidth={1.5} aria-hidden="true" />
      <p>{t(emptyMessages[category])}</p>
    </div>
  );

  return (
    <div className="workflow-asset-scroll">
      <ul className="workflow-asset-grid" data-category={category}>
        {items.map(asset => <li key={asset.id}><WorkflowAssetCard asset={asset} category={category} {...actions} /></li>)}
      </ul>
    </div>
  );
});
