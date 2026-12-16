import { useSyncExternalStore } from "react";
import { currentUploads, subscribeToUploads } from "../api/uploadProgress";
import { useTranslation } from "../i18n/useTranslation";
import "./upload-progress.css";

export function UploadProgress({ label, percent, status }: {
  label: string;
  percent: number | null;
  status: string;
}) {
  return <div className="upload-progress">
    <span role="status">{status}</span>
    {percent !== null && <span>{percent}%</span>}
    <div className="upload-progress__track" role="progressbar" aria-label={label} aria-valuenow={percent ?? undefined}>
      <span style={{ width: percent === null ? undefined : `${percent}%` }} />
    </div>
  </div>;
}

export function UploadProgressHost() {
  const t = useTranslation();
  const uploads = useSyncExternalStore(subscribeToUploads, currentUploads, currentUploads);
  if (!uploads.length) return null;
  return <div className="upload-progress-list">
    {uploads.map(({ id, name, current, count, percent }) => {
      const label = current === 0 ? t("{count} files", { count }) : name || t("Upload");
      return <div className="upload-progress-list__item" key={id}>
        <strong title={label}>{label}</strong>
        <UploadProgress label={label} percent={percent} status={percent === 100
          ? t("Processing file…") : count > 1 && current ? t("Uploading {current} of {count}", { current, count }) : t("Uploading")} />
      </div>;
    })}
  </div>;
}
