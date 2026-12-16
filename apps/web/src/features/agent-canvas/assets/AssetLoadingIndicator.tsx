import "./asset-loading-indicator.css";

export function AssetLoadingIndicator({ label }: { label: string }) {
  return (
    <div className="workflow-asset-loading" role="status">
      <svg className="workflow-asset-loader" aria-hidden="true" width="80" height="55" viewBox="-32 -22 64 44" fill="none"
        stroke="#f7f7f7" strokeLinejoin="round">
        <path d="M25.2 0 C25.2 8.4 16.8 10.5 11.9 9 C6.7 7.5 3.2 3.4 0 0 C-3.2 -3.4 -6.7 -7.5 -11.9 -9 C-16.8 -10.5 -25.2 -8.4 -25.2 0 C-25.2 8.4 -16.8 10.5 -11.9 9 C-6.7 7.5 -3.2 3.4 0 0 C3.2 -3.4 6.7 -7.5 11.9 -9 C16.8 -10.5 25.2 -8.4 25.2 0 Z" />
      </svg>
      <span className="sr-only">{label}</span>
    </div>
  );
}
