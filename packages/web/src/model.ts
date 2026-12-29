import type { Role } from "./api.ts";

type Frame = { type: string; token?: string; last?: boolean; voicePrompt?: string; digit?: string };
export type BridgeEvent =
  | { type: "ledger" | "incident_opened"; incidentId: string; at: number }
  | { type: "frame"; direction: "in" | "out"; callSid: string; role: Role; at: number; frame: Frame }
  | { type: "relay_note"; callSid: string; at: number; note: string; detail?: Record<string, unknown> };

type Line = { id: number; kind: "bridge" | "caller"; text: string; open: boolean; callSid: string };
type CallView = { callSid: string; role: Role; startedAt: number; endedAt: number | null; digitCount: number };
export type Feed = { lines: Line[]; calls: CallView[]; marks: { kind: "dtmf"; label: string }[] };
export function emptyFeed(): Feed {
  return { lines: [], calls: [], marks: [] };
}

export function applyEvent(feed: Feed, event: BridgeEvent) {
  if (event.type === "incident_opened") {
    Object.assign(feed, emptyFeed());
    return;
  }
  if (event.type !== "frame" && event.type !== "relay_note") return;
  const { callSid } = event;
  const call = callFor(feed, callSid);
  const closeSpeech = () => {
    const speech = feed.lines.findLast((line) => line.callSid === callSid && line.open && line.kind === "bridge");
    if (speech) speech.open = false;
  };
  if (event.type === "relay_note") {
    if (event.note === "call_started")
      feed.calls.push({ callSid, role: event.detail?.role as Role, startedAt: event.at, endedAt: null, digitCount: 0 });
    if (event.note === "speech_cut_by_keypad") closeSpeech();
    if (call && event.note === "proposal_created") call.digitCount = 0;
    if (call && event.note === "call_ended" && !call.endedAt) {
      call.endedAt = event.at;
      call.digitCount = 0;
      for (const line of feed.lines) if (line.callSid === callSid) line.open = false;
    }
    return;
  }
  const { frame } = event;
  if (frame.type === "dtmf") {
    feed.marks.push({ kind: "dtmf", label: frame.digit ?? "" });
    if (!call) return;
    call.digitCount = frame.digit === "#" || frame.digit === "*" ? 0 : Math.min(8, call.digitCount + 1);
    return;
  }
  if (frame.type === "interrupt") return closeSpeech();
  if (frame.type !== "text" && frame.type !== "prompt") return;
  const kind = frame.type === "text" ? "bridge" : "caller";
  let line = feed.lines.findLast((l) => l.callSid === callSid && l.open && l.kind === kind);
  if (!line) {
    line = { id: feed.lines.length, kind, text: "", open: true, callSid };
    feed.lines.push(line);
  }
  line.text = kind === "bridge" ? line.text + (frame.token ?? "") : (frame.voicePrompt ?? "");
  line.open = !frame.last;
}

export function callFor(feed: Feed, sid: string) {
  return feed.calls.findLast((c) => c.callSid === sid);
}
