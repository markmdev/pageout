import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { standingOf } from "../../server/src/bridge/standing.ts";
import type { ProbeWindow, Receipts, Snapshot, TimelineEntry } from "../src/api.ts";
import { freshIncident, SHOTS } from "./incident.ts";

const GOOD = "v2.14.1-good";
const thresholds = { maxErrorRate: 0.01, maxP99Ms: 150, minRequestsPerWindow: 100 };
const liveGood = { release: GOOD, since: "2026-12-20T10:00:00.000Z" };
const consumed: Snapshot["proposals"][number] = { id: "generated-proposal", status: "consumed", action: "rollback_checkout", targetRelease: GOOD, authorizedRole: "primary-oncall", callSid: "CA…2397", expiresAt: "2026-12-20T10:00:00.000Z" };

const measured = (index: number, p99Ms: number): ProbeWindow => {
  const failures = p99Ms >= thresholds.maxP99Ms ? [`p99 ${p99Ms} ms ≥ ${thresholds.maxP99Ms} ms`] : [];
  return { index, startedAt: "", endedAt: "", requests: 110, errors: 0, errorRate: 0, p50Ms: 6.2, p99Ms, maxMs: p99Ms + 4, releaseBefore: GOOD, releaseAfter: GOOD, sequence: "0".repeat(110), passed: failures.length === 0, failures };
};
const verifyRun = (id: string, windows: ProbeWindow[]): Snapshot["receipts"][number] => ({ kind: "verify", receipt: { id, kind: "verify", expectedRelease: GOOD, thresholds, windows, passed: windows.every((w) => w.passed), summary: "", startedAt: "", endedAt: "" } });
let nextId = 90_000;
const entry = (kind: string, detail: Record<string, unknown> = {}): TimelineEntry => ({ id: nextId++, at: "2026-12-20T10:00:00.000Z", kind, actor: "generated", summary: "", detail, callSid: null });
const applied = () => entry("rollback_applied", { appliedMs: 412, terminatedPids: [4242], targetRelease: GOOD });

type Patch = (real: Snapshot) => Omit<Snapshot, "standing">;

async function showIncidentAs(page: Page, patch: Patch): Promise<void> {
  const generate = (real: Snapshot): Snapshot => {
    const generated = patch(real);
    return { ...generated, standing: standingOf(generated.incident!.stage, generated.timeline, generated.receipts.map((r) => ({ id: r.receipt.id, kind: r.kind, receipt: r.receipt }))) };
  };
  await page.route("**/api/incident", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: generate((await response.json()) as Snapshot) });
  });
  await page.route("**/api/receipts", async (route) => {
    const response = await route.fetch();
    const real = (await response.json()) as Receipts;
    const { incident, standing } = generate((await (await page.request.get("/api/incident")).json()) as Snapshot);
    await route.fulfill({ response, json: { ...real, live: { ...real.live!, incident: { ...real.live!.incident, stage: incident!.stage } }, standing } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
}

test.beforeEach(async ({ request }) => {
  await freshIncident(request);
  await expect
    .poll(async () => ((await (await request.get("/api/incident")).json()) as Snapshot).receipts.some((r) => r.kind === "baseline"), { message: "the no-action baseline is measured", timeout: 60_000 })
    .toBe(true);
});

const shot = async (page: Page, project: string, name: string) => {
  const dir = join(SHOTS, project);
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(dir, `${name}.png`), animations: "disabled" });
  if (project === "iphone") await page.screenshot({ path: join(dir, `${name}-full.png`), fullPage: true, animations: "disabled" });
};

test("a rollback that failed to apply is shown as failed: nothing says applying and no keypad is armed", async ({ page }, testInfo) => {
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "apply_failed" }, proposals: [consumed], actuations: 1, timeline: [...real.timeline, entry("keypad_confirmed"), entry("rollback_failed")] }));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Rollback failed to apply");
  await expect(page.locator(".sev")).toHaveText("SEV2 · Rollback failed");
  const card = page.getByTestId("proposal-card");
  await expect(card).toHaveAttribute("data-tone", "refused");
  await expect(card).toContainText("accepted once · not applied");
  await expect(card).toContainText("v2.14.2-bad");
  await expect(page.locator("body")).not.toContainText("applying");
  await expect(page.getByTestId("keypad")).toHaveCount(0);
  await expect(page.getByTestId("restage")).toBeVisible();
  await shot(page, testInfo.project.name, "6a-apply-failed");
  await page.getByRole("link", { name: "Receipts" }).click();
  await expect(page.getByTestId("after-rollback")).toContainText("rollback failed");
  await expect(page.getByTestId("after-rollback")).toContainText("the keypad code was accepted once, but the rollback failed to apply");
  await expect(page.getByTestId("allowed-change")).toContainText("Failed to apply.");
  await expect(page.locator("body")).not.toContainText(/no keypad confirmation yet|Not applied\./);
  await shot(page, testInfo.project.name, "6e-apply-failed-receipts");
});

test("a probe that stopped before any window reads as not finished, never as verifying or as zero windows that missed", async ({ page }, testInfo) => {
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "verify_failed", targetRelease: GOOD }, proposals: [consumed], actuations: 1, liveRelease: liveGood, timeline: [...real.timeline, applied(), entry("verify_failed", { reason: "probe stream closed" })] }));
  await expect(page.locator(".sev")).toHaveText("SEV2 · Not verified");
  await expect(page.getByTestId("hero-kicker")).toHaveText("Independent probe · did not finish");
  await expect(page.locator(".hero .sub")).toHaveText("The probe stopped before it finished, so recovery is unknown. Say “verify” on the call to probe again.");
  await expect(page.getByTestId("verification")).toContainText("probe did not finish · recovery unknown");
  await expect(page.locator("body")).not.toContainText(/Verifying|0 probe windows/i);
  await shot(page, testInfo.project.name, "6b-probe-interrupted");
});

test("a latency-only miss names the window and its p99 next to the bar", async ({ page }, testInfo) => {
  const run = verifyRun("generated-slow", [measured(1, 155), measured(2, 76.5), measured(3, 8.1)]);
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "verify_failed", targetRelease: GOOD }, proposals: [consumed], actuations: 1, liveRelease: liveGood, receipts: [...real.receipts, run], timeline: [...real.timeline, applied(), entry("verify_failed", { receiptId: "generated-slow" })] }));
  await expect(page.locator(".sev")).toHaveText("SEV2 · Not verified");
  await expect(page.locator(".hero .sub")).toHaveText("1 probe window missed the bar (p99 155 ms ≥ 150 ms). Say “verify” on the call to probe again.");
  await expect(page.getByTestId("verification")).toContainText("1 window missed the bar · window 1: p99 155 ms ≥ 150 ms");
  await expect(page.getByTestId("hero-failed")).toHaveText("0/330");
  await shot(page, testInfo.project.name, "6c-latency-miss");
});

test("after a clean run the hero's p99 is the labelled worst window and matches the handoff", async ({ page }, testInfo) => {
  const run = verifyRun("generated-clean", [measured(1, 103), measured(2, 76.5), measured(3, 8.1)]);
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "resolved", targetRelease: GOOD }, proposals: [consumed], actuations: 1, liveRelease: liveGood, receipts: [...real.receipts, run], timeline: [...real.timeline, applied(), entry("verified", { receiptId: "generated-clean" })] }));
  await expect(page.locator(".sev")).toHaveText("SEV2 · Resolved");
  await expect(page.getByTestId("hero-p99-label")).toHaveText("Worst window p99");
  await expect(page.locator(".stats div", { has: page.getByTestId("hero-p99-label") }).locator("dd")).toHaveText("103 ms");
  await expect(page.getByTestId("handoff")).toContainText("worst p99 103 ms");
  await shot(page, testInfo.project.name, "6d-resolved-worst-p99");
});
