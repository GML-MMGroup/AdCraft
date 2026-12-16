import { mediaUrl } from "../api/client";
import { useTranslation } from "../i18n/useTranslation";
import { EditIcon, ImageIcon, StarIcon, TrashIcon, VideoIcon } from "../icons";
import type { V2ProjectCover } from "../projects/v2ProjectCover";
import { StableMediaPreview } from "../workflow/StableMediaPreview.tsx";
import { memo, useEffect, useState, type Ref } from "react";

export const ProjectCard = memo(function ProjectCard({
  projectId,
  name,
  time,
  favorite,
  cover,
  coverPriority = 1,
  workflowId,
  onOpen,
  onTrash,
  onToggleFavorite,
  onRename,
  onChangeCover,
  selectionMode = false,
  selected = false,
  selectionDisabled = false,
  onSelect,
  cardRef,
}: {
  projectId: string;
  name: string;
  time: string;
  favorite: boolean;
  cover?: V2ProjectCover | null;
  coverPriority?: number;
  workflowId?: string;
  onOpen: (projectId: string) => void;
  onTrash?: () => void;
  onToggleFavorite?: () => void;
  onRename?: (trigger: HTMLButtonElement) => void;
  onChangeCover?: () => void;
  selectionMode?: boolean;
  selected?: boolean;
  selectionDisabled?: boolean;
  onSelect?: () => void;
  cardRef?: Ref<HTMLElement>;
}) {
  const t = useTranslation();

  return (
    <article ref={cardRef} className={`project-card${selectionMode ? " is-selection-mode" : ""}${selected ? " is-selected" : ""}`} data-project-id={projectId} data-project-card={name.toLowerCase()}>
      <button
        className="project-card-open"
        type="button"
        aria-label={selectionMode
          ? t(selected ? "Deselect {name}" : "Select {name}", { name })
          : t("Open {name}", { name })}
        title={name}
        aria-pressed={selectionMode ? selected : undefined}
        disabled={selectionMode && selectionDisabled}
        onClick={() => {
          if (selectionMode) onSelect?.();
          else onOpen(projectId);
        }}
      >
        <ProjectPreviewImage projectId={projectId} workflowId={workflowId} cover={cover} coverPriority={coverPriority} />
      </button>
      {selectionMode ? (
        <input
          className="project-card-select"
          type="checkbox"
          checked={selected}
          disabled={selectionDisabled}
          aria-label={t("Select {name}", { name })}
          onChange={onSelect}
        />
      ) : (
        <div className="project-card-actions">
          {onToggleFavorite && (
            <button
              className="project-card-action project-favorite-btn"
              type="button"
              aria-label={t(favorite ? "Remove {name} from favorites" : "Add {name} to favorites", { name })}
              aria-pressed={favorite}
              title={t(favorite ? "Remove favorite" : "Add favorite")}
              onClick={onToggleFavorite}
            >
              <StarIcon />
            </button>
          )}
          {onChangeCover && (
            <button
              className="project-card-action project-cover-btn"
              type="button"
              aria-label={t("Change cover for {name}", { name })}
              title={t("Change cover")}
              onClick={onChangeCover}
            >
              <ImageIcon />
            </button>
          )}
          {onTrash && (
            <button
              className="project-card-action project-trash-btn"
              type="button"
              aria-label={t("Move {name} to trash", { name })}
              title={t("Move to trash")}
              onClick={onTrash}
            >
              <TrashIcon />
            </button>
          )}
        </div>
      )}
      <div className="card-body">
        <div className="project-card-title">
          <h3>{name}</h3>
          {!selectionMode && onRename && (
            <button
              className="project-card-action project-rename-btn"
              type="button"
              aria-label={t("Rename {name}", { name })}
              title={t("Rename project")}
              onClick={(event) => onRename(event.currentTarget)}
            >
              <EditIcon />
            </button>
          )}
        </div>
        <p>{time}</p>
      </div>
    </article>
  );
});

function ProjectPreviewImage({
  projectId,
  workflowId,
  cover,
  coverPriority,
}: {
  projectId: string;
  workflowId?: string;
  cover?: V2ProjectCover | null;
  coverPriority: number;
}) {
  const [generatedPoster, setGeneratedPoster] = useState<{ coverKey: string; url: string }>({ coverKey: "", url: "" });
  const [previewFailed, setPreviewFailed] = useState(false);
  const sourceUrl = cover ? projectCoverMediaUrl(cover.posterPath || cover.previewPath || cover.mediaPath) : "";
  const generatedPosterKey = cover?.mediaType === "video" && !cover.posterPath
    ? `${cover.assetId}:${cover.versionId}:${cover.mediaPath}`
    : "";

  useEffect(() => {
    setPreviewFailed(false);
  }, [sourceUrl]);

  useEffect(() => {
    if (!cover || cover.mediaType !== "video" || cover.posterPath || !workflowId) {
      setGeneratedPoster({ coverKey: "", url: "" });
      return;
    }
    let cancelled = false;
    let objectUrl = "";
    void import("../workflow/videoPosterCache").then(({ ensureVideoPoster }) => ensureVideoPoster({
      projectId,
      workflowId,
      asset: {
        asset_id: cover.assetId,
        asset_type: "video",
        public_url: cover.mediaPath,
        version: cover.versionId,
      },
      videoUrl: projectCoverMediaUrl(cover.mediaPath),
    })).then((record) => {
      if (cancelled || !record?.poster_blob) return;
      objectUrl = URL.createObjectURL(record.poster_blob);
      setGeneratedPoster({ coverKey: generatedPosterKey, url: objectUrl });
    }).catch(() => {
      // A missing local poster still leaves the project card usable without a preview.
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [cover, generatedPosterKey, projectId, workflowId]);

  const previewUrl = generatedPosterKey
    ? generatedPoster.coverKey === generatedPosterKey ? generatedPoster.url : ""
    : sourceUrl;
  if (!previewUrl || previewFailed) {
    return (
      <span className="preview project-preview-image is-empty">
        {cover?.mediaType === "video" ? <VideoIcon /> : <ImageIcon />}
      </span>
    );
  }
  return (
    <span className="preview project-preview-image" key={previewUrl}>
      <StableMediaPreview
        src={previewUrl}
        alt=""
        loading={coverPriority >= 3 ? "eager" : "lazy"}
        fetchPriority={coverPriority >= 3 ? "high" : "auto"}
        decoding="async"
        onLoad={({ currentTarget: image }) => {
          // Reuse the decoded preview (often a blob URL) without bypassing lazy loading.
          image.parentElement?.style.setProperty("--project-cover", `url(${JSON.stringify(image.currentSrc)})`);
        }}
        onError={() => setPreviewFailed(true)}
      />
    </span>
  );
}

function projectCoverMediaUrl(path: string) {
  const value = path.trim();
  if (/^\/?api\/v2\/assets\//i.test(value)) return value.startsWith("/") ? value : `/${value}`;
  return mediaUrl(value);
}

export function CreateCard({ title, onClick }: { title: string; onClick: () => void }) {
  return (
    <button className="create-card create-card--new-project clear-glass-control" type="button" onClick={onClick}>
      <div>
        <span className="create-plus" aria-hidden="true">+</span>
        <h3>{title}</h3>
      </div>
    </button>
  );
}

export function SectionTitle({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="section-title">
      <h2>{title}</h2>
      <p>{subtitle}</p>
    </div>
  );
}
