import type { TestAlert } from "../src/api.ts";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const SHOTS = process.env.PAGEOUT_SHOTS ?? "test-results/shots";

type Current = { incident: { id: string; stage: string } | null; standing?: { canRestage: boolean }; timeline?: { kind: string }[] };

export async function freshIncident(request: APIRequestContext): Promise<string> {
  const current = (await (await request.get("/api/incident")).json()) as Current;
  if (!current.incident || current.standing?.canRestage) expect((await request.post("/api/sandbox/restage")).status()).toBe(201);
  else {
    expect(current.incident.stage, "start on a freshly staged incident").toBe("ingested");
    expect(current.timeline?.some((entry) => entry.kind === "call_started"), "no call has touched this incident yet").toBe(false);
  }
  return ((await (await request.get("/api/incident")).json()) as { incident: { id: string } }).incident.id;
}

export async function openCheckout(page: Page, origin = "/", id?: string): Promise<string> {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  const incidentId = id ?? (await (await page.request.get(new URL("/api/incident", page.url()).href)).json()).incident.id;
  await page.getByTestId(`incident-row-${incidentId}`).click({ timeout: 30_000 });
  await expect(page.locator(".hero .meta")).toContainText(incidentId);
  return incidentId;
}

export const pages = (page: Page) => page.getByRole("navigation", { name: "Pages" });
export const liveTab = (page: Page) => page.getByTestId("ledger-tab");
export const recordedTab = (page: Page) => page.getByTestId("recorded-tab");

export async function openLiveReceipts(page: Page) {
  await pages(page).getByRole("link", { name: "Receipts" }).click();
  await liveTab(page).click();
  await expect(liveTab(page)).toHaveAttribute("aria-selected", "true");
}

export async function submitAlert(page: Page, alert: TestAlert) {
  const form = page.getByTestId("test-alert-form");
  await form.getByLabel("Service name").fill(alert.serviceName);
  await form.getByLabel("Summary").fill(alert.summary);
  await form.getByRole("radio", { name: alert.severity.toUpperCase() }).check();
  const response = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/alerts/test");
  await form.getByRole("button", { name: "Send test alert" }).click();
  const result = await response;
  expect(result.request().postDataJSON()).toEqual(alert);
  return result;
}
