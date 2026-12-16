import { expect, test, type Page, type Route } from "@playwright/test";

const origin = Date.parse("2026-09-07T00:00:00Z");
const at = (seconds: number) => new Date(origin + seconds * 1000).toISOString();
const card = '.react-flow__node[data-id="video"]';
const status = `${card} .agent-canvas-node__video-status`;
const failure = {
  code: "video_provider_timeout", message: "Video provider timed out.", retryable: true,
  actionable_failure: { failure_class: "external", retry_scope: "execution", user_action: "retry", retryable: true },
};

type State = "draft" | "running" | "succeeded" | "failed";

async function setup(page: Page) {
  let state: State = "draft";
  let start = 0;
  let now = 0;
  let updated = 0;
  let revision = 1;
  const runs: Route[] = [];
  const execution = () => `run-${runs.length}`;
  const json = (route: Route, body: unknown, code = 200) => route.fulfill({
    status: code, contentType: "application/json", headers: { ETag: `"${revision}"` }, body: JSON.stringify(body),
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.clock.setFixedTime(origin);
  await page.route("**/api/v{1,2}/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === "/api/v2/workflows/a/runs") {
      runs.push(route);
      return;
    }
    const active = state === "running";
    const ready = state === "succeeded";
    const error = state === "failed" ? failure : null;
    const visible = active ? "working" : ready ? "ready" : state;
    const node = {
      workflow_id: "a", node_id: "video", node_type: "video", creative_role: "general_video",
      role_contract_version: "ad-media-role-v1", title: "Ocean", status: visible, execution_mode: "generative",
      summary_prompt: null, generation_prompt: "Slowly pan across the beach.", structured_content: {},
      model_id: null, model_selection_mode: "default", model_ref: null, model_summary: null, metadata: {},
      parameters: {}, parameter_provenance: {}, prompt_context_snapshot_id: null, prompt_presentation: null,
      prompt_preparation: null, output_asset_id: ready ? "clip" : null, output_asset_version_id: ready ? "v1" : null,
      latest_attempt: state === "draft" ? null : {
        execution_id: execution(), member_id: "member", run_intent_snapshot_id: "intent",
        status: state, created_at: at(start), updated_at: at(updated), error,
      },
      position: { x: 120, y: 160 }, revision, error, created_at: at(0), updated_at: at(updated),
    };
    const assets = ready ? [{
      asset_id: "clip", version_id: "v1", workflow_id: "a", project_id: "project-a", source_type: "generated",
      media_type: "video", display_name: "Ocean", status: "ready", semantic_type: null, mime_type: "video/mp4",
      size_bytes: 128, storage_key: null, preview_url: null, media_url: "/api/v2/assets/clip/content",
      width: 640, height: 360, duration_seconds: 5, checksum: "checksum", source_semantic_role: null,
      source_node_id: "video", source_execution_id: execution(), provider: null, model_id: null,
      prompt_provenance: {}, actual_media_facts: {}, generation_provenance: {}, quality_metadata: {}, created_at: at(updated),
    }] : [];
    if (request.method() !== "GET") return route.abort();
    if (path.endsWith("/model-defaults")) return json(route, { defaults: {} });
    if (path.endsWith("/models")) return json(route, { items: [] });
    if (path.startsWith("/api/v1/")) return json(route, {});
    if (path.endsWith("/projects/project-a")) return json(route, {
      project_id: "project-a", workflow_id: "a", name: "Video progress", description: "", project_version: 1,
      semantic_revision_no: 1, status: "active", is_favorite: false, created_at: at(0), updated_at: at(0),
      deleted_at: null, cover_asset_id: null,
    });
    if (path.endsWith("/projects")) return json(route, { items: [], next_cursor: null });
    if (path.endsWith("/workflows/a")) return json(route, {
      workflow_id: "a", project_id: "project-a", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
      revision, layout_revision: 1, active_style_skill: null, bindings: [], nodes: [node], assets,
    });
    if (path.endsWith("/connection-policy")) {
      const types = ["text", "script", "image", "video", "audio", "editing"];
      return json(route, { policy_version: "agent_canvas_connection_policy_v1",
        target_node_types: Object.fromEntries(types.map(type => [type, type === "image" ? ["video"] : []])),
        input_roles: [{ source_node_type: "image", target_node_type: "video", roles: ["image_reference"], default_role: "image_reference" }],
        image_asset_targets: {}, binding_kind_by_source_type: Object.fromEntries(types.map(type => [type, "image_reference"])), model_validation: {} });
    }
    if (path.endsWith("/runtime")) return json(route, {
      workflow_id: "a", active_execution_id: active ? execution() : null, execution_status: active ? "running" : null,
      node_runtime: state === "draft" ? {} : { video: {
        node_id: "video", visible_status: visible, phase: active ? "waiting_provider" : null, execution_id: execution(),
        provider_task_id: null, run_intent_snapshot_id: "intent", parameter_compilation_snapshot_id: null,
        effective_parameters: {}, normalizations: [], omitted_optional_inputs: [], waiting_for_node_ids: [],
        blocked_by_node_ids: [], attempt_no: runs.length, updated_at: at(updated), error,
      } },
      queued_node_ids: [], working_node_ids: active ? ["video"] : [], waiting_node_ids: [],
      ready_node_ids: ready ? ["video"] : [], failed_node_ids: error ? ["video"] : [],
      events_cursor: revision, updated_at: at(now),
    });
    if (path.endsWith("/chat/timeline")) return json(route, { workflow_id: "a", conversation_id: null, items: [], next_cursor: 0 });
    if (path.endsWith("/assets")) return json(route, { workflow_id: "a", assets });
    if (path.endsWith("/events")) return json(route, { workflow_id: "a", events: [], next_cursor: revision });
    return json(route, { detail: { code: "not_found", message: "No mock data" } }, 404);
  });
  await page.goto("/workflow/project-a");
  await expect(page.locator(card)).toBeVisible();
  await expect(page.locator(status)).toHaveCount(0);
  await page.locator(card).click();

  async function advance(seconds: number) {
    now += seconds;
    await page.clock.setFixedTime(origin + now * 1000);
  }

  async function clickSend(retry = false) {
    const send = page.getByRole("button", { name: retry ? "Retry video node" : "Run video node" });
    const count = runs.length;
    await send.click({ timeout: 6000 });
    await expect.poll(() => runs.length).toBe(count + 1);
    const route = runs[count];
    expect(route.request().postDataJSON()).toMatchObject({
      scope: "selected_nodes", node_ids: ["video"], retry_failed: retry,
      source_action: retry ? "retry_failed" : "node_run",
    });
    await expect(page.locator(status)).toHaveAttribute("data-phase", "submitting");
    await expect(page.locator(status + " strong")).toBeInViewport({ ratio: 0.95 });
    await expect(send).toBeDisabled();
    return route;
  }

  async function submit(retry = false) {
    const route = await clickSend(retry);
    start = now;
    updated = now;
    state = "running";
    revision++;
    await json(route, { workflow_id: "a", execution_id: execution(), status: "queued", accepted_node_ids: ["video"],
      joined_node_ids: [], skipped: [], waiting_node_ids: [], run_intent_snapshot_ids: { video: "intent" }, events_cursor: revision }, 202);
    await expect(page.locator(status)).toHaveAttribute("data-phase", "running");
    await expect(page.locator(status)).toContainText("Generating video");
    await expect(page.locator(status + " time")).toBeInViewport({ ratio: 0.95 });
    await expect(page.locator(status + " time")).toContainText("00:00");
  }

  async function finish(result: "succeeded" | "failed") {
    state = result;
    updated = now;
    revision++;
    // The production reconnect handler fetches both the runtime and the canonical workflow.
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(status)).toHaveAttribute("data-phase", result);
    await expect(page.locator(status)).toContainText(result === "failed" ? "Video generation failed" : "Video generation complete");
    await expect(page.locator(status + " strong")).toBeInViewport({ ratio: 0.95 });
    await expect(page.locator(status + " time")).toBeInViewport({ ratio: 0.95 });
  }

  return { clickSend, submit, advance, finish, runs };
}

test("video generation shows elapsed time across reload and stops on completion", async ({ page }) => {
  const mock = await setup(page);
  await mock.submit();
  await mock.advance(12);
  await expect(page.locator(status + " time")).toContainText("00:12");
  await page.reload();
  await expect(page.locator(status)).toHaveAttribute("data-phase", "running");
  await expect(page.locator(status + " time")).toContainText("00:12");
  await mock.advance(51);
  await expect(page.locator(status + " time")).toContainText("01:03");
  await mock.finish("succeeded");
  await mock.advance(10);
  await page.reload();
  await expect(page.locator(status)).toHaveAttribute("data-phase", "succeeded");
  await expect(page.locator(status + " time")).toContainText("01:03");
  await expect(page.getByRole("button", { name: "Play video output" })).toBeVisible();
  expect(mock.runs).toHaveLength(1);
});

test("a failed video stays visible and retry starts a fresh timer", async ({ page }) => {
  const mock = await setup(page);
  await mock.submit();
  await mock.advance(17);
  await expect(page.locator(status + " time")).toContainText("00:17");
  await mock.finish("failed");
  await mock.advance(20);
  await page.reload();
  await expect(page.locator(status)).toHaveAttribute("data-phase", "failed");
  await expect(page.locator(status + " time")).toContainText("00:17");
  await page.locator(card).click();
  await mock.submit(true);
  await mock.advance(5);
  await expect(page.locator(status + " time")).toContainText("00:05");
  await mock.finish("succeeded");
  expect(mock.runs).toHaveLength(2);
});

test("a rejected run request ends the submitting state and permits resending", async ({ page }) => {
  const mock = await setup(page);
  const route = await mock.clickSend();
  await mock.advance(3);
  await expect(page.locator(status + " time")).toContainText("00:03");
  await route.fulfill({ status: 503, json: { detail: { code: "provider_unavailable", message: "Try again." } } });
  await expect(page.locator(status)).toHaveAttribute("data-phase", "rejected");
  await expect(page.locator(status)).toContainText("Video submission failed");
  await expect(page.getByRole("button", { name: "Run video node" })).toBeEnabled();
  await mock.submit();
  expect(mock.runs).toHaveLength(2);
});
