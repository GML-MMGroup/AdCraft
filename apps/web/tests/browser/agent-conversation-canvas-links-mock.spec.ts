import { expect, test } from "@playwright/test";

test("production and result links fit and highlight only their own canvas nodes", async ({ page }) => {
  await page.goto("/tests/browser/agent-conversation-canvas-links-mock.html");
  const canvas = page.getByRole("region", { name: "Canvas" });
  const highlighted = canvas.locator(".react-flow__node.is-conversation-highlighted");
  await expect(canvas.locator(".react-flow__node")).toHaveCount(4);
  await expect(highlighted).toHaveCount(0);

  for (const [button, targets] of [
    ["View on canvas", ["video-1", "video-2"]],
    ["View result nodes on canvas", ["storyboard-1", "storyboard-2"]],
  ] as const) {
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect.poll(() => highlighted.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-id")).sort())).toEqual(targets);
    for (const id of targets) {
      // IntersectionObserver can round a fully visible scaled node to 0.99999994.
      // Check all four edges against the canvas itself, not just the page viewport.
      await expect.poll(() => canvas.evaluate((container, target) => {
        const frame = container.getBoundingClientRect();
        const node = container.querySelector(`[data-id="${target}"]`)?.getBoundingClientRect();
        return !!node && node.width > 0 && node.height > 0
          && node.left >= Math.max(frame.left, 0) && node.top >= Math.max(frame.top, 0)
          && node.right <= Math.min(frame.right, innerWidth) && node.bottom <= Math.min(frame.bottom, innerHeight);
      }, id)).toBe(true);
    }
    await expect(canvas.locator(".react-flow__node.selected")).toHaveCount(0);
    await expect(highlighted).toHaveCount(0);
  }
});
