import { expect, test } from "vitest";
import type { Config, IncidentSnapshot } from "../src/api.ts";
import { applyEvent, emptyFeed } from "../src/model.ts";
import { deriveView } from "../src/view.ts";

const now = Date.parse("2026-12-17T19:07:00Z");
const config: Config = {
  now, transport: "local", phoneNumber: null, rollbackTarget: "v2.14.1-good",
  probe: { windowMs: 10_000, rps: 15, thresholds: { maxErrorRate: 0.01, maxP99Ms: 150, minRequestsPerWindow: 100 } },
  trafficRps: 5, proposalTtlMs: 60_000, codeLength: 4, maxCallSeconds: 240,
};

const alert: IncidentSnapshot = {
  incident: {
    id: "INC-900", service: "media-worker", title: "Video queue stalled", severity: "sev3", source: "test",
    stage: "ingested", openedAt: new Date(now).toISOString(), resolvedAt: null, openQuestions: [], suspectRelease: null, targetRelease: null,
  },
  runbook: null, traffic: null, liveRelease: null,
  standing: { state: "open", verification: null, canProposeRollback: false, canReverify: false, canRestage: false },
  actuations: { attempts: 0, completed: 0 }, timeline: [], receipts: [], proposals: [], pools: [], calls: [], localCalls: [],
};

test("a plain alert keeps its own headline and has no checkout measurements", () => {
  const view = deriveView(alert, emptyFeed(), config, now, null);
  expect(view.hero).toMatchObject({ title: alert.incident.title, service: alert.incident.service, measured: false, big: "—", failed: "—", p99: "—", release: "—" });
  expect(view).toMatchObject({ runbook: false, baseline: null, baselineProgress: null, locks: null, proposalView: null, approval: "", windows: [], canRestage: false });
});

test("the call and handoff on a plain alert never arm the keypad or claim verified recovery", () => {
  const feed = emptyFeed();
  const callSid = "CA…2397";
  applyEvent(feed, { type: "relay_note", callSid, at: now, note: "call_started", detail: { role: "primary-oncall" } });
  const calling = deriveView(alert, feed, config, now, callSid);
  expect(calling.call).toBe("primary");
  expect(calling.reveal).toEqual({ keypad: "hidden", proposal: false, verification: false, handoff: false });
  applyEvent(feed, { type: "relay_note", callSid, at: now + 1000, note: "call_ended" });
  const done = deriveView({ ...alert, incident: { ...alert.incident, stage: "handed_off" } }, feed, config, now + 1000, null);
  expect(done).toMatchObject({ call: "ended", handoff: 2, verified: false, applied: false, windows: [], reveal: calling.reveal });
});
