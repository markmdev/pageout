import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { standingOf } from "../../server/src/bridge/standing.ts";
import type { ProbeWindow, Snapshot, TimelineEntry } from "../src/api.ts";
import { freshIncident, openCheckout, SHOTS } from "./incident.ts";

const GOOD = "v2.14.1";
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
  await page.route(/\/api\/incident\?incidentId=/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: generate((await response.json()) as Snapshot) });
  });
  await openCheckout(page);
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

test("a probe that stopped before any window reads as not finished, never as verifying or as zero windows that missed", async ({ page }, testInfo) => {
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "verify_failed", targetRelease: GOOD }, proposals: [consumed], actuations: { attempts: 1, completed: 1 }, liveRelease: liveGood, timeline: [...real.timeline, applied(), entry("verify_failed", { reason: "probe stream closed" })] }));
  await expect(page.locator(".hero .meta b")).toHaveText("SEV2 · Not verified");
  await expect(page.getByTestId("hero-kicker")).toHaveText("Independent probe · did not finish");
  await expect(page.locator(".hero .sub")).toHaveText("The probe stopped before it finished, so recovery is unknown. Say “verify” on the call to probe again.");
  await expect(page.getByTestId("verification")).toContainText("probe did not finish · recovery unknown");
  await expect(page.locator("body")).not.toContainText(/Verifying|0 probe windows/i);
  await shot(page, testInfo.project.name, "6b-probe-interrupted");
});

test("a latency-only miss names the window and its p99 next to the bar", async ({ page }, testInfo) => {
  const run = verifyRun("generated-slow", [measured(1, 155), measured(2, 76.5), measured(3, 8.1)]);
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "verify_failed", targetRelease: GOOD }, proposals: [consumed], actuations: { attempts: 1, completed: 1 }, liveRelease: liveGood, receipts: [...real.receipts, run], timeline: [...real.timeline, applied(), entry("verify_failed", { receiptId: "generated-slow" })] }));
  await expect(page.locator(".hero .meta b")).toHaveText("SEV2 · Not verified");
  await expect(page.locator(".hero .sub")).toHaveText("1 probe window missed the bar (p99 155 ms ≥ 150 ms). Say “verify” on the call to probe again.");
  await expect(page.getByTestId("verification")).toContainText("1 window missed the bar · window 1: p99 155 ms ≥ 150 ms");
  await expect(page.getByTestId("hero-failed")).toHaveText("0/330");
  await shot(page, testInfo.project.name, "6c-latency-miss");
});

test("after a clean run the hero's p99 is the labelled worst window and matches the handoff", async ({ page }, testInfo) => {
  const run = verifyRun("generated-clean", [measured(1, 103), measured(2, 76.5), measured(3, 8.1)]);
  await showIncidentAs(page, (real) => ({ ...real, incident: { ...real.incident!, stage: "resolved", targetRelease: GOOD }, proposals: [consumed], actuations: { attempts: 1, completed: 1 }, liveRelease: liveGood, receipts: [...real.receipts, run], timeline: [...real.timeline, applied(), entry("verified", { receiptId: "generated-clean" })] }));
  await expect(page.locator(".hero .meta b")).toHaveText("SEV2 · Resolved");
  await expect(page.getByTestId("hero-p99-label")).toHaveText("Worst window p99");
  await expect(page.locator(".stats div", { has: page.getByTestId("hero-p99-label") }).locator("dd")).toHaveText("103 ms");
  await expect(page.getByTestId("handoff")).toContainText("worst p99 103 ms");
  await shot(page, testInfo.project.name, "6d-resolved-worst-p99");
});

test("a past incident without a transcript shows all recent activity without an inner scroll", async ({ page }) => {
  const run = verifyRun("finished", [measured(1, 21), measured(2, 15), measured(3, 10)]);
  const call = { actor: "primary-oncall", callSid: "CA…2397" };
  await showIncidentAs(page, (real) => ({
    ...real,
    incident: { ...real.incident!, stage: "resolved", superseded: true, targetRelease: GOOD },
    timeline: [
      { ...entry("call_started"), ...call },
      entry("keypad_confirmed"), applied(), entry("verified", { receiptId: run.receipt.id }),
      { ...entry("call_ended"), ...call },
    ],
    proposals: [consumed], actuations: { attempts: 1, completed: 1 }, receipts: [...real.receipts, run],
  }));
  await expect(page.getByTestId("call-status")).toBeVisible();
  await expect(page.getByTestId("transcript")).toHaveCount(0);
  const activity = page.locator(".activity");
  await expect(activity.getByRole("listitem")).toHaveCount(5);
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => activity.evaluate((box) => box.scrollHeight <= box.clientHeight)).toBe(true);
});
