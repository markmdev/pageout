import { openCheckout, openLiveReceipts, pages } from "../incident.ts";
import { codeInTheBrowser, expect, press, shot, test } from "./stack.ts";

test("a retried probe that is cut off mid-window: the bridge stops saying measuring, and Receipts shows no window from the earlier run under the new verdict", async ({ page, stack }, testInfo) => {
  await openCheckout(page, stack.bridgeUrl);
  const code = await codeInTheBrowser(page);
  stack.probeThresholds.maxP99Ms = 0.001;
  await press(page, `${code}#`);
  const probe = page.getByTestId("verification");
  await expect(probe).toContainText("3 windows missed the bar", { timeout: 60_000 });
  await openLiveReceipts(page);
  const windows = page.locator("table.rt").first().locator("tbody tr");
  await expect(windows).toHaveCount(4);
  await shot(page, testInfo, "retry-1-first-run-receipts");
  await pages(page).getByRole("link", { name: "Incidents" }).click();

  stack.probeThresholds.maxP99Ms = 5000;
  await page.getByRole("button", { name: "“Verify again.”" }).click();
  await expect(page.getByTestId("window-1")).toHaveClass(/clean/, { timeout: 30_000 });
  await expect(page.getByTestId("window-2")).toHaveClass(/measuring/);
  await expect(page.getByTestId("window-2").locator("b")).toHaveText(/^\d+\/[1-9]\d*$/);
  stack.probeServer.closeAllConnections();
  await expect(probe).toContainText("probe did not finish · recovery unknown", { timeout: 20_000 });
  await expect(page.getByTestId("transcript")).toContainText("Say verify and I'll probe again.");
  await shot(page, testInfo, "retry-2-cut-off-bridge");

  await expect.soft(page.getByTestId("hero-kicker")).toHaveText("Independent probe · did not finish");
  await expect.soft(page.getByTestId("window-1")).toHaveClass(/clean/);
  await expect.soft(page.getByTestId("window-2")).toContainText("not run");
  await expect.soft(page.getByTestId("window-3")).toContainText("not run");
  await expect.soft(probe).not.toContainText(/measuring|waiting/);

  await openLiveReceipts(page);
  await expect(page.getByTestId("after-rollback")).toContainText("the probe stopped before it finished, so recovery is unknown", { timeout: 15_000 });
  await shot(page, testInfo, "retry-3-cut-off-receipts");
  await expect.soft(windows).toHaveCount(1);
  await expect.soft(windows).toContainText("No-action baseline");
  await expect.soft(page.getByTestId("results")).not.toContainText(/Window \d/);
});
