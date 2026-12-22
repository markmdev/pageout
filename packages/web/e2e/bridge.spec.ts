import { expect, test, type Page } from "@playwright/test";
import { freshIncident, openCheckout } from "./incident.ts";

const TAPE = ".plot g[clip-path] > g";

async function tapePositions(page: Page, forMs: number): Promise<number> {
  return page.evaluate(
    ([selector, duration]) =>
      new Promise<number>((resolve) => {
        const group = document.querySelector(selector)!;
        const seen = new Set<string>();
        const started = performance.now();
        const sample = () => {
          seen.add(group.getAttribute("transform") ?? "");
          if (performance.now() - started < duration) requestAnimationFrame(sample);
          else resolve(seen.size);
        };
        sample();
      }),
    [TAPE, forMs] as const,
  );
}

test("with reduced motion the tape holds still between refreshes instead of scrolling", async ({ page, request }) => {
  await openCheckout(page, "/", await freshIncident(request));
  await expect(page.locator(TAPE)).toBeAttached({ timeout: 30_000 });
  expect(await tapePositions(page, 800), "the idle strip refreshes at most once in 800 ms").toBeLessThanOrEqual(2);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(400);
  expect(await tapePositions(page, 800), "at most one refresh lands inside 800 ms").toBeLessThanOrEqual(2);
  const first = await page.locator(TAPE).getAttribute("transform");
  await expect.poll(() => page.locator(TAPE).getAttribute("transform"), { message: "the still tape is refreshed", timeout: 5000 }).not.toBe(first);
});

test("a same-tab #inspect link opens the sheet, and back, forward and Escape keep the address in step", async ({ page }) => {
  const inspector = page.getByTestId("inspector");
  await openCheckout(page);
  await expect(page.getByTestId("inspect")).toBeVisible({ timeout: 30_000 });
  await expect(inspector).toBeHidden();

  await page.evaluate(() => {
    location.hash = "#inspect";
  });
  await expect(inspector).toBeVisible();
  await expect(page.getByTestId("inspect-locks")).toBeVisible();

  await page.goBack();
  await expect(inspector).toBeHidden();
  await page.goForward();
  await expect(inspector).toBeVisible();

  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        addEventListener(
          "hashchange",
          () => {
            location.hash = "#inspect";
            resolve();
          },
          { once: true },
        );
        history.back();
      }),
  );
  await expect(inspector, "reopening in the same breath as a close still opens the sheet").toBeVisible();
  expect(await page.evaluate(() => location.hash)).toBe("#inspect");

  await page.keyboard.press("Escape");
  await expect(inspector).toBeHidden();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("");

  await page.getByTestId("inspect").click();
  await expect(inspector).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toBe("#inspect");
});
