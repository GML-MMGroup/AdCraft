import { useEffect, useState } from "react";
import type { CanvasNodeV2 } from "../../../types-v2.ts";
import { getNodeVersions } from "./api.ts";
import type { NodeVersionV1 } from "./wire.ts";

export function useNodeVersions(node: CanvasNodeV2, submittedAt?: string, enabled = true) {
  const { workflow_id: workflowId, node_id: nodeId } = node;
  const [reload, setReload] = useState(0);
  const [record, setRecord] = useState<{ key: string; versions?: NodeVersionV1[]; error?: unknown }>();
  // Never show the previous credit, even for the render before the effect runs.
  const key = JSON.stringify([workflowId, nodeId, node.revision, node.output_asset_version_id, submittedAt, reload]);
  const result = enabled && record?.key === key ? record : null;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    async function read() {
      try {
        const { versions } = await getNodeVersions(workflowId, nodeId, controller.signal);
        if (!controller.signal.aborted) setRecord({ key, versions });
      } catch (error) {
        if (!controller.signal.aborted) setRecord({ key, error });
      }
    }
    void read();
    return () => controller.abort();
  }, [enabled, workflowId, nodeId, key]);

  return {
    versions: result?.versions,
    current: result?.versions?.find(version => version.is_current),
    loadError: result?.error,
    reload,
    retry: () => setReload(value => value + 1),
    replace: (versions: NodeVersionV1[]) => setRecord({ key, versions }),
  };
}
