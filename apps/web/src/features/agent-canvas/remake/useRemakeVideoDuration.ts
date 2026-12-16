import { useEffect, useReducer, useState } from "react";
import { subscribeProviderConfigurationChanges } from "../../../api/providerConfigurationEvents";
import { agentCanvasApi, type RemakePlan } from "../../../api/agentCanvasApi";
import type { AgentAssetBrowserItem } from "../assets/assetSelection";
import { canvasAuthoringErrorMessage } from "../canvas/canvasErrorMessage";

export function useRemakeVideoDuration(workflowId: string, video: AgentAssetBrowserItem | undefined) {
  const [revision, retry] = useReducer(value => value + 1, 0);
  const [result, setResult] = useState<{ key: string; plan?: RemakePlan; error?: string }>();
  const assetId = video?.assetId;
  const version = video?.identity.versionId;
  const key = JSON.stringify([workflowId, assetId, version, revision]);
  useEffect(() => subscribeProviderConfigurationChanges(retry), []);
  useEffect(() => {
    if (!assetId || !version) return;
    const controller = new AbortController();
    agentCanvasApi.remakePlan(workflowId, { asset_id: assetId, version_id: version }, controller.signal)
      .then(plan => {
        if (!controller.signal.aborted) setResult({ key, plan });
      })
      .catch(error => {
        if (!controller.signal.aborted) setResult({ key, error: canvasAuthoringErrorMessage(error) });
      });
    return () => controller.abort();
  }, [assetId, version, workflowId, key]);

  const current = result?.key === key ? result : undefined;
  return {
    checking: Boolean(assetId && version && !current),
    plan: current?.plan,
    error: video && !version ? "The reference video could not be read. Choose another file." : current?.error,
    retry,
  };
}
