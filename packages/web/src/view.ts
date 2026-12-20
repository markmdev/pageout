import type { Blocker, Config, ProbeWindow, ProposalView, Role, Snapshot, Stage, Standing, TransportKind } from "./api.ts";
import { ms, pct, plural, stamp, unfinishedAttempts } from "./format.ts";
import { CLEAR_KEY, liveCall, REFUSAL_COPY, type CallView, type Feed } from "./model.ts";

export type ProposalState = "none" | "pending" | "accepted" | "expired";
export type CallState = "none" | "primary" | "secondary" | "ended";

export type KeypadReveal = "hidden" | "on-demand" | "armed";

export type WindowRow = { index: number; state: "waiting" | "measuring" | "clean" | "failed" | "unmeasured"; requests: number; errors: number; sequence: string; p99Ms: number | null };

export type View = {
  stage: Stage | null;
  stageIndex: number;
  call: CallState;
  activeCall: CallView | null;
  applied: boolean;
  verified: boolean;
  verifyFailed: boolean;
  verdict: string | null;
  handoff: 0 | 1 | 2;
  nextRole: Role;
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
  hero: { big: string; caption: string; kicker: string; title: string; sub: string; severity: string; failed: string; p99: string; p99Label: string; release: string };
  card: { tag: string; tone: "idle" | "pending" | "refused" | "applied" | "expired"; rows: { label: string; value: string; kind?: "state" }[] };
  reveal: { keypad: KeypadReveal; proposal: boolean; verification: boolean; handoff: boolean };
  pad: { head: string; note: string; refused: boolean; keyed: string; overflow: boolean };
  canRestage: boolean;
};

export const handOpenedKeypadKey = (view: Pick<View, "activeCall" | "proposalView">): string | null =>
  view.activeCall ? `${view.activeCall.callSid} ${view.proposalView?.id ?? "before any proposal"}` : null;

const VERIFY_WINDOWS = 3;
const STATUS: Record<Standing["state"], string> = { open: "", applying: "", apply_failed: " · Rollback incomplete", verifying: " · Verifying", not_verified: " · Not verified", recovered: " · Resolved" };
const PROBE_AGAIN = "Say “verify” on the call to probe again.";
const NOTE_LIFETIME_MS = 6000;
const BOUND_CALL: Record<TransportKind, string> = { twilio: "the bound Twilio Conversation Relay call", local: "the bound simulated Conversation Relay call" };

const PICKUP = "The primary on-call is away from the laptop. Pick up the way they would: by phone.";

export function pickupNote(config: Pick<Config, "transport" | "phoneNumber">): string {
  if (config.transport === "local") return `${PICKUP} Here the phone is simulated: typed Relay frames, no audio.`;
  if (config.phoneNumber) return PICKUP;
  return `${PICKUP} Here the phone is this browser tab: the Twilio Voice JS SDK places a real call and Twilio Conversation Relay carries it to the bridge. This deployment has no phone number.`;
}

export const approvalBoundary = (transport: TransportKind): string =>
  `Spoken words can be faked or carry a prompt injection, so they approve nothing. Only single-use DTMF keypad digits on ${BOUND_CALL[transport]} can trigger the one allowlisted sandbox rollback.`;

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

function verifyRows(feed: Feed, snapshot: Snapshot, applied: boolean): WindowRow[] {
  const judged = snapshot.standing.verification;
  const recorded = judged && judged.outcome !== "interrupted" ? (snapshot.receipts.find((r) => r.receipt.id === judged.receiptId)?.receipt.windows ?? []) : [];
  const done = feed.verify.windows.length || feed.verify.progress ? feed.verify.windows : recorded;
  const progress = feed.verify.progress;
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

export function deriveView(snapshot: Snapshot, feed: Feed, config: Config, now: number, ownCallSid: string | null): View {
  const incident = snapshot.incident;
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
  const activeCall = liveCall(feed, ownCallSid);
  const call: CallState = activeCall ? (activeCall.role === "primary-oncall" ? "primary" : "secondary") : feed.calls.length ? "ended" : "none";
  const handoff = stage === "handed_off" ? 2 : verified && snapshot.timeline.some((t) => t.kind === "handoff_prepared") ? 1 : 0;

  const appliedEntry = snapshot.timeline.findLast((t) => t.kind === "rollback_applied");
  const appliedMs = feed.applied?.appliedMs ?? (typeof appliedEntry?.detail.appliedMs === "number" ? appliedEntry.detail.appliedMs : null);
  const terminatedPids = feed.applied?.terminatedPids ?? ((appliedEntry?.detail.terminatedPids as number[] | undefined) ?? []);

  const baseline = snapshot.receipts.findLast((r) => r.kind === "baseline")?.receipt.windows[0] ?? null;
  const baselineProgress = baseline || applied ? null : feed.baseline.progress;
  const windows = verifyRows(feed, snapshot, applied);
  const measured = windows.filter((w) => w.state !== "waiting" && w.state !== "unmeasured");
  const finished = windows.filter((w) => w.p99Ms !== null);
  const verifyTotals = {
    requests: measured.reduce((n, w) => n + w.requests, 0),
    errors: measured.reduce((n, w) => n + w.errors, 0),
    worstP99Ms: finished.length ? Math.max(...finished.map((w) => w.p99Ms!)) : null,
  };

  const traffic = snapshot.traffic;
  const hero = {
    big: applied ? (verifyTotals.requests ? pct(verifyTotals.errors / verifyTotals.requests) : "—") : baseline ? pct(baseline.errorRate) : pct(traffic.errorRate),
    caption: applied ? (interrupted && !verifyTotals.requests ? "no probe result since the rollback" : "of probe checkouts fail since the rollback") : baseline ? (applyFailed ? "of checkouts failed before the rollback" : "of checkouts failed in the no-action baseline") : "of storefront checkouts fail · last 10 s",
    kicker: verified
      ? `Independent probe · ${VERIFY_WINDOWS} × ${Math.round(config.probe.windowMs / 1000)} s · uncached`
      : verifyFailed
        ? `Independent probe · ${interrupted ? "did not finish" : "missed the bar"}`
        : applied
          ? "Independent probe · measuring"
          : baseline
            ? "No-action baseline · independent probe"
            : `Baseline probe measuring${baselineProgress ? ` · ${baselineProgress.requests} requests` : ""}`,
    title: verified ? "Recovered, verified from outside" : verifyFailed ? "Rolled back, not verified yet" : applied ? "Rolled back, verifying from outside" : applyFailed ? "Rollback did not complete" : "Checkout is failing",
    sub: !incident
      ? ""
      : verified
        ? `${plural(verifyTotals.errors, "failure")} in ${verifyTotals.requests} checkouts across ${VERIFY_WINDOWS} probe windows, after one keypad-confirmed sandbox rollback.`
        : verifyFailed
          ? interrupted
            ? `The probe stopped before it finished, so recovery is unknown. ${PROBE_AGAIN}`
            : missed.length
              ? `${plural(missed.length, "probe window")} missed the bar (${missed[0]!.text}). ${PROBE_AGAIN}`
              : `Recovery is not verified. ${PROBE_AGAIN}`
          : applied
            ? `Release switched ${appliedMs ?? "—"} ms after the keypad confirmation. Probe window ${Math.min(VERIFY_WINDOWS, finished.length + 1)} of ${VERIFY_WINDOWS} is measuring.`
            : applyFailed
              ? `The keypad code was accepted once, but the rollback did not complete. /version reports ${snapshot.liveRelease.release}. Nothing is verified.`
              : `Since ${incident.suspectRelease ?? "the last release"} went out. Alert ingested ${stamp(incident.openedAt)} by signed webhook.`,
    severity: `${(incident?.severity ?? "").toUpperCase()}${STATUS[standing.state]}`,
    failed: applied ? (verifyTotals.requests ? `${verifyTotals.errors}/${verifyTotals.requests}` : "—") : baseline ? `${baseline.errors}/${baseline.requests}` : `${traffic.errors}/${traffic.requests}`,
    p99: applied ? (verifyTotals.worstP99Ms !== null ? ms(verifyTotals.worstP99Ms) : verifyFailed ? "—" : "measuring") : baseline ? ms(baseline.p99Ms) : ms(traffic.p99Ms),
    p99Label: applied ? "Worst window p99" : "p99",
    release: snapshot.liveRelease.release,
  };

  const recentNote = feed.keypad && now - feed.keypad.at < NOTE_LIFETIME_MS ? feed.keypad : null;
  const refusedNote = feed.keypad?.outcome === "rejected" ? feed.keypad : null;
  const bound = proposalView ? `${proposalView.callSid} · single use` : "";
  const ttlMs = proposal === "pending" && proposalView ? Math.max(0, Date.parse(proposalView.expiresAt) - now) : 0;
  const overflow = feed.entry.length > config.codeLength;
  const keyed = `${feed.entry.length} of ${config.codeLength} keyed${overflow ? ` — press ${CLEAR_KEY} to clear` : ""}`;
  const card: View["card"] = applied
    ? {
        tag: "applied",
        tone: "applied",
        rows: [
          { label: "Confirmation", value: `accepted once · applied ${appliedMs ?? "—"} ms after #`, kind: "state" },
          { label: "Actuations", value: `exactly ${snapshot.actuations.completed}${unfinishedAttempts(snapshot.actuations)}${terminatedPids.length ? ` · PID ${terminatedPids.join(", ")} terminated` : ""}` },
        ],
      }
    : applyFailed
      ? {
          tag: "incomplete",
          tone: "refused",
          rows: [
            { label: "Confirmation", value: "accepted once · rollback did not complete", kind: "state" },
            { label: "Actuations", value: `${plural(snapshot.actuations.completed, "actuation")}${unfinishedAttempts(snapshot.actuations)}` },
            { label: "Release on /version", value: snapshot.liveRelease.release },
          ],
        }
      : proposal === "accepted"
      ? { tag: "confirmed", tone: "applied", rows: [{ label: "Confirmation", value: "accepted on the call · applying", kind: "state" }, { label: "Bound to", value: bound }] }
      : proposal === "pending"
        ? {
            tag: "awaiting keypad",
            tone: refusedNote ? "refused" : "pending",
            rows: [
              refusedNote
                ? { label: "Confirmation", value: `refused: ${refusedNote.reason} · nothing changed`, kind: "state" }
                : { label: "Confirmation", value: `awaiting keypad · ${keyed}`, kind: "state" },
              { label: "Bound to", value: bound },
            ],
          }
        : proposal === "expired"
          ? { tag: "expired", tone: "expired", rows: [{ label: "Confirmation", value: "expired unconfirmed · nothing changed", kind: "state" }, { label: "To retry", value: "say “roll back” for a new code" }] }
          : { tag: "sandbox", tone: "idle", rows: [{ label: "Confirmation", value: "not proposed", kind: "state" }, { label: "Applies only by", value: "keypad digits on the live call" }] };

  const pad: View["pad"] = {
    head: proposal === "pending" ? "Confirm the rollback" : proposal === "accepted" ? "Accepted once · consumed" : "Out-of-band keypad confirmation",
    keyed,
    overflow,
    note:
      recentNote?.outcome === "rejected"
        ? (REFUSAL_COPY[recentNote.reason] ?? `${recentNote.reason} · nothing changed`)
        : overflow
          ? `${keyed}. The bridge refuses anything but ${config.codeLength} digits.`
          : proposal === "pending"
          ? "Confirms this one proposal on this call. Not identity, not a second factor."
          : proposal === "accepted"
            ? "Single use. A replayed code is refused."
            : "Digits change nothing without a pending proposal.",
    refused: recentNote?.outcome === "rejected" || overflow,
  };

  return {
    stage,
    stageIndex: stage ? stageIndex(stage, locks !== null) : 0,
    call,
    activeCall,
    applied,
    verified,
    verifyFailed,
    verdict,
    handoff,
    nextRole: handoff === 1 ? "secondary-responder" : "primary-oncall",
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
    card,
    pad,
    reveal: {
      keypad: proposal === "pending" || (proposal === "accepted" && standing.state === "applying") ? "armed" : activeCall ? "on-demand" : "hidden",
      proposal: proposal !== "none" || applied,
      verification: applied,
      handoff: verified,
    },
    canRestage: !activeCall && standing.canRestage,
  };
}
