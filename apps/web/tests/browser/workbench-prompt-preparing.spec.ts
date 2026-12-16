import { expect, test } from "@playwright/test";

const nodeTypes = ["image", "video", "audio", "text", "script"] as const;

for (const nodeType of nodeTypes) {
  test(`${nodeType} prompt preparation uses the shared inline loop`, async ({ page }) => {
    await page.goto(`/tests/browser/agent-canvas-manual-prompt-mock.html?promptPreparing=${nodeType}`);

    const overlay = page.locator(".agent-node-workbench__preparing-prompt");
    await expect(overlay).toHaveText(/^Pro/);
    await expect(page.getByRole("textbox")).toHaveAttribute("aria-busy", "true");
    await expect(page.getByLabel("Prompt preparation status")).toHaveCount(0);

    // Measure the full string in the same frame, before the loop restarts.
    await expect.poll(() => overlay.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const editor = element.parentElement!.getBoundingClientRect();
      return {
        text: element.textContent,
        fits: bounds.width <= editor.width && bounds.height <= editor.height,
      };
    }), { intervals: [100], timeout: 8000 }).toEqual({ text: "Prompt is being prepared...", fits: true });
    await expect.poll(() => overlay.textContent(), { intervals: [100] }).toMatch(/^P(ro?)?$/);

    await page.getByRole("button", { name: "Mark prompt ready" }).click();
    await expect(overlay).toHaveCount(0);
    await expect(page.getByRole("textbox")).toHaveValue("Prepared generation prompt");
  });
}

test("reduced motion keeps the full preparation copy without a running loop", async ({ page }) => {
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/tests/browser/agent-canvas-manual-prompt-mock.html?promptPreparing=image");

  const overlay = page.locator(".agent-node-workbench__preparing-prompt");
  await expect(overlay).toBeVisible();
  await expect(overlay).toHaveText("Prompt is being prepared...");
  await page.clock.runFor(1100);
  await expect(overlay).toHaveText("Prompt is being prepared...");
  await expect.poll(() => overlay.evaluate(element => element.getAnimations().length)).toBe(0);
  await expect(page.getByRole("textbox")).toHaveAttribute("aria-busy", "true");
});

test("typing real input immediately removes the preparation overlay and saves only user text", async ({ page }) => {
  await page.goto("/tests/browser/agent-canvas-manual-prompt-mock.html?promptPreparing=script");

  const editor = page.getByRole("textbox");
  await editor.fill("A user-authored script direction.");
  await expect(page.locator(".agent-node-workbench__preparing-prompt")).toHaveCount(0);
  await expect(editor).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("manual-prompt-events")).toContainText("patch-start:A user-authored script direction.");
  await expect(page.getByTestId("manual-prompt-events")).not.toContainText("Prompt is being prepared");
});
