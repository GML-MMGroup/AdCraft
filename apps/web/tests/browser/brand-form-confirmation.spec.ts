import { expect, test, type Page } from "@playwright/test";

const preview = "/tests/browser/brand-form-confirmation-mock.html";

async function fillAndConfirm(page: Page, stage: string) {
  const form = page.getByTestId("brand-form");
  await expect(page.locator(".agent-chat__timeline").getByTestId("brand-form")).toBeVisible();
  const prompts = stage === "brand-memory"
    ? ["这支广告的主角是什么？", "品牌主要面向哪些人？", "希望呈现怎样的品牌气质？"]
    : ["本次广告希望达成什么目标？", "广告主要在哪里投放？", "广告时长是多少？"];
  for (const prompt of prompts) {
    await form.getByRole("radiogroup", { name: prompt }).locator("label").first().click();
  }
  await form.getByRole("button", { name: stage === "brand-memory" ? "确认品牌信息" : "确认整张表" }).click();
}

async function expectConfirmedDecision(page: Page, stage: string) {
  const card = page.locator(`.brand-decision-panel [data-stage="${stage}"]`);
  await card.locator(".brand-decision-panel__section-toggle").click();
  await expect(card).toContainText(stage === "campaign" ? "新品发布" : "轻量随行水杯");
}

for (const stage of ["brand-memory", "campaign"]) {
  test(`${stage}: removes the form without leaving a processing row during confirmation`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${preview}?stage=${stage}&submitDelay=5000`);
    const form = page.getByTestId("brand-form");
    await expect(form).toBeVisible();
    await fillAndConfirm(page, stage);
    const notice = page.getByRole("status", { name: "信息已确认", exact: true });
    await expect(notice).toBeVisible({ timeout: 500 });
    await expect(form).toBeHidden({ timeout: 500 });
    await expect(page.locator(".brand-deck-message")).toBeHidden({ timeout: 500 });
    await expect(page.locator(".brand-deck-reopen")).toHaveCount(0);
    // The timer starts at the click, and a late success must not show the toast again.
    await expect(notice).toBeHidden({ timeout: 3500 });
    await expectConfirmedDecision(page, stage);
    await expect(notice).toBeHidden();
    await expect(page.locator(".brand-deck-message")).toHaveCount(0);
  });
}

test("a failed confirmation removes the toast and restores the selected answers", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${preview}?stage=campaign&submitDelay=1500&submitFails=true`);
  const form = page.getByTestId("brand-form");
  await expect(form).toBeVisible();
  await fillAndConfirm(page, "campaign");
  const notice = page.getByRole("status", { name: "信息已确认", exact: true });
  await expect(notice).toBeVisible({ timeout: 500 });
  await expect(form).toBeHidden({ timeout: 500 });
  await expect(form).toBeVisible();
  await expect(notice).toBeHidden();
  await expect(form.locator("[data-side=current]")).toHaveAttribute("data-cover", "price");
  const cards = form.locator(".brand-question-card");
  await expect(cards).toHaveCount(3);
  for (const row of await cards.all()) {
    await expect(row.locator('input[type="radio"]').first()).toBeChecked();
  }
  await expect(page.getByRole("button", { name: "确认整张表", exact: true })).toBeEnabled();
});

for (const stage of ["brand-memory", "campaign"]) {
  test(`${stage}: confirmation has a shrinking brand-colored bar and dismisses after three seconds`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${preview}?stage=${stage}`);
    await expect(page.getByTestId("brand-form")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await fillAndConfirm(page, stage);
    const notice = page.getByRole("status", { name: "信息已确认", exact: true });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("已确认的信息可在左侧面板查看。");
    await expect(page.getByText("选择已更新，请检查最新组合。")).toHaveCount(0);
    await expect(page.getByText("This workflow no longer exists.")).toHaveCount(0);
    const bar = notice.locator(".brand-form-confirmation__progress");
    await expect(bar).toHaveCSS("background-color", "rgb(157, 175, 230)");
    await expect(bar).toHaveCSS("animation-duration", "3s");
    const scale = () => bar.evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
    const initialScale = await scale();
    await page.waitForTimeout(900);
    const laterScale = await scale();
    expect(initialScale).toBeGreaterThan(.8);
    expect(laterScale).toBeLessThan(initialScale - .2);
    expect(laterScale).toBeGreaterThan(.4);
    await page.screenshot({ path: `/tmp/adcraft-brand-confirmation-${stage}.png` });
    await expect(notice).toBeHidden({ timeout: 3_000 });
    await expectConfirmedDecision(page, stage);
  });
}

test("close button works on a narrow viewport with reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(preview);
  await expect(page.getByTestId("brand-form")).toBeVisible();
  await fillAndConfirm(page, "brand-memory");
  const notice = page.getByRole("status", { name: "信息已确认", exact: true });
  await expect(notice).toBeVisible();
  const bounds = (await notice.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(16);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(374);
  await page.screenshot({ path: "/tmp/adcraft-brand-confirmation-mobile.png" });
  await notice.getByRole("button", { name: "关闭确认提示" }).click();
  await expect(notice).toBeHidden();
});

test("clicking the right card leaves a bottom-pinned chat at the same reading position", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 620 });
  await page.goto(preview);
  const timeline = page.locator(".agent-chat__timeline");
  const current = timeline.locator('[data-side="current"]');
  // The open editor makes the first question taller than the next one.
  await current.locator("label.is-custom").click();
  await page.evaluate(() => document.fonts.ready);
  const before = await timeline.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  expect(before).toBeGreaterThan(0);
  const heading = timeline.locator(".brand-deck-heading");
  const headingTop = () => heading.evaluate(el => el.getBoundingClientRect().top);
  const initialTop = await headingTop();
  for (const prompt of ["品牌主要面向哪些人？", "希望呈现怎样的品牌气质？", "这支广告的主角是什么？"]) {
    const point = await timeline.evaluate(el => {
      const center = el.querySelector('[data-side="current"]')!.getBoundingClientRect();
      const right = el.querySelector('[data-offset="1"]')!.getBoundingClientRect();
      return { x: (center.right + right.right) / 2, y: (right.top + right.bottom) / 2 };
    });
    await page.mouse.click(point.x, point.y);
    await expect(current.getByRole("heading", { name: prompt })).toBeFocused();
    await current.evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
    });
    expect(await timeline.evaluate(el => el.scrollTop)).toBe(before);
    expect(await headingTop()).toBe(initialTop);
  }
});

test("keeps both side cards within the current card's vertical bounds", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(preview);
  const form = page.getByTestId("brand-form");
  const current = form.locator('[data-side="current"]');
  const sides = form.locator(".brand-question-card:not([data-side])");
  await expect(sides).toHaveCount(2);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    const center = await current.boundingBox();
    if (!center) throw new Error("Expected a visible current card");
    for (const side of await sides.all()) {
      const bounds = await side.boundingBox();
      if (!bounds) throw new Error("Expected a visible side card");
      expect(bounds.y).toBeGreaterThanOrEqual(center.y);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(center.y + center.height);
    }
  }
});

test.describe("swiping the inline brand questions", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("advances on a choice and revisits custom text with a touch swipe", async ({ page }) => {
    await page.goto(preview);
    const form = page.locator(".agent-chat__timeline").getByTestId("brand-form");
    const currentCard = form.locator('[data-side="current"]');
    const group = currentCard.getByRole("radiogroup");
    await expect(currentCard.getByRole("heading", { name: "这支广告的主角是什么？" })).toBeVisible();
    await group.locator("label").first().click();
    await expect(group).toHaveAccessibleName("品牌主要面向哪些人？");
    await expect(group.getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(form.getByRole("navigation")).toHaveCount(0);
    await currentCard.locator("label.is-custom").click();
    await currentCard.getByRole("textbox").fill("城市骑行者");
    await expect(group).toHaveAccessibleName("品牌主要面向哪些人？");
    await currentCard.getByRole("button", { name: "用这个答案" }).click();
    await expect(group).toHaveAccessibleName("希望呈现怎样的品牌气质？");
    await group.locator("label").first().click();
    await expect(form.getByRole("button", { name: "确认品牌信息" })).toBeEnabled();
    const cover = form.locator('[data-side="current"] .brand-card-cover');
    await cover.scrollIntoViewIfNeeded();
    const box = await cover.boundingBox();
    if (!box) throw new Error("The question card must be visible to swipe");
    const x = box.x + box.width * .2;
    const y = box.y + box.height / 2;
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 6; i++) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + i * 15, y }] });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(group).toHaveAccessibleName("品牌主要面向哪些人？");
    await expect(currentCard.getByRole("textbox")).toHaveValue("城市骑行者");
  });
});
