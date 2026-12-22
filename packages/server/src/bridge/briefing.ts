import type { Miss, RunReceipt } from "../probe/runs.ts";
import type { KeypadConfirmations } from "./keypad.ts";
import { CHECKOUT_SERVICE, hasRunbook, type Ledger } from "./ledger.ts";
import type { LockSnapshot } from "./diagnostics.ts";
import type { Stage } from "./stages.ts";
import { standingOf, type MissedWindow, type Standing, type StandingState } from "./standing.ts";

export type Briefing = {
  incidentId: string;
  service: string;
  source?: string;
  severity?: string;
  acknowledgedBy?: string;
  handoffPrepared?: boolean;
  title: string;
  stage: Stage;
  openedAt: string;
  resolvedAt: string | null;
  diagnostics: { at: string; summary: string }[];
  cause: { pid: number; applicationName: string; release: string | null; relation: string | null; heldMs: number; waiting: number } | null;
  decision: { action: string; targetRelease: string; approvedByRole: string; approvedVia: string; approvedAt: string; terminatedPids: number[] } | null;
  baseline: { release: string; requests: number; errors: number; errorRatePct: number; p50Ms: number; p99Ms: number } | null;
  standing: Standing;
  refusedApprovals: Record<string, number>;
  openQuestions: string[];
};

export async function buildBriefing(ledger: Ledger, keypad: KeypadConfirmations, incidentId: string): Promise<Briefing> {
  const incident = await ledger.incident(incidentId);
  if (!incident) throw new Error(`no incident ${incidentId}`);
  const timeline = await ledger.timeline(incidentId);
  const receipts = await ledger.probeReceipts(incidentId);
  const attempts = await keypad.attempts(incidentId);
  const baselineReceipt = receipts.filter((r) => r.kind === "baseline").at(-1)?.receipt as RunReceipt | undefined;
  const confirmed = timeline.filter((t) => t.kind === "keypad_confirmed").at(-1);
  const applied = timeline.filter((t) => t.kind === "rollback_applied").at(-1);
  const refused: Record<string, number> = {};
  for (const a of attempts.filter((a) => a.outcome === "rejected")) {
    const reason = a.channel === "relay_dtmf" ? a.reason : a.channel;
    refused[reason] = (refused[reason] ?? 0) + 1;
  }
  const b = baselineReceipt?.windows[0];
  const diagnosed = timeline.filter((t) => t.kind === "diagnostic" && (t.detail.snapshot as LockSnapshot | undefined)?.blockers.length).at(-1)?.detail.snapshot as LockSnapshot | undefined;
  const blocker = diagnosed?.blockers[0];
  return {
    incidentId,
    service: incident.service,
    source: incident.source,
    severity: incident.severity,
    acknowledgedBy: timeline.findLast((t) => t.kind === "acknowledged")?.actor,
    handoffPrepared: timeline.some((t) => t.kind === "handoff_prepared"),
    title: incident.title,
    stage: incident.stage,
    openedAt: incident.openedAt,
    resolvedAt: incident.resolvedAt,
    diagnostics: timeline.filter((t) => t.kind === "diagnostic").map((t) => ({ at: t.at, summary: t.summary })),
    cause: blocker && diagnosed
      ? { pid: blocker.pid, applicationName: blocker.applicationName, release: blocker.release, relation: blocker.locks[0]?.relation ?? null, heldMs: blocker.heldMs, waiting: diagnosed.waitingTotal }
      : null,
    decision:
      confirmed && applied
        ? {
            action: "rollback_checkout",
            targetRelease: String(applied.detail.targetRelease),
            approvedByRole: confirmed.actor,
            approvedVia: "keypad (Conversation Relay DTMF)",
            approvedAt: confirmed.at,
            terminatedPids: (applied.detail.terminatedPids as number[]) ?? [],
          }
        : null,
    baseline: b ? { release: b.releaseBefore, requests: b.requests, errors: b.errors, errorRatePct: round1(b.errorRate * 100), p50Ms: b.p50Ms, p99Ms: b.p99Ms } : null,
    standing: standingOf(incident.stage, timeline, receipts, hasRunbook(incident)),
    refusedApprovals: refused,
    openQuestions: incident.openQuestions,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function ms(n: number): string {
  return `${Math.round(n)} milliseconds`;
}

export const SPOKEN_STAGE: Record<Stage, string> = {
  ingested: "open and waiting for action",
  diagnosing: "under diagnosis",
  proposed: "waiting for keypad approval",
  confirmed: "approved for rollback",
  applying: "rolling back",
  apply_failed: "open after an incomplete rollback",
  verifying: "verifying recovery",
  verify_failed: "awaiting another verification",
  resolved: "verified healthy",
  handed_off: "handed off",
};

export function roleName(role: string): string {
  if (role === "primary-oncall") return "Primary on-call";
  if (role === "secondary-responder") return "Secondary responder";
  return "Responder";
}

const STATUS: Record<StandingState, string> = {
  open: "checkout is still failing, and nothing has been changed",
  applying: "the keypad-confirmed rollback is being applied",
  apply_failed: "the keypad-confirmed rollback did not complete",
  verifying: "rolled back, and the independent probe is still measuring",
  not_verified: "rolled back, but recovery is not verified",
  recovered: "resolved, and verified from outside",
};

function spokenMiss(miss: Miss): string {
  switch (miss.kind) {
    case "release":
      return `checkout reported ${spokenRelease(miss.after)}, not ${spokenRelease(miss.expected)}`;
    case "volume":
      return `only ${miss.requests} checkouts were measured, and the bar needs ${miss.min}`;
    case "errors":
      return `the bar is under ${Number((miss.maxErrorRate * 100).toFixed(1))} percent`;
    case "latency":
      return `p99 was ${ms(miss.p99Ms)}, and the bar is under ${ms(miss.maxP99Ms)}`;
  }
}

function spokenWindow(w: MissedWindow): string {
  const counted = `${w.errors} of ${w.requests} checkouts failed`;
  const reasons = w.misses.map(spokenMiss);
  return `Window ${w.window}: ${counted}, ${w.misses.some((m) => m.kind === "errors") ? "and" : "but"} ${reasons.join(", and ")}.`;
}

export function spokenVerification(standing: Standing): string | null {
  const v = standing.verification;
  if (!v) return null;
  if (v.outcome === "passed") return `All ${v.windows} probe windows were clean, ${v.errors} failures in ${v.requests} checkouts, worst p99 ${ms(v.worstP99Ms)}.`;
  if (v.outcome === "interrupted") return "The independent probe did not finish, so recovery is unknown.";
  return `${v.missed.length} of ${v.windows} probe windows missed the bar. ${v.missed.map(spokenWindow).join(" ")}`;
}

export function spokenStanding(standing: Standing, targetRelease: string): string {
  const target = spokenRelease(targetRelease);
  const verification = spokenVerification(standing);
  switch (standing.state) {
    case "open":
      return "Checkout is still failing, and nothing has been changed.";
    case "applying":
      return `The rollback to ${target} was confirmed on the keypad and is being applied now.`;
    case "apply_failed":
      return "The keypad-confirmed rollback did not complete, so nothing is verified, and I can't open another rollback on this incident.";
    case "verifying":
      return `Checkout was rolled back to ${target}, and the independent probe is measuring recovery now.`;
    case "not_verified":
      return `Checkout was rolled back to ${target}, but recovery is not verified.${verification ? ` ${verification}` : ""} Say verify and I'll probe again.`;
    case "recovered":
      return `Checkout was rolled back to ${target} and verified from outside.${verification ? ` ${verification}` : ""}`;
  }
}

export function spokenObserved(release: string | null): string {
  return release ? `Checkout reports ${spokenRelease(release)} right now.` : "I can't read checkout's release right now.";
}

export function rollbackRefusal(standing: Standing): string {
  switch (standing.state) {
    case "open":
      throw new Error("a rollback can be proposed while the incident is open");
    case "applying":
      return "The rollback is already confirmed and being applied, so there's nothing to roll back.";
    case "apply_failed":
      return "The rollback did not complete on this incident, and I can't open another one for it. Nothing else changed.";
    case "verifying":
      return "Checkout is already rolled back and the probe is measuring, so there's nothing to roll back.";
    case "not_verified":
      return "Checkout is already rolled back, so there's nothing to roll back. Say verify and I'll probe again.";
    case "recovered":
      return "Checkout is already rolled back and verified, so there's nothing to roll back.";
  }
}

export function spokenAlertStatus(b: Briefing): string {
  if (b.stage === "handed_off") return `The ${b.service} alert has been handed off to the secondary responder.`;
  if (b.handoffPrepared) return `The ${b.service} alert is open and waiting for the secondary responder.`;
  const acknowledgment = b.acknowledgedBy ? `acknowledged by the ${roleName(b.acknowledgedBy).toLowerCase()}` : "awaiting acknowledgment";
  return `The ${b.service} alert is open and ${acknowledgment}.`;
}

export function spokenBriefing(b: Briefing): string {
  const parts: string[] = [`PageOut briefing, ${spokenId(b.incidentId)}.`];
  if (b.source === "test" || b.service !== CHECKOUT_SERVICE) {
    const summary = b.title.trimEnd();
    parts.push(`${b.severity}, ${b.service}. ${summary}${/[.!?]$/.test(summary) ? "" : "."}`);
    if (b.acknowledgedBy) parts.push(`Acknowledged by the ${roleName(b.acknowledgedBy).toLowerCase()}.`);
    if (b.stage === "handed_off") return [...parts, spokenAlertStatus(b)].join(" ");
    if (b.handoffPrepared) parts.push("The previous responder left this alert for handoff.");
    parts.push("Automated checks and rollback are available only on the shared checkout-service incident.");
    parts.push(b.handoffPrepared ? "Say repeat to hear the briefing again." : b.acknowledgedBy ? "Say repeat or hand off." : "Say acknowledge, repeat, or hand off.");
    return parts.join(" ");
  }
  parts.push(b.standing.state === "recovered" ? `Status: ${STATUS.recovered}.` : `Status: ${STATUS[b.standing.state]}. Nothing is resolved yet.`);
  if (b.cause) {
    parts.push(
      `Cause: Postgres process ${b.cause.pid}, the ${b.cause.release ? `${spokenRelease(b.cause.release)} ` : ""}reconciler, held a table lock on ${b.cause.relation ?? "the shop tables"} with ${b.cause.waiting} ${b.cause.waiting === 1 ? "checkout" : "checkouts"} stuck behind it.`,
    );
  } else if (b.diagnostics.length) parts.push(`At diagnosis: ${b.diagnostics.at(-1)!.summary}`);
  if (b.decision) {
    parts.push(
      `Fix: the primary on-call approved a rollback to ${spokenRelease(b.decision.targetRelease)} on the keypad${b.decision.terminatedPids.length ? `, which terminated blocking process ${b.decision.terminatedPids.join(" and ")}` : "; the reconciler stopped with the release switch"}.`,
    );
  }
  if (b.baseline) parts.push(`Before: with no action, ${b.baseline.errors} of ${b.baseline.requests} checkouts failed.`);
  const after = spokenVerification(b.standing);
  if (after) parts.push(`After: ${b.standing.verification!.outcome === "passed" ? `${after[0]!.toLowerCase()}${after.slice(1)}` : after}`);
  if (b.openQuestions.length) parts.push(`Still open: ${b.openQuestions.join(" ")}`);
  parts.push("Say repeat, or hand off when you have it.");
  return parts.join(" ");
}

export function spokenId(id: string, sentenceStart = false): string {
  return id.replace("INC-", sentenceStart ? "Incident " : "incident ").replace(/(\d)/g, "$1 ").trim();
}

export function spokenRelease(release: string): string {
  return release.replace(/^v/, "version ").replace(/\./g, " point ").replace("-good", " good").replace("-bad", " bad");
}

export function lockSummary(snapshot: LockSnapshot): string {
  const blocker = snapshot.blockers[0];
  if (!blocker) return "Postgres shows no process holding a blocking lock on the shop tables right now.";
  const lock = blocker.locks[0];
  return `Postgres process ${blocker.pid}, ${blocker.applicationName.replace("@", " from ")}, holds ${lock ? `${lock.mode.replace(/Lock$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()} on ${lock.relation}` : "a lock"} for ${(blocker.heldMs / 1000).toFixed(1)} seconds, running an unindexed count distinct over shop.orders. ${snapshot.waitingTotal} checkout ${snapshot.waitingTotal === 1 ? "request is" : "requests are"} waiting behind it.`;
}
