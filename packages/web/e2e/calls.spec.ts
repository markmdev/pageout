import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { startStack, freshIncident, incidentState, placeCall, codeFrom, keypadInstruction, whileDown, type Stack } from "../../server/test/harness.ts";
import { GOOD_RELEASE, BAD_RELEASE } from "../../server/src/checkout/releases.ts";

process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack({ tokenDelayMs: 2, probeWindowMs: 1500, probeRps: 80 });
});
test.afterAll(async () => {
  await stack.stop();
});
const pageFor = async (page: Page, id: string) => {
  await page.goto(stack.bridgeUrl + "/app#incident/" + id);
  await expect(page.getByTestId("state")).toBeVisible();
};
const state = (page: Page) => page.getByTestId("state");
async function proposal() {
  const id = await freshIncident(stack);
  const call = await placeCall(stack, "primary-oncall", /\S/);
  const code = codeFrom(await call.ask("roll back", /\S/));
  return { id, call, code };
}
test("a failed start can be retried, a second browser cannot read the call, and only the keypad recovers it", async ({ page, browser }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/api/local/calls", (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }), { times: 1 });
  await page.goto(stack.bridgeUrl + "/");
  await page.locator('a[href$="#browser"]').first().click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByTestId("browser").click();
  await expect(page.getByTestId("hangup")).toBeVisible();
  const id = page.url().split("/").at(-1)!;
  const other = await browser.newContext();
  try {
    for (const endpoint of ["record", "incident", "events"]) {
      const response = await other.request.get(stack.bridgeUrl + "/api/" + endpoint + "?incidentId=" + id, { timeout: 3000 });
      expect(response.status()).toBe(404);
    }
    expect((await other.request.post(stack.bridgeUrl + "/api/workspace/sample", { data: {} })).status()).toBe(409);
  } finally {
    await other.close();
  }
  await page.locator("[data-prompt='2']").click();
  await expect(state(page)).toHaveAttribute("data-stage", "proposed");
  let transcript = "";
  await expect.poll(async () => {
    transcript = await page.getByTestId("live").innerText();
    return keypadInstruction.test(transcript);
  }).toBe(true);
  const code = codeFrom(transcript);
  await expect(page.locator("[data-key]")).toHaveCount(12);
  await page.getByTestId("keypad").click();
  await expect(page.locator("[data-key]")).toHaveCount(0);
  await page.getByTestId("keypad").click();
  for (const key of code + "#") await page.locator('[data-key="' + key + '"]').click();
  await expect(state(page)).toHaveAttribute("data-stage", "verifying");
  await expect(state(page)).toHaveAttribute("data-recovered", "false");
  await expect(state(page)).toHaveAttribute("data-recovered", "true", { timeout: 35000 });
  const calls = await incidentState(stack, id);
  expect(calls).toMatchObject({ stage: "resolved", actuations: 1, release: GOOD_RELEASE });
  await page.route("**/hangup", (r) => r.fulfill({ status: 500, json: { error: "retry" } }), { times: 1 });
  await page.getByTestId("hangup").click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByTestId("hangup").click();
  await expect(page.getByTestId("hangup")).toHaveCount(0);
  await page.reload();
  await expect(state(page)).toHaveAttribute("data-recovered", "true");
  await page.getByTestId("copy-summary").click();
  const saved = await (await page.request.get(stack.bridgeUrl + "/api/record?incidentId=" + id)).json();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(saved.summary);
  expect(await page.getByTestId("summary").innerText()).toBe(copied);
  expect(copied).toContain(String(saved.after.requests));
  expect(copied).toContain(GOOD_RELEASE.replace(/^v/, ""));
  expect(saved.transcript.some((t: { text: string }) => t.text.includes(code.split("").join(", ")))).toBe(false);
  const next = await browser.newContext();
  try {
    expect((await next.request.post(stack.bridgeUrl + "/api/workspace/sample", { data: {} })).status()).toBe(200);
    const mine = await (await page.request.get(stack.bridgeUrl + "/api/workspace")).json();
    expect(mine.incidents.map((i: { id: string }) => i.id)).toEqual([id]);
    await page.goto(stack.bridgeUrl + "/app");
    await expect(page.locator('a[href="#incident/' + id + '"]')).toBeVisible();
  } finally {
    await next.close();
  }
});
test("failed event streaming reconnects and preserves ownership during an overlapping call", async ({ page }) => {
  const id = await freshIncident(stack);
  let attempts = 0;
  await page.route("**/api/events**", (route) => (++attempts === 1 ? route.fulfill({ status: 503 }) : route.continue()));
  await pageFor(page, id);
  await expect.poll(() => attempts).toBeGreaterThan(1);
  await page.getByTestId("browser").click();
  await expect(page.getByTestId("hangup")).toBeVisible();
  const other = await placeCall(stack, "secondary-responder", /\S/);
  await page.getByTestId("hangup").click();
  await expect.poll(() => stack.bridge.admissions.liveCount(id)).toBe(1);
  expect((await stack.bridge.admissions.byCallSid(other.dial.callSid))?.status).toBe("active");
  await other.hangUp();
});
for (const lost of [false, true])
  test("a failed rollback cannot show recovery " + (lost ? "after a lost response" : "before the release switches"), async ({ page }) => {
    const { id, call, code } = await proposal();
    await pageFor(page, id);
    if (lost) stack.loseNextReleaseResponse();
    const confirm = () => call.key(code + "#", /\S/);
    if (lost) await confirm();
    else await whileDown(stack.checkout.server, confirm);
    await expect(state(page)).toHaveAttribute("data-stage", "apply_failed");
    await expect(state(page)).toHaveAttribute("data-recovered", "false");
    expect(await incidentState(stack, id)).toMatchObject({ actuations: 1, release: lost ? GOOD_RELEASE : BAD_RELEASE });
    await call.hangUp();
  });
test("an outage and a retry interrupted mid-check keep the incident open without rerunning the fix", async ({ page }) => {
  const { id, call, code } = await proposal();
  await whileDown(stack.probeServer, async () => {
    await call.key(code + "#", /\S/);
    await pageFor(page, id);
    await expect(state(page)).toHaveAttribute("data-stage", "verify_failed");
  });
  call.line.prompt("verify again");
  await expect(state(page)).toHaveAttribute("data-stage", "verifying");
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
  stack.probeServer.closeAllConnections();
  await expect(state(page)).toHaveAttribute("data-stage", "verify_failed");
  await expect(state(page)).toHaveAttribute("data-recovered", "false");
  expect((await incidentState(stack, id)).actuations).toBe(1);
  await call.hangUp();
});

test("without a phone line visitors can enter the browser sample directly from pricing and account links", async ({ page, browser }) => {
  await page.goto(stack.bridgeUrl + "/");
  await expect(page.locator('a[href$="#browser"]').first()).toBeVisible();
  expect(await page.locator('a[href$="#create"],a[href$="#signin"]').count()).toBe(0);
  await page.goto(stack.bridgeUrl + "/app#create");
  await page.locator('a[href$="#browser"]').first().click();
  await expect(page.getByTestId("hangup")).toBeVisible();
  await page.getByTestId("hangup").click();
  await expect(page.getByTestId("hangup")).toHaveCount(0);
  const next = await browser.newContext();
  try {
    const visitor = await next.newPage();
    await visitor.goto(stack.bridgeUrl + "/app?sample=1#browser");
    await expect(visitor.getByTestId("hangup")).toBeVisible();
    await visitor.getByTestId("hangup").click();
    await expect(visitor.getByTestId("hangup")).toHaveCount(0);
  } finally {
    await next.close();
  }
});

test("the call preview stays local and a mobile visitor can filter incidents and navigate", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") posts.push(r.url());
  });
  await page.goto(stack.bridgeUrl + "/");
  const next = page.getByTestId("preview-next");
  const preview = page.getByTestId("preview");
  const initial = await preview.textContent();
  await next.click();
  await expect.poll(() => preview.textContent()).not.toBe(initial);
  await page.goto(stack.bridgeUrl + "/app");
  const row = page.locator('a[href="#archive/0"]');
  await expect(row).toBeVisible();
  await page.getByTestId("filter-open").click();
  await expect(row).toHaveCount(0);
  await page.getByTestId("filter-closed").click();
  await expect(row).toBeVisible();
  const search = page.getByRole("searchbox");
  await search.fill("missing-" + Date.now());
  await expect(row).toHaveCount(0);
  await search.clear();
  await expect(row).toBeVisible();
  await page.getByTestId("open-navigation").click();
  await page.getByRole("dialog").locator('a[href="#services"]').click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.locator('main a[href="#services/0"]').click();
  await expect(page.locator('main a[href$="#browser"]')).toBeVisible();
  expect(posts).toEqual([]);
});

test("hand off ends the first call and opens the same incident for a second responder", async ({ page }) => {
  const incident = await freshIncident(stack);
  await pageFor(page, incident);
  await page.getByTestId("browser").click();
  await page.locator('[data-prompt="3"]').click();
  await expect(page.getByTestId("hangup")).toHaveCount(0);
  const id = page.url().split("/").at(-1)!;
  await expect
    .poll(async () => (await (await page.request.get(stack.bridgeUrl + "/api/record?incidentId=" + id)).json()).handoff)
    .toBe(true);
  await page.getByTestId("browser").click();
  await expect(page.getByTestId("hangup")).toBeVisible();
  await expect
    .poll(async () =>
      (await stack.bridge.ledger.timeline(id)).some((t) => t.kind === "handoff_briefed" && t.actor === "secondary-responder"),
    )
    .toBe(true);
  await page.getByTestId("hangup").click();
  await expect(page.getByTestId("hangup")).toHaveCount(0);
});

test("leaving a browser call requires confirmation and cancel protects the proposal", async ({ page }) => {
  const id = await freshIncident(stack);
  await pageFor(page, id);
  await page.getByTestId("browser").click();
  await page.locator('[data-prompt="2"]').click();
  await expect(state(page)).toHaveAttribute("data-stage", "proposed");
  const confirm = page.getByRole("alertdialog");
  for (const target of ["services", "on-call"]) {
    await page.locator('nav a[href="#' + target + '"]').click();
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(page.getByTestId("hangup")).toBeVisible();
    expect(await stack.bridge.admissions.liveCount(id)).toBe(1);
    expect(await stack.bridge.keypad.pending(id)).toBeTruthy();
  }
  await page.getByTestId("workspace").click();
  await page.getByRole("menuitem").first().click();
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await page.locator('nav a[href="#services"]').click();
  await confirm.getByTestId("confirm").click();
  await expect(page).toHaveURL(/#services$/);
  await expect.poll(() => stack.bridge.admissions.liveCount(id)).toBe(0);
  await expect.poll(() => stack.bridge.keypad.pending(id)).toBeFalsy();
});

test("a missing record offers account access and a return to the incident list", async ({ page }) => {
  await page.route("**/api/workspace", (r) => r.fulfill({ json: { local: false, phone: "+14155550100", incidents: [] } }));
  await page.goto(stack.bridgeUrl + "/app#incident/INC-999999");
  await expect(page.locator('main a[href="/app#signin"]')).toBeVisible();
  await page.locator('main a[href="#incidents"]').click();
  await expect(page.getByRole("searchbox")).toBeVisible();
});
test("landing section links open their destinations from a direct visit and from privacy", async ({ page }) => {
  for (const id of ["pricing", "setup", "questions"]) {
    await page.goto(stack.bridgeUrl + "/#" + id);
    await expect(page.locator("#" + id)).toBeInViewport();
    await page.goto(stack.bridgeUrl + "/privacy");
    await page.locator('a[href="/#' + id + '"]').click();
    await expect(page.locator("#" + id)).toBeInViewport();
  }
});

test("search accepts an incident number copied from a record", async ({ page }) => {
  const id = "INC-704";
  await page.route("**/api/workspace", (r) =>
    r.fulfill({ json: { local: true, phone: null, incidents: [{ id, openedAt: new Date().toISOString() }] } }),
  );
  await page.goto(stack.bridgeUrl + "/app");
  await page.getByRole("searchbox").fill(id.toLowerCase());
  await expect(page.locator('a[href="#incident/' + id + '"]')).toBeVisible();
  await expect(page.locator('a[href^="#archive/"]')).toHaveCount(0);
});
