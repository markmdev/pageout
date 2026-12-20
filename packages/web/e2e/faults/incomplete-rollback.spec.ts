import type { Page, TestInfo } from "@playwright/test";
import { listen } from "../../../server/src/shared/http.ts";
import { codeOnThePhone, expect, shot, stage, test } from "./stack.ts";

async function saysItDidNotComplete(page: Page, testInfo: TestInfo, name: string, release: string): Promise<void> {
  await expect(page.getByTestId("live-release")).toHaveText(release, { timeout: 15_000 });
  await expect(page.getByTestId("proposal-card")).toHaveAttribute("data-tone", "refused", { timeout: 15_000 });
  await shot(page, testInfo, `${name}-bridge`);
  const card = page.getByTestId("proposal-card");
  await expect.soft(page.getByRole("heading", { level: 1 })).toHaveText("Rollback did not complete");
  await expect.soft(page.locator(".sev")).toHaveText("SEV2 · Rollback incomplete");
  await expect.soft(page.locator(".hero .sub")).toHaveText(`The keypad code was accepted once, but the rollback did not complete. /version reports ${release}. Nothing is verified.`);
  await expect.soft(card).toContainText("accepted once · rollback did not complete");
  await expect.soft(card).toContainText("0 actuations · 1 attempt did not complete");
  await expect.soft(card).toContainText(release);
  await expect.soft(page.locator("body")).not.toContainText(/not applied|failed to apply|applying/i);
  await expect.soft(page.getByTestId("keypad")).toHaveCount(0);

  await page.getByRole("link", { name: "Receipts" }).click();
  await expect(page.getByTestId("receipt-source")).toContainText("stage apply failed", { timeout: 15_000 });
  const change = page.getByTestId("allowed-change");
  await shot(page, testInfo, `${name}-receipts`);
  await shot(page, testInfo, `${name}-receipts-change`, change);
  await expect.soft(page.getByTestId("after-rollback")).toContainText("After rollback · rollback did not complete");
  await expect.soft(page.getByTestId("after-rollback")).toContainText("the keypad code was accepted once, but the rollback did not complete");
  await expect.soft(change).toContainText("accepted once · rollback did not complete");
  await expect.soft(change).toContainText("0 actuations · 1 attempt did not complete");
  await expect.soft(change.locator("div", { hasText: "Live release now" }).locator("dd")).toHaveText(release);
  await expect.soft(page.getByTestId("refusals").locator("h3")).toHaveText("Refused approvals · 0 refusals in this run · 0 actuations · 1 attempt did not complete");
  await expect.soft(page.locator("body")).not.toContainText(/not applied|failed to apply|no keypad confirmation yet/i);
}

test("the release response is lost after checkout committed the switch: both pages say the rollback did not complete, show the release checkout serves, and count the one attempt", async ({ page, stack }, testInfo) => {
  const { primary, code } = await codeOnThePhone(stack);
  await page.goto(stack.bridgeUrl);
  stack.loseNextReleaseResponse();
  primary.line.dtmf(`${code}#`);
  await expect.poll(() => stage(stack), { timeout: 30_000 }).toBe("apply_failed");
  expect(stack.checkout.current().release).toBe("v2.14.1-good");
  await saysItDidNotComplete(page, testInfo, "lost-response", "v2.14.1-good");
  await primary.hangUp();
});

test("the release call fails before checkout switches: both pages say the rollback did not complete, show the bad release still serving, and count the one attempt", async ({ page, stack }, testInfo) => {
  const { primary, code } = await codeOnThePhone(stack);
  await page.goto(stack.bridgeUrl);
  const checkoutAt = stack.checkout.server.address() as { port: number };
  await new Promise<void>((resolve) => {
    stack.checkout.server.close(() => resolve());
    stack.checkout.server.closeAllConnections();
  });
  primary.line.dtmf(`${code}#`);
  await expect.poll(() => stage(stack), { timeout: 30_000 }).toBe("apply_failed");
  await listen(stack.checkout.server, checkoutAt.port);
  expect(stack.checkout.current().release).toBe("v2.14.2-bad");
  await saysItDidNotComplete(page, testInfo, "before-switch", "v2.14.2-bad");
  await primary.hangUp();
});
