import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ApiError, BridgeUnreachable, type Config, type IncidentSnapshot, type TimelineEntry } from "../src/api.ts";
import { callFailure } from "../src/browserCall.ts";
import { Handset } from "../src/components/Handset.tsx";
import { SimulatedCall } from "../src/components/CallError.tsx";
import { Connect } from "../src/components/Connect.tsx";
import { IncidentList } from "../src/components/IncidentList.tsx";
import { Stages } from "../src/components/Hero.tsx";
import { Pickup, restageFailure } from "../src/components/Pickup.tsx";
import { alertStatus, type PlainSnapshot } from "../src/incidentCopy.ts";
import { applyEvent, emptyFeed, outcomeRead, reconcileCalls } from "../src/model.ts";
import { interruptValue, ledgerTab } from "../src/receipts.ts";
import { laneCopy } from "../src/scope.ts";
import { stillConnecting, type CallControls } from "../src/useCall.ts";
import { deriveView } from "../src/view.ts";

const NOW = Date.parse("2026-12-17T19:07:00Z");
const config: Config = { now: NOW, transport: "local", phoneNumber: null, rollbackTarget: "v2.14.1", probe: null, trafficRps: null, proposalTtlMs: 60_000, codeLength: 4, maxCallSeconds: 240 };
const SID = "CA00000000000000000000000000002397";
const SHOWN = "CA…2397";

const entry = (id: number, kind: string, actor = "primary-oncall", callSid: string | null = null): TimelineEntry => ({ id, at: new Date(NOW - 60_000 + id * 1000).toISOString(), kind, actor, summary: "", detail: {}, callSid });

const plain = (patch: Partial<PlainSnapshot> = {}): PlainSnapshot => ({
  incident: { id: "INC-900", service: "media-worker", title: "Video queue stalled", severity: "sev3", source: "test", stage: "ingested", openedAt: new Date(NOW).toISOString(), resolvedAt: null, openQuestions: [], suspectRelease: null, targetRelease: null },
  runbook: null, traffic: null, liveRelease: null,
  standing: { state: "open", verification: null, canProposeRollback: false, canReverify: false, canRestage: false },
  actuations: { attempts: 0, completed: 0 }, timeline: [], receipts: [], proposals: [], pools: [], calls: [], localCalls: [],
  ...patch,
});
type CheckoutSnapshot = Extract<IncidentSnapshot, { runbook: "checkout-service" }>;
const checkout = (patch: Partial<CheckoutSnapshot> = {}): CheckoutSnapshot => ({
  ...plain(),
  runbook: "checkout-service",
  liveRelease: { release: "v2.14.2", since: "" },
  traffic: { windowMs: 10_000, rps: 5, requests: 5, ok: 5, errors: 0, errorRate: 0, p50Ms: 5, p99Ms: 5, lastRelease: null, transportFailures: 0 },
  ...patch,
});
const view = (snapshot: IncidentSnapshot, own: string | null = null) => deriveView(snapshot, emptyFeed(), config, NOW, own);

const controls = (patch: Partial<CallControls> = {}): CallControls => ({ simulated: true, mine: false, callSid: null, starting: false, error: null, start() {}, say() {}, bargeIn() {}, press() {}, hangup() {}, ...patch });

test("a call the event stream never reported is live from the server snapshot, with its own role and start time", () => {
  const snapshot = plain({ timeline: [entry(1, "call_started", "secondary-responder", SHOWN)], calls: [{ callSid: SHOWN, role: "secondary-responder", ended: false }], localCalls: [{ callSid: SID, role: "secondary-responder", route: "voice_sdk" }] });
  expect(view(snapshot, SHOWN)).toMatchObject({ call: "secondary", activeCall: { callSid: SHOWN, startedAt: NOW - 59_000, endedAt: null } });
  expect(view(plain({ localCalls: [{ callSid: SID, role: "primary-oncall", route: "voice_sdk" }] }))).toMatchObject({ call: "primary", activeCall: { callSid: SHOWN, startedAt: NOW } });
});

test("a call the stream saw end stays ended under an older snapshot, and one whose end was missed is closed by the ledger", () => {
  const feed = emptyFeed();
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW - 5000, note: "call_started", detail: { role: "primary-oncall" } });
  const missedEnd = plain({ timeline: [entry(1, "call_started", "primary-oncall", SHOWN), entry(2, "call_ended", "twilio", SHOWN)] });
  expect(reconcileCalls(feed.calls, plain(), NOW)).toMatchObject([{ callSid: SHOWN, endedAt: null }]);
  expect(reconcileCalls(feed.calls, missedEnd, NOW)).toMatchObject([{ callSid: SHOWN, endedAt: NOW - 58_000 }]);
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW - 1000, note: "call_ended" });
  const older = plain({ calls: [{ callSid: SHOWN, role: "primary-oncall", ended: false }] });
  expect(reconcileCalls(feed.calls, older, NOW)).toMatchObject([{ callSid: SHOWN, endedAt: NOW - 1000 }]);
});

test("a placed call counts as connecting until it is reported or a later snapshot says it is gone", () => {
  const placed = { callSid: SID, at: 1000 };
  expect(stillConnecting(null, [], 0)).toBe(false);
  expect(stillConnecting(placed, [], 900)).toBe(true);
  expect(stillConnecting(placed, [{ callSid: SHOWN, endedAt: null }], 900)).toBe(false);
  expect(stillConnecting(placed, [], 1100)).toBe(false);
});

test("handing off a plain alert calls for the secondary until they hear the briefing", () => {
  const prepared = plain({ timeline: [entry(1, "handoff_prepared")] });
  expect(view(prepared)).toMatchObject({ handoff: 1, nextRole: "secondary-responder" });
  expect(alertStatus(prepared, 1)).toMatch(/waiting/i);
  const briefed = plain({ timeline: [entry(1, "handoff_prepared"), entry(2, "handoff_briefed", "secondary-responder")] });
  expect(view(briefed)).toMatchObject({ handoff: 2, nextRole: null });
  expect(alertStatus(briefed, 2)).toBe("Handed off. The next responder has the briefing.");
  const again = plain({ timeline: [...briefed.timeline, entry(3, "handoff_prepared")] });
  expect(view(again)).toMatchObject({ handoff: 1, nextRole: "secondary-responder" });
  expect(view(checkout({ timeline: [entry(1, "handoff_prepared")] })), "a checkout handoff also needs verified recovery").toMatchObject({ handoff: 0, nextRole: "primary-oncall" });
});

test("the stage strip only marks a plain alert acknowledged when someone acknowledged it", () => {
  const done = (snapshot: PlainSnapshot) => [...renderToStaticMarkup(createElement(Stages, { view: view(snapshot), snapshot })).matchAll(/<li class="done".*?<span>(.*?)<\/span>/g)].map((match) => match[1]);
  const timeline = [entry(1, "handoff_prepared")];
  expect(done(plain({ timeline }))).toEqual(["Alert"]);
  expect(done(plain({ timeline, briefing: { acknowledgedBy: "primary-oncall" } }))).toEqual(["Alert", "Acknowledge"]);
});

test("after a call ends nobody can pick up until a snapshot that covers the end says who is next", () => {
  const feed = emptyFeed();
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW - 5000, note: "call_started", detail: { role: "primary-oncall" } });
  expect(outcomeRead(feed.calls, [], 0, 100)).toBe(true);
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW, note: "call_ended" });
  const stale = plain();
  const covering = plain({ timeline: [entry(1, "handoff_prepared"), entry(2, "call_ended", "twilio", SHOWN)] });
  const at = (snapshot: PlainSnapshot, askedAt: number) => deriveView(snapshot, feed, config, NOW, null, outcomeRead(feed.calls, snapshot.timeline, 1000, askedAt));
  const pickup = (snapshot: PlainSnapshot, askedAt: number) => renderToStaticMarkup(createElement(Pickup, { view: at(snapshot, askedAt), config, controls: controls(), onRestaged() {}, snapshot }));
  expect(at(stale, 900)).toMatchObject({ call: "ended", nextRole: null });
  expect(pickup(stale, 900)).toMatch(/<button class="cta" disabled="".*Updating the incident/);
  expect(at(stale, 1000).nextRole, "asked for in the same millisecond is not after").toBeNull();
  for (const askedAt of [900, 1060]) {
    expect(at(covering, askedAt).nextRole).toBe("secondary-responder");
    expect(pickup(covering, askedAt)).not.toContain("disabled");
  }
  expect(at(stale, 1060).nextRole, "a plain hang-up offers the primary again").toBe("primary-oncall");
});

test("Receipts names the open incident and calls a finished one by its real state", () => {
  const recorded = { id: "INC-418", stage: "handed_off", source: "recorded" } as const;
  const open = { id: "INC-419", stage: "diagnosing", source: "public" } as const;
  expect(ledgerTab(null, [recorded, open], false)).toEqual({ label: "INC-419 · live", incidentId: "INC-419" });
  expect(ledgerTab(null, [recorded], false)).toEqual({ label: "No open incident", incidentId: null });
  expect(ledgerTab(null, null, false).label).toBe("Loading incidents");
  expect(ledgerTab(open, [open], false).label).toBe("INC-419 · live");
  expect(ledgerTab({ id: "INC-421", stage: "handed_off" }, [open], false).label).toBe("INC-421 · handed off");
  expect(ledgerTab({ id: "INC-421", stage: "resolved" }, [open], false).label).toBe("INC-421 · resolved");
  expect(ledgerTab(open, [open], true).label).toBe("INC-419 · not refreshing");
});

test("a simulated call never claims speech, on the chart, in the call bar or when it is cut off", () => {
  expect(laneCopy(true)).toEqual({ bridge: "text replies", caller: "text & keypad" });
  expect(laneCopy(false)).toEqual({ bridge: "spoken replies", caller: "voice and keypad" });
  expect(renderToStaticMarkup(createElement(SimulatedCall, { controls: controls() }))).toContain("Simulated call, no audio");
  expect(renderToStaticMarkup(createElement(SimulatedCall, { controls: controls({ simulated: false }) }))).toBe("");
  const feed = emptyFeed();
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW, note: "interrupt_cancelled_reply", detail: { activeReply: true, cancelMs: 0.12, tokensSentBefore: 4 } });
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW, note: "interrupt_cancelled_reply", detail: { activeReply: true, cancelMs: null, tokensSentBefore: 4 } });
  expect(feed.lines.map((line) => line.plain)).toEqual(Array(2).fill("The caller cut in. PageOut stopped."));
  expect(feed.lines.at(-1)?.text).toBe("Interrupt → reply cancelled after 4 tokens");
  expect([interruptValue(undefined), interruptValue({ cancelMs: null }), interruptValue({ cancelMs: 0.4 })]).toEqual(["no barge-in in this run", "cancelled · time not measured", "0.4 ms"]);
});

test("the phone line is only offered on checkout, the incident it reaches", () => {
  const pickup = (snapshot: IncidentSnapshot, transport: "local" | "twilio") =>
    renderToStaticMarkup(createElement(Pickup, { view: view(snapshot), config: { transport, phoneNumber: "+12025550129" }, controls: controls(), onRestaged() {}, snapshot }));
  expect(pickup(checkout(), "twilio")).toContain("tel:+12025550129");
  expect(pickup(checkout(), "local")).toContain("simulate a phone line");
  for (const transport of ["local", "twilio"] as const) expect(pickup(plain(), transport)).not.toMatch(/tel:|dial from any phone|simulate a phone line/);
  expect(pickup(plain(), "twilio")).toContain("Voice call in this browser");
});

test("a handed-off incident offers nobody a call, on either transport, and only checkout can open a new one", () => {
  const timeline = [entry(1, "handoff_prepared"), entry(2, "handoff_briefed", "secondary-responder")];
  const closed = (snapshot: IncidentSnapshot, canRestage: boolean): IncidentSnapshot => ({ ...snapshot, timeline, incident: { ...snapshot.incident, stage: "handed_off" }, standing: { ...snapshot.standing, state: snapshot.runbook ? "recovered" : "open", canRestage } });
  for (const transport of ["local", "twilio"] as const) {
    for (const snapshot of [closed(plain(), false), closed(checkout(), true)]) {
      const shown = view(snapshot);
      expect(shown.nextRole).toBeNull();
      const html = renderToStaticMarkup(createElement(Pickup, { view: shown, config: { transport, phoneNumber: "+12025550129" }, controls: controls(), onRestaged() {}, snapshot }));
      expect(html).toMatch(/handed off/i);
      if (!snapshot.runbook) expect(html.replace(/<[^>]+>/g, "")).not.toMatch(/resolved|recovered/i);
      expect(html).not.toMatch(/Answer the page|Updating the incident|class="cta"|tel:|simulate a phone line/);
      expect(html.includes("Open a new incident")).toBe(snapshot.runbook !== null);
    }
  }
});

test("a verified checkout waiting for its handoff asks the primary to hand off, not to answer the page", () => {
  const snapshot = checkout({ incident: { ...checkout().incident, stage: "resolved" }, standing: { ...checkout().standing, state: "recovered", canRestage: true } });
  const html = renderToStaticMarkup(createElement(Pickup, { view: view(snapshot), config, controls: controls(), onRestaged() {}, snapshot }));
  expect(view(snapshot).nextRole).toBe("primary-oncall");
  expect(html).toContain("Call in to hand off");
  expect(html).not.toContain("Answer the page");
});

test("a handed-off alert reports handoff without claiming recovery in its header, with the time it was handed off instead of a running age", () => {
  expect(view(plain()).hero).toMatchObject({ severity: "SEV3", resolved: false, resolvedAt: null });
  const timeline = [entry(1, "handoff_prepared"), entry(2, "handoff_briefed", "secondary-responder")];
  const done = view(plain({ incident: { ...plain().incident, stage: "handed_off" }, timeline }));
  expect(done.hero).toMatchObject({ severity: "SEV3 · Handed off", resolved: false, resolvedAt: timeline[1]!.at });
});

test("the Connect dialog only promises a voice briefing when calls carry audio", () => {
  vi.stubGlobal("location", { origin: "http://127.0.0.1:4100" });
  const steps = (transport: ComponentProps<typeof Connect>["transport"]) => renderToStaticMarkup(createElement(Connect, { intent: "source", transport, onClose() {}, onCreated() {} }));
  expect(steps("local")).toContain("Briefs the responder in the call simulator when they answer the page.");
  expect(steps("twilio")).toContain("Briefs the responder by voice when they answer the page.");
  expect(steps(null)).toContain("Briefs the responder when they answer the page.");
  for (const transport of ["local", null] as const) expect(steps(transport)).not.toContain("by voice");
  vi.unstubAllGlobals();
});

test("a Hang up that fails is shown beside the live Hang up button", () => {
  const error = callFailure(new ApiError(503, "unavailable"), "hangup");
  expect(error).toBe("Hang up did not go through (HTTP 503). You are still on the call. Try again.");
  expect(callFailure(new BridgeUnreachable(null), "hangup")).toBe("Hang up did not go through. You are still on the call. Try again.");
  expect(callFailure(new ApiError(404, "no_live_call"), "hangup")).toBe("That call has already ended.");
  const feed = emptyFeed();
  applyEvent(feed, { type: "relay_note", callSid: SHOWN, at: NOW, note: "call_started", detail: { role: "primary-oncall" } });
  const snapshot = plain();
  const live = renderToStaticMarkup(createElement(Handset, {
    view: deriveView(snapshot, feed, config, NOW, SHOWN), snapshot, feed, config, controls: controls({ mine: true, error }),
    now: NOW, inspecting: false, onRestaged() {}, onInspect() {}, onKeypadDock() {},
  }));
  expect(live).toContain("Hang up</button>");
  expect(live).toContain(`role="alert" data-testid="call-error">${error}`);
});

test("a second responder who restages the same incident is told a newer one is open", () => {
  expect(restageFailure(new ApiError(409, "not_current_checkout"))).toBe("A newer checkout incident is already open. Pick it from the list.");
  expect(restageFailure(new ApiError(500, "internal_error"))).toBe("The new incident did not open: 500 internal_error");
});

test("the queue collapses earlier checkout attempts but reveals a selected past run", () => {
  const current = { ...plain().incident, source: "public" as const, service: "checkout-service" };
  const recent = { ...current, id: "INC-899", superseded: true, stage: "verify_failed" as const };
  const previous = { ...recent, id: "INC-898", stage: "resolved" as const, resolvedAt: current.openedAt };
  const oldest = { ...recent, id: "INC-897" };
  const recorded = { ...previous, id: "INC-896", source: "recorded" as const };
  const privateAlert = { ...plain().incident, id: "INC-901" };
  const incidents = [privateAlert, current, recent, previous, recorded, oldest];
  const render = (selectedId: string) => renderToStaticMarkup(createElement(IncidentList, {
    queue: { incidents, stale: false, proof: null, refresh() {} },
    selectedId, hrefFor: (id) => "#" + id, onOpen() {}, onSendTest() {}, onCreated() {},
  }));
  const html = render(current.id);
  const group = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/)?.[0];
  expect(group).toBeDefined();
  expect(group).not.toMatch(/<details[^>]*\bopen\b/);
  expect(group?.match(/href="#INC-\d+"/g)).toEqual([`href="#${previous.id}"`, `href="#${oldest.id}"`]);
  for (const { id } of incidents) expect(html.split(`href="#${id}"`)).toHaveLength(2);
  expect(render(previous.id)).toMatch(/<details[^>]*\bopen\b/);
});
