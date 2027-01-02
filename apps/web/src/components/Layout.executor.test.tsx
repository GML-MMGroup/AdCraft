import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HealthContext } from "../app/HealthContext.ts";
import { LocaleProvider, type AppLocale } from "../i18n/locale.tsx";
import { useCodexProject } from "../features/agent-canvas/codex/useCodexProject.ts";
import { agentCanvasApi } from "../api/agentCanvasApi.ts";
import type { AgentCanvasWorkflowV2, AgentExecutionSettingsV2, GenerationExecutorV1 } from "../types-v2.ts";
import { Layout } from "./Layout.tsx";

const workflow = { workflow_id: "one", nodes: [] } as unknown as AgentCanvasWorkflowV2;
function Project({ executor }: { executor: GenerationExecutorV1 }) {
  useCodexProject(workflow, { generation_executor: executor } as AgentExecutionSettingsV2, null);
  return null;
}

afterEach(cleanup);

describe("workflow API badge", () => {
  it.each(["en-US", "zh-CN"] as const)("uses the canvas executor only on its own page in %s", async (locale: AppLocale) => {
    vi.spyOn(agentCanvasApi, "getCodexProject").mockRejectedValue({ status: 503 });
    const page = (executor: GenerationExecutorV1, path = "/workflow/one") => (
      <MemoryRouter key={path} initialEntries={[path]}>
        <LocaleProvider initialLocale={locale}>
          <HealthContext.Provider value={{ apiOnline: true, apiMessage: "", apiConfig: { configured: [], coreMissing: ["image"] },
            storageWarning: null, startNewProject: vi.fn() }}>
            <Layout><Project executor={executor} /></Layout>
          </HealthContext.Provider>
        </LocaleProvider>
      </MemoryRouter>
    );
    const original = locale === "zh-CN" ? "API 未配置" : "API not configured";
    const label = locale === "zh-CN" ? "使用 Codex · 无需 API 密钥" : "Codex · no API key needed";
    const view = render(page("codex"));
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText(original)).toBeNull();
    view.rerender(page("provider"));
    expect(screen.getByText(original)).toBeTruthy();
    view.rerender(page("codex", "/projects"));
    expect(screen.getByText(original)).toBeTruthy();
  });
});
