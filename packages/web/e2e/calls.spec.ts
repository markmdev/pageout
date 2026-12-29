import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { startStack, freshIncident, incidentState, placeCall, codeFrom, whileDown, type Stack } from "../../server/test/harness.ts";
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
  await expect.poll(async () => /key (?:\d, ){3}\d,/.test(await page.getByTestId("live").innerText())).toBe(true);
  const code = codeFrom(await page.getByTestId("live").innerText());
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
  await page.locator(".callbox button").click();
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
  await expect(page.locator("progress")).toHaveAttribute("value", "1");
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
