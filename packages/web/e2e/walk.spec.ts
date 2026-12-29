import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { freshIncident, openCheckout, pages, recordedTab, SHOTS } from "./incident.ts";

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

  const incidentId = await freshIncident(request);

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
  const inspector = page.getByTestId("inspector");
  const keypad = page.getByTestId("keypad");
  const inspect = async (section: string) => {
    await page.getByTestId("inspect").click();
    await expect(inspector).toBeVisible();
    const details = page.getByTestId(section);
    if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) await details.locator("summary").click();
    return details;
  };
  const closeInspector = async () => {
    await page.keyboard.press("Escape");
    await expect(inspector).toBeHidden();
    await expect.poll(() => page.evaluate(() => location.hash), { message: "the address drops #inspect once the sheet is closed" }).toBe("");
  };
  const onScreen = (testId: string) =>
    page.getByTestId(testId).evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.top >= 0 && box.bottom <= window.innerHeight;
    });
  const keypadRequests: string[] = [];
  page.on("request", (sent) => {
    if (/\/api\/local\/calls\/[^/]+\/dtmf$/.test(new URL(sent.url()).pathname)) keypadRequests.push(sent.postData() ?? "");
  });

  await openCheckout(page, "/", incidentId);
  const title = page.getByRole("heading", { level: 1 });
  const release = page.getByTestId("live-release");
  await expect(title).toHaveText("Checkout is failing");
  await expect(page.locator(".hero .meta")).toContainText(`${incidentId}checkout-service`);
  await expect(release).toHaveText("v2.14.2");
  await expect.poll(async () => (await (await request.get("/api/incident")).json()).receipts.some((r: { kind: string }) => r.kind === "baseline"), { timeout: 60_000 }).toBe(true);
  await expect(page.getByTestId("hero-failed")).toHaveText(/^[1-9]\d*\/\d+$/);
  expect(Number(await page.getByTestId("hero-number").innerText())).toBeGreaterThan(20);
  await expect(page.getByTestId("call-button")).toContainText("Answer the page");
  for (const staged of ["keypad", "keypad-open", "proposal-card", "locks", "verification", "handoff", "transcript"]) await expect(page.getByTestId(staged), `${staged} stays off the idle bridge`).toHaveCount(0);
  await page.waitForTimeout(1200);
  await shot("1-incident-bridge");

  const lines = await inspect("inspect-lines");
  await expect(lines.getByRole("button", { name: /Primary On-Call/ })).toContainText("Not on a call");
  await expect(lines.getByRole("button", { name: /Secondary Responder/ })).toContainText("Joins on handoff");
  await expect(page.getByTestId("inspect-locks")).toContainText("Not read yet");
  await expect(page.getByTestId("inspect-proposal")).toContainText("not proposed");
  await closeInspector();
  const pools = await inspect("inspect-pools");
  await expect(pools.locator("dt")).toContainText(["Dedicated review capacity", "Public voice budget"]);
  await closeInspector();

  await page.getByTestId("call-button").click();
  await expect(keypad).toHaveCount(0);
  await expect(page.getByTestId("keypad-open")).toBeVisible();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("I propose rolling", { timeout: 40_000 });
  await page.getByRole("button", { name: "Barge in" }).click();
  await expect(transcript.locator(".ln.by-bridge.cut .tx").first()).toContainText("I propose rolling");
  await expect(transcript.locator(".ln.by-caller .tx").first()).toHaveText("Hold on — check the Postgres locks before rolling back");
  await expect(transcript).toContainText("The caller cut in. PageOut stopped.");
  await expect(page.getByTestId("simulated-call")).toHaveText("Simulated call, no audio");
  if (!phone) await expect(page.locator(".lanes small")).toContainText(["text replies", "text & keypad"]);
  const locks = page.getByTestId("locks");
  await expect(locks).toContainText(/PID \d+/, { timeout: 40_000 });
  await expect(locks).toContainText("ShareRowExclusiveLock");
  await expect(transcript).toContainText("Say roll back for a keypad code.", { timeout: 40_000 });
  await expect(keypad).toHaveCount(0);
  await shot("2a-barge-in-locks");
  await locks.getByRole("button", { name: "Inspect" }).click();
  await expect(inspector).toBeVisible();
  await expect(page.getByTestId("inspect-locks")).toContainText("checkout-reconciler@v2.14.2");
  await expect(page.getByTestId("inspect-locks")).toContainText(/SELECT .* FROM shop\.orders/);
  await expect(page.getByTestId("inspect-relay").locator("summary")).toContainText(/\d+ notes/);
  await shot("2e-inspector-locks");
  await closeInspector();

  if (!phone) {
    await test.step("a keypad opened before any proposal refuses the digits and stays out of the way later", async () => {
      await page.getByTestId("keypad-open").click();
      await expect(keypad).toBeVisible();
      await press("7#");
      await expect(page.getByTestId("padnote")).toHaveText("No code has been asked for, so nothing changed.");
    });
  }

  const rollBack = page.getByRole("button", { name: "“OK, roll back.”" });
  await (phone ? rollBack.tap() : rollBack.click());
  const card = page.getByTestId("proposal-card");
  await expect(card).toHaveAttribute("data-tone", "pending", { timeout: 30_000 });
  await test.step("the pending keypad and its countdown are on screen where the caller already is, with no scrolling", async () => {
    await expect.poll(() => onScreen("keypad"), { message: "keypad inside the viewport" }).toBe(true);
    await expect.poll(() => onScreen(phone ? "pad-ttl" : "ttl"), { message: "countdown inside the viewport" }).toBe(true);
  });
  await expect(page.getByTestId("entry")).toHaveAccessibleName(/0 of 4 keyed/);
  await expect(card.getByTestId("keypad-rule")).toContainText("Spoken approval is ignored.");
  await expect(page.getByTestId("verification")).toHaveCount(0);
  await expect(transcript).toContainText("Saying it won't count.", { timeout: 30_000 });
  const code = /key ((?:\d, ){3}\d), then pound/.exec(await transcript.innerText())![1]!.replaceAll(", ", "");
  await test.step("the spoken code stays readable above the keypad", async () => {
    const readable = () =>
      transcript.locator(".ln.by-bridge", { hasText: "then pound" }).last().evaluate((line) => {
        const box = line.getBoundingClientRect();
        const pad = document.querySelector('[data-testid="keypad"]')!;
        const floor = getComputedStyle(pad).position === "fixed" ? pad.getBoundingClientRect().top : window.innerHeight;
        return box.top >= 0 && box.bottom <= floor;
      });
    await expect.poll(readable, { message: "code line inside the viewport and not under the keypad" }).toBe(true);
    await expect.poll(() => onScreen("keypad")).toBe(true);
    await page.screenshot({ path: join(dir, "2g-keypad-in-reach.png"), animations: "disabled" });
  });

  await page.getByRole("button", { name: "Try saying the digits" }).click();
  await expect(transcript).toContainText("Spoken digits did not count.", { timeout: 20_000 });
  await expect(transcript).toContainText("so I ignored the spoken numbers. Nothing changed.", { timeout: 20_000 });
  expect((await request.post(`/api/incidents/${incidentId}/approve`)).status()).toBe(403);
  const wrong = [...code].map((digit) => String((Number(digit) + 1) % 10)).join("");
  await press(`${wrong}#`);
  await expect(card).toHaveAttribute("data-tone", "refused", { timeout: 20_000 });
  await expect(transcript).toContainText("Code refused.");
  await expect(card.getByTestId("approval")).toContainText("Nothing changed.");
  await expect(release).toHaveText("v2.14.2");
  await expect(transcript).toContainText("That code doesn't match. Nothing changed. Try again.", { timeout: 20_000 });
  await press(`9${code}`);
  await expect(page.getByTestId("entry")).toHaveAccessibleName(/5 of 4 keyed/);
  await expect(page.getByTestId("padnote")).toContainText("Press * to clear");
  await expect(page.getByTestId("entry")).toHaveText(`9${code}#`);
  await shot("2c-keypad-overflow", { top: ".prop" });
  await press("*");
  await expect(page.getByTestId("entry")).toHaveAccessibleName(/0 of 4 keyed/);
  await expect(page.getByTestId("entry")).toHaveText("#");
  await shot("2d-keypad-cleared", { top: ".prop" });

  await test.step("Connect and Inspect keep key presses off the call until Escape", async () => {
    const before = keypadRequests.length;
    await page.getByTestId("connect-open").click();
    await expect(page.getByTestId("connect")).toBeVisible();
    await page.keyboard.press("7");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("connect")).toBeHidden();
    const binding = await inspect("inspect-proposal");
    await binding.locator("summary").focus();
    for (const key of `*${code}#`) await page.keyboard.press(key);
    await expect(binding.locator("summary")).toBeFocused();
    await page.waitForTimeout(1500);
    expect(keypadRequests.slice(before), "keypad requests sent while Inspect was open").toEqual([]);
    await expect(page.getByTestId("entry")).toHaveText("#");
    const held = (await (await request.get("/api/incident")).json()) as { actuations: { attempts: number; completed: number }; proposals: { status: string }[]; liveRelease: { release: string } };
    expect([held.actuations, held.proposals.at(-1)?.status, held.liveRelease.release]).toEqual([{ attempts: 0, completed: 0 }, "pending", "v2.14.2"]);
    await expect(binding).toContainText(/Actuations\s*0/);
    await closeInspector();

    await page.keyboard.press(code[0]!);
    await expect(page.getByTestId("entry")).toHaveText(`${code[0]}#`);
    await page.keyboard.press("*");
    await expect(page.getByTestId("entry")).toHaveText("#");
    expect(keypadRequests.length - before, "keypad requests once Inspect is closed").toBe(2);
  });
  await press(code.slice(0, 2));
  await expect(page.getByTestId("entry")).toHaveAccessibleName(/2 of 4 keyed/);
  await expect(card.getByTestId("ttl")).toHaveAttribute("aria-label", /^Expires in \d+ s$/);
  await expect(page.getByTestId("entry")).toHaveText(`${code.slice(0, 2)}#`);
  await shot("2b-keypad-proposal", { top: ".prop" });
  const binding = await inspect("inspect-proposal");
  await expect(binding).toContainText(/Bound to.*CA…\w{4} · single use/s);
  await expect(binding.locator("summary")).toContainText("pending");
  await shot("2f-inspector-proposal");
  await closeInspector();

  await press(`${code.slice(2)}#`);
  await expect(card).toHaveAttribute("data-tone", "applied", { timeout: 30_000 });
  await expect(release).toHaveText("v2.14.1", { timeout: 30_000 });
  await expect(card).toContainText(/\d+ ms after #/);
  expect((await (await request.get(`/api/incident?incidentId=${incidentId}`)).json()).actuations).toEqual({ attempts: 1, completed: 1 });
  await expect(page.getByTestId("window-1")).toContainText(/0\/[1-9]\d*/, { timeout: 40_000 });
  await expect(keypad, "the keypad leaves once the rollback is applied, even if it was opened by hand earlier").toHaveCount(0);
  await shot("3a-verifying");

  await test.step("the keypad reopens by hand, and a replayed code is refused", async () => {
    const reopen = page.getByTestId("keypad-open");
    await (phone ? reopen.tap() : reopen.click());
    await expect.poll(() => onScreen("keypad"), { message: "reopened keypad inside the viewport" }).toBe(true);
    await press(`${code}#`);
    await expect(page.getByTestId("padnote")).toHaveText("That code was already used. The rollback still ran only once.");
    await page.getByRole("button", { name: "Hide keypad" }).click();
    await expect(keypad).toHaveCount(0);
  });

  for (let attempt = 1; ; attempt++) {
    await expect(title).toHaveText(/Recovered, verified from outside|Rolled back, not verified yet/, { timeout: 120_000 });
    if ((await title.innerText()).startsWith("Recovered")) break;
    expect(attempt, "the independent probe missed its bar on every attempt").toBeLessThan(VERIFY_ATTEMPTS);
    await page.getByRole("button", { name: "“Verify again.”" }).click();
    await expect(title).toHaveText("Rolled back, verifying from outside", { timeout: 30_000 });
  }
  for (const index of [1, 2, 3]) await expect(page.getByTestId(`window-${index}`)).toHaveClass(/clean/);
  await expect(page.getByTestId("hero-number")).toHaveText("0.0");
  await expect(transcript).toContainText(/Recovery verified\. 0 of \d+ probe checkouts failed across 3 windows/);
  await expect(transcript).toContainText("Say hand off and I'll brief the next responder.", { timeout: 40_000 });

  await page.getByRole("button", { name: "“That's all. Hand off to the secondary.”" }).click();
  const callButton = page.getByTestId("call-button");
  await expect(callButton).toContainText("Take the handoff", { timeout: 40_000 });
  await callButton.click();
  await expect(transcript).toContainText("The secondary responder joined on a new call.", { timeout: 30_000 });
  await expect(transcript).toContainText("Briefing delivered from the incident record.", { timeout: 120_000 });
  const handoff = page.getByTestId("handoff");
  await expect(handoff).toContainText("Next responder briefed", { timeout: 20_000 });
  await expect(handoff).toContainText(/Before.*failed.*After.*0\/\d+ failed · 3\/3 windows clean/s);
  await expect(page.getByTestId("hero-p99-label")).toHaveText("Worst window p99");
  await expect(handoff, "the hero and the handoff quote the same worst p99").toContainText(`worst p99 ${await page.locator(".stats div", { has: page.getByTestId("hero-p99-label") }).locator("dd").innerText()}`);
  await expect(page.locator(".stages li.done")).toHaveCount(7);
  await shot("3b-recovered-handoff");

  await page.getByRole("button", { name: "Try asking for a rollback" }).click();
  await expect(transcript).toContainText("Only the primary on-call can approve a rollback.", { timeout: 30_000 });
  await page.getByRole("button", { name: "Hang up" }).click();
  await expect(page.getByTestId("restage")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("pickup-closed")).toContainText(/handed off/i);
  await expect(page.locator("body")).not.toContainText(/Answer the page|Needs your keypad code/);
  await expect(page.getByTestId("runbook")).toContainText("Rolled back to v2.14.1");
  await expect(release).toHaveText("v2.14.1");

  await pages(page).getByRole("link", { name: "Receipts" }).click();
  await expect(page).toHaveURL(`/results?incident=${incidentId}`);
  const results = page.getByTestId("results");
  await expect(page.getByTestId("receipt-source")).toContainText(`${incidentId} · checkout-service · handed off ·`);
  await expect(page.getByTestId("receipt-source")).toContainText(/simulated/i);
  await expect(results.locator(".ba .b")).toContainText(/[1-9]\d*\/\d+ failed/);
  await expect(results.locator(".ba .a")).toContainText(/0\/\d+ failed.*3\/3 windows clean/s);
  const refusedLive = ["HTTP POST from this web page", "Spoken digits", "Wrong digits", "Replay after the code was consumed", "Another call, or the secondary responder asking"];
  if (!phone) refusedLive.push("Premature digits, before any proposal");
  for (const attempt of refusedLive) {
    await expect(results.locator("tr", { hasText: attempt })).toContainText(/refused \d+×/);
  }
  await expect(page.getByTestId("planner")).toContainText("Deterministic router · $0 local mode");
  await expect(page.getByTestId("planner")).toContainText("keypad digits on the live call only");
  await expect(results).toContainText("1 actuation");
  await expect(results).toContainText("simulated, nothing billed");
  await expect(results).toContainText("not measured by the bridge");
  await expect(page.getByTestId("refusals").locator("tbody tr")).toHaveCount(refusedLive.length);
  await expect(results).not.toContainText(/not tried|pending usage|Billed by Twilio|Cost reconciliation|Postgres 1\d/);
  await expect(results).toContainText("out-of-band keypad digits");
  await shot("4-receipts", { fullPage: true });

  const recorded = recordedTab(page);
  await expect(recorded).toBeEnabled();
  await test.step("the stored receipt only counts its own refusals", async () => {
    await recorded.click();
    await expect(page.getByTestId("receipt-source")).toContainText(/Recorded run/);
    const published = ((await (await request.get("/api/receipts")).json()) as { recorded: { receipt: { refusals: { channel: string; reason: string }[] } } }).recorded.receipt;
    const keyedAttempts = [
      ["expired", "Late digits, after the deadline"],
      ["code_already_used", "Replay after the code was consumed"],
      ["no_pending_proposal", "Premature digits, before any proposal"],
    ] as const;
    for (const [reason, attempt] of keyedAttempts) {
      const seen = published.refusals.filter((refusal) => refusal.channel === "relay_dtmf" && refusal.reason === reason).length;
      const row = results.locator("tr", { hasText: attempt });
      if (seen) await expect(row).toContainText(`refused ${seen}×`);
      else await expect(row).toHaveCount(0);
    }
    await shot("4b-receipts-recorded", { fullPage: true });
  });

  expect(problems).toEqual([]);
  await page.goto("/results");
  await expect(page.getByTestId("results")).toContainText("Checkout before and after the keypad-confirmed rollback");

  await test.step("a new fault cannot change the previous incident’s release, chart or recovery status", async () => {
    const latest = await freshIncident(request);
    expect(latest).not.toBe(incidentId);
    const current = await (await request.get("/api/incident")).json();
    const saved = await (await request.get("/api/incident?incidentId=" + incidentId)).json();
    const windows = saved.receipts.find((r: { kind: string }) => r.kind === "verify").receipt.windows;
    const finalRelease = windows.at(-1).releaseAfter;
    expect(current.liveRelease.release).not.toBe(finalRelease);
    await page.goto("/?incident=" + incidentId);
    await expect(release).toHaveText(finalRelease);
    await expect(page.getByTestId("live-rate")).toHaveCount(0);
    await expect(page.getByTestId("restage")).toHaveCount(0);
    await expect(page.getByTestId("call-button")).toHaveCount(0);
    await expect(page.getByTestId("hero-failed")).toHaveText(`0/${windows.reduce((n: number, row: { requests: number }) => n + row.requests, 0)}`);
    await expect(page.getByRole("region", { name: "Saved probe samples" }).getByRole("img")).toHaveCount(windows.length);
  });
});
