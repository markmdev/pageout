import { describe, expect, test } from "vitest";
import type { Config, ProbeWindow, ProposalView, Snapshot, Stage, TimelineEntry } from "./api.ts";
import { standingOf } from "../../server/src/bridge/standing.ts";
import { applyEvent, emptyFeed, type Feed } from "./model.ts";
import { approvalBoundary, deriveView, handOpenedKeypadKey, pickupNote } from "./view.ts";

const NOW = Date.parse("2026-12-17T19:07:00.000Z");
const config: Config = {
  now: NOW,
  transport: "local",
  phoneNumber: null,
  rollbackTarget: "v2.14.1-good",
  probe: { windowMs: 10_000, rps: 15, thresholds: { maxErrorRate: 0.01, maxP99Ms: 150, minRequestsPerWindow: 100 } },
  trafficRps: 5,
  proposalTtlMs: 60_000,
  codeLength: 4,
  maxCallSeconds: 240,
};

const probeWindow = (index: number, errors: number, p99Ms: number, passed = errors === 0): ProbeWindow => ({
  index,
  startedAt: "",
  endedAt: "",
  requests: 150,
  errors,
  errorRate: errors / 150,
  p50Ms: 7,
  p99Ms,
  maxMs: p99Ms + 5,
  releaseBefore: "v2.14.1-good",
  releaseAfter: "v2.14.1-good",
  sequence: "1".repeat(errors) + "0".repeat(150 - errors),
  passed,
  failures: passed ? [] : [`p99 ${p99Ms} ms ≥ 150 ms`],
});

const baselineRun = { kind: "baseline" as const, receipt: { id: "b", kind: "baseline" as const, expectedRelease: null, thresholds: config.probe.thresholds, windows: [{ ...probeWindow(1, 81, 825, false), releaseBefore: "v2.14.2-bad", releaseAfter: "v2.14.2-bad" }], passed: false, summary: "", startedAt: "", endedAt: "" } };

const entry = (kind: string, detail: Record<string, unknown> = {}): TimelineEntry => ({ id: 1, at: "2026-12-17T19:06:50.000Z", kind, actor: "pageout", summary: "", detail, callSid: null });

function snapshotAt(stage: Stage, extra: Partial<Omit<Snapshot, "standing">> = {}): Snapshot {
  const snapshot = {
    incident: { id: "INC-409", service: "checkout-service", title: "", severity: "sev2", stage, suspectRelease: "v2.14.2-bad", targetRelease: null, openedAt: "2026-12-17T19:06:38.000Z", resolvedAt: null, openQuestions: [] },
    timeline: [],
    receipts: [baselineRun],
    proposals: [],
    pools: [],
    actuations: { attempts: 0, completed: 0 },
    liveRelease: { release: "v2.14.2-bad", since: "" },
    traffic: { windowMs: 10_000, rps: 5, requests: 50, ok: 20, errors: 30, errorRate: 0.6, p50Ms: 800, p99Ms: 820, lastRelease: "v2.14.2-bad", transportFailures: 0 },
    localCalls: [],
    ...extra,
  };
  return { ...snapshot, standing: standingOf(stage, snapshot.timeline, snapshot.receipts.map((r) => ({ id: r.receipt.id, kind: r.kind, receipt: r.receipt }))) };
}

const verifyRun = (id: string, windows: ProbeWindow[]) => ({ kind: "verify" as const, receipt: { id, kind: "verify" as const, expectedRelease: "v2.14.1-good", thresholds: config.probe.thresholds, windows, passed: windows.every((w) => w.passed), summary: "", startedAt: "", endedAt: "" } });

const pending: ProposalView = { id: "p1", status: "pending", action: "rollback_checkout", targetRelease: "v2.14.1-good", authorizedRole: "primary-oncall", callSid: "CA…2397", expiresAt: new Date(NOW + 41_000).toISOString() };

function onCall(): Feed {
  const feed = emptyFeed();
  applyEvent(feed, { type: "relay_note", callSid: "CA…2397", at: NOW - 30_000, note: "call_started", detail: { role: "primary-oncall" } });
  return feed;
}

describe("before any change", () => {
  test("the hero shows the no-action baseline and the fault colour state", () => {
    const view = deriveView(snapshotAt("ingested"), emptyFeed(), config, NOW, null);
    expect(view.hero).toMatchObject({ big: "54.0", title: "Checkout is failing", failed: "81/150", p99: "825 ms", release: "v2.14.2-bad", severity: "SEV2" });
    expect([view.applied, view.verified, view.call, view.stageIndex]).toEqual([false, false, "none", 1]);
    expect(view.card).toMatchObject({ tag: "sandbox", tone: "idle" });
  });

  test("the hero number is named as the baseline, and the alert carries its date", () => {
    const view = deriveView(snapshotAt("ingested"), emptyFeed(), config, NOW, null);
    expect(view.hero.caption).toBe("of checkouts failed in the no-action baseline");
    expect(view.hero.sub).toBe("Since v2.14.2-bad went out. Alert ingested 17 Dec 2026, 19:06:38 by signed webhook.");
  });

  test("the baseline counts every failed checkout, timeouts included, so its caption never calls them all 503s", () => {
    const window = { ...baselineRun.receipt.windows[0]!, requests: 120, errors: 120, errorRate: 1 };
    const everyRequestFailed = { ...baselineRun, receipt: { ...baselineRun.receipt, windows: [window] } };
    const view = deriveView(snapshotAt("ingested", { receipts: [everyRequestFailed] }), emptyFeed(), config, NOW, null);
    expect(view.hero).toMatchObject({ big: "100.0", failed: "120/120", caption: "of checkouts failed in the no-action baseline" });
    expect(view.hero.caption).not.toContain("503");
  });

  test("until the baseline lands the hero shows live storefront traffic and says so", () => {
    const view = deriveView(snapshotAt("ingested", { receipts: [] }), emptyFeed(), config, NOW, null);
    expect(view.hero).toMatchObject({ big: "60.0", caption: "of storefront checkouts fail · last 10 s", failed: "30/50" });
  });
});

describe("a rollback confirmed before the baseline finished", () => {
  test("the unfinished baseline is dropped from the page instead of standing in as a before number", () => {
    const feed = onCall();
    applyEvent(feed, { type: "probe_progress", incidentId: "INC-409", kind: "baseline", at: NOW - 4000, progress: { index: 1, requests: 45, errors: 30 } });
    const measuring = deriveView(snapshotAt("proposed", { receipts: [] }), feed, config, NOW, null);
    expect(measuring.baselineProgress).toEqual({ index: 1, requests: 45, errors: 30 });
    const applied = entry("rollback_applied", { appliedMs: 400, terminatedPids: [], targetRelease: "v2.14.1-good" });
    const verifying = deriveView(snapshotAt("verifying", { receipts: [], timeline: [applied], actuations: { attempts: 1, completed: 1 } }), feed, config, NOW, null);
    expect([verifying.baseline, verifying.baselineProgress]).toEqual([null, null]);
  });
});

describe("the proposal card", () => {
  test("a pending proposal counts keyed digits and the seconds left", () => {
    const feed = onCall();
    for (const digit of ["8", "5"]) applyEvent(feed, { type: "frame", direction: "in", callSid: "CA…2397", role: "primary-oncall", at: NOW - 1000, frame: { type: "dtmf", digit } });
    const view = deriveView(snapshotAt("proposed", { proposals: [pending] }), feed, config, NOW, null);
    expect([view.proposal, view.ttlMs, view.stageIndex]).toEqual(["pending", 41_000, 3]);
    expect(view.card.rows.map((r) => r.value)).toEqual(["awaiting keypad · 2 of 4 keyed", "CA…2397 · single use"]);
    expect(view.pad.head).toBe("Confirm the rollback");
  });

  test("a fifth digit is shown as a fifth digit, with the way out, instead of looking like four valid ones", () => {
    const feed = onCall();
    const key = (digit: string) => applyEvent(feed, { type: "frame", direction: "in", callSid: "CA…2397", role: "primary-oncall", at: NOW - 1000, frame: { type: "dtmf", digit } });
    for (const digit of "99847") key(digit);
    const over = deriveView(snapshotAt("proposed", { proposals: [pending] }), feed, config, NOW, null);
    expect(over.card.rows[0]!.value).toBe("awaiting keypad · 5 of 4 keyed — press * to clear");
    expect(over.pad).toMatchObject({ overflow: true, refused: true, keyed: "5 of 4 keyed — press * to clear", note: "5 of 4 keyed — press * to clear. The bridge refuses anything but 4 digits." });
    key("*");
    const cleared = deriveView(snapshotAt("proposed", { proposals: [pending] }), feed, config, NOW, null);
    expect(feed.entry).toBe("");
    expect(cleared.card.rows[0]!.value).toBe("awaiting keypad · 0 of 4 keyed");
    expect(cleared.pad).toMatchObject({ overflow: false, refused: false });
  });

  test("a wrong code shows as refused with nothing changed, and the proposal stays pending", () => {
    const feed = onCall();
    applyEvent(feed, { type: "relay_note", callSid: "CA…2397", at: NOW - 500, note: "keypad_rejected", detail: { reason: "wrong_code" } });
    const view = deriveView(snapshotAt("proposed", { proposals: [pending] }), feed, config, NOW, null);
    expect(view.card).toMatchObject({ tone: "refused", tag: "awaiting keypad" });
    expect(view.card.rows[0]!.value).toBe("refused: wrong_code · nothing changed");
    expect(view.pad).toMatchObject({ refused: true, note: "wrong_code · refused · nothing changed" });
    expect(view.proposal).toBe("pending");
  });

  test("a proposal past its deadline reads as expired even before the bridge sweeps it", () => {
    const view = deriveView(snapshotAt("proposed", { proposals: [{ ...pending, expiresAt: new Date(NOW - 1).toISOString() }] }), onCall(), config, NOW, null);
    expect([view.proposal, view.card.tone, view.card.rows[0]!.value]).toEqual(["expired", "expired", "expired unconfirmed · nothing changed"]);
  });
});

describe("after the rollback", () => {
  const applied = entry("rollback_applied", { appliedMs: 558, terminatedPids: [218], targetRelease: "v2.14.1-good" });

  test("while verifying, the hero counts real probe requests and turns amber", () => {
    const feed = onCall();
    applyEvent(feed, { type: "probe_window", incidentId: "INC-409", kind: "verify", at: NOW, window: probeWindow(1, 0, 91.3) });
    applyEvent(feed, { type: "probe_progress", incidentId: "INC-409", kind: "verify", at: NOW, progress: { index: 2, requests: 45, errors: 0 } });
    const view = deriveView(snapshotAt("verifying", { timeline: [applied], actuations: { attempts: 1, completed: 1 }, proposals: [{ ...pending, status: "consumed" }], liveRelease: { release: "v2.14.1-good", since: "" } }), feed, config, NOW, null);
    expect(view.hero).toMatchObject({ big: "0.0", title: "Rolled back, verifying from outside", failed: "0/195", p99: "91.3 ms", p99Label: "Worst window p99", severity: "SEV2 · Verifying" });
    expect(view.windows.map((w) => w.state)).toEqual(["clean", "measuring", "waiting"]);
    expect(view.card.rows.map((r) => r.value)).toEqual(["accepted once · applied 558 ms after #", "exactly 1 · PID 218 terminated"]);
    expect([view.applied, view.verified, view.stageIndex]).toEqual([true, false, 5]);
  });

  test("a window that misses the bar keeps the incident unverified and says how to probe again", () => {
    const slow = verifyRun("v", [probeWindow(1, 0, 90), probeWindow(2, 0, 196, false), probeWindow(3, 0, 93)]);
    const view = deriveView(snapshotAt("verify_failed", { timeline: [applied, entry("verify_failed", { receiptId: "v" })], actuations: { attempts: 1, completed: 1 }, receipts: [baselineRun, slow] }), onCall(), config, NOW, null);
    expect([view.verified, view.verifyFailed, view.canRestage]).toEqual([false, true, false]);
    expect(view.hero).toMatchObject({ title: "Rolled back, not verified yet", kicker: "Independent probe · missed the bar", severity: "SEV2 · Not verified" });
    expect(view.hero.sub).toBe("1 probe window missed the bar (p99 196 ms ≥ 150 ms). Say “verify” on the call to probe again.");
    expect(view.verdict).toBe("1 window missed the bar · window 2: p99 196 ms ≥ 150 ms");
    expect(view.windows.map((w) => w.state)).toEqual(["clean", "failed", "clean"]);
  });

  test("a window that fails on checkouts is named as an error-rate miss, not as a latency miss", () => {
    const failing = verifyRun("v", [probeWindow(1, 0, 90), probeWindow(2, 6, 40), probeWindow(3, 0, 93)]);
    const view = deriveView(snapshotAt("verify_failed", { timeline: [applied, entry("verify_failed", { receiptId: "v" })], actuations: { attempts: 1, completed: 1 }, receipts: [baselineRun, failing] }), emptyFeed(), config, NOW, null);
    expect(view.verdict).toBe("1 window missed the bar · window 2: error rate 4.0% ≥ 1.0%");
    expect(view.hero.sub).toBe("1 probe window missed the bar (error rate 4.0% ≥ 1.0%). Say “verify” on the call to probe again.");
  });

  test("a probe that stopped before any window is shown as not finished: no Verifying badge, no zero windows that missed, no older run in its place", () => {
    const earlier = verifyRun("earlier", [probeWindow(1, 0, 196, false), probeWindow(2, 0, 90), probeWindow(3, 0, 93)]);
    const timeline = [applied, entry("verify_failed", { receiptId: "earlier" }), entry("verify_restarted"), entry("verify_failed", { reason: "probe stream closed" })];
    const view = deriveView(snapshotAt("verify_failed", { timeline, actuations: { attempts: 1, completed: 1 }, receipts: [baselineRun, earlier], liveRelease: { release: "v2.14.1-good", since: "" } }), emptyFeed(), config, NOW, null);
    expect(view.hero).toMatchObject({ severity: "SEV2 · Not verified", kicker: "Independent probe · did not finish", title: "Rolled back, not verified yet", big: "—", caption: "no probe result since the rollback", failed: "—", p99: "—" });
    expect(view.hero.sub).toBe("The probe stopped before it finished, so recovery is unknown. Say “verify” on the call to probe again.");
    expect(view.verdict).toBe("probe did not finish · recovery unknown");
    expect(view.windows.map((w) => w.state)).toEqual(["unmeasured", "unmeasured", "unmeasured"]);
    expect(JSON.stringify(view)).not.toMatch(/Verifying|0 probe windows/);
  });

  test("a retry that was cut off mid-window shows the window it finished and nothing still measuring or waiting, and none of the earlier run's windows", () => {
    const earlier = verifyRun("earlier", [probeWindow(1, 0, 211, false), probeWindow(2, 0, 37.6), probeWindow(3, 0, 57.1)]);
    const timeline = [applied, entry("verify_failed", { receiptId: "earlier" }), entry("verify_restarted"), entry("verify_failed", { reason: "terminated" })];
    const feed = onCall();
    applyEvent(feed, { type: "relay_note", callSid: "CA…2397", at: NOW - 9000, note: "verify_restarted" });
    applyEvent(feed, { type: "probe_window", incidentId: "INC-409", kind: "verify", at: NOW - 5000, window: probeWindow(1, 0, 52.1) });
    applyEvent(feed, { type: "probe_progress", incidentId: "INC-409", kind: "verify", at: NOW - 3000, progress: { index: 2, requests: 22, errors: 0 } });
    const view = deriveView(snapshotAt("verify_failed", { timeline, actuations: { attempts: 1, completed: 1 }, receipts: [baselineRun, earlier], liveRelease: { release: "v2.14.1-good", since: "" } }), feed, config, NOW, null);
    expect(view.verdict).toBe("probe did not finish · recovery unknown");
    expect(view.windows.map((w) => [w.state, w.requests, w.p99Ms])).toEqual([["clean", 150, 52.1], ["unmeasured", 0, null], ["unmeasured", 0, null]]);
    expect(view.hero).toMatchObject({ failed: "0/150", p99: "52.1 ms", kicker: "Independent probe · did not finish" });
    expect(JSON.stringify(view)).not.toMatch(/measuring|waiting|211/);
  });

  test("the hero p99 is the worst window, labelled, so it agrees with the handoff's worst p99", () => {
    const clean = verifyRun("v", [probeWindow(1, 0, 103), probeWindow(2, 0, 76.5), probeWindow(3, 0, 8.1)]);
    const view = deriveView(snapshotAt("resolved", { timeline: [applied, entry("verified", { receiptId: "v" })], actuations: { attempts: 1, completed: 1 }, receipts: [baselineRun, clean] }), emptyFeed(), config, NOW, null);
    expect([view.hero.p99Label, view.hero.p99, view.verifyTotals.worstP99Ms]).toEqual(["Worst window p99", "103 ms", 103]);
    expect(deriveView(snapshotAt("ingested"), emptyFeed(), config, NOW, null).hero.p99Label).toBe("p99");
  });

  test("a rollback that did not complete says so and shows the release checkout serves beside it: it never claims nothing was applied, nothing reads as applying, and no keypad is armed", () => {
    const consumed = { ...pending, status: "consumed" as const };
    const failed = snapshotAt("apply_failed", { timeline: [entry("keypad_confirmed"), entry("rollback_failed")], actuations: { attempts: 1, completed: 0 }, proposals: [consumed] });
    const idle = deriveView(failed, emptyFeed(), config, NOW, null);
    expect(idle.hero).toMatchObject({ title: "Rollback did not complete", severity: "SEV2 · Rollback incomplete", release: "v2.14.2-bad", caption: "of checkouts failed before the rollback", kicker: "No-action baseline · independent probe" });
    expect(idle.hero.sub).toBe("The keypad code was accepted once, but the rollback did not complete. /version reports v2.14.2-bad. Nothing is verified.");
    expect(idle.card).toEqual({
      tag: "incomplete",
      tone: "refused",
      rows: [
        { label: "Confirmation", value: "accepted once · rollback did not complete", kind: "state" },
        { label: "Actuations", value: "0 actuations · 1 attempt did not complete" },
        { label: "Release on /version", value: "v2.14.2-bad" },
      ],
    });
    expect([idle.reveal.keypad, idle.applied, idle.verified, idle.canRestage]).toEqual(["hidden", false, false, true]);
    expect(JSON.stringify(idle)).not.toMatch(/applying|not applied|failed to apply/);
    const calling = deriveView(failed, onCall(), config, NOW, null);
    expect([calling.reveal.keypad, calling.canRestage]).toEqual(["on-demand", false]);

    const lost = deriveView({ ...failed, liveRelease: { release: "v2.14.1-good", since: "" } }, emptyFeed(), config, NOW, null);
    expect(lost.hero.sub).toBe("The keypad code was accepted once, but the rollback did not complete. /version reports v2.14.1-good. Nothing is verified.");
    expect(lost.card.rows.map((r) => r.value)).toEqual(["accepted once · rollback did not complete", "0 actuations · 1 attempt did not complete", "v2.14.1-good"]);
    expect(JSON.stringify(lost)).not.toMatch(/applying|not applied|failed to apply/);
  });

  test("handoff goes from briefing-ready to briefed, and the next caller is the secondary responder", () => {
    const ready = deriveView(snapshotAt("resolved", { timeline: [applied, entry("handoff_prepared")], actuations: { attempts: 1, completed: 1 } }), emptyFeed(), config, NOW, null);
    expect(ready.canRestage).toBe(true);
    expect([ready.handoff, ready.nextRole, ready.stageIndex]).toEqual([1, "secondary-responder", 6]);
    const briefed = deriveView(snapshotAt("handed_off", { timeline: [applied, entry("handoff_prepared")], actuations: { attempts: 1, completed: 1 } }), emptyFeed(), config, NOW, null);
    expect([briefed.handoff, briefed.stageIndex, briefed.canRestage]).toEqual([2, 7, true]);
  });
});

describe("what the bridge puts on screen, and when", () => {
  const applied = entry("rollback_applied", { appliedMs: 558, terminatedPids: [218], targetRelease: "v2.14.1-good" });
  const blocker = { pid: 218, applicationName: "checkout-reconciler@v2.14.2-bad", release: "v2.14.2-bad", query: "SELECT 1", heldMs: 4800, locks: [{ relation: "shop.products", mode: "ShareRowExclusiveLock" }], waitingPids: [219] };
  const diagnostic = entry("diagnostic", { snapshot: { blockers: [blocker], waitingTotal: 1 } });

  test("while two calls overlap, the browser on the earlier call keeps its own call, role and timer; a browser with no call follows the newest", () => {
    const feed = onCall();
    applyEvent(feed, { type: "relay_note", callSid: "CA…1e62", at: NOW - 2000, note: "call_started", detail: { role: "secondary-responder" } });
    const mine = deriveView(snapshotAt("proposed", { proposals: [pending] }), feed, config, NOW, "CA…2397");
    expect([mine.call, mine.activeCall?.callSid, mine.activeCall?.startedAt, mine.ttlMs]).toEqual(["primary", "CA…2397", NOW - 30_000, 41_000]);
    const watching = deriveView(snapshotAt("proposed", { proposals: [pending] }), feed, config, NOW, null);
    expect([watching.call, watching.activeCall?.callSid]).toEqual(["secondary", "CA…1e62"]);
  });

  test("an idle bridge shows no keypad, proposal, diagnosis, verification or handoff", () => {
    const view = deriveView(snapshotAt("ingested"), emptyFeed(), config, NOW, null);
    expect(view.reveal).toEqual({ keypad: "hidden", proposal: false, verification: false, handoff: false });
  });

  test("on a call the keypad is only available on demand until a proposal is pending", () => {
    const calling = deriveView(snapshotAt("diagnosing", { timeline: [diagnostic] }), onCall(), config, NOW, null);
    expect(calling.reveal).toEqual({ keypad: "on-demand", proposal: false, verification: false, handoff: false });
    expect(calling.locks?.blocker.pid).toBe(218);
    const proposed = deriveView(snapshotAt("proposed", { timeline: [diagnostic], proposals: [pending] }), onCall(), config, NOW, null);
    expect(proposed.reveal).toMatchObject({ keypad: "armed", proposal: true, verification: false });
  });

  test("a pending proposal arms the keypad even for a page that is not on the call", () => {
    const view = deriveView(snapshotAt("proposed", { proposals: [pending] }), emptyFeed(), config, NOW, null);
    expect(view.reveal.keypad).toBe("armed");
  });

  test("an expired proposal stays on screen but no longer arms the keypad", () => {
    const view = deriveView(snapshotAt("proposed", { proposals: [{ ...pending, expiresAt: new Date(NOW - 1).toISOString() }] }), onCall(), config, NOW, null);
    expect(view.reveal).toMatchObject({ keypad: "on-demand", proposal: true });
  });

  test("the keypad stays armed while the accepted code is being applied, then verification takes its place", () => {
    const consumed = { ...pending, status: "consumed" as const };
    const applying = deriveView(snapshotAt("applying", { proposals: [consumed] }), onCall(), config, NOW, null);
    expect(applying.reveal).toMatchObject({ keypad: "armed", verification: false });
    const verifying = deriveView(snapshotAt("verifying", { timeline: [applied], actuations: { attempts: 1, completed: 1 }, proposals: [consumed] }), onCall(), config, NOW, null);
    expect(verifying.reveal).toMatchObject({ keypad: "on-demand", proposal: true, verification: true, handoff: false });
  });

  test("a keypad opened by hand is forgotten once a proposal takes over, and stays put when reopened after it", () => {
    const consumed = { ...pending, status: "consumed" as const };
    const early = handOpenedKeypadKey(deriveView(snapshotAt("diagnosing", { timeline: [diagnostic] }), onCall(), config, NOW, null));
    const proposed = handOpenedKeypadKey(deriveView(snapshotAt("proposed", { proposals: [pending] }), onCall(), config, NOW, null));
    const verifying = handOpenedKeypadKey(deriveView(snapshotAt("verifying", { timeline: [applied], actuations: { attempts: 1, completed: 1 }, proposals: [consumed] }), onCall(), config, NOW, null));
    const reproposed = handOpenedKeypadKey(deriveView(snapshotAt("proposed", { proposals: [consumed, { ...pending, id: "p2" }] }), onCall(), config, NOW, null));
    expect(early).not.toBeNull();
    expect(proposed).not.toBe(early);
    expect(verifying).toBe(proposed);
    expect(reproposed).not.toBe(verifying);
    expect(handOpenedKeypadKey(deriveView(snapshotAt("verifying", { timeline: [applied], actuations: { attempts: 1, completed: 1 }, proposals: [consumed] }), emptyFeed(), config, NOW, null))).toBeNull();
  });

  test("handoff appears once the recovery is verified, and the keypad goes when the call ends", () => {
    const view = deriveView(snapshotAt("resolved", { timeline: [applied], actuations: { attempts: 1, completed: 1 } }), emptyFeed(), config, NOW, null);
    expect(view.reveal).toEqual({ keypad: "hidden", proposal: true, verification: true, handoff: true });
  });
});

describe("the approval boundary on the first screen", () => {
  test("it says why speech approves nothing and what alone can trigger the one rollback", () => {
    const twilio = approvalBoundary("twilio");
    expect(twilio).toBe("Spoken words can be faked or carry a prompt injection, so they approve nothing. Only single-use DTMF keypad digits on the bound Twilio Conversation Relay call can trigger the one allowlisted sandbox rollback.");
  });

  test("the local sandbox does not claim a Twilio call", () => {
    const local = approvalBoundary("local");
    expect(local).toContain("on the bound simulated Conversation Relay call");
    expect(local).not.toContain("Twilio");
  });
});

describe("how the call gets in, said under the call button", () => {
  test("on Twilio without a phone number it names the browser path and says no number exists", () => {
    expect(pickupNote({ transport: "twilio", phoneNumber: null })).toBe(
      "The primary on-call is away from the laptop. Pick up the way they would: by phone. Here the phone is this browser tab: the Twilio Voice JS SDK places a real call and Twilio Conversation Relay carries it to the bridge. This deployment has no phone number.",
    );
  });

  test("with a phone number the number speaks for itself", () => {
    expect(pickupNote({ transport: "twilio", phoneNumber: "+14155550142" })).toBe("The primary on-call is away from the laptop. Pick up the way they would: by phone.");
  });

  test("the local sandbox says the phone is simulated and never claims a real call", () => {
    const local = pickupNote({ transport: "local", phoneNumber: null });
    expect(local).toContain("Here the phone is simulated: typed Relay frames, no audio.");
    expect(local).not.toMatch(/Twilio|real call/);
  });
});
