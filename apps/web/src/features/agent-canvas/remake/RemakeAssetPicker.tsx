import { useState } from "react";
import { Check, Image as ImageIcon, Search, Video } from "lucide-react";
import { useTranslation } from "../../../i18n/useTranslation";
import type { AgentAssetBrowserItem, AgentAssetScope } from "../assets/assetSelection";
import { useAgentCanvasAssets } from "../assets/useAgentCanvasAssets";
import { remakeAssetKey, type RemakeSlot } from "./remakePrompt";

const scopes = { recommended: "Recommended", my: "My Assets", project: "Project Assets" } as const;
const empty = { recommended: "No recommended images", my: "No saved images", project: "No project assets yet" } as const;

export function RemakeAssetPicker({ workflowId, slot, selected, onSelect }: {
  workflowId: string;
  slot: RemakeSlot;
  selected?: AgentAssetBrowserItem;
  onSelect: (item: AgentAssetBrowserItem) => void;
}) {
  const t = useTranslation();
  const category = slot === "character" ? "characters" : slot === "scene" ? "scenes" : null;
  const [scope, setScope] = useState<AgentAssetScope>(category ? "recommended" : "project");
  const [search, setSearch] = useState("");
  const { items, loading, error, retry } = useAgentCanvasAssets({
    workflowId, scope, category, mediaType: slot === "video" ? "video" : "image", search,
  });
  return <div className="video-remake__browser">
    {category && <div className="video-remake__scopes" role="group" aria-label={t("Asset library scope")}>
      {(["recommended", "my", "project"] as const).map(value => (
        <button key={value} type="button" aria-pressed={value === scope} onClick={() => { setScope(value); setSearch(""); }}>
          {t(scopes[value])}
        </button>
      ))}
    </div>}
    <label className="video-remake__search">
      <Search size={16} aria-hidden="true" />
      <input type="search" value={search} placeholder={t("Search assets")} aria-label={t("Search assets")}
        onChange={event => setSearch(event.target.value)} />
    </label>
    {loading ? <p role="status">{t("Loading assets")}</p> : error ? (
      <div role="alert">{error} <button type="button" onClick={() => void retry()}>{t("Retry")}</button></div>
    ) : !items.length ? <p role="status">{t(search.trim() ? "No matching assets" : empty[scope])}</p> : (
      <div className="video-remake__gallery">
        {items.map(item => {
          const active = selected && remakeAssetKey(item) === remakeAssetKey(selected);
          return <button key={item.id} type="button" className="video-remake__asset" aria-pressed={Boolean(active)}
            aria-label={t("Select {name}", { name: item.displayName })}
            disabled={item.status !== "ready" || (scope !== "project" && !item.identity.versionId)}
            onClick={() => onSelect(item)}>
            <span className="video-remake__asset-preview">
              {item.previewUrl ? <img src={item.previewUrl} alt="" loading="lazy" />
                : item.mediaType === "video" ? <Video /> : <ImageIcon />}
              {active && <Check className="video-remake__check" size={20} />}
            </span>
            <span title={item.displayName}>{item.displayName}</span>
          </button>;
        })}
      </div>
    )}
  </div>;
}
