import { CloseIcon, DocumentIcon, ImageIcon, UnmuteIcon, VideoIcon } from "../../../icons.tsx";
import type {
  AgentCanvasWorkflowV2,
  CanvasNodeV2,
  CanvasRuntimeSnapshotV2,
} from "../../../types-v2.ts";
import { mediaAssetPreviewPath } from "../../../workflow/mediaPreview.ts";
import { StableMediaPreview } from "../../../workflow/StableMediaPreview.tsx";
import { useUiLocale } from "../../../i18n/locale.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { useCodexNode } from "../codex/context.ts";
import { nodeRunActivity } from "../model/nodeRunActivity.ts";
import { outputReferenceNote } from "../model/outputReferenceNote.ts";
import { REFERENCE_IMAGE_REJECTION_LABEL } from "./referenceImageRejection.ts";

const REFERENCE_ICONS = {
  text_context: DocumentIcon,
  image_reference: ImageIcon,
  video_reference: VideoIcon,
  audio_reference: UnmuteIcon,
};

function referencePreview(asset: AgentCanvasWorkflowV2["assets"][number] | undefined | null): string | null {
  if (!asset) return null;
  return mediaAssetPreviewPath(asset) || null;
}

function sourceIsActive(node: CanvasNodeV2 | undefined, snapshot?: CanvasRuntimeSnapshotV2 | null) {
  if (!node) return false;
  if (nodeRunActivity(node)) return true;
  if (!snapshot?.active_execution_id || snapshot.workflow_id !== node.workflow_id) return false;
  const member = snapshot.node_runtime[node.node_id];
  if (member?.execution_id !== snapshot.active_execution_id) return false;
  // A queued retry can still display Failed. Terminal dependency skips have blocker IDs.
  return member.visible_status === "working" || (member.phase !== null && !member.blocked_by_node_ids.length);
}

function sourcePresentation(
  workflow: AgentCanvasWorkflowV2,
  binding: AgentCanvasWorkflowV2["bindings"][number],
  snapshot?: CanvasRuntimeSnapshotV2 | null,
) {
  const source = binding.source;
  if (source.kind === "image_asset") {
    const asset = workflow.assets.find((item) => item.asset_id === source.source_asset_id);
    const boundVersionAsset = asset && source.source_asset_version_id
      ? { ...asset, version_id: source.source_asset_version_id }
      : asset;
    return {
      name: asset?.display_name,
      previewUrl: referencePreview(boundVersionAsset),
    };
  }
  const sourceNode = workflow.nodes.find((item) => item.node_id === source.source_node_id);
  const asset = sourceNode?.output_asset_id
    ? workflow.assets.find((item) => item.asset_id === sourceNode.output_asset_id)
    : null;
  return {
    name: sourceNode?.title,
    previewUrl: referencePreview(asset),
    willSkip: binding.enabled && binding.input_role !== "text_context"
      && (!sourceNode?.output_asset_id || !sourceNode.output_asset_version_id)
      && !sourceIsActive(sourceNode, snapshot),
  };
}

export function NodeReferenceStrip({
  workflow,
  node,
  runtimeSnapshot,
  deleteBinding,
  pending,
  perform,
  rejectedBindingId = null,
}: {
  workflow: AgentCanvasWorkflowV2;
  node: CanvasNodeV2;
  runtimeSnapshot?: CanvasRuntimeSnapshotV2 | null;
  rejectedBindingId?: string | null;
  deleteBinding?: (bindingId: string) => Promise<void>;
  pending: boolean;
  perform: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const t = useTranslation("en-US");
  const locale = useUiLocale();
  const { usesCodex } = useCodexNode(node.node_id);
  const inboundBindings = workflow.bindings
    .filter((binding) => binding.target_node_id === node.node_id)
    .sort((left, right) => left.order - right.order)
    .map((binding, index) => {
      const source = sourcePresentation(workflow, binding, runtimeSnapshot);
      const label = binding.label || source.name || `${t("Reference")} ${index + 1}`;
      const title = source.name || label;
      const warning = !source.willSkip ? null : usesCodex ? t("Waiting for {inputs}", { inputs: title })
        : t("{label} is not ready and will be skipped.", { label: title });
      return { binding, label, title, previewUrl: source.previewUrl, warning };
    });

  const note = outputReferenceNote(workflow, node, locale);
  if (!inboundBindings.length && !note) return null;
  const missing = inboundBindings.filter(({ warning }) => warning);
  const readinessNote = usesCodex && missing.length
    ? t("Waiting for {inputs}", { inputs: new Intl.ListFormat(locale).format(missing.map(item => item.title)) })
    : missing.length > 1
    ? t("{labels} are not ready and will be skipped.", { labels: new Intl.ListFormat(locale).format(missing.map(item => item.title)) })
    : missing[0]?.warning;

  return (
    <section className="agent-node-workbench__references" aria-label={t("Node references")}>
      {inboundBindings.length > 0 && <div className="agent-node-workbench__reference-list">
        {inboundBindings.map(({ binding, label, previewUrl, warning }) => {
          const Icon = REFERENCE_ICONS[binding.input_role];
          const textReference = binding.input_role === "text_context";
          const rejected = binding.binding_id === rejectedBindingId;
          const notice = rejected ? `${label} · ${t(REFERENCE_IMAGE_REJECTION_LABEL)}` : warning;
          return (
            <article
              key={binding.binding_id}
              className={`${textReference ? "is-text" : "is-media"}${!binding.enabled ? " is-disabled" : ""}${rejected ? " is-rejected" : ""}`}
              title={notice ?? label}
              aria-label={notice ?? (textReference ? `${label} ${t("text reference")}` : previewUrl ? undefined : label)}
            >
              {previewUrl ? (
                <StableMediaPreview src={previewUrl} alt={`${label} reference`} loading="lazy" decoding="async" />
              ) : (
                <span className="agent-node-workbench__reference-icon">
                  <Icon />
                </span>
              )}
              {notice ? <span className="agent-node-workbench__reference-warning" aria-hidden="true">!</span> : null}
              <button
                type="button"
                aria-label={t("Remove {label} reference", { label })}
                aria-description={warning ?? undefined}
                title={t("Remove {label}", { label })}
                disabled={pending || !deleteBinding}
                onClick={() => deleteBinding && void perform(() => deleteBinding(binding.binding_id))}
              >
                <CloseIcon />
              </button>
            </article>
          );
        })}
      </div>}
      {note || readinessNote ? (
        <div className="agent-node-workbench__runtime-inputs" role="status">
          {note && <p className="agent-node-workbench__input-warning">{note}</p>}
          {readinessNote && <p className="agent-node-workbench__input-warning">{readinessNote}</p>}
        </div>
      ) : null}
    </section>
  );
}
