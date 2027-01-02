import { expect, test, type Page, type Route } from "@playwright/test";

const stamp = "2026-09-07T00:00:00Z";
const composer = ".agent-chat__composer";
const input = `${composer} :is(textarea, [role=textbox])`;
const tags = `${composer} .agent-chat__mention-tag`;
const chips = `${composer} .agent-chat__reference`;
const menu = ".agent-chat__mention-menu";
const option = (id: string) => `${menu} [role=option][data-node-id="${id}"]`;
const card = (id: string) => `.react-flow__node[data-id="${id}"]`;

function makeWorkflow(staleVersion: string | null = "version-missing") {
  const media = [
    ["product", "image", "product", "包装"],
    ["first", "image", "storyboard_sequence", "海边"],
    ["second", "image", "storyboard_sequence", "海边"],
    ["stale", "image", "general_image", "旧素材"],
    ["music", "audio", "bgm", "配乐"],
    ["video", "video", "storyboard_video", "镜头"],
  ] as const;
  const assets = media.map(([id, media_type, , display_name]) => ({
    asset_id: `asset-${id}`, version_id: `version-${id}`, workflow_id: "a", project_id: "project-a",
    media_type, display_name, source_type: "generated", status: "ready", semantic_type: null,
    mime_type: { image: "image/png", video: "video/mp4", audio: "audio/mpeg" }[media_type],
    size_bytes: 128, storage_key: null, preview_url: media_type === "image" ? `/api/fixture/${id}.png` : null,
    media_url: `/api/fixture/${id}`, width: 640, height: 360, duration_seconds: media_type === "image" ? null : 5,
    checksum: `checksum-${id}`, source_semantic_role: null, source_node_id: id, source_execution_id: null,
    provider: null, model_id: null, prompt_provenance: {}, actual_media_facts: {}, generation_provenance: {},
    quality_metadata: {}, created_at: stamp,
  }));
  const nodes = media.map(([node_id, node_type, creative_role, title], index) => ({
    node_id, workflow_id: "a", node_type, creative_role, title, role_contract_version: "ad-media-role-v1",
    status: "ready", execution_mode: "generative", summary_prompt: null, generation_prompt: null,
    structured_content: {}, model_id: null, model_selection_mode: "default", model_ref: null, model_summary: null,
    parameters: {}, parameter_provenance: {}, prompt_context_snapshot_id: null, prompt_presentation: null,
    metadata: node_id === "product" ? { asset_kind: "multi_view" } : { sequence_index: node_id === "video" ? 2 : index },
    prompt_preparation: null, output_asset_id: assets[index].asset_id,
    output_asset_version_id: node_id === "stale" ? staleVersion : assets[index].version_id,
    latest_attempt: null, position: { x: 120 + index % 3 * 460, y: 160 + Math.floor(index / 3) * 420 },
    revision: 1, error: null, created_at: stamp, updated_at: stamp,
  }));
  return { workflow_id: "a", project_id: "project-a", workflow_schema_version: 2, canvas_model: "agent_canvas_v1",
    revision: 1, layout_revision: 1, active_style_skill: null, bindings: [], nodes, assets };
}

async function setup(page: Page, options: { failFirst?: boolean; staleVersion?: string | null; numberedShots?: boolean; withUpload?: boolean; settingsFail?: boolean } = {}) {
  const workflow = makeWorkflow(options.staleVersion);
  if (options.numberedShots) {
    workflow.nodes[1].metadata.sequence_index = 9;
    workflow.nodes[2].metadata.sequence_index = 90;
    await page.addInitScript(() => localStorage.setItem("adcraft.locale", "zh-CN"));
  }
  const writes: string[] = [];
  const layouts: unknown[] = [];
  const history: Record<string, unknown>[] = [];
  const contentRequests: string[] = [];
  const messages: { body: Record<string, unknown>; key: string }[] = [];
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({
    status, contentType: "application/json", headers: { ETag: '"1"' }, body: JSON.stringify(body),
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  const image = (route: Route) => route.fulfill({
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  });
  await page.route("**/fixture/**", image);
  await page.route("**/api/v{1,2}/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") writes.push(`${request.method()} ${path}`);
    if (request.method() === "POST" && path === "/api/v2/workflows/a/chat/messages") {
      messages.push({ body: request.postDataJSON(), key: request.headers()["idempotency-key"] });
      if (options.failFirst && messages.length === 1) {
        return json(route, { detail: { code: "temporary_error", message: "Try again." } }, 503);
      }
      const { text, media_references } = request.postDataJSON();
      history.push({ workflow_id: "a", conversation_id: "c", entry_id: "m", entry_type: "message",
        speaker: "user", content: text, sequence_no: 1, created_at: stamp, metadata: { media_references } });
      return json(route, { workflow_id: "a", conversation_id: "c", message_id: "m", turn_id: "t",
        status: "queued", events_cursor: 1 }, 202);
    }
    if (request.method() === "PATCH" && path.endsWith("/layout")) {
      const body = request.postDataJSON();
      layouts.push(body);
      return json(route, { workflow_id: "a", revision: 1, layout_revision: ++workflow.layout_revision, positions: body.positions });
    }
    if (request.method() !== "GET") return route.abort();
    if (path.startsWith("/api/v2/assets/") && path.endsWith("/content")) {
      contentRequests.push(path + new URL(request.url()).search);
      return image(route);
    }
    if (path.endsWith("/model-defaults")) return json(route, { defaults: {} });
    if (path.endsWith("/models")) return json(route, { items: [] });
    if (path.startsWith("/api/v1/")) return json(route, {});
    if (path.endsWith("/projects/project-a")) return json(route, {
      project_id: "project-a", workflow_id: "a", name: "References", description: "", project_version: 1,
      semantic_revision_no: 1, status: "active", is_favorite: false, created_at: stamp, updated_at: stamp,
      deleted_at: null, cover_asset_id: null,
    });
    if (path.endsWith("/projects")) return json(route, { items: [], next_cursor: null });
    if (path.endsWith("/workflows/a")) return json(route, workflow);
    if (path.endsWith("/agent-settings") && !options.settingsFail) return json(route, {
      workflow_id: "a", media_execution_mode: "manual", generation_executor: "provider",
      provider_node_ids: [], codex_node_ids: [], revision: 1, created_at: stamp, updated_at: stamp,
    });
    if (path.endsWith("/connection-policy")) {
      const types = ["text", "script", "image", "video", "audio", "editing"];
      return json(route, { policy_version: "agent_canvas_connection_policy_v1",
        target_node_types: Object.fromEntries(types.map((type) => [type, type === "image" ? ["image"] : []])),
        input_roles: [{ source_node_type: "image", target_node_type: "image", roles: ["image_reference"], default_role: "image_reference" }],
        image_asset_targets: {}, binding_kind_by_source_type: Object.fromEntries(types.map((type) => [type, "image_reference"])), model_validation: {} });
    }
    if (path.endsWith("/runtime")) return json(route, { workflow_id: "a", active_execution_id: null, execution_status: null,
      node_runtime: {}, queued_node_ids: [], working_node_ids: [], waiting_node_ids: [], ready_node_ids: [], failed_node_ids: [],
      events_cursor: 0, updated_at: stamp });
    if (path.endsWith("/chat/timeline")) return json(route, { workflow_id: "a",
      conversation_id: history.length ? "c" : null, items: history, next_cursor: history.length });
    if (path.endsWith("/assets")) return json(route, {
      workflow_id: "a",
      assets: [
        { ...workflow.assets[0], version_id: "cached-version" },
        ...(options.withUpload ? [{
          ...workflow.assets[0], asset_id: "uploaded-id", version_id: "uploaded-version",
          source_node_id: null, source_type: "upload", display_name: "Reference.png",
        }] : []),
      ],
    });
    if (path.endsWith("/events")) return json(route, { workflow_id: "a", events: [], next_cursor: 0 });
    return json(route, { detail: { code: "not_found", message: "No mock data" } }, 404);
  });
  await page.goto("/workflow/project-a");
  await expect(page.locator(".react-flow__node")).toHaveCount(workflow.nodes.length);
  await page.getByRole("button", { name: options.numberedShots ? "打开 AdCraft 助手面板" : "Open AdCraft Bot panel" }).click();
  await expect(page.locator(input)).toBeVisible();
  return { writes, messages, layouts, workflow, contentRequests };
}

test("the chat stays usable while the execution settings cannot be read", async ({ page }) => {
  const options = { settingsFail: true };
  const { messages } = await setup(page, options);
  const notice = page.getByRole("region", { name: "Execution", exact: true });
  await expect(notice).toContainText("Could not verify who will run each node.");
  await page.locator(input).fill("描述画面");
  await page.locator(input).press("Enter");
  await expect.poll(() => messages.length).toBe(1);

  await page.locator(card("first")).click();
  const workbench = page.locator(".agent-node-workbench");
  await expect(workbench).toContainText("Could not verify who will run each node.");
  await expect(page.getByRole("button", { name: "Remake", exact: true })).toBeDisabled();
  options.settingsFail = false;
  await notice.getByRole("button", { name: "Retry" }).click();
  await expect(notice).toHaveCount(0);
  await expect(workbench.getByRole("textbox")).not.toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remake", exact: true })).toBeEnabled();
});

test("digits typed next to a confirmed shot stay outside its tag and quoted prompt", async ({ page }) => {
  const { messages } = await setup(page, { numberedShots: true });
  const draft = page.locator(input);
  await draft.fill("参考@分镜图9");
  await page.locator(option("first")).click();
  await draft.press("ArrowLeft");
  await draft.press("0");
  await expect(page.locator(tags)).toHaveText("@分镜图9");
  await expect(page.locator(tags)).toHaveAttribute("contenteditable", "false");
  await expect(page.locator(chips)).toHaveAttribute("data-version-id", "version-first");
  await draft.press("Enter");
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0].body).toMatchObject({
    text: "参考 “@分镜图9”0", mentioned_node_ids: ["first"],
    media_references: [{ ...reference("first"), label: "分镜图9" }],
  });
});

test("clicking a tag places the caret after it and keeps subsequent lines editable", async ({ page }) => {
  const { messages } = await setup(page, { numberedShots: true });
  const draft = page.locator(input);
  await draft.fill("参考@分镜图9");
  await draft.press("Enter");
  await page.locator(tags).click();
  await page.keyboard.type("0.5");
  await draft.press("Shift+Enter");
  await page.keyboard.insertText("下一镜头参考@分镜图90");
  await page.locator(option("second")).click();
  await expect(page.locator(tags)).toHaveText(["@分镜图9", "@分镜图90"]);
  await draft.press("Enter");
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0].body).toMatchObject({
    text: "参考 “@分镜图9”0.5\n下一镜头参考 “@分镜图90”",
    mentioned_node_ids: ["first", "second"],
    media_references: [reference("first"), reference("second")],
  });
});

test("typing @ inside a sentence confirms the matching storyboard with Enter", async ({ page }) => {
  const { messages } = await setup(page);
  const draft = page.locator(input);
  await draft.fill("参考的构图");
  await draft.press("Home");
  await draft.press("ArrowRight");
  await draft.press("ArrowRight");
  await page.keyboard.insertText("@分镜图2");
  await expect(page.locator(option("second"))).toBeVisible();
  await expect(page.locator(option("second") + " img")).toHaveAttribute("src", /second\.png\?v=version-second$/);
  await draft.press("Enter");
  await expect(page.locator(chips)).toHaveAttribute("data-version-id", "version-second");
  await expect(draft).toHaveText("参考 @Storyboard image 2 的构图");
  expect(messages).toHaveLength(0);
  await draft.press("Home");
  await page.keyboard.insertText("沿用@product");
  await expect(page.locator(option("product"))).toBeVisible();
  await draft.press("Enter");
  await expect(page.locator(chips)).toHaveCount(2);
  expect(await page.locator(chips).first().evaluate(el => {
    const list = el.parentElement!;
    return list.scrollWidth <= list.clientWidth && list.scrollHeight <= list.clientHeight;
  })).toBe(true);
  const text = "沿用 “@Product multi-view 1” 参考 “@Storyboard image 2” 的构图";
  await draft.press("Enter");
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0].body).toMatchObject({
    text, mentioned_node_ids: ["product", "second"], mentioned_image_asset_ids: [],
    media_references: [reference("product"), reference("second")],
  });
});

function reference(id: string, type = "image") {
  return { node_id: id, asset_id: `asset-${id}`, version_id: `version-${id}`, media_type: type, label: expect.any(String) };
}

async function pick(page: Page, id: string) {
  await page.getByRole("button", { name: "Mention node or image asset" }).click();
  await page.locator(option(id)).click();
}

test("the @ button lists available media and excludes mismatched output versions", async ({ page }) => {
  const { messages } = await setup(page);
  await page.locator(input).fill("使用视频和配乐");
  await page.getByRole("button", { name: "Mention node or image asset" }).click();
  await expect(page.locator(option("first"))).toBeVisible();
  await expect(page.locator(option("second"))).toBeVisible();
  await expect(page.locator(option("stale"))).toHaveCount(0);
  await page.locator(option("video")).click();
  await pick(page, "music");
  await page.locator(".agent-chat__send").click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0].body).toMatchObject({
    mentioned_node_ids: ["video", "music"], mentioned_image_asset_ids: [],
    media_references: [reference("video", "video"), reference("music", "audio")],
  });
});

test("the mention list keeps the current option visible and usable without a thumbnail", async ({ page }) => {
  await setup(page, { numberedShots: true });
  await page.route("**/fixture/first.png?*", route => route.fulfill({ status: 404 }));
  await page.setViewportSize({ width: 344, height: 630 });
  const draft = page.locator(input);
  await draft.fill("参考@");
  const list = page.getByRole("listbox", { name: "引用节点或图片素材" });
  const first = page.locator(option("first"));
  await expect(first).toContainText("分镜图9");
  await expect(first).not.toContainText("version-first");
  await expect(first).toHaveAttribute("title", /version-first/);
  await expect(first.locator(".agent-canvas-node-icon")).toBeVisible();
  expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true);

  await draft.press("ArrowUp");
  const video = page.locator(option("video"));
  await expect(video).toHaveAttribute("aria-selected", "true");
  await expect(video).toBeInViewport({ ratio: 1 });
  await expect(video).toContainText("视频 · 5s");
  await first.hover();
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(list.getByRole("option", { selected: true })).toHaveCount(1);
  await draft.press("Enter");
  await expect(page.locator(chips)).toHaveAttribute("data-version-id", "version-first");
});

test("editing a tag and removing a chip leave no hidden references", async ({ page }) => {
  const { messages } = await setup(page);
  const draft = page.locator(input);
  await draft.fill("描述画面");
  await pick(page, "first");
  await pick(page, "second");
  await page.locator(`${chips}[data-node-id="first"] button`).click();
  await expect(page.locator(chips)).toHaveCount(1);
  await draft.press("End");
  await draft.press("ArrowLeft");
  await draft.press("Backspace");
  await expect(page.locator(chips)).toHaveCount(0);
  await expect(draft).toHaveValue(/^描述画面\s*$/);
  await draft.press("Enter");
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0].body).toMatchObject({ text: "描述画面", mentioned_node_ids: [], mentioned_image_asset_ids: [] });
  expect(messages[0].body.media_references ?? []).toEqual([]);
});

test("a failed send keeps the draft and retries the same version and idempotency key", async ({ page }) => {
  const { messages, workflow, contentRequests } = await setup(page, { failFirst: true });
  const draft = page.locator(input);
  await draft.fill("描述包装");
  await pick(page, "product");
  const value = await draft.textContent();
  await draft.press("Enter");
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  expect(await draft.textContent()).toBe(value);
  expect(messages[0].body.text).toBe("描述包装 “@Product multi-view 1”");
  await expect(page.locator(chips)).toHaveAttribute("data-version-id", "version-product");
  await retry.click();
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[0].key).toBeTruthy();
  expect(messages[0].body.media_references).toEqual([reference("product")]);
  expect(messages[1]).toEqual(messages[0]);
  await expect(page.locator(`${composer} textarea`)).toHaveValue("");
  await expect(page.locator(chips)).toHaveCount(0);

  // Regeneration after acceptance must not change a persisted reference on refresh.
  workflow.nodes[0].output_asset_version_id = workflow.assets[0].version_id = "new-product";
  await page.reload();
  await expect(page.locator(".react-flow__node")).toHaveCount(workflow.nodes.length);
  await page.getByRole("button", { name: "Open AdCraft Bot panel" }).click();
  const historical = page.locator(".agent-chat__references--history .agent-chat__reference");
  await expect(historical).toHaveAttribute("data-version-id", "version-product");
  await expect(historical.locator("img")).toHaveJSProperty("naturalWidth", 1);
  expect(contentRequests).toContain("/api/v2/assets/asset-product/content?v=version-product");
});

test("retry after removing the last uploaded image sends only the remaining text with a new key", async ({ page }) => {
  const { messages } = await setup(page, { failFirst: true, withUpload: true });
  const draft = page.locator(input);
  await draft.fill("Describe @Reference");
  await page.getByRole("option", { name: /Reference\.png/ }).click();
  await draft.press("Enter");
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  expect(messages[0].body).toMatchObject({
    text: "Describe “@Reference.png”", mentioned_image_asset_ids: ["uploaded-id"],
  });
  await page.locator(`${chips} button`).click();
  await expect(page.locator(chips)).toHaveCount(0);
  await expect(draft).toHaveValue(/^Describe\s*$/);
  await retry.click();
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[1].body).toMatchObject({
    text: "Describe", mentioned_image_asset_ids: [], mentioned_node_ids: [],
  });
  expect(messages[1].body.media_references ?? []).toEqual([]);
  expect(messages[1].key).toBeTruthy();
  expect(messages[1].key).not.toBe(messages[0].key);
  await expect(draft).toHaveValue("");
});

test("changing the selection after a failure starts a new request", async ({ page }) => {
  const { messages } = await setup(page, { failFirst: true });
  const draft = page.locator(input);
  await draft.fill("描述画面");
  await pick(page, "first");
  await draft.press("Enter");
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await page.locator(`${chips} button`).click();
  await pick(page, "second");
  await draft.press("Enter");
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[1].key).toBeTruthy();
  expect(messages[1].key).not.toBe(messages[0].key);
  expect(messages[1].body.media_references).toEqual([reference("second")]);
});

test("a deleted historical image is marked unavailable without substituting another version", async ({ page }) => {
  await setup(page);
  await page.route("**/api/v2/assets/asset-second/content?*", route => route.fulfill({ status: 404 }));
  await page.locator(input).fill("说明来源");
  await pick(page, "second");
  await page.locator(input).press("Enter");
  await expect(page.locator(`${composer} textarea`)).toHaveValue("");
  await page.reload();
  await page.getByRole("button", { name: "Open AdCraft Bot panel" }).click();
  const historical = page.locator(".agent-chat__references--history .agent-chat__reference");
  await expect(historical).toHaveAttribute("data-version-id", "version-second");
  await expect(historical).toContainText("Unavailable");
  await expect(historical.locator("img")).toHaveCount(0);
});

test("email, composition, Escape, arrow navigation and Shift+Enter respect the draft", async ({ page }) => {
  const { messages } = await setup(page);
  const draft = page.locator(input);
  await draft.fill("user@product.com");
  await expect(page.locator(menu)).toHaveCount(0);
  await expect(page.locator(".agent-chat__send")).toBeEnabled();
  await draft.press("Shift+Enter");
  await expect(draft).toHaveValue("user@product.com\n");
  await draft.dispatchEvent("compositionstart");
  await draft.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await draft.dispatchEvent("compositionend");
  await page.keyboard.insertText("@海边");
  await expect(page.locator(option("first"))).toBeVisible();
  await draft.press("Escape");
  await expect(page.locator(menu)).toHaveCount(0);
  await draft.fill("参考@海边");
  await draft.press("ArrowDown");
  await draft.press("Enter");
  await expect(page.locator(chips)).toHaveAttribute("data-node-id", "second");
  expect(messages).toHaveLength(0);
});

async function dragImageToChat(page: Page, id: string, title: string) {
  await page.locator(card(id)).getByRole("img", { name: title }).hover();
  const target = (await page.locator(input).boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 18 });
  const highlighted = await page.locator(`${composer}.is-drop-target`).isVisible();
  await page.mouse.up();
  return highlighted;
}

for (const [reason, staleVersion] of [["mismatched", "version-missing"], ["missing", null]] as const) {
  test(`an image with a ${reason} version cannot be added to a draft or saved as a move`, async ({ page }) => {
    const { writes } = await setup(page, { staleVersion });
    await page.getByRole("button", { name: "Fit View", exact: true }).click();
    await page.locator(input).fill("保持原文");
    const position = () => page.locator(card("stale")).evaluate(element => (element as HTMLElement).style.transform);
    const before = await position();
    expect(await dragImageToChat(page, "stale", "旧素材")).toBe(false);
    await expect(page.locator(composer)).toContainText("This media changed or is unavailable");
    await expect(page.locator(input)).toHaveValue("保持原文");
    await expect(page.locator(chips)).toHaveCount(0);
    await expect.poll(position).toBe(before);
    expect(writes).toEqual([]);
  });
}

test("dragging the same image to chat preserves layout, and a normal move still saves", async ({ page }) => {
  const { writes, layouts, messages } = await setup(page);
  await page.getByRole("button", { name: "Fit View", exact: true }).click();
  const source = page.locator(card("first"));
  const preview = source.getByRole("img", { name: "海边" });
  await preview.hover();
  const position = () => source.evaluate(element => (element as HTMLElement).style.transform);
  const before = await position();
  for (let attempt = 0; attempt < 2; attempt++) {
    const highlighted = await dragImageToChat(page, "first", "海边");
    await expect(page.locator(chips)).toHaveAttribute("data-version-id", "version-first");
    expect(highlighted).toBe(true);
    await expect.poll(position).toBe(before);
    await expect(page.locator(".react-flow__node")).toHaveCount(6);
    await expect(page.locator(".agent-chat__send")).toBeDisabled();
    expect(writes).toEqual([]);
  }
  await pick(page, "first");
  await expect(page.locator(chips)).toHaveCount(1);
  await preview.hover();
  const start = (await preview.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + 64, start.y + start.height / 2 + 30, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => layouts.length).toBe(1);
  expect(layouts[0]).toMatchObject({ expected_layout_revision: 1, positions: [{ node_id: "first" }] });
  expect(await position()).not.toBe(before);
  expect(writes).toEqual(["PATCH /api/v2/workflows/a/layout"]);
  await page.locator(input).press("End");
  await page.keyboard.insertText("参考构图");
  await page.locator(input).press("Enter");
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0].body).toMatchObject({
    mentioned_node_ids: ["first"], mentioned_image_asset_ids: [], media_references: [reference("first")],
  });
});
