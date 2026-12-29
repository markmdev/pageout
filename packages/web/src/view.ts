import type { Blocker, Config, ProbeWindow, ProposalView, Role, IncidentSnapshot, Stage } from "./api.ts";
import { plural } from "./format.ts";
import { briefedAt, heroCopy, type HeroCopy } from "./incidentCopy.ts";
import { CLEAR_KEY, liveCall, reconcileCalls, refusalCopy, type CallView, type Feed } from "./model.ts";

export type ProposalState = "none" | "pending" | "accepted" | "expired";
export type CallState = "none" | "primary" | "secondary" | "ended";

export type KeypadReveal = "hidden" | "on-demand" | "armed";

export type WindowRow = { index: number; state: "waiting" | "measuring" | "clean" | "failed" | "unmeasured"; requests: number; errors: number; sequence: string; p99Ms: number | null };

export type View = {
  stage: Stage | null;
  stageIndex: number;
  call: CallState;
  runbook: boolean;
  activeCall: CallView | null;
  applied: boolean;
  verified: boolean;
  verifyFailed: boolean;
  verdict: string | null;
  handoff: 0 | 1 | 2;
  nextRole: Role | null;
  locks: { blocker: Blocker; waiting: number } | null;
  proposal: ProposalState;
  proposalView: ProposalView | null;
  ttlMs: number;
  appliedMs: number | null;
  terminatedPids: number[];
  baseline: ProbeWindow | null;
  baselineProgress: { requests: number; errors: number } | null;
  windows: WindowRow[];
  verifyTotals: { requests: number; errors: number; worstP99Ms: number | null };
  hero: HeroCopy;
  approval: string;
  card: { tone: "idle" | "pending" | "refused" | "applied" | "expired" };
  reveal: { keypad: KeypadReveal; proposal: boolean; verification: boolean; handoff: boolean };
  pad: { head: string; hint: string; refused: boolean; keyed: string; overflow: boolean };
  canRestage: boolean;
};

export const handOpenedKeypadKey = (view: Pick<View, "activeCall" | "proposalView">): string | null =>
  view.activeCall ? `${view.activeCall.callSid} ${view.proposalView?.id ?? "before any proposal"}` : null;

const VERIFY_WINDOWS = 3;
const NOTE_LIFETIME_MS = 6000;

function stageIndex(stage: Stage, locksRead: boolean): number {
  switch (stage) {
    case "ingested":
      return 1;
    case "diagnosing":
      return locksRead ? 2 : 1;
    case "proposed":
      return 3;
    case "confirmed":
    case "applying":
    case "apply_failed":
      return 4;
    case "verifying":
    case "verify_failed":
      return 5;
    case "resolved":
      return 6;
    case "handed_off":
      return 7;
  }
}

function proposalState(proposal: ProposalView | null, now: number): ProposalState {
  if (!proposal) return "none";
  if (proposal.status === "pending") return Date.parse(proposal.expiresAt) > now ? "pending" : "expired";
  if (proposal.status === "consumed") return "accepted";
  if (proposal.status === "expired") return "expired";
  return "none";
}

function verificationWindows(snapshot: IncidentSnapshot): ProbeWindow[] {
  const judged = snapshot.standing.verification;
  return judged && judged.outcome !== "interrupted" ? (snapshot.receipts.find((r) => r.receipt.id === judged.receiptId)?.receipt.windows ?? []) : [];
}

function verifyRows(feed: Feed, snapshot: IncidentSnapshot, applied: boolean, recorded: ProbeWindow[]): WindowRow[] {
  const judged = snapshot.standing.verification;
  const done = recorded.length ? recorded : feed.verify.windows;
  const progress = judged ? null : feed.verify.progress;
  const stopped = judged?.outcome === "interrupted";
  return Array.from({ length: VERIFY_WINDOWS }, (_, i) => {
    const index = i + 1;
    const window = done.find((w) => w.index === index);
    if (window) return { index, state: window.passed ? "clean" : "failed", requests: window.requests, errors: window.errors, sequence: window.sequence, p99Ms: window.p99Ms };
    if (stopped) return { index, state: "unmeasured", requests: 0, errors: 0, sequence: "", p99Ms: null };
    if (progress?.index === index) return { index, state: "measuring", requests: progress.requests, errors: progress.errors, sequence: "", p99Ms: null };
    const measuring = applied && snapshot.incident?.stage === "verifying" && !progress && done.length === i;
    return { index, state: measuring ? "measuring" : "waiting", requests: 0, errors: 0, sequence: "", p99Ms: null };
  });
}

// WHY: hearing the briefing only completes the handoff made before it. A primary who hands off again needs the secondary again.
export function handoffOf(snapshot: Pick<IncidentSnapshot, "incident" | "timeline" | "runbook">, verified: boolean): 0 | 1 | 2 {
  if (snapshot.incident.stage === "handed_off") return 2;
  const prepared = snapshot.timeline.findLastIndex((entry) => entry.kind === "handoff_prepared");
  if (prepared < 0 || (snapshot.runbook !== null && !verified)) return 0;
  return snapshot.timeline.findLastIndex((entry) => entry.kind === "handoff_briefed") > prepared ? 2 : 1;
}

export function deriveView(snapshot: IncidentSnapshot, feed: Feed, config: Config, now: number, ownCallSid: string | null, lastCallRead = true): View {
  const incident = snapshot.incident;
  const runbook = snapshot.runbook !== null;
  const stage = incident?.stage ?? null;
  const standing = snapshot.standing;
  const applied = standing.state === "verifying" || standing.state === "not_verified" || standing.state === "recovered";
  const verified = standing.state === "recovered";
  const verifyFailed = standing.state === "not_verified";
  const applyFailed = standing.state === "apply_failed";
  const missed = standing.verification?.outcome === "missed" ? standing.verification.missed : [];
  const interrupted = standing.verification?.outcome === "interrupted";
  const verdict = !verifyFailed
    ? null
    : interrupted
      ? "probe did not finish · recovery unknown"
      : missed.length
        ? `${plural(missed.length, "window")} missed the bar · ${missed.map((m) => `window ${m.window}: ${m.text}`).join(" · ")}`
        : null;
  const diagnostic = snapshot.timeline.findLast((t) => t.kind === "diagnostic" && ((t.detail.snapshot as { blockers?: Blocker[] } | undefined)?.blockers?.length ?? 0) > 0);
  const lockSnapshot = diagnostic?.detail.snapshot as { blockers: Blocker[]; waitingTotal: number } | undefined;
  const locks = lockSnapshot ? { blocker: lockSnapshot.blockers[0]!, waiting: lockSnapshot.waitingTotal } : null;
  const proposalView = snapshot.proposals.at(-1) ?? null;
  const proposal = proposalState(proposalView, now);
  const calls = reconcileCalls(feed.calls, snapshot, now);
  const activeCall = liveCall(calls, ownCallSid);
  const call: CallState = activeCall ? (activeCall.role === "primary-oncall" ? "primary" : "secondary") : calls.length ? "ended" : "none";
  const handoff = handoffOf(snapshot, verified);
  const codeLength = config.codeLength;

  const appliedEntry = snapshot.timeline.findLast((t) => t.kind === "rollback_applied");
  const appliedMs = feed.applied?.appliedMs ?? (typeof appliedEntry?.detail.appliedMs === "number" ? appliedEntry.detail.appliedMs : null);
  const terminatedPids = feed.applied?.terminatedPids ?? ((appliedEntry?.detail.terminatedPids as number[] | undefined) ?? []);

  const baseline = snapshot.receipts.findLast((r) => r.kind === "baseline")?.receipt.windows[0] ?? null;
  const baselineProgress = !runbook || baseline || applied ? null : feed.baseline.progress;
  const recorded = verificationWindows(snapshot);
  const windows = runbook ? verifyRows(feed, snapshot, applied, recorded) : [];
  const measured = windows.filter((w) => w.state !== "waiting" && w.state !== "unmeasured");
  const finished = windows.filter((w) => w.p99Ms !== null);
  const verifyTotals = {
    requests: measured.reduce((n, w) => n + w.requests, 0),
    errors: measured.reduce((n, w) => n + w.errors, 0),
    worstP99Ms: finished.length ? Math.max(...finished.map((w) => w.p99Ms!)) : null,
  };

  const hero = heroCopy({
    incident,
    standing: standing.state,
    interrupted,
    missed,
    baseline,
    baselineProgress,
    verifyTotals,
    windows: VERIFY_WINDOWS,
    windowsFinished: finished.length,
    windowMs: config.probe?.windowMs ?? 0,
    appliedMs,
    traffic: snapshot.traffic,
    liveRelease: snapshot.liveRelease?.release ?? recorded.at(-1)?.releaseAfter ?? (applied ? incident.targetRelease : null),
    briefedAt: briefedAt(snapshot),
  });

  const recentNote = feed.keypad && now - feed.keypad.at < NOTE_LIFETIME_MS ? feed.keypad : null;
  const refusedNote = feed.keypad?.outcome === "rejected" ? feed.keypad : null;
  const ttlMs = proposal === "pending" && proposalView ? Math.max(0, Date.parse(proposalView.expiresAt) - now) : 0;
  const overflow = feed.entry.length > codeLength;
  const keyed = `${feed.entry.length} of ${codeLength} keyed${overflow ? ` — press ${CLEAR_KEY} to clear` : ""}`;
  const tone: View["card"]["tone"] = applyFailed ? "refused"
    : applied || proposal === "accepted" ? "applied"
    : proposal === "pending" ? (refusedNote ? "refused" : "pending")
    : proposal === "expired" ? "expired"
    : "idle";

  const unfinished = snapshot.actuations.attempts - snapshot.actuations.completed;
  const approval = applied
    ? `Approved once on the keypad. Rolled back ${appliedMs ?? "—"} ms after #.${unfinished > 0 ? ` ${plural(unfinished, "attempt")} did not complete.` : ""}`
    : applyFailed
      ? incident.superseded ? "The rollback did not complete." : `The code was accepted, but the rollback did not complete. The live release is ${hero.release}.`
      : proposal === "accepted"
        ? "Code accepted. Rolling back now."
        : proposal === "pending"
          ? refusedNote
            ? refusalCopy(refusedNote.reason)
            : overflow
              ? `Too many digits keyed. Press ${CLEAR_KEY} to clear.`
              : `Ready for the code. ${feed.entry.length} of ${codeLength} digits keyed.`
          : proposal === "expired"
            ? "The code expired before it was keyed. Nothing changed. Say “roll back” for a new one."
            : "";

  const pad: View["pad"] = {
    head: proposal === "pending" ? "Confirm the rollback" : proposal === "accepted" ? "Code accepted" : "Phone keypad",
    keyed,
    overflow,
    hint:
      recentNote?.outcome === "rejected" && proposal !== "pending"
        ? refusalCopy(recentNote.reason)
        : overflow
          ? `Too many digits. Press ${CLEAR_KEY} to clear, then key the ${codeLength}-digit code.`
          : proposal === "none" || proposal === "expired"
            ? "No code has been asked for yet."
            : "",
    refused: recentNote?.outcome === "rejected" || overflow,
  };

  return {
    stage,
    stageIndex: stage ? stageIndex(stage, locks !== null) : 0,
    call,
    runbook,
    activeCall,
    applied,
    verified,
    verifyFailed,
    verdict,
    handoff,
    nextRole: !lastCallRead || handoff === 2 ? null : handoff === 1 ? "secondary-responder" : "primary-oncall",
    locks,
    proposal,
    proposalView,
    ttlMs,
    appliedMs,
    terminatedPids,
    baseline,
    baselineProgress,
    windows,
    verifyTotals,
    hero,
    approval,
    card: { tone },
    pad,
    reveal: {
      keypad: proposal === "pending" || (proposal === "accepted" && standing.state === "applying") ? "armed" : activeCall && runbook ? "on-demand" : "hidden",
      proposal: proposal !== "none" || applied,
      verification: applied,
      handoff: verified,
    },
    canRestage: !activeCall && standing.canRestage,
  };
}
