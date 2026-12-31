import { afterEach, describe, expect, it, vi } from "vitest";

import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";
import {
  assembleFilm,
  cancelCodexTask,
  getCodexBrief,
  getCodexProject,
  getCodexTask,
  getFilm,
  getNodeVersions,
  restoreNodeVersion,
  setNodeExecutor,
} from "./api.ts";
import brief from "./fixtures/brief.json";
import claim from "./fixtures/claim.json";
import film from "./fixtures/film.incomplete.json";
import executor from "./fixtures/node-executor.json";
import project from "./fixtures/project-state.json";
import versions from "./fixtures/versions.json";

function captureRequest(payload: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return (path: string, method: string, body?: unknown, revision?: number) => {
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`/api/v2/workflows/w%20f${path}`);
    expect(init.method ?? "GET").toBe(method);
    expect(init.body ? JSON.parse(String(init.body)) : undefined).toEqual(body);
    expect(new Headers(init.headers).get("If-Match")).toBe(revision ? `"${revision}"` : null);
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("Codex canvas API", () => {
  it("uses the settings revision and sends only the requested fields", async () => {
    const settings = {
      workflow_id: "w f", revision: 8, created_at: project.updated_at, updated_at: project.updated_at,
      generation_executor: "codex", provider_node_ids: [], media_execution_mode: "manual",
    };
    for (const request of [
      { generation_executor: "codex" },
      { generation_executor: "provider", media_execution_mode: "automatic", confirm_provider_billing: true },
    ] as const) {
      const verify = captureRequest(settings);
      const response = await agentCanvasApi.patchAgentCanvasExecutionSettings("w f", request, 7);
      expect(response.value).toEqual(settings);
      verify("/agent-settings", "PATCH", request, 7);
    }
  });

  it("does a single abortable read of the project brief with effective executors", async () => {
    const verify = captureRequest(brief);
    const { signal } = new AbortController();
    expect(await getCodexBrief("w f", signal)).toEqual(brief);
    verify("/codex/brief", "GET");
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ signal, cache: "no-store" }));
  });

  it("reads project status and task briefs and cancels only a single task, without a body", async () => {
    const read = captureRequest(project);
    expect(await getCodexProject("w f")).toEqual(project);
    read("/codex", "GET");
    const task = captureRequest(claim.task);
    expect(await getCodexTask("w f", "t/1")).toEqual(claim.task);
    task("/codex/tasks/t%2F1", "GET");
    const cancelled = { ...claim.task, status: "cancelled" };
    const cancel = captureRequest(cancelled);
    expect(await cancelCodexTask("w f", "t/1")).toEqual(cancelled);
    cancel("/codex/tasks/t%2F1/cancel", "POST");
  });

  it("never adds billing consent unless explicitly confirmed", async () => {
    const change = captureRequest({ ...executor, choice: "codex", executor: "codex" });
    await setNodeExecutor("w f", "n#1", "codex");
    change("/nodes/n%231/executor", "PUT", { executor: "codex" });
    const paid = captureRequest(executor);
    expect(await setNodeExecutor("w f", "n#1", "provider", true)).toEqual(executor);
    paid("/nodes/n%231/executor", "PUT", { executor: "provider", confirm_provider_billing: true });
  });

  it("uses the exact version shown to the user as the restore precondition", async () => {
    const history = captureRequest(versions);
    expect(await getNodeVersions("w f", "n1")).toEqual(versions);
    history("/nodes/n1/versions", "GET");
    const restored = { changed: true, versions };
    const restore = captureRequest(restored);
    expect(await restoreNodeVersion("w f", "n1", "v?1", "v2")).toEqual(restored);
    restore("/nodes/n1/versions/v%3F1/restore", "POST", { expected_current_version_id: "v2" });
  });

  it("requests the selected film and places available clips even if incomplete", async () => {
    const status = captureRequest(film);
    expect(await getFilm("w f", "edit&1")).toEqual(film);
    status("/film?editing_node_id=edit%261", "GET");
    const assembled = { changed: true, film };
    const assemble = captureRequest(assembled);
    expect(await assembleFilm("w f", "edit&1")).toEqual(assembled);
    assemble("/film/assemble", "POST", { editing_node_id: "edit&1", allow_incomplete: true });
  });

  it("keeps the HTTP status, code and server message for conflicts and older servers", async () => {
    const detail = { code: "node_version_changed", message: "A newer version is current.", details: {} };
    captureRequest({ detail }, 409);
    await expect(restoreNodeVersion("w f", "n1", "v1", "v2")).rejects.toMatchObject({ status: 409, ...detail });
    captureRequest({ detail: "Not found" }, 404);
    await expect(getCodexProject("w f")).rejects.toMatchObject({ status: 404, message: "Not found" });
  });
});
