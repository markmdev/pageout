import { createHmac, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { IncidentSnapshot, IncidentSummary, TestAlert } from "../src/api.ts";
import { openLiveReceipts, submitAlert } from "./incident.ts";

const alert: TestAlert = { serviceName: "Media worker", summary: "Image uploads stalled in region 2", severity: "sev2" };

test("a private alert can be answered, acknowledged and handed off without a checkout runbook", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (e) => { if (e.type() === "error") errors.push(e.text()); });
  await page.goto("/");
  await page.getByRole("button", { name: "Connect alert source" }).click();
  const result = await submitAlert(page, alert);
  expect(result.status()).toBe(201);
  const { incidentId, created } = await result.json();
  expect(created).toBe(true);
  await expect(page).toHaveURL(`/?incident=${incidentId}`);
  await expect(page.getByTestId("connect")).toBeHidden();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(alert.summary);
  await expect(page.getByTestId("no-runbook")).toContainText(alert.serviceName);
  const url = `/api/incident?incidentId=${incidentId}`;
  const snapshot = async () => (await (await page.request.get(url)).json()) as IncidentSnapshot;
  expect(await snapshot()).toMatchObject({
    incident: { id: incidentId, source: "test", title: alert.summary, service: alert.serviceName, severity: alert.severity },
    liveRelease: null, runbook: null, traffic: null, localCalls: [],
  });
  expect((await request.get(url)).status()).toBe(404);
  expect(((await (await request.get("/api/incidents")).json()) as IncidentSummary[]).map((i) => i.id)).not.toContain(incidentId);

  await page.getByTestId("call-button").click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText(alert.summary, { timeout: 30_000 });
  await page.getByRole("button", { name: "“Acknowledged.”" }).click();
  await expect(transcript).toContainText("acknowledged the alert", { timeout: 20_000 });
  await expect.poll(async () => (await snapshot()).briefing?.acknowledgedBy).toBe("primary-oncall");
  await expect(page.getByTestId("keypad-open")).toHaveCount(0);
  await expect(page.getByTestId("proposal-card")).toHaveCount(0);
  await page.getByRole("button", { name: "“Hand off.”" }).click();
  await expect(page.getByTestId("call-button")).toContainText("Take the handoff", { timeout: 30_000 });
  expect((await snapshot()).incident.stage, "the alert stays open until the next responder is briefed").not.toBe("handed_off");
  await page.getByTestId("call-button").click();
  await expect(transcript).toContainText("Briefing delivered from the incident record.", { timeout: 30_000 });
  const back = page.getByTestId("back-to-incidents");
  const row = page.getByTestId(`incident-row-${incidentId}`);
  if (!(await back.isVisible())) await expect(row, "the list moves the alert without waiting for its next poll").toBeVisible({ timeout: 2_000 });
  const hangup = page.getByRole("button", { name: "Hang up" });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(hangup).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("call-status").locator("b")).toBeInViewport({ ratio: 1 });
  await hangup.click();
  const closed = page.getByTestId("pickup-closed");
  await expect(closed).toContainText(/handed off/i, { timeout: 30_000 });
  await expect(page.getByTestId("call-button")).toHaveCount(0);
  await expect(page.locator(".hero .meta b")).toContainText(/handed off/i);
  await expect(closed).not.toContainText(/resolved|recovered/i);
  expect(await snapshot()).toMatchObject({
    incident: { stage: "handed_off" }, actuations: { attempts: 0, completed: 0 }, proposals: [], receipts: [],
  });
  if (await back.isVisible()) await back.click();
  await expect(row).toContainText(alert.serviceName, { timeout: 10_000 });
  await expect(row).toContainText(/handed off/i);
  await expect(row).not.toContainText(/resolved|recovered/i);
  await row.click();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(alert.summary);
  await expect(closed).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Answer the page");
  await openLiveReceipts(page);
  await expect(page.getByTestId("no-runbook")).toContainText(alert.serviceName);
  await expect(page.getByTestId("allowed-change")).toHaveCount(0);
  await expect(page.getByTestId("ledger-tab")).toHaveText(`${incidentId} · handed off`);
  await expect(page.getByTestId("receipt-source")).toContainText(`${incidentId} · ${alert.serviceName} · handed off ·`);
  expect(errors).toEqual([]);
});

test("a sixth open test alert gets a 429 with a way to make room and keeps the form", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("incident-list")).toHaveAttribute("aria-busy", "false");
  for (let i = 0; i < 5; i++) {
    const response = await page.request.post("/api/alerts/test", { data: { ...alert, serviceName: `worker-${i}` } });
    expect(response.status()).toBe(201);
  }
  await page.getByTestId("send-test-alert").click();
  const result = await submitAlert(page, alert);
  expect(result.status()).toBe(429);
  expect(await result.json()).toMatchObject({ error: "open_test_limit" });
  await expect(page.getByRole("alert")).toContainText("Answer one, hand it off and take the handoff, then send another.");
  await expect(page.getByLabel("Summary")).toHaveValue(alert.summary);
  const list = (await (await page.request.get("/api/incidents")).json()) as IncidentSummary[];
  expect(list.filter((i) => i.source === "test")).toHaveLength(5);
});

test("the Connect example accepts a signed Alertmanager payload once and lists it in another browser", async ({ page, request }) => {
  process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
  await page.goto("/");
  await page.getByTestId("connect-open").click();
  const recipe = await page.getByTestId("webhook-command").innerText();
  const endpoint = new URL("/api/alerts/ingest", page.url()).href;
  expect(recipe).toContain(endpoint);
  const payload = JSON.parse(/^BODY='(.+)'$/m.exec(recipe)![1]!);
  expect(payload.version).toBe("4");
  const event = payload.alerts[0];
  event.fingerprint = randomUUID();
  event.labels.service = "billing-api";
  event.annotations.summary = `Payment retry backlog ${event.fingerprint.slice(0, 8)}`;
  event.startsAt = new Date().toISOString();
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", process.env.ALERT_HMAC_SECRET!).update(`${ts}.${body}`).digest("hex");
  const send = (data: string) => request.post(endpoint, { data, headers: { "content-type": "application/json", "x-pageout-signature": `t=${ts},v1=${signature}` } });
  expect((await send(body + " ")).status()).toBe(401);
  const accepted = await send(body);
  expect(accepted.status()).toBe(201);
  const { incidentId } = await accepted.json();
  const retry = await send(body);
  expect(retry.status()).toBe(200);
  expect(await retry.json()).toEqual({ incidentId, created: false });
  await page.keyboard.press("Escape");
  const row = page.getByTestId(`incident-row-${incidentId}`);
  await expect(row).toContainText(event.annotations.summary, { timeout: 12_000 });
  await expect(row).not.toContainText(/handed off|resolved|recovered/i);
  await row.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(event.annotations.summary);
  await expect(page.getByTestId("no-runbook")).toContainText(event.labels.service);
});

test("unknown routes serve a 404 HTML shell and unknown incident IDs offer a way back", async ({ page }) => {
  const missing = await page.goto("/unknown/path");
  expect(missing?.status()).toBe(404);
  expect(missing?.headers()["content-type"]).toContain("text/html");
  const shell = page.getByTestId("not-found");
  await expect(shell.getByRole("heading")).toHaveText("Page not found");
  const lookup = page.waitForResponse("**/api/incident?incidentId=INC-999999");
  await page.goto("/?incident=INC-999999");
  expect((await lookup).status()).toBe(404);
  await expect(shell).toContainText("INC-999999");
  await shell.getByRole("link", { name: "Back to incidents" }).click();
  await expect(shell).toHaveCount(0);
  await expect(page.getByTestId("incident-list")).toBeVisible();
});

test("pasting a firing alert on the first screen opens its private context without dialing", async ({ page, request }) => {
  await page.goto("/");
  const paste = page.locator("textarea");
  await expect(paste).toBeInViewport({ ratio: 1 });
  const region = "eu-" + Date.now();
  const firing = { labels: { service: "Media worker", alertname: "QueueHigh", severity: "critical", region }, annotations: { summary: "Transcoding stalled" } };
  await paste.fill(JSON.stringify({ version: "4", alerts: [firing] }));
  await paste.locator("..").getByRole("button").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(firing.annotations.summary);
  await expect(page.locator(".hero")).toContainText(region);
  const id = new URL(page.url()).searchParams.get("incident");
  const url = "/api/incident?incidentId=" + id;
  expect((await request.get(url)).status()).toBe(404);
  expect(await (await page.request.get(url)).json()).toMatchObject({ calls: [], runbook: null, incident: { severity: "sev1", source: "test" } });
});
