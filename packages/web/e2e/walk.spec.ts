import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

const SHOTS = process.env.PAGEOUT_SHOTS ?? "test-results/shots";
const RESTAGEABLE = ["resolved", "handed_off", "verify_failed", "apply_failed"];
const VERIFY_ATTEMPTS = 4;

test("the on-call walks the whole incident by phone: barge-in, locks, keypad rollback, outside verification, handoff, receipts", async ({ page, request }, testInfo) => {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("requestfailed", (failed) => problems.push(`request failed: ${failed.url()} ${failed.failure()?.errorText}`));
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
  });

  const before = (await (await request.get("/api/incident")).json()) as { incident: { stage: string } | null };
  if (!before.incident || RESTAGEABLE.includes(before.incident.stage)) expect((await request.post("/api/sandbox/restage")).status()).toBe(201);
  else expect(before.incident.stage, "start the walk on a freshly staged incident").toBe("ingested");
  const incidentId = ((await (await request.get("/api/incident")).json()) as { incident: { id: string } }).incident.id;

  const dir = join(SHOTS, testInfo.project.name);
  mkdirSync(dir, { recursive: true });
  const phone = testInfo.project.name === "iphone";
  const shot = async (name: string, options: { fullPage?: boolean; top?: string } = {}) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `horizontal overflow at ${name}`).toBeLessThanOrEqual(0);
    if (phone && !options.fullPage) await page.screenshot({ path: join(dir, `${name}-full.png`), fullPage: true, animations: "disabled" });
    await page.evaluate((selector) => (selector ? document.querySelector(selector)!.scrollIntoView({ block: "start" }) : window.scrollTo(0, 0)), phone ? (options.top ?? null) : null);
    await page.screenshot({ path: join(dir, `${name}.png`), fullPage: options.fullPage, animations: "disabled" });
  };
  const press = async (keys: string) => {
    for (const key of keys) await page.locator(`.key[data-k="${key}"]`).click();
  };

  await page.goto("/");
  const title = page.getByRole("heading", { level: 1 });
  const release = page.getByTestId("live-release");
  await expect(page.getByTestId("transport-badge")).toHaveText("Local Sandbox Bridge · Simulated Voice Transport");
  await expect(page.getByTestId("transport-label")).toHaveText("Local Sandbox Bridge · Simulated Voice Transport");
  await expect(title).toHaveText("Checkout is failing");
  await expect(page.locator(".inc")).toContainText(`${incidentId}checkout-service`);
  await expect(release).toHaveText("v2.14.2-bad");
  await expect(page.locator(".prow.base")).toContainText(/[1-9]\d*\/\d+.*ms/, { timeout: 90_000 });
  await expect(page.getByRole("button", { name: /Primary On-Call/ }).first()).toContainText("Not on a call");
  await expect(page.getByRole("button", { name: /Secondary Responder/ }).first()).toContainText("Joins on handoff");
  expect(Number(await page.getByTestId("hero-number").innerText())).toBeGreaterThan(20);
  await expect(page.getByText("No call on the bridge")).toBeVisible();
  await expect(page.getByText(/Alert ingested .* by signed webhook/)).toBeVisible();
  await page.waitForTimeout(1200);
  await shot("1-incident-bridge");

  await page.getByTestId("call-button").click();
  await expect(page.getByText("No call on the bridge")).toBeHidden();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("I propose rolling", { timeout: 40_000 });
  await page.getByRole("button", { name: "Barge in" }).click();
  await expect(transcript.locator(".ln.by-bridge.cut .tx").first()).toContainText("I propose rolling");
  await expect(transcript.locator(".ln.by-caller .tx").first()).toHaveText("Hold on — check the Postgres locks before rolling back");
  await expect(transcript).toContainText(/Interrupt → reply cancelled in [\d.]+ ms after \d+ tokens/);
  const locks = page.getByTestId("locks");
  await expect(locks).toContainText(/PID \d+/, { timeout: 40_000 });
  await expect(locks).toContainText("ShareRowExclusiveLock");
  await expect(locks).toContainText("checkout-reconciler@v2.14.2-bad");
  await expect(transcript).toContainText("Say roll back for a keypad code.", { timeout: 40_000 });
  await shot("2a-barge-in-locks");

  await page.getByRole("button", { name: "“OK, roll back.”" }).click();
  const card = page.getByTestId("proposal-card");
  await expect(card).toHaveAttribute("data-tone", "pending", { timeout: 30_000 });
  await expect(card).toContainText("awaiting keypad · 0 of 4 keyed");
  await expect(transcript).toContainText("Saying it won't count.", { timeout: 30_000 });
  const code = /key ((?:\d, ){3}\d), then pound/.exec(await transcript.innerText())![1]!.replaceAll(", ", "");

  await page.getByRole("button", { name: "Try saying the digits" }).click();
  await expect(transcript).toContainText("Approval refused on spoken digits", { timeout: 20_000 });
  await expect(transcript).toContainText("so I ignored the spoken numbers. Nothing changed.", { timeout: 20_000 });
  expect((await request.post(`/api/incidents/${incidentId}/approve`)).status()).toBe(403);
  const wrong = [...code].map((digit) => String((Number(digit) + 1) % 10)).join("");
  await press(`${wrong}#`);
  await expect(card).toHaveAttribute("data-tone", "refused", { timeout: 20_000 });
  await expect(card).toContainText("refused: wrong_code · nothing changed");
  await expect(page.getByTestId("padnote")).toHaveText("wrong_code · refused · nothing changed");
  await expect(release).toHaveText("v2.14.2-bad");
  await expect(transcript).toContainText("That code doesn't match. Nothing changed. Try again.", { timeout: 20_000 });
  await press(`9${code}`);
  await expect(card).toContainText("awaiting keypad · 5 of 4 keyed — press * to clear");
  await expect(page.getByTestId("padnote")).toHaveText("5 of 4 keyed — press * to clear. The bridge refuses anything but 4 digits.");
  await expect(page.getByTestId("entry")).toHaveText(`9${code}#`);
  await shot("2c-keypad-overflow", { top: ".prop" });
  await press("*");
  await expect(card).toContainText("awaiting keypad · 0 of 4 keyed");
  await expect(page.getByTestId("entry")).toHaveText("#");
  await shot("2d-keypad-cleared", { top: ".prop" });
  await press(code.slice(0, 2));
  await expect(card).toContainText("awaiting keypad · 2 of 4 keyed");
  await expect(card).toContainText(/Expires in\s*\d+ s/);
  await expect(page.getByTestId("entry")).toHaveText(`${code.slice(0, 2)}#`);
  await shot("2b-keypad-proposal", { top: ".prop" });

  await press(`${code.slice(2)}#`);
  await expect(card).toHaveAttribute("data-tone", "applied", { timeout: 30_000 });
  await expect(release).toHaveText("v2.14.1-good", { timeout: 30_000 });
  await expect(card).toContainText(/\d+ ms after #/);
  await expect(card).toContainText(/exactly 1 · PID \d+ terminated|exactly 1$/);
  await expect(page.getByTestId("window-1")).toContainText(/0\/[1-9]\d*/, { timeout: 40_000 });
  await shot("3a-verifying");

  for (let attempt = 1; ; attempt++) {
    await expect(title).toHaveText(/Recovered, verified from outside|Rolled back, not verified yet/, { timeout: 120_000 });
    if ((await title.innerText()).startsWith("Recovered")) break;
    expect(attempt, "the independent probe missed its bar on every attempt").toBeLessThan(VERIFY_ATTEMPTS);
    await page.getByRole("button", { name: "“Verify again.”" }).click();
    await expect(title).toHaveText("Rolled back, verifying from outside", { timeout: 30_000 });
  }
  for (const index of [1, 2, 3]) await expect(page.getByTestId(`window-${index}`)).toHaveClass(/clean/);
  await expect(page.getByTestId("hero-number")).toHaveText("0.0");
  await expect(transcript).toContainText("Say hand off and I'll brief the next responder.", { timeout: 40_000 });

  await page.getByRole("button", { name: "“That's all. Hand off to the secondary.”" }).click();
  const callButton = page.getByTestId("call-button");
  await expect(callButton).toContainText("Call in as Secondary Responder", { timeout: 40_000 });
  await expect(callButton).toContainText("Second-responder redial · fresh CallSid");
  await callButton.click();
  await expect(transcript).toContainText(/Connected · Secondary Responder · CA…\w{4} · fresh CallSid/, { timeout: 30_000 });
  await expect(transcript).toContainText("handoff_briefed · built from the incident ledger · no repeated triage", { timeout: 120_000 });
  const handoff = page.getByTestId("handoff");
  await expect(handoff).toContainText("briefed on a fresh call · no repeated triage", { timeout: 20_000 });
  await expect(handoff).toContainText(/Before.*failed.*After.*0\/\d+ failed · 3\/3 windows clean/s);
  await expect(page.locator(".stages li.done")).toHaveCount(7);
  await shot("3b-recovered-handoff");

  await page.getByRole("button", { name: "Try asking for a rollback" }).click();
  await expect(transcript).toContainText("Only the primary on-call can approve a rollback.", { timeout: 30_000 });
  await page.getByRole("button", { name: "Hang up" }).click();
  await expect(page.getByTestId("restage")).toBeVisible({ timeout: 20_000 });
  await expect(release).toHaveText("v2.14.1-good");

  await page.getByRole("link", { name: "Receipts" }).click();
  await expect(page).toHaveURL(/\/results$/);
  const results = page.getByTestId("results");
  await expect(page.getByTestId("receipt-source")).toContainText(`${incidentId} · checkout-service · stage handed off`);
  await expect(page.getByTestId("receipt-source")).toContainText("Local Sandbox Bridge · Simulated Voice Transport");
  await expect(results.locator(".ba .b")).toContainText(/[1-9]\d*\/\d+ failed/);
  await expect(results.locator(".ba .a")).toContainText(/0\/\d+ failed.*3\/3 windows clean/s);
  for (const attempt of ["HTTP POST from this web page", "Spoken digits", "Wrong digits", "Another call, or the secondary responder asking"]) {
    await expect(results.locator("tr", { hasText: attempt })).toContainText(/refused \d+×/);
  }
  await expect(page.getByTestId("planner")).toContainText("Deterministic router · $0 local mode");
  await expect(page.getByTestId("planner")).toContainText("keypad digits on the live call only");
  await expect(results).toContainText("1 actuation");
  await expect(results).toContainText("$0.00 · simulated");
  await expect(results).toContainText("unmeasured until the live call hour");
  await expect(results).toContainText("out-of-band keypad digits");
  await shot("4-receipts", { fullPage: true });

  const recorded = page.getByRole("tab", { name: "Recorded verification run" });
  if (await recorded.isEnabled()) {
    await recorded.click();
    await expect(page.getByTestId("receipt-source")).toContainText("Scripted end-to-end run recorded");
    for (const attempt of ["Late digits, after the deadline", "Replay after the code was consumed", "Premature digits, before any proposal"]) {
      await expect(results.locator("tr", { hasText: attempt })).toContainText("refused 1×");
    }
    await shot("4b-receipts-recorded", { fullPage: true });
  }

  expect(await page.locator("body").innerText()).not.toMatch(/2FA|two-factor|hardware/i);
  expect(problems).toEqual([]);
  await page.goto("/results");
  await expect(page.getByTestId("results")).toContainText("Checkout before and after the keypad-confirmed rollback");
});
