import { describe, expect, test } from "vitest";
import type { ProbeWindow } from "./api.ts";
import { applyEvent, emptyFeed, liveCall, type BridgeEvent, type Feed } from "./model.ts";

const SID = "CA…2397";
const out = (token: string, last = false, at = 1000): BridgeEvent => ({ type: "frame", direction: "out", callSid: SID, role: "primary-oncall", at, frame: { type: "text", token, last } });
const heard = (frame: Record<string, unknown> & { type: string }, at = 2000): BridgeEvent => ({ type: "frame", direction: "in", callSid: SID, role: "primary-oncall", at, frame });
const note = (name: string, detail: Record<string, unknown> = {}, at = 3000, callSid = SID): BridgeEvent => ({ type: "relay_note", callSid, at, note: name, detail });

function feedOf(events: BridgeEvent[]): Feed {
  const feed = emptyFeed();
  for (const event of events) applyEvent(feed, event);
  return feed;
}

const window = (index: number, errors = 0): ProbeWindow => ({
  index,
  startedAt: "",
  endedAt: "",
  requests: 150,
  errors,
  errorRate: errors / 150,
  p50Ms: 7,
  p99Ms: 14,
  maxMs: 20,
  releaseBefore: "v2.14.1-good",
  releaseAfter: "v2.14.1-good",
  sequence: "0".repeat(150),
  passed: errors === 0,
  failures: [],
});

describe("transcript", () => {
  test("tokens build one bridge line; an interrupt cuts it mid-sentence and the caller's words follow", () => {
    const feed = feedOf([
      note("call_started", { role: "primary-oncall" }, 900),
      out("I ", false, 1000),
      out("propose ", false, 1100),
      out("rolling ", false, 1200),
      heard({ type: "interrupt", utteranceUntilInterrupt: "I propose rolling", durationUntilInterruptMs: 300 }, 1250),
      note("interrupt_cancelled_reply", { activeReply: true, cancelMs: 0.26, tokensSentBefore: 3 }, 1251),
      heard({ type: "prompt", voicePrompt: "Hold", last: false }, 1300),
      heard({ type: "prompt", voicePrompt: "Hold on — check the Postgres locks before rolling back", last: true }, 1400),
      out("Checking ", false, 1500),
      out("the Postgres locks.", true, 1600),
    ]);
    const spoken = feed.lines.filter((l) => l.kind !== "sys");
    expect(spoken.map((l) => [l.kind, l.text, l.cut, l.open])).toEqual([
      ["bridge", "I propose rolling ", true, false],
      ["caller", "Hold on — check the Postgres locks before rolling back", false, false],
      ["bridge", "Checking the Postgres locks.", false, false],
    ]);
    expect(feed.lines.find((l) => l.tone === "cut")?.text).toBe("Interrupt → reply cancelled in 0.26 ms after 3 tokens");
    expect(feed.marks.map((m) => m.kind)).toEqual(["call", "cut"]);
    expect(feed.toks.filter((t) => t.who === "caller")).toHaveLength(2);
  });

  test("an interrupt while the bridge is silent leaves no cut mark", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }), note("interrupt_cancelled_reply", { activeReply: false, cancelMs: null, tokensSentBefore: 0 })]);
    expect(feed.marks.map((m) => m.kind)).toEqual(["call"]);
  });
});

describe("keypad", () => {
  test("digits collect until pound, a new proposal clears them, and a refusal is kept with its reason", () => {
    const feed = feedOf([
      note("call_started", { role: "primary-oncall" }),
      heard({ type: "dtmf", digit: "9" }),
      note("proposal_created", { action: "rollback_checkout", targetRelease: "v2.14.1-good" }),
      heard({ type: "dtmf", digit: "1" }),
      heard({ type: "dtmf", digit: "2" }),
    ]);
    expect(feed.entry).toBe("12");
    applyEvent(feed, heard({ type: "dtmf", digit: "#" }));
    applyEvent(feed, note("keypad_rejected", { reason: "wrong_length", digits: 2 }, 5000));
    expect(feed.entry).toBe("");
    expect(feed.keypad).toEqual({ at: 5000, outcome: "rejected", reason: "wrong_length" });
    expect(feed.lines.at(-1)).toMatchObject({ tone: "refused", plain: "Code refused.", text: expect.stringContaining("wrong_length") });
    expect(feed.marks.filter((m) => m.kind === "dtmf").map((m) => m.label)).toEqual(["9", "1", "2", "#"]);
    applyEvent(feed, heard({ type: "dtmf", digit: "8" }));
    expect([feed.entry, feed.keypad]).toEqual(["8", null]);
  });

  test("the applied rollback records its timing and terminated process, and resets the verify windows", () => {
    const feed = feedOf([note("rollback_applied", { targetRelease: "v2.14.1-good", terminatedPids: [218], appliedMs: 558 }, 7000)]);
    expect(feed.applied).toEqual({ at: 7000, appliedMs: 558, terminatedPids: [218], targetRelease: "v2.14.1-good" });
    expect(feed.lines.at(-1)?.text).toBe("rollback_checkout applied 558 ms after # · /version v2.14.1-good · PID 218 terminated");
  });
});

describe("calls and probe", () => {
  test("a second responder joins on a fresh CallSid after the first call ends", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }, 1000), note("call_ended", {}, 2000)]);
    expect(liveCall(feed.calls, null)).toBeNull();
    applyEvent(feed, note("call_started", { role: "secondary-responder" }, 3000, "CA…1e62"));
    expect(liveCall(feed.calls, null)).toMatchObject({ callSid: "CA…1e62", role: "secondary-responder", startedAt: 3000 });
    expect(feed.lines.at(-1)?.text).toBe("Connected · Secondary Responder · CA…1e62 · fresh CallSid");
  });

  test("when two calls overlap and the later one ends, the earlier call is still the live call", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }, 1000, "CA…aaaa"), note("call_started", { role: "secondary-responder" }, 2000, "CA…bbbb"), note("call_ended", {}, 3000, "CA…bbbb")]);
    expect(feed.calls.filter((call) => call.endedAt === null)).toHaveLength(1);
    expect(liveCall(feed.calls, null)).toMatchObject({ callSid: "CA…aaaa", role: "primary-oncall", endedAt: null });
    applyEvent(feed, note("call_ended", {}, 4000, "CA…aaaa"));
    expect(liveCall(feed.calls, null)).toBeNull();
  });

  test("the browser that owns an earlier call keeps it as its live call while a later call overlaps, and a browser with no call follows the newest", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }, 1000, "CA…aaaa"), note("call_started", { role: "secondary-responder" }, 2000, "CA…bbbb")]);
    expect(liveCall(feed.calls, "CA…aaaa")).toMatchObject({ callSid: "CA…aaaa", role: "primary-oncall", startedAt: 1000 });
    expect(liveCall(feed.calls, "CA…bbbb")).toMatchObject({ callSid: "CA…bbbb", role: "secondary-responder" });
    expect(liveCall(feed.calls, null)).toMatchObject({ callSid: "CA…bbbb" });
    applyEvent(feed, note("call_ended", {}, 3000, "CA…aaaa"));
    expect(liveCall(feed.calls, "CA…aaaa")).toMatchObject({ callSid: "CA…bbbb" });
  });

  test("a probe run that ends without finishing leaves no window in progress", () => {
    const feed = emptyFeed();
    applyEvent(feed, { type: "probe_window", incidentId: "INC-409", kind: "verify", at: 1, window: window(1) });
    applyEvent(feed, { type: "probe_progress", incidentId: "INC-409", kind: "verify", at: 2, progress: { index: 2, requests: 22, errors: 0 } });
    applyEvent(feed, note("verify_failed", { failed: 0, reason: "terminated" }));
    expect(feed.verify).toEqual({ windows: [window(1)], progress: null });
  });

  test("a probe that did not finish is written to the transcript as unfinished, not as zero windows that missed", () => {
    const feed = feedOf([note("verify_failed", { failed: 0, reason: "probe stream closed" })]);
    expect(feed.lines.at(-1)?.text).toBe("not verified · the probe did not finish · incident stays open");
    applyEvent(feed, note("verify_failed", { failed: 2 }));
    expect(feed.lines.at(-1)?.text).toBe("not verified · 2 probe windows missed the bar · incident stays open");
  });

  test("probe progress is replaced by the finished window, and each verify window marks the tape", () => {
    const feed = emptyFeed();
    applyEvent(feed, { type: "probe_progress", incidentId: "INC-409", kind: "verify", at: 1, progress: { index: 1, requests: 45, errors: 0 } });
    expect(feed.verify.progress).toEqual({ index: 1, requests: 45, errors: 0 });
    applyEvent(feed, { type: "probe_window", incidentId: "INC-409", kind: "verify", at: 2, window: window(1) });
    expect(feed.verify.progress).toBeNull();
    expect(feed.verify.windows).toHaveLength(1);
    expect(feed.marks.at(-1)).toEqual({ at: 2, kind: "win", label: "W1 0/150" });
  });

  test("a new incident starts from a clean feed", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }), out("hello", true)]);
    applyEvent(feed, { type: "incident_opened", incidentId: "INC-410", at: 9000 });
    expect(feed).toMatchObject({ incidentId: "INC-410", lines: [], calls: [], marks: [], entry: "" });
  });
});
