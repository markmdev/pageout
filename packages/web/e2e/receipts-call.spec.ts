import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { freshIncident, SHOTS } from "./incident.ts";

test("a caller can open Receipts mid-call and come back: the call, its keypad and Hang up stay theirs, and Receipts shows only what happened", async ({ page, request }, testInfo) => {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  let trafficPolls = 0;
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname === "/api/traffic") trafficPolls++;
  });
  const pollsOver = async (ms: number) => {
    await page.waitForTimeout(500);
    const before = trafficPolls;
    await page.waitForTimeout(ms);
    return trafficPolls - before;
  };
  const dir = join(SHOTS, testInfo.project.name);
  mkdirSync(dir, { recursive: true });
  const press = async (keys: string) => {
    for (const key of keys) await page.locator(`.key[data-k="${key}"]`).click();
  };

  await freshIncident(request);
  await page.goto("/");
  await page.getByTestId("call-button").click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("tell me what to check first.", { timeout: 40_000 });
  await page.getByRole("button", { name: "“OK, roll back.”" }).click();
  const card = page.getByTestId("proposal-card");
  await expect(card).toHaveAttribute("data-tone", "pending", { timeout: 30_000 });
  await expect(transcript).toContainText("Saying it won't count.", { timeout: 30_000 });
  const code = /key ((?:\d, ){3}\d), then pound/.exec(await transcript.innerText())![1]!.replaceAll(", ", "");
  expect(await pollsOver(1500), "the bridge chart polls storefront traffic").toBeGreaterThan(1);

  await page.getByRole("link", { name: "Receipts" }).click();
  await expect(page).toHaveURL(/\/results$/);
  const bar = page.getByTestId("call-bar");
  await expect(bar).toContainText("You are on the call");
  await expect(bar).toContainText(/Primary On-Call · \d\d:\d\d · keypad code waiting, \d+ s left/);
  await expect(bar.getByRole("button", { name: "Hang up" })).toBeVisible();
  const results = page.getByTestId("results");
  await expect(page.getByTestId("refusals")).toContainText("No approval attempt was refused in this run.");
  await expect(page.getByTestId("refusals").locator("tbody tr")).toHaveCount(0);
  await expect(results).toContainText(/1 call · 0 s · \$[\d.]+ reserved/);
  await expect(results).not.toContainText(/not tried|pending usage|Billed by Twilio|Cost reconciliation|Postgres 1\d/);
  expect(await pollsOver(1500), "no storefront polling while Receipts is on screen").toBe(0);
  await page.screenshot({ path: join(dir, "5a-receipts-midcall.png"), animations: "disabled" });

  await bar.getByRole("link", { name: "Back to the call" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(bar).toHaveCount(0);
  await expect(page.getByTestId("keypad")).toBeVisible();
  await expect(card).toContainText("awaiting keypad · 0 of 4 keyed");
  expect(await pollsOver(1500), "polling resumes with the chart").toBeGreaterThan(1);
  const wrong = [...code].map((digit) => String((Number(digit) + 1) % 10)).join("");
  await press(`${wrong}#`);
  await expect(page.getByTestId("padnote")).toHaveText("wrong_code · refused · nothing changed", { timeout: 20_000 });
  await expect(page.getByTestId("live-release")).toHaveText("v2.14.2-bad");
  await press(`${code}#`);
  await expect(card).toHaveAttribute("data-tone", "applied", { timeout: 30_000 });
  await expect(page.getByTestId("live-release")).toHaveText("v2.14.1-good", { timeout: 30_000 });

  await page.getByRole("link", { name: "Receipts" }).click();
  await expect(bar).toContainText("You are on the call");
  await expect(bar).not.toContainText("keypad code waiting");
  await expect(page.getByTestId("refusals").locator("tbody tr")).toHaveCount(1);
  await expect(page.getByTestId("refusals").locator("tbody tr")).toContainText(/Wrong digits.*wrong_code.*refused 1×/s);
  await page.screenshot({ path: join(dir, "5b-receipts-after-confirm.png"), animations: "disabled" });
  await bar.getByRole("button", { name: "Hang up" }).click();
  await expect(bar).toHaveCount(0, { timeout: 20_000 });
  await expect(results).toBeVisible();

  await expect
    .poll(async () => ((await (await request.get("/api/incident")).json()) as { standing: { canRestage: boolean } }).standing.canRestage, { message: "the probe finishes after the caller hangs up", timeout: 120_000 })
    .toBe(true);
  expect(problems).toEqual([]);
});
