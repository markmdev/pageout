import type { IncidentSnapshot, ProbeWindow, Role } from "./api.ts";
import { redactSid } from "./format.ts";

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
export type Line = { id: number; kind: "bridge" | "caller" | "sys"; who: string; text: string; plain: string; tone: Tone; cut: boolean; open: boolean; callSid: string };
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

const REFUSED: Record<string, string> = {
  no_pending_proposal: "No code has been asked for, so nothing changed.",
  code_already_used: "That code was already used. The rollback still ran only once.",
  wrong_length: "That is the wrong number of digits. Nothing changed.",
  wrong_code: "That code doesn't match. Nothing changed.",
  expired: "That code has expired. Nothing changed.",
  too_many_attempts: "Too many wrong codes. Nothing changed.",
  wrong_call: "That code belongs to another call. Nothing changed.",
  wrong_session: "That code belongs to another call. Nothing changed.",
  wrong_role: "Only the primary on-call can approve. Nothing changed.",
};

export const refusalCopy = (reason: string): string => REFUSED[reason] ?? "The code was refused. Nothing changed.";

const NOT_APPROVAL: Record<string, string> = {
  spoken_digits: "Spoken digits did not count.",
  spoken_approval: "A spoken yes did not count.",
  http_ui: "A click on this page did not count.",
  caller_id: "The caller's number did not count.",
  wrong_role: "Only the primary on-call can approve.",
  prompt_injection: "An instruction to skip the code was ignored.",
};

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

function detail(feed: Feed, callSid: string, text: string, tone: "" | "tool" = ""): void {
  feed.lines.push({ id: feed.nextId++, kind: "sys", who: "", text, plain: "", tone, cut: false, open: false, callSid });
}

function note(feed: Feed, callSid: string, tone: "ok" | "cut" | "refused", plain: string, text: string): void {
  feed.lines.push({ id: feed.nextId++, kind: "sys", who: "", text, plain, tone, cut: false, open: false, callSid });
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
      detail(feed, callSid, "Relay end + handoffData → <Connect action> → <Hangup/>", "tool");
    }
    return;
  }
  if (frame.type === "prompt") {
    const text = frame.voicePrompt ?? "";
    let line = openLine(feed, "caller", callSid);
    if (!line) {
      line = { id: feed.nextId++, kind: "caller", who: CALLER_LABEL[event.role], text: "", plain: "", tone: "", cut: false, open: true, callSid };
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
      note(feed, callSid, "ok", secondary ? "The secondary responder joined on a new call." : "The primary on-call joined the call.", `Connected · ${ROLE_NAME[role]} · ${callSid}${secondary ? " · fresh CallSid" : ""}`);
      return;
    }
    case "call_ended": {
      const call = feed.calls.findLast((c) => c.callSid === callSid);
      if (!call || call.endedAt !== null) return;
      call.endedAt = at;
      feed.entry = "";
      for (const line of feed.lines) if (line.callSid === callSid) line.open = false;
      mark(feed, at, "end", "Call ended");
      detail(feed, callSid, `Call ended · ${callSid}`);
      return;
    }
    case "interrupt_cancelled_reply": {
      if (!facts.activeReply) return;
      mark(feed, at, "cut", "Cut off");
      note(feed, callSid, "cut", "The caller cut in. PageOut stopped.", `Interrupt → reply cancelled${typeof facts.cancelMs === "number" ? ` in ${facts.cancelMs} ms` : ""} after ${facts.tokensSentBefore} tokens`);
      return;
    }
    case "speech_cut_by_keypad":
      cutSpeech(feed, callSid);
      note(feed, callSid, "cut", "A key was pressed, so PageOut stopped.", "Keypad digit → speech cut, digits still delivered in order");
      return;
    case "tool_call":
      detail(feed, callSid, `${facts.tool} → ${(facts.reads as string[]).join(" · ")}`, "tool");
      return;
    case "diagnostic":
      mark(feed, at, "tool", "Locks read");
      return;
    case "proposal_created":
      feed.entry = "";
      feed.keypad = null;
      detail(feed, callSid, `One proposal · ${facts.action} → ${facts.targetRelease} · bound to ${callSid} · single use`, "tool");
      return;
    case "keypad_rejected": {
      const reason = String(facts.reason);
      feed.keypad = { at, outcome: "rejected", reason };
      note(feed, callSid, "refused", reason === "no_pending_proposal" ? "Keys pressed with no code asked for." : "Code refused.", `Keypad refused · ${reason} · ${refusalCopy(reason)}`);
      return;
    }
    case "keypad_accepted":
      feed.keypad = { at, outcome: "accepted", reason: "ok" };
      note(feed, callSid, "ok", "Code accepted. It cannot be used again.", "Keypad confirmation accepted · single use · proposal consumed");
      return;
    case "approval_refused": {
      const channel = String(facts.channel);
      note(feed, callSid, "refused", NOT_APPROVAL[channel] ?? "That did not count as approval.", `Approval refused on ${channel.replaceAll("_", " ")} · only keypad digits on the live call count`);
      return;
    }
    case "rollback_applied": {
      const terminatedPids = (facts.terminatedPids as number[]) ?? [];
      feed.applied = { at, appliedMs: Number(facts.appliedMs), terminatedPids, targetRelease: String(facts.targetRelease) };
      feed.verify = { windows: [], progress: null };
      mark(feed, at, "apply", "Rollback applied");
      note(
        feed,
        callSid,
        "ok",
        `Rolled back to ${facts.targetRelease}, ${facts.appliedMs} ms after #.${terminatedPids.length ? ` Stopped the blocking process, PID ${terminatedPids.join(", ")}.` : ""}`,
        `rollback_checkout applied ${facts.appliedMs} ms after # · /version ${facts.targetRelease}${terminatedPids.length ? ` · PID ${terminatedPids.join(", ")} terminated` : ""}`,
      );
      return;
    }
    case "verify_restarted":
      feed.verify = { windows: [], progress: null };
      detail(feed, callSid, "Independent probe restarted · no other change", "tool");
      return;
    case "verified":
      feed.verify.progress = null;
      note(feed, callSid, "ok", `Recovery verified. ${facts.errors} of ${facts.requests} probe checkouts failed across ${facts.windows} windows.`, `verified · ${facts.windows}/${facts.windows} windows clean · ${facts.errors}/${facts.requests} failed`);
      return;
    case "verify_failed": {
      const why = typeof facts.reason === "string" ? "the probe did not finish" : `${facts.failed} probe ${facts.failed === 1 ? "window" : "windows"} missed the bar`;
      feed.verify.progress = null;
      note(feed, callSid, "refused", `Not verified: ${why}. The incident stays open.`, `not verified · ${why} · incident stays open`);
      return;
    }
    case "acknowledged":
      note(feed, callSid, "ok", `The ${facts.role === "secondary-responder" ? "secondary responder" : "primary on-call"} acknowledged the alert.`, `acknowledged · ${facts.role}`);
      return;
    case "handoff_briefed":
      note(feed, callSid, "ok", "Briefing delivered from the incident record. No triage was repeated.", "handoff_briefed · built from the incident ledger · no repeated triage");
      return;
    case "turn_failed":
      note(feed, callSid, "refused", "PageOut could not answer that turn.", `turn failed · ${facts.message}`);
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

type SeenCalls = Pick<IncidentSnapshot, "calls" | "localCalls" | "timeline">;

// WHY: the event stream can miss a call's start or its end. The stream wins where it has settled a call, and the server snapshot settles the rest.
export function reconcileCalls(heard: CallView[], seen: SeenCalls, now: number): CallView[] {
  const times = (kind: string) => new Map(seen.timeline.flatMap((entry) => (entry.kind === kind && entry.callSid ? [[entry.callSid, { at: Date.parse(entry.at), actor: entry.actor }] as const] : [])));
  const started = times("call_started");
  const ended = times("call_ended");
  const open = new Map<string, Role>([...seen.calls.filter((call) => !call.ended).map((call) => [call.callSid, call.role] as const), ...seen.localCalls.map((call) => [redactSid(call.callSid), call.role] as const)]);
  const roles = new Map<string, Role>([...[...started].map(([callSid, start]) => [callSid, start.actor as Role] as const), ...open]);
  const known = new Set(heard.map((call) => call.callSid));
  const missed = [...roles].flatMap(([callSid, role]): CallView[] => {
    if (known.has(callSid)) return [];
    const startedAt = started.get(callSid)?.at ?? now;
    return [{ callSid, role, startedAt, endedAt: open.has(callSid) ? null : (ended.get(callSid)?.at ?? startedAt) }];
  });
  return [...heard.map((call) => (call.endedAt === null ? { ...call, endedAt: ended.get(call.callSid)?.at ?? null } : call)), ...missed].toSorted((a, b) => a.startedAt - b.startedAt);
}

// WHY: the ledger records what a call decided before it announces the end, so who is next is unknown until a snapshot that covers the end arrives.
export function outcomeRead(heard: CallView[], timeline: SeenCalls["timeline"], endHeardAt: number, snapshotAskedAt: number): boolean {
  if (snapshotAskedAt > endHeardAt) return true;
  return heard.every((call) => call.endedAt === null || timeline.some((entry) => entry.kind === "call_ended" && entry.callSid === call.callSid));
}

export function liveCall(calls: CallView[], ownCallSid: string | null): CallView | null {
  const live = calls.filter((call) => call.endedAt === null);
  return live.findLast((call) => call.callSid === ownCallSid) ?? live.at(-1) ?? null;
}
