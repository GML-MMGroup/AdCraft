import { SourceImageLibraryPicker, type SourceImageLibraryOptions } from "./SourceImageLibraryPicker.tsx";
import { useMemo, useState, type ChangeEvent } from "react";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { productSourceCopy } from "./productSourceCopy.ts";

import {
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  ImageIcon,
  UploadIcon,
} from "../../../icons.tsx";
import type { AgentAssetBrowserItem } from "../assets/assetSelection.ts";
import type { ProductSourceDraftItem } from "./productSourceSelection.ts";
import { StableMediaPreview } from "../../../workflow/StableMediaPreview.tsx";

export interface ProductSourceAssetPickerProps {
  items: AgentAssetBrowserItem[];
  selected: ProductSourceDraftItem[];
  inputKind: "main" | "multiview";
  maxAssetCount: number | null;
  genericSource?: boolean;
  sourceLibrary?: SourceImageLibraryOptions;
  loading: boolean;
  error: string | null;
  busy: boolean;
  onRetry: () => void;
  onSelectAsset: (item: AgentAssetBrowserItem) => void;
  onSelectFiles: (files: File[]) => void;
  onMove: (key: string, direction: -1 | 1) => void;
  onRemove: (key: string) => void;
}

function assetSelectable(item: AgentAssetBrowserItem): boolean {
  return item.source === "project"
    && item.mediaType === "image"
    && item.status === "ready"
    && Boolean(item.identity.versionId);
}

export function ProductSourceAssetPicker({
  items,
  selected,
  inputKind,
  maxAssetCount,
  genericSource = false,
  sourceLibrary,
  loading,
  error,
  busy,
  onRetry,
  onSelectAsset,
  onSelectFiles,
  onMove,
  onRemove,
}: ProductSourceAssetPickerProps) {
  const t = useTranslation("en-US");
  const [search, setSearch] = useState("");
  const visibleItems = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return items.filter((item) => (
      item.mediaType === "image"
      && (!query || item.displayName.toLocaleLowerCase().includes(query))
    ));
  }, [items, search]);

  const handleFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []).slice(0, maxAssetCount ?? undefined);
    event.currentTarget.value = "";
    if (files.length) onSelectFiles(files);
  };

  const projectContent = <>
      {(visibleItems.length > 0 || search !== "") && <div className="agent-chat__product-source-picker-header">
        <span>{t("Project Assets")}</span>
        <input
          type="search"
          value={search}
          placeholder={t("Search images")}
          aria-label={t(genericSource ? "Search source images" : "Search Product source images")}
          disabled={busy}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      </div>}

      <div className="agent-chat__product-source-assets" aria-label={t(genericSource ? "Project source images" : "Project Product source images")}>
        {loading ? <p role="status">{t("Loading Project Assets")}</p> : null}
        {!loading && error ? (
          <div className="agent-chat__product-source-assets-state" role="alert">
            <span>{productSourceCopy(error, t)}</span>
            <button type="button" disabled={busy} onClick={onRetry}>{t("Retry")}</button>
          </div>
        ) : null}
        {!loading && !error && visibleItems.length === 0 ? (
          <p>{t("No Project images available")}</p>
        ) : null}
        {!loading && !error ? visibleItems.map((item) => {
          const selectable = assetSelectable(item);
          const selectedItem = selected.some((candidate) => (
            candidate.kind === "asset_version"
            && candidate.assetId === item.identity.assetId
            && candidate.versionId === item.identity.versionId
          ));
          return (
            <button
              key={item.id}
              type="button"
              className={`agent-chat__product-source-asset${selectedItem ? " is-selected" : ""}`}
              aria-label={t("Select {name}", { name: item.displayName })}
              aria-pressed={selectedItem}
              disabled={busy || !selectable}
              onClick={() => onSelectAsset(item)}
            >
              <span className="agent-chat__product-source-asset-preview">
                {item.previewUrl ? <StableMediaPreview src={item.previewUrl} alt="" /> : <ImageIcon aria-hidden="true" />}
              </span>
              <span title={item.displayName}>{item.displayName}</span>
            </button>
          );
        }) : null}
      </div>

  </>;

  return (
    <div className="agent-chat__product-source-picker">
      {sourceLibrary ? (
        <SourceImageLibraryPicker {...sourceLibrary} selected={selected} busy={busy} projectContent={projectContent} />
      ) : projectContent}

      <label className="agent-chat__product-source-upload">
        <UploadIcon aria-hidden="true" />
        <span>{t(genericSource ? "Upload images" : inputKind === "main" ? "Upload Product source" : "Upload Product sources")}</span>
        <input
          aria-label={t(genericSource ? "Upload images" : inputKind === "main" ? "Upload Product source" : "Upload Product sources")}
          type="file"
          accept="image/*"
          multiple={inputKind === "multiview"}
          disabled={busy}
          onChange={handleFiles}
        />
      </label>

      {selected.length ? (
        <ol className="agent-chat__product-source-selected" aria-label={t(genericSource ? "Selected image order" : "Selected Product source order")}>
          {selected.map((item, index) => (
            <li key={item.key}>
              <span className="agent-chat__product-source-selected-order">{index + 1}</span>
              <span className="agent-chat__product-source-selected-preview">
                {item.previewUrl ? <StableMediaPreview src={item.previewUrl} alt="" /> : <ImageIcon aria-hidden="true" />}
              </span>
              <span className="agent-chat__product-source-selected-name" title={item.displayName}>
                {item.kind === "local_file" && !item.file.name ? t("Uploaded Product source") : item.displayName}
              </span>
              {inputKind === "multiview" ? (
                <span className="agent-chat__product-source-selected-actions">
                  <button
                    type="button"
                    aria-label={t("Move {name} up", { name: item.displayName })}
                    title={t("Move up")}
                    disabled={busy || index === 0}
                    onClick={() => onMove(item.key, -1)}
                  >
                    <ChevronUpIcon aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("Move {name} down", { name: item.displayName })}
                    title={t("Move down")}
                    disabled={busy || index === selected.length - 1}
                    onClick={() => onMove(item.key, 1)}
                  >
                    <ChevronDownIcon aria-hidden="true" />
                  </button>
                </span>
              ) : null}
              <button
                type="button"
                aria-label={t("Remove {label}", { label: item.displayName })}
                title={t("Remove")}
                disabled={busy}
                onClick={() => onRemove(item.key)}
              >
                <CloseIcon aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
