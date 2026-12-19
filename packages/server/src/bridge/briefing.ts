import type { RunReceipt } from "../probe/runs.ts";
import type { KeypadConfirmations } from "./keypad.ts";
import type { Ledger } from "./ledger.ts";
import type { LockSnapshot } from "./diagnostics.ts";

export type Briefing = {
  incidentId: string;
  service: string;
  title: string;
  stage: string;
  openedAt: string;
  resolvedAt: string | null;
  diagnostics: { at: string; summary: string }[];
  cause: { pid: number; applicationName: string; release: string | null; relation: string | null; heldMs: number; waiting: number } | null;
  decision: { action: string; targetRelease: string; approvedByRole: string; approvedVia: string; approvedAt: string; terminatedPids: number[] } | null;
  baseline: { release: string; requests: number; errors: number; errorRatePct: number; p50Ms: number; p99Ms: number } | null;
  verification: { expectedRelease: string; passed: boolean; windows: { requests: number; errors: number; p99Ms: number; release: string }[] } | null;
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
  const verifyReceipt = receipts.filter((r) => r.kind === "verify").at(-1)?.receipt as RunReceipt | undefined;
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
    verification: verifyReceipt
      ? {
          expectedRelease: verifyReceipt.expectedRelease ?? "",
          passed: verifyReceipt.passed,
          windows: verifyReceipt.windows.map((w) => ({ requests: w.requests, errors: w.errors, p99Ms: w.p99Ms, release: w.releaseAfter })),
        }
      : null,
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

export function spokenBriefing(b: Briefing): string {
  const parts: string[] = [`PageOut briefing, ${spokenId(b.incidentId)}.`];
  if (b.stage === "resolved" || b.stage === "handed_off") parts.push("Status: resolved, and verified from outside.");
  else parts.push(`Status: ${b.stage.replace("_", " ")}. Nothing is resolved yet.`);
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
  if (b.verification) {
    const w = b.verification.windows;
    parts.push(
      b.verification.passed
        ? `After: all ${w.length} probe windows were clean, ${w.reduce((n, x) => n + x.errors, 0)} failures in ${w.reduce((n, x) => n + x.requests, 0)} checkouts, worst p99 ${ms(Math.max(...w.map((x) => x.p99Ms)))}.`
        : `After: the independent probe did not clear. ${w.filter((x) => x.errors > 0).length} of ${w.length} windows still had errors.`,
    );
  }
  if (b.openQuestions.length) parts.push(`Still open: ${b.openQuestions.join(" ")}`);
  parts.push("Say repeat, or hand off when you have it.");
  return parts.join(" ");
}

export function spokenId(id: string): string {
  return id.replace("INC-", "incident ").replace(/(\d)/g, "$1 ").trim();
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
