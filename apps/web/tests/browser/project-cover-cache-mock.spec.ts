import { expect, test } from "@playwright/test";

const previewSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#9dafe6"/></svg>`;

test("reuses the versioned catalog cover across priority changes and reloads without workflow discovery", async ({ page }) => {
  const preview = "/api/v2/assets/cover-asset/preview?v=cover-version&size=320";
  const requests: string[] = [];
  await page.route("**/api/v2/**", async route => {
    const url = new URL(route.request().url());
    const path = url.pathname + url.search;
    requests.push(path);
    if (path !== preview) return route.fulfill({ status: 404 });
    await route.fulfill({ contentType: "image/svg+xml", body: previewSvg });
  });

  await page.goto("/tests/browser/project-cover-cache-mock.html");
  const image = page.locator(".project-preview-image img");
  await expect(image).toHaveAttribute("fetchpriority", "high");
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
  expect(requests).toEqual([preview]);

  await page.evaluate(() => window.scrollTo(0, 400));
  await expect(image).toHaveAttribute("fetchpriority", "auto");
  await page.getByRole("button", { name: "Refresh cover metadata" }).click();
  await expect(image).toHaveAttribute("fetchpriority", "high");
  await expect(image).toBeVisible();
  expect(requests).toEqual([preview]);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
  expect(requests).toEqual([preview]);
});
