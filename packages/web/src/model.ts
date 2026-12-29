import type { ProbeWindow, Role } from "./api.ts";

export type Frame = { type: string; token?: string; last?: boolean; voicePrompt?: string; digit?: string; handoffData?: string };
export type WindowProgress = { index: number; requests: number; errors: number };

export type BridgeEvent =
  | { type: "ledger"; incidentId: string }
  | { type: "incident_opened"; incidentId: string; at: number }
  | { type: "frame"; direction: "in" | "out"; callSid: string; role: Role; at: number; frame: Frame }
  | { type: "relay_note"; callSid: string; at: number; note: string; detail?: Record<string, unknown> }
  | { type: "probe_window"; incidentId: string; kind: string; at: number; window: ProbeWindow }
  | { type: "probe_progress"; incidentId: string; kind: string; at: number; progress: WindowProgress };

export type Tone = "" | "ok" | "cut" | "tool" | "refused";
export type Line = {
  id: number;
  kind: "bridge" | "caller" | "sys";
  who: string;
  text: string;
  plain: string;
  tone: Tone;
  cut: boolean;
  open: boolean;
  callSid: string;
};
export type Tok = { at: number; who: "bridge" | "caller"; n: number };
export type MarkKind = "call" | "cut" | "tool" | "dtmf" | "apply" | "win" | "end";
export type Mark = { at: number; kind: MarkKind; label: string };
export type CallView = { callSid: string; role: Role; startedAt: number; endedAt: number | null };
export type KeypadNote = { at: number; outcome: "rejected" | "accepted"; reason: string };
export type ProbeRun = { windows: ProbeWindow[]; progress: WindowProgress | null };

export type Feed = {
  incidentId: string | null;
  lines: Line[];
  toks: Tok[];
  marks: Mark[];
  calls: CallView[];
  entry: string;
  keypad: KeypadNote | null;
  applied: { at: number; appliedMs: number; terminatedPids: number[]; targetRelease: string } | null;
  baseline: ProbeRun;
  verify: ProbeRun;
  nextId: number;
};

export const ROLE_NAME: Record<Role, string> = { "primary-oncall": "Primary On-Call", "secondary-responder": "Secondary Responder" };
const CALLER_LABEL: Record<Role, string> = { "primary-oncall": "On-call", "secondary-responder": "Secondary" };
const ENTRY_LIMIT = 8;
export const CLEAR_KEY = "*";
const TOK_LIMIT = 6000;
const MARK_LIMIT = 600;

export function emptyFeed(): Feed {
  return {
    incidentId: null,
    lines: [],
    toks: [],
    marks: [],
    calls: [],
    entry: "",
    keypad: null,
    applied: null,
    baseline: { windows: [], progress: null },
    verify: { windows: [], progress: null },
    nextId: 1,
  };
}

function openLine(feed: Feed, kind: "bridge" | "caller", callSid: string): Line | undefined {
  return feed.lines.findLast((l) => l.kind === kind && l.callSid === callSid && l.open);
}

function mark(feed: Feed, at: number, kind: MarkKind, label: string): void {
  feed.marks.push({ at, kind, label });
  if (feed.marks.length > MARK_LIMIT) feed.marks.splice(0, feed.marks.length - MARK_LIMIT);
}

function tok(feed: Feed, at: number, who: Tok["who"], n: number): void {
  feed.toks.push({ at, who, n });
  if (feed.toks.length > TOK_LIMIT) feed.toks.splice(0, feed.toks.length - TOK_LIMIT);
}

function cutSpeech(feed: Feed, callSid: string): void {
  const speaking = openLine(feed, "bridge", callSid);
  if (!speaking) return;
  speaking.cut = true;
  speaking.open = false;
}

function onFrame(feed: Feed, event: Extract<BridgeEvent, { type: "frame" }>): void {
  const { frame, callSid, at } = event;
  if (event.direction === "out") {
    if (frame.type === "text") {
      const token = frame.token ?? "";
      let line = openLine(feed, "bridge", callSid);
      if (!line) {
        line = { id: feed.nextId++, kind: "bridge", who: "PageOut", text: "", plain: "", tone: "", cut: false, open: true, callSid };
        feed.lines.push(line);
      }
      line.text += token;
      if (token.trim()) tok(feed, at, "bridge", token.trim().length);
      if (frame.last) line.open = false;
    } else if (frame.type === "end") {
    }
    return;
  }
  if (frame.type === "prompt") {
    const text = frame.voicePrompt ?? "";
    let line = openLine(feed, "caller", callSid);
    if (!line) {
      line = {
        id: feed.nextId++,
        kind: "caller",
        who: CALLER_LABEL[event.role],
        text: "",
        plain: "",
        tone: "",
        cut: false,
        open: true,
        callSid,
      };
      feed.lines.push(line);
    }
    line.text = text;
    tok(feed, at, "caller", (text.split(/\s+/).at(-1) ?? "").length);
    if (frame.last) line.open = false;
  } else if (frame.type === "interrupt") {
    cutSpeech(feed, callSid);
  } else if (frame.type === "dtmf") {
    const digit = frame.digit ?? "";
    mark(feed, at, "dtmf", digit);
    feed.entry = digit === "#" || digit === CLEAR_KEY ? "" : (feed.entry + digit).slice(-ENTRY_LIMIT);
    if (digit !== "#" && feed.keypad?.outcome === "rejected") feed.keypad = null;
  }
}

function onNote(feed: Feed, event: Extract<BridgeEvent, { type: "relay_note" }>): void {
  const { callSid, at } = event;
  const facts = event.detail ?? {};
  switch (event.note) {
    case "call_started": {
      const role = facts.role as Role;
      const secondary = role === "secondary-responder";
      feed.calls.push({ callSid, role, startedAt: at, endedAt: null });
      feed.entry = "";
      mark(feed, at, "call", secondary ? "Secondary joined" : "Primary joined");
      return;
    }
    case "call_ended": {
      const call = feed.calls.findLast((c) => c.callSid === callSid);
      if (!call || call.endedAt !== null) return;
      call.endedAt = at;
      feed.entry = "";
      for (const line of feed.lines) if (line.callSid === callSid) line.open = false;
      mark(feed, at, "end", "Call ended");
      return;
    }
    case "interrupt_cancelled_reply": {
      if (!facts.activeReply) return;
      mark(feed, at, "cut", "Cut off");
      return;
    }
    case "speech_cut_by_keypad":
      cutSpeech(feed, callSid);
      return;
    case "tool_call":
      return;
    case "diagnostic":
      mark(feed, at, "tool", "Locks read");
      return;
    case "proposal_created":
      feed.entry = "";
      feed.keypad = null;
      return;
    case "keypad_rejected": {
      const reason = String(facts.reason);
      feed.keypad = { at, outcome: "rejected", reason };
      return;
    }
    case "keypad_accepted":
      feed.keypad = { at, outcome: "accepted", reason: "ok" };
      return;
    case "approval_refused": {
      return;
    }
    case "rollback_applied": {
      const terminatedPids = (facts.terminatedPids as number[]) ?? [];
      feed.applied = { at, appliedMs: Number(facts.appliedMs), terminatedPids, targetRelease: String(facts.targetRelease) };
      feed.verify = { windows: [], progress: null };
      mark(feed, at, "apply", "Rollback applied");
      return;
    }
    case "verify_restarted":
      feed.verify = { windows: [], progress: null };
      return;
    case "verified":
      feed.verify.progress = null;
      return;
    case "verify_failed": {
      feed.verify.progress = null;
      return;
    }
    case "acknowledged":
      return;
    case "handoff_briefed":
      return;
    case "turn_failed":
      return;
  }
}

export function applyEvent(feed: Feed, event: BridgeEvent): void {
  switch (event.type) {
    case "incident_opened":
      Object.assign(feed, emptyFeed(), { incidentId: event.incidentId });
      return;
    case "frame":
      return onFrame(feed, event);
    case "relay_note":
      return onNote(feed, event);
    case "probe_progress": {
      const run = event.kind === "verify" ? feed.verify : event.kind === "baseline" ? feed.baseline : null;
      if (run) run.progress = event.progress;
      return;
    }
    case "probe_window": {
      const run = event.kind === "verify" ? feed.verify : event.kind === "baseline" ? feed.baseline : null;
      if (!run) return;
      run.windows.push(event.window);
      run.progress = null;
      if (event.kind === "verify") mark(feed, event.at, "win", `W${event.window.index} ${event.window.errors}/${event.window.requests}`);
      return;
    }
    case "ledger":
      return;
  }
}

export const isProtocolDetail = (line: Line): boolean => line.kind === "sys" && (line.tone === "tool" || line.tone === "");

export function liveCall(calls: CallView[], ownCallSid: string | null): CallView | null {
  const live = calls.filter((call) => call.endedAt === null);
  return live.findLast((call) => call.callSid === ownCallSid) ?? live.at(-1) ?? null;
}
