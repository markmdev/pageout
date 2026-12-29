import { describe, expect, test } from "vitest";
import { applyEvent, emptyFeed, callFor, type BridgeEvent, type Feed } from "./model.ts";

const SID = "CA…2397";
const out = (token: string, last = false, at = 1000): Extract<BridgeEvent, { type: "frame" }> => ({
  type: "frame",
  direction: "out",
  callSid: SID,
  role: "primary-oncall",
  at,
  frame: { type: "text", token, last },
});
const heard = (frame: Record<string, unknown> & { type: string }, at = 2000): BridgeEvent => ({
  type: "frame",
  direction: "in",
  callSid: SID,
  role: "primary-oncall",
  at,
  frame,
});
const note = (name: string, detail: Record<string, unknown> = {}, at = 3000, callSid = SID): BridgeEvent => ({
  type: "relay_note",
  callSid,
  at,
  note: name,
  detail,
});

function feedOf(events: BridgeEvent[]): Feed {
  const feed = emptyFeed();
  for (const event of events) applyEvent(feed, event);
  return feed;
}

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
    const spoken = feed.lines;
    expect(spoken.map((l) => [l.kind, l.text, l.open])).toEqual([
      ["bridge", "I propose rolling ", false],
      ["caller", "Hold on — check the Postgres locks before rolling back", false],
      ["bridge", "Checking the Postgres locks.", false],
    ]);
  });

  test("a keypad interruption ends the current utterance before another begins", () => {
    const feed = feedOf([out("Checking"), note("speech_cut_by_keypad"), out("Done", true)]);
    expect(feed.lines.map((l) => [l.text, l.open])).toEqual([
      ["Checking", false],
      ["Done", false],
    ]);
  });

  test("a new incident clears the previous conversation", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }), out("Hello", true)]);
    applyEvent(feed, { type: "incident_opened", incidentId: "INC-410", at: 9000 });
    expect(feed).toEqual(emptyFeed());
  });
});

describe("keypad", () => {
  test.each(["*", "#"])("%s clears the count", (digit) => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }), heard({ type: "dtmf", digit: "•" })]);
    expect(feed.calls[0]?.digitCount).toBe(1);
    applyEvent(feed, heard({ type: "dtmf", digit }));
    expect(feed.calls[0]?.digitCount).toBe(0);
  });
  test("a new proposal clears previous presses", () => {
    const feed = feedOf([note("call_started", { role: "primary-oncall" }), heard({ type: "dtmf", digit: "•" }), note("proposal_created")]);
    expect(feed.calls[0]?.digitCount).toBe(0);
  });
});
describe("overlapping calls", () => {
  const second = "CA…2222";
  const join = [note("call_started", { role: "primary-oncall" }), note("call_started", { role: "secondary-responder" }, 4200, second)];
  test("a second responder joining and leaving never takes over the browser's call", () => {
    const feed = feedOf(join);
    expect(callFor(feed, SID)).toMatchObject({ role: "primary-oncall", startedAt: 3000 });
    applyEvent(feed, note("call_ended", {}, 5000, second));
    expect(callFor(feed, SID)?.endedAt).toBeNull();
    expect(callFor(feed, second)?.endedAt).toBe(5000);
  });
  test("a caller who hung up does not inherit someone else's active call", () => {
    const feed = feedOf([...join, note("call_ended")]);
    expect(callFor(feed, SID)?.endedAt).toBe(3000);
    expect(callFor(feed, second)?.endedAt).toBeNull();
  });
  test("partial transcripts remain separate between callers", () => {
    const feed = feedOf([...join, out("hello"), { ...out("other"), callSid: second }, out(" again", true)]);
    expect(feed.lines.map((l) => l.text)).toEqual(["hello again", "other"]);
  });
});
test("the keypad display counts presses independently for each call", () => {
  const events = [
    note("call_started", { role: "primary-oncall" }),
    heard({ type: "dtmf", digit: "9" }),
    note("call_started", { role: "secondary-responder" }, 3200, "CA…2222"),
  ];
  const feed = feedOf(events);
  expect(feed.calls[0]).toMatchObject({ digitCount: 1 });
  expect(feed.calls[1]).toMatchObject({ digitCount: 0 });
  for (const digit of ["4", "5"]) {
    applyEvent(feed, {
      type: "frame",
      direction: "in",
      callSid: "CA…2222",
      role: "secondary-responder",
      at: 3500,
      frame: { type: "dtmf", digit },
    });
  }
  expect(feed.calls[1]?.digitCount).toBe(2);
  expect(feed.calls[0]?.digitCount).toBe(1);
});
