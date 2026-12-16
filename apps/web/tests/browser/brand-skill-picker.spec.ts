import { expect, test, type Locator } from "@playwright/test";

test("brand Skills send the edited catalog selection once from the picker footer", async ({ page }) => {
  const unexpectedApiRequests: string[] = [];
  await page.route(/\/api\/v[12]\//, async (route) => { unexpectedApiRequests.push(route.request().url()); await route.abort(); });
  await page.goto("/tests/browser/brand-skill-picker-mock.html");
  await page.getByRole("button", { name: "Skill Stack Now" }).click();
  const openButton = page.getByRole("button", { name: "Choose Skills" });
  await openButton.click();
  const picker = page.getByRole("dialog", { name: "选择品牌技能" });
  await expect(picker.getByRole("radio")).toHaveCount(4);
  await picker.getByRole("button", { name: "取消", exact: true }).click();
  await expect(openButton).toBeFocused();
  await openButton.click();
  await picker.getByRole("tab", { name: "创意风格" }).click();
  await expect(picker.getByRole("checkbox")).toHaveCount(7);
  await picker.getByRole("checkbox", { name: "私人仪式" }).check();
  await picker.getByRole("tab", { name: "视听风格" }).click();
  await picker.getByRole("radio", { name: "微缩世界" }).check();
  await expect(picker.locator("footer")).toHaveText("保存并发送");
  await expect(page.getByTestId("stage")).toHaveText("skill-stack");
  await page.screenshot({ path: "/tmp/adcraft-brand-picker-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(picker).toBeVisible();
  expect(await picker.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: "/tmp/adcraft-brand-picker-mobile.png" });
  await picker.getByRole("button", { name: "保存并发送" }).press("Enter");
  await expect(picker.getByRole("button", { name: "方案已发送" })).toBeDisabled();
  await expect(page.getByTestId("stage")).toHaveText("treatment");
  const probe = await page.evaluate(() => (window as unknown as { brandSkillProbe: { writes: Array<{ card_id: string; expected_stage_revision: number; confirm: boolean; creative_methods: unknown[]; audiovisual_style: { skill_id: string } }>; nextQuestions: number; activations: number } }).brandSkillProbe);
  expect(probe.writes).toHaveLength(1);
  expect(probe.writes[0]).toMatchObject({ card_id: "card-5", expected_stage_revision: 5, confirm: true, audiovisual_style: { skill_id: "style-3" } });
  expect(probe.writes[0].creative_methods).toHaveLength(2);
  expect(probe.nextQuestions).toBe(1);
  expect(probe.activations).toBe(0);
  expect(unexpectedApiRequests).toEqual([]);
});

async function galleryLayout(dialog: Locator) {
  return dialog.evaluate(element => {
    const card = element.querySelector<HTMLElement>('[data-skill-id="style-0"]')!;
    const grid = card.parentElement!;
    const cover = card.querySelector(".agent-chat__style-preview")!;
    const heading = element.querySelector("h2")!;
    const { width, height } = card.getBoundingClientRect();
    return {
      dialogWidth: element.clientWidth,
      dialogHeight: element.clientHeight,
      overflows: element.scrollWidth > element.clientWidth,
      backdrop: getComputedStyle(element.parentElement!).backdropFilter,
      headingSize: getComputedStyle(heading).fontSize,
      columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
      cardSize: [width, height],
      cardRadius: getComputedStyle(card).borderRadius,
      cardBackground: getComputedStyle(card).background,
      coverHeight: cover.getBoundingClientRect().height,
    };
  });
}

for (const width of [390, 1440]) {
  test(`personal and brand skill pickers share the gallery layout at width ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/tests/browser/brand-skill-picker-mock.html");
    await page.getByRole("button", { name: "Skill Stack Now" }).click();
    await page.getByRole("button", { name: "Choose Skills" }).click();
    const brand = page.getByRole("dialog", { name: "选择品牌技能" });
    await expect(brand.getByRole("radio")).toHaveCount(4);
    const expected = await galleryLayout(brand);
    expect(expected.columns).toBe(width === 390 ? 2 : 3);
    expect(expected.overflows).toBe(false);
    await page.keyboard.press("Escape");

    const trigger = page.getByRole("button", { name: "技能", exact: true });
    await trigger.click();
    const personal = page.getByRole("dialog", { name: "选择视听风格" });
    await expect(personal.getByRole("button", { name: "电影写实" })).toBeVisible();
    expect(await galleryLayout(personal)).toEqual(expected);
    await personal.getByRole("tab", { name: /已选技能/ }).click();
    await expect(personal.getByText("还没有选择技能")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  });
}
