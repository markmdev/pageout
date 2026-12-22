import { liveTab } from "../incident.ts";
import { codeOnThePhone, expect, shot, test } from "./stack.ts";

test("with the probe down, Receipts follows the incident instead of freezing on the page it had, names the outage, and says so when a refresh fails", async ({ page, stack }, testInfo) => {
  const { primary, code } = await codeOnThePhone(stack);
  await page.goto(`${stack.bridgeUrl}/results`);
  await liveTab(page).click();
  const source = page.getByTestId("receipt-source");
  const after = page.getByTestId("after-rollback");
  await expect(source).toContainText("· awaiting code ·");
  await expect(after).toContainText("no keypad confirmation yet, so nothing has changed");

  const probeAt = stack.probeServer.address() as { port: number };
  await new Promise<void>((resolve) => {
    stack.probeServer.close(() => resolve());
    stack.probeServer.closeAllConnections();
  });
  await primary.key(`${code}#`, "Say verify and I'll probe again.");
  await expect.poll(async () => (await stack.bridge.ledger.latestIncident())!.stage, { timeout: 15_000 }).toBe("verify_failed");
  await expect.soft(source).toContainText("· verify failed ·", { timeout: 15_000 });
  await shot(page, testInfo, "probe-down-receipts");
  await expect.soft(after).toContainText("the probe stopped before it finished, so recovery is unknown");
  await expect.soft(after).not.toContainText("no keypad confirmation yet");
  await expect.soft(page.getByTestId("probe-status")).toHaveText("The independent probe is not answering right now. Everything here is read from the saved incident ledger.");
  await expect.soft(page.getByTestId("receipts-stale")).toHaveCount(0);

  await page.route("**/api/receipts*", (route) => route.fulfill({ status: 500, json: { error: "internal_error" } }));
  const live = liveTab(page);
  await expect.soft(page.getByTestId("receipts-stale")).toContainText(/Receipts could not refresh\. This is the incident ledger as read at \d\d:\d\d:\d\d, and it may be out of date\./, { timeout: 15_000 });
  await expect.soft(live).toHaveText(/INC-\d+ · not refreshing/);
  await shot(page, testInfo, "refresh-failed-receipts");
  await page.unroute("**/api/receipts*");
  await new Promise<void>((resolve) => stack.probeServer.listen(probeAt.port, "127.0.0.1", () => resolve()));
  await expect(page.getByTestId("receipts-stale")).toHaveCount(0, { timeout: 15_000 });
  await expect.soft(live).toHaveText(/INC-\d+ · live/);
  await expect.soft(page.getByTestId("probe-status")).toHaveCount(0, { timeout: 15_000 });
  await primary.hangUp();
});
