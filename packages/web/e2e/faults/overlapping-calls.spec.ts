import { placeCall } from "../../../server/test/harness.ts";
import { codeInTheBrowser, expect, nextCode, press, shot, stage, test } from "./stack.ts";

const seconds = (bar: string): number => {
  const [, mm, ss] = /(\d\d):(\d\d)/.exec(bar)!;
  return Number(mm) * 60 + Number(ss);
};

test("a second caller joining does not take the first caller's call bar: their role, timer, keypad countdown and Hang up stay theirs, and a watcher still sees the newest call", async ({ page, browser, stack }, testInfo) => {
  await page.goto(stack.bridgeUrl);
  await codeInTheBrowser(page);
  await page.getByRole("link", { name: "Receipts" }).click();
  const bar = page.getByTestId("call-bar");
  await expect(bar).toContainText(/Primary On-Call · \d\d:\d\d · keypad code waiting, \d+ s left/);
  await expect(bar.getByRole("button", { name: "Hang up" })).toBeVisible();
  const alone = seconds(await bar.innerText());
  await shot(page, testInfo, "overlap-1-before");

  const secondary = await placeCall(stack, "secondary-responder", "hand off when you have it.");
  const watcher = await (await browser.newContext({ viewport: page.viewportSize() })).newPage();
  await watcher.goto(`${stack.bridgeUrl}/results`);
  const watched = watcher.getByTestId("call-bar");
  await expect(watched).toContainText("Secondary Responder");
  await expect(page.getByTestId("receipt-source")).toContainText("stage diagnosing", { timeout: 15_000 });
  await shot(page, testInfo, "overlap-2-during");

  await expect.soft(bar).toContainText("You are on the call");
  await expect.soft(bar).toContainText(/Primary On-Call · \d\d:\d\d/);
  await expect.soft(bar).not.toContainText("Secondary");
  await expect.soft(bar.getByRole("button", { name: "Hang up" })).toBeVisible();
  expect.soft(seconds(await bar.innerText()), "the timer is still the first caller's").toBeGreaterThanOrEqual(alone);
  await expect(watched).toContainText("A call is live on the bridge");
  await expect(watched.getByRole("button", { name: "Hang up" })).toHaveCount(0);

  await bar.getByRole("link", { name: "Back to the call" }).click();
  await expect.soft(page.getByTestId("call-line")).toContainText("Primary On-Call");
  const code = await nextCode(page);
  await page.getByRole("link", { name: "Receipts" }).click();
  await expect.soft(bar).toContainText(/Primary On-Call · \d\d:\d\d · keypad code waiting, \d+ s left/);
  await shot(page, testInfo, "overlap-3-own-countdown");

  await secondary.hangUp();
  await expect(watched).toContainText("Primary On-Call");
  await expect(bar).toContainText("You are on the call");
  await bar.getByRole("link", { name: "Back to the call" }).click();
  await press(page, `${code}#`);
  await expect(page.getByTestId("proposal-card")).toHaveAttribute("data-tone", "applied", { timeout: 30_000 });
  await page.getByRole("link", { name: "Receipts" }).click();
  await bar.getByRole("button", { name: "Hang up" }).click();
  await expect(bar).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(() => stage(stack), { timeout: 60_000 }).toBe("resolved");
});
