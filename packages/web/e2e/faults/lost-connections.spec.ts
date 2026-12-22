import type { IncidentSnapshot, IncidentSummary } from "../../src/api.ts";
import type { Page } from "@playwright/test";
import type { Stack } from "../../../server/test/harness.ts";
import { codeInTheBrowser, expect, press, shot, stage, test } from "./stack.ts";
import { openCheckout } from "../incident.ts";

async function sendAlert(page: Page, stack: Stack): Promise<string> {
  const response = await page.request.post(`${stack.bridgeUrl}/api/alerts/test`, { data: { serviceName: "media-queue", summary: "Image uploads have stalled", severity: "sev2" } });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { incidentId: string }).incidentId;
}

test("when the event stream is refused, the page offers one call with Hang up, says updates are interrupted, and reconnects", async ({ page, stack }, testInfo) => {
  const id = await sendAlert(page, stack);
  let refusing = true;
  let streams = 0;
  await page.route("**/api/events?*", (route) => {
    streams++;
    return refusing ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.continue();
  });
  await page.goto(`${stack.bridgeUrl}/?incident=${id}`);
  await expect(page.locator(".offline")).toHaveText("Live updates are interrupted. Reconnecting.");
  await page.getByTestId("call-button").click();
  const hangUp = page.getByRole("button", { name: "Hang up" });
  await expect(hangUp).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("call-button")).toHaveCount(0);
  const calls = ((await (await page.request.get(`${stack.bridgeUrl}/api/incident?incidentId=${id}`)).json()) as IncidentSnapshot).localCalls;
  expect(calls).toHaveLength(1);
  await shot(page, testInfo, "stream-refused");
  refusing = false;
  await expect(page.locator(".offline")).toHaveCount(0, { timeout: 20_000 });
  expect(streams).toBeGreaterThan(1);
  await expect(page.getByTestId("transcript")).toContainText("Image uploads have stalled", { timeout: 15_000 });
  await hangUp.click();
  await expect(page.getByTestId("call-button")).toBeEnabled({ timeout: 10_000 });
});

test("a Hang up the bridge refuses is reported beside the button, and the next try ends the call", async ({ page, stack }, testInfo) => {
  const id = await sendAlert(page, stack);
  await page.goto(`${stack.bridgeUrl}/?incident=${id}`);
  await page.getByTestId("call-button").click();
  const hangUp = page.getByRole("button", { name: "Hang up" });
  await page.route("**/hangup", (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }), { times: 1 });
  await hangUp.click();
  await expect(page.getByTestId("call-error")).toHaveText("Hang up did not go through (HTTP 503). You are still on the call. Try again.");
  await expect(page.getByTestId("call-error")).toBeInViewport({ ratio: 1 });
  await shot(page, testInfo, "hangup-refused");
  await hangUp.click();
  await expect(page.getByTestId("call-button")).toBeEnabled({ timeout: 10_000 });
  await expect(page.getByTestId("call-error")).toHaveCount(0);
});

test("the first pickup offered after a handoff always calls the secondary, even when the snapshot is slow", async ({ page, stack }) => {
  let hold = 0;
  await page.route("**/api/incident?*", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, hold));
    await route.fulfill({ response }).catch((error: unknown) => {
      if (!/Target page, context or browser has been closed|Request is already handled|Protocol error/i.test(String(error))) throw error;
    });
  });
  for (hold of [0, 150, 900]) {
    const id = await sendAlert(page, stack);
    await page.goto(`${stack.bridgeUrl}/?incident=${id}`);
    const pickup = page.getByTestId("call-button");
    await pickup.click();
    await page.getByRole("button", { name: "“Hand off.”" }).click();
    await expect(pickup).toBeVisible({ timeout: 20_000 });
    if (hold === 900) await expect(pickup).toBeDisabled();
    const placed = page.waitForRequest((request) => request.url().endsWith("/api/local/calls"));
    await pickup.click();
    expect((await placed).postDataJSON(), `with snapshots held ${hold} ms`).toMatchObject({ role: "secondary-responder", incidentId: id });
    await expect.poll(async () => (await stack.bridge.ledger.incident(id))!.stage, { timeout: 20_000 }).toBe("handed_off");
    await page.getByRole("button", { name: "Hang up" }).click();
    await expect(page.getByTestId("pickup-closed")).toBeVisible({ timeout: 10_000 });
    await expect(pickup).toHaveCount(0);
  }
  await page.unrouteAll({ behavior: "wait" });
});

test("with the probe down before the page opens, a test alert can still be answered and checkout says what is missing", async ({ page, stack }, testInfo) => {
  const id = await sendAlert(page, stack);
  const checkoutId = (await stack.bridge.ledger.latestIncident())!.id;
  const probeAt = stack.probeServer.address() as { port: number };
  await new Promise<void>((resolve) => {
    stack.probeServer.close(() => resolve());
    stack.probeServer.closeAllConnections();
  });
  await page.goto(`${stack.bridgeUrl}/?incident=${id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Image uploads have stalled");
  await page.getByTestId("call-button").click();
  await expect(page.getByTestId("transcript")).toContainText("Image uploads have stalled", { timeout: 15_000 });
  await page.getByRole("button", { name: "Hang up" }).click();
  await expect(page.getByTestId("call-button")).toBeEnabled({ timeout: 10_000 });
  await page.goto(`${stack.bridgeUrl}/?incident=${checkoutId}`);
  await expect(page.getByTestId("not-ready")).toContainText("The independent probe is not answering");
  await shot(page, testInfo, "checkout-without-probe");
  await new Promise<void>((resolve) => stack.probeServer.listen(probeAt.port, "127.0.0.1", () => resolve()));
  await expect(page.getByTestId("call-button")).toBeEnabled({ timeout: 15_000 });
  await expect(page.getByTestId("not-ready")).toHaveCount(0);
});

test("opening a new incident names the one on screen and lands on the one the bridge returned", async ({ page, stack }) => {
  const id = await openCheckout(page, stack.bridgeUrl);
  await press(page, `${await codeInTheBrowser(page)}#`);
  await expect.poll(() => stage(stack), { timeout: 60_000 }).toBe("resolved");
  await page.getByRole("button", { name: "Hang up" }).click();
  const answered = page.waitForResponse("**/api/sandbox/restage");
  await page.getByTestId("restage").click();
  const response = await answered;
  expect(response.request().postDataJSON()).toEqual({ incidentId: id });
  const { incidentId } = (await response.json()) as { incidentId: string };
  await expect(page).toHaveURL(`${stack.bridgeUrl}/?incident=${incidentId}`);
  await expect(page.locator(".hero .meta")).toContainText(incidentId);
  const open = ((await (await page.request.get(`${stack.bridgeUrl}/api/incidents`)).json()) as IncidentSummary[]).filter((incident) => incident.stage !== "resolved");
  expect(open.map((incident) => incident.id)).toEqual([incidentId]);
});
