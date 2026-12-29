import type { Incident, IncidentSnapshot, MissedWindow, ProbeWindow, RecordedRun, Role, Snapshot, Standing, TrafficStats, TransportKind } from "./api.ts";
import { ms, pct, plural, stamp } from "./format.ts";


export type HeroCopy = {
  id: string;
  service: string;
  big: string;
  caption: string;
  kicker: string | null;
  title: string;
  sub: string;
  severity: string;
  resolved: boolean;
  failed: string;
  p99: string;
  p99Label: string;
  release: string;
  measured: boolean;
  openedAt: string | null;
  resolvedAt: string | null;
};

export type HeroFacts = {
  incident: Incident | null;
  standing: Standing["state"];
  interrupted: boolean;
  missed: MissedWindow[];
  baseline: ProbeWindow | null;
  baselineProgress: { requests: number; errors: number } | null;
  verifyTotals: { requests: number; errors: number; worstP99Ms: number | null };
  windows: number;
  windowsFinished: number;
  windowMs: number;
  appliedMs: number | null;
  traffic: TrafficStats | null;
  liveRelease: string | null;
  briefedAt: string | null;
};

const RESOLVED = " · Resolved";
const STATUS: Record<Standing["state"], string> = { open: "", applying: "", apply_failed: " · Rollback incomplete", verifying: " · Verifying", not_verified: " · Not verified", recovered: RESOLVED };
const PROBE_AGAIN = "Say “verify” on the call to probe again.";
export const UNMEASURED = "—";

export const LIVE_RELEASE = "Live release";
export const KEYPAD_RULE = "Key the code, then # to approve. Spoken approval is ignored.";

export function heroCopy(facts: HeroFacts): HeroCopy {
  const { incident, standing, interrupted, missed, baseline, baselineProgress, verifyTotals, windows, traffic } = facts;
  const applied = standing === "verifying" || standing === "not_verified" || standing === "recovered";
  const verified = standing === "recovered";
  const verifyFailed = standing === "not_verified";
  const applyFailed = standing === "apply_failed";
  const handedOff = incident?.stage === "handed_off";
  const resolved = verified;
  const retry = incident?.superseded ? "A newer checkout incident has opened." : PROBE_AGAIN;
  const measured = applied || baseline !== null || traffic !== null;
  const liveRelease = facts.liveRelease ?? UNMEASURED;
  return {
    id: incident?.id ?? "",
    service: incident?.service ?? "",
    big: applied ? (verifyTotals.requests ? pct(verifyTotals.errors / verifyTotals.requests) : UNMEASURED) : baseline ? pct(baseline.errorRate) : traffic ? pct(traffic.errorRate) : UNMEASURED,
    caption: applied
      ? interrupted && !verifyTotals.requests
        ? "no probe result since the rollback"
        : "of probe checkouts fail since the rollback"
      : baseline
        ? applyFailed
          ? "of checkouts failed before the rollback"
          : "of checkouts were failing when the alert opened"
        : "of storefront checkouts fail · last 10 s",
    kicker: verified
      ? `Independent probe · ${windows} × ${Math.round(facts.windowMs / 1000)} s · uncached`
      : verifyFailed
        ? `Independent probe · ${interrupted ? "did not finish" : "missed the bar"}`
        : applied
          ? "Independent probe · measuring"
          : baseline || !traffic
            ? null
            : `Measuring the failure rate${baselineProgress ? ` · ${plural(baselineProgress.requests, "checkout")} so far` : ""}`,
    title: verified
      ? "Recovered, verified from outside"
      : verifyFailed
        ? "Rolled back, not verified yet"
        : applied
          ? "Rolled back, verifying from outside"
          : applyFailed
            ? "Rollback did not complete"
            : measured
              ? "Checkout is failing"
              : (incident?.title ?? ""),
    sub: !incident
      ? ""
      : verified
        ? `${plural(verifyTotals.errors, "failure")} in ${verifyTotals.requests} checkouts across ${windows} probe windows, after one keypad-confirmed sandbox rollback.`
        : verifyFailed
          ? interrupted
            ? `The probe stopped before it finished, so recovery is unknown. ${retry}`
            : missed.length
              ? `${plural(missed.length, "probe window")} missed the bar (${missed[0]!.text}). ${retry}`
              : `Recovery is not verified. ${retry}`
          : applied
            ? `Release switched ${facts.appliedMs ?? UNMEASURED} ms after the keypad confirmation. Probe window ${Math.min(windows, facts.windowsFinished + 1)} of ${windows} is measuring.`
            : applyFailed
              ? incident.superseded ? "The rollback did not complete. Recovery was never verified." : `The keypad code was accepted once, but the rollback did not complete. The live release is ${liveRelease}. Nothing is verified.`
              : measured
                ? `Failing since ${incident.suspectRelease ?? "the last release"} went out. Alert opened ${stamp(incident.openedAt)}.`
                : `Alert opened ${stamp(incident.openedAt)}.`,
    severity: `${(incident?.severity ?? "").toUpperCase()}${handedOff ? " · Handed off" : STATUS[standing]}`,
    resolved,
    failed: applied ? (verifyTotals.requests ? `${verifyTotals.errors}/${verifyTotals.requests}` : UNMEASURED) : baseline ? `${baseline.errors}/${baseline.requests}` : traffic ? `${traffic.errors}/${traffic.requests}` : UNMEASURED,
    p99: applied ? (verifyTotals.worstP99Ms !== null ? ms(verifyTotals.worstP99Ms) : verifyFailed ? UNMEASURED : "measuring") : baseline ? ms(baseline.p99Ms) : traffic ? ms(traffic.p99Ms) : UNMEASURED,
    p99Label: applied ? "Worst window p99" : baseline ? "Opening p99" : "p99",
    release: liveRelease,
    measured,
    openedAt: incident?.openedAt ?? null,
    resolvedAt: handedOff ? facts.briefedAt ?? incident.resolvedAt : incident?.resolvedAt ?? null,
  };
}

export const briefedAt = (snapshot: Pick<IncidentSnapshot, "timeline">): string | null => snapshot.timeline.findLast((entry) => entry.kind === "handoff_briefed")?.at ?? null;

export type PlainSnapshot = Extract<IncidentSnapshot, { runbook: null }>;

export function plainHeroCopy(snapshot: PlainSnapshot): HeroCopy {
  const run = snapshot.recorded?.receipt ?? null;
  const verification = snapshot.standing.verification;
  const windows = run?.verify?.windows ?? [];
  return heroCopy({
    incident: snapshot.incident,
    standing: snapshot.standing.state,
    interrupted: verification?.outcome === "interrupted",
    missed: verification?.outcome === "missed" ? verification.missed : [],
    baseline: run?.baseline?.windows[0] ?? null,
    baselineProgress: null,
    verifyTotals: {
      requests: windows.reduce((n, w) => n + w.requests, 0),
      errors: windows.reduce((n, w) => n + w.errors, 0),
      worstP99Ms: windows.length ? Math.max(...windows.map((w) => w.p99Ms)) : null,
    },
    windows: windows.length,
    windowsFinished: windows.length,
    windowMs: run?.probe?.windowMs ?? 0,
    appliedMs: run?.rollback?.keypadToAppliedMs ?? null,
    traffic: null,
    liveRelease: run?.liveRelease ?? null,
    briefedAt: briefedAt(snapshot),
  });
}

export function openFor(openedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(openedAt)) / 60_000);
  if (minutes < 1) return "Opened just now";
  if (minutes < 60) return `Open ${minutes} min`;
  if (minutes < 48 * 60) return `Open ${Math.floor(minutes / 60)} h`;
  return `Open ${Math.floor(minutes / (24 * 60))} d`;
}

const RESPONDER: Record<Role, string> = { "primary-oncall": "Primary", "secondary-responder": "Secondary" };
const BRIDGE = "PageOut";

export type AnySnapshot = Snapshot | IncidentSnapshot;
type RunbookName = NonNullable<IncidentSnapshot["runbook"]>;

export const recordedRun = (snapshot: AnySnapshot | undefined): RecordedRun | null => (snapshot && "recorded" in snapshot ? (snapshot.recorded ?? null) : null);

export const runbookOf = (snapshot: AnySnapshot | undefined): RunbookName | null => (snapshot && "runbook" in snapshot ? snapshot.runbook : null);

export const hasNoRunbook = (snapshot: AnySnapshot | undefined): snapshot is PlainSnapshot => snapshot !== undefined && "runbook" in snapshot && snapshot.runbook === null && !recordedRun(snapshot);

export type RunbookRow = { label: string; text: string; value?: string; note?: { text: string; tone: "needed" | "failed" | "done" } };

const ROLLED_BACK: Pick<RunbookRow, "text" | "note"> = { text: "Rolled back to", note: { text: "Approved on the keypad", tone: "done" } };
const FIX: Record<Standing["state"], Pick<RunbookRow, "text" | "note">> = {
  open: { text: "Roll back to", note: { text: "Needs your keypad code", tone: "needed" } },
  applying: { text: "Rolling back to", note: { text: "Keypad code accepted", tone: "done" } },
  apply_failed: { text: "Roll back to", note: { text: "Did not complete", tone: "failed" } },
  verifying: ROLLED_BACK,
  not_verified: ROLLED_BACK,
  recovered: ROLLED_BACK,
};

const RUNBOOKS: Record<RunbookName, (rollbackTarget: string | null, standing: Standing["state"]) => RunbookRow[]> = {
  "checkout-service": (rollbackTarget, standing) => [
    { label: "Checks", text: "Postgres locks" },
    { label: "Fix", ...FIX[standing], ...(rollbackTarget ? { value: rollbackTarget } : { text: `${FIX[standing].text} the last good release` }) },
    { label: "On call", text: `${RESPONDER["primary-oncall"]}, then ${RESPONDER["secondary-responder"]}` },
  ],
};

export const runbookRows = (runbook: RunbookName, rollbackTarget: string | null, standing: Standing["state"]): RunbookRow[] => RUNBOOKS[runbook](rollbackTarget, standing);

export const noRunbookLine = (service: string): string =>
  `PageOut briefs the responder, records the acknowledgment and hands off. ${service} has no runbook, so no checks or fixes run.`;

export function alertStatus(snapshot: PlainSnapshot, handoff: 0 | 1 | 2): string {
  if (handoff === 2 && snapshot.timeline.some((entry) => entry.kind === "handoff_briefed")) return "Handed off. The next responder has the briefing.";
  if (handoff > 0) return "Waiting for the next responder to take the handoff.";
  const acknowledgedBy = snapshot.briefing?.acknowledgedBy;
  return acknowledgedBy ? `Acknowledged by ${RESPONDER[acknowledgedBy]}.` : "No one has acknowledged this alert yet.";
}

export type StoryLine = { at: number; who: string; said: string | null; note: string; tone: "plain" | "refused" | "ok" };

export type ResolvedStory = {
  summary: string | null;
  before: { errors: number; requests: number; sequence: string; release: string } | null;
  after: { errors: number; requests: number; sequence: string; windows: number; release: string | null } | null;
  recoveredIn: string | null;
  lines: StoryLine[];
  handoff: { spoken: string; words: number } | null;
};

const QUOTED_REFUSALS = new Set(["prompt_injection", "spoken_approval", "caller_id"]);

export function resolvedStory(run: RecordedRun): ResolvedStory {
  const { receipt } = run;
  const baseline = receipt.baseline?.windows[0] ?? null;
  const verify = receipt.verify;
  const verified = verify?.passed ? Date.parse(verify.endedAt) : null;
  const rollback = receipt.rollback;
  const after = verify
    ? {
        errors: verify.windows.reduce((n, w) => n + w.errors, 0),
        requests: verify.windows.reduce((n, w) => n + w.requests, 0),
        sequence: verify.windows.map((w) => w.sequence).join(""),
        windows: verify.windows.length,
        release: verify.expectedRelease ?? rollback?.targetRelease ?? null,
      }
    : null;
  const callerOn = (callSid: string | null): string => {
    const role = receipt.calls.find((call) => call.callSid === callSid)?.role;
    return role ? RESPONDER[role] : "Caller";
  };

  const lines: StoryLine[] = [];
  if (receipt.diagnosis) lines.push({ at: Date.parse(receipt.diagnosis.at), who: BRIDGE, said: null, note: receipt.diagnosis.summary, tone: "plain" });
  for (const refusal of receipt.refusals) {
    const at = Date.parse(refusal.at);
    const who = callerOn(refusal.callSid);
    if (refusal.channel === "relay_dtmf") lines.push({ at, who, said: null, note: `Keypad code refused: ${refusal.reason.replaceAll("_", " ")}. Nothing changed.`, tone: "refused" });
    else if (QUOTED_REFUSALS.has(refusal.channel)) lines.push({ at, who, said: refusal.reason, note: "Refused. Only the keypad code approves a fix.", tone: "refused" });
    else lines.push({ at, who, said: null, note: `Approval refused (${refusal.channel.replaceAll("_", " ")}). Nothing changed.`, tone: "refused" });
  }
  if (rollback && verified !== null && rollback.keypadToVerifiedMs !== null) {
    lines.push({
      at: verified - rollback.keypadToVerifiedMs,
      who: RESPONDER["primary-oncall"],
      said: null,
      note: `Keyed the code. Rolled back to ${rollback.targetRelease}${rollback.keypadToAppliedMs !== null ? ` in ${ms(rollback.keypadToAppliedMs)}` : ""}.`,
      tone: "ok",
    });
  }
  if (verified !== null && after) {
    lines.push({ at: verified, who: BRIDGE, said: null, note: `Verified from outside: ${after.errors} of ${after.requests} checkouts failed across ${plural(after.windows, "probe window")}.`, tone: "ok" });
  }
  const handoffCall = receipt.calls.find((call) => call.role === "secondary-responder");
  if (handoffCall) lines.push({ at: Date.parse(handoffCall.admittedAt), who: RESPONDER["secondary-responder"], said: null, note: "Took the handoff on a fresh call.", tone: "plain" });

  return {
    summary: rollback ? `Rolled back to ${rollback.targetRelease} on one keypad code${verified !== null ? ", then verified from outside" : ""}.` : null,
    before: baseline ? { errors: baseline.errors, requests: baseline.requests, sequence: baseline.sequence, release: baseline.releaseAfter } : null,
    after,
    recoveredIn: rollback?.keypadToVerifiedMs != null ? `${Math.round(rollback.keypadToVerifiedMs / 1000)} s` : null,
    lines: lines.toSorted((a, b) => a.at - b.at),
    handoff: run.briefing,
  };
}

const BRIEFING_CHANNEL: Record<TransportKind, string> = { local: " in the call simulator", twilio: " by voice" };

export const briefingStep = (transport: TransportKind | null): string => `Briefs the responder${transport ? BRIEFING_CHANNEL[transport] : ""} when they answer the page.`;

export type PickupCopy = { action: string; how: string };

export function pickupCopy(role: Role | null, transport: TransportKind, starting: boolean, resolved: boolean): PickupCopy {
  return {
    action: starting ? "Connecting" : role === null ? "Updating the incident" : role === "secondary-responder" ? "Take the handoff" : resolved ? "Call in to hand off" : "Answer the page",
    how: transport === "local" ? "Typed call, no audio" : "Voice call in this browser",
  };
}
