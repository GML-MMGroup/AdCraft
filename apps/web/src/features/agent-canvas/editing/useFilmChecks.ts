import { createContext, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import type { AgentCanvasWorkflowV2 } from "../../../types-v2.ts";
import { getFilm } from "../codex/api.ts";
import { editingExportSource } from "../codex/nodeInputs.ts";
import type { FilmCheckV1 } from "../codex/wire.ts";

type Checks = ReadonlyMap<string, FilmCheckV1 | null>;

interface FilmContext {
  checks: Checks;
  exportSource: (nodeId: string) => ReturnType<typeof editingExportSource>;
  retry: () => void;
  update: (nodeId: string, film: FilmCheckV1) => void;
}

const noChecks: Checks = new Map();
export const FilmChecksContext = createContext<FilmContext>({
  checks: noChecks, exportSource: () => null, retry: () => {}, update: () => {},
});

export function useFilmChecks(workflow: AgentCanvasWorkflowV2 | null, enabled: boolean) {
  const workflowId = enabled ? workflow?.workflow_id : undefined;
  // Layout and session changes do not invalidate a film. Clip publication,
  // version restoration and editing saves do.
  const editingIds = useEffectEvent(() => workflow?.nodes
    .filter(node => node.node_type === "editing").map(node => node.node_id) ?? []);
  const [retryNo, setRetryNo] = useState(0);
  const retry = useCallback(() => setRetryNo(n => n + 1), []);
  // A node-only event can arrive before the workflow revision advances.
  // A new version of a keyframe makes the clip that was made from it outdated.
  const key = useMemo(() => !workflowId ? "" : JSON.stringify([
    workflowId, workflow?.revision, retryNo,
    workflow?.nodes.map(node => ["video", "audio", "editing"].includes(node.node_type)
      ? [node.node_id, node.revision, node.output_asset_version_id, node.status]
      : [node.node_id, node.output_asset_version_id]),
  ]), [workflowId, workflow?.revision, workflow?.nodes, retryNo]);
  const [result, setResult] = useState<{ key: string; checks: Checks }>({ key: "", checks: noChecks });
  const checks = result.key === key ? result.checks : noChecks;
  const update = useCallback((nodeId: string, film: FilmCheckV1 | null) => {
    setResult(previous => ({
      key,
      checks: new Map(previous.key === key ? previous.checks : noChecks).set(nodeId, film),
    }));
  }, [key]);

  useEffect(() => {
    if (!workflowId) return;
    const controller = new AbortController();
    for (const id of editingIds()) {
      void getFilm(workflowId, id, controller.signal).then(film => {
        if (!controller.signal.aborted) update(id, film);
      }).catch(() => {
        if (!controller.signal.aborted) update(id, null);
      });
    }
    return () => controller.abort();
  }, [workflowId, update]);

  const exportSource = useCallback((nodeId: string) =>
    editingExportSource(workflow?.bindings ?? [], nodeId), [workflow?.bindings]);
  return useMemo(() => ({ checks, exportSource, retry, update }), [checks, exportSource, retry, update]);
}
