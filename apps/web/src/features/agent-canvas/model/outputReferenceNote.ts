import { translateUi } from "../../../i18n/uiMessages.ts";
import type { AgentCanvasWorkflowV2, CanvasNodeV2, ProjectAssetSummaryV2 } from "../../../types-v2.ts";

export function outputReferenceNote(
  workflow: AgentCanvasWorkflowV2,
  node: CanvasNodeV2,
  locale: string,
  asset: ProjectAssetSummaryV2 | null | undefined = workflow.assets.find(item =>
    item.asset_id === node.output_asset_id && item.version_id === node.output_asset_version_id),
): string | undefined {
  if (!asset?.version_id || asset.version_id !== node.output_asset_version_id || asset.asset_id !== node.output_asset_id) {
    return undefined;
  }
  const omitted = asset.generation_provenance?.omitted_optional_inputs;
  if (!Array.isArray(omitted) || !omitted.length) return undefined;

  const unavailable = new Set<string>();
  const limited = new Set<string>();
  let imagesOnly = true;
  for (const input of omitted) {
    if (input?.reason_code !== "omitted_no_output" && input?.reason_code !== "omitted_provider_reference_limit") continue;
    const title = typeof input.source_title === "string" && input.source_title.trim();
    const source = input.source_node_id && (!title || !input.source_node_type)
      ? workflow.nodes.find(item => item.node_id === input.source_node_id)
      : undefined;
    const label = title || source?.title || workflow.assets.find(item => item.asset_id === input.asset_id)?.display_name
      || translateUi(locale, "Reference");
    if (input.reason_code === "omitted_provider_reference_limit") {
      limited.add(label);
    } else {
      unavailable.add(label);
      if ((input.source_node_type ?? source?.node_type) !== "image") imagesOnly = false;
    }
  }
  const list = new Intl.ListFormat(locale);
  const messages = [];
  if (unavailable.size) {
    messages.push(translateUi(locale, imagesOnly
      ? "Not used: {label}. No picture was available when this was generated."
      : "Not used: {label}. The media was not ready when this was generated.", { label: list.format(unavailable) }));
  }
  if (limited.size) {
    messages.push(translateUi(locale, "Not used: {label}. The model reached its reference limit. Try fewer references.",
      { label: list.format(limited) }));
  }
  return messages.join(" ") || undefined;
}
