import type { RunReceipt } from "../probe/runs.ts";
import { publishedRateMicrosFor, type Admissions } from "./admission.ts";
import type { ActuationTally, RollbackActuator } from "./actuator.ts";
import type { Transport } from "./config.ts";
import type { LockSnapshot } from "./diagnostics.ts";
import type { KeypadConfirmations } from "./keypad.ts";
import { alertNotes, hasRunbook, incidentStanding, type Ledger } from "./ledger.ts";
import type { LlmBudget } from "./planner/budget.ts";
import type { PlannerInfo } from "./planner/planner.ts";
import type { ProbeSettings } from "./probe-client.ts";
import type { Standing } from "./standing.ts";
import { redactSid } from "./twilio.ts";

export type CallReceipt = {
  callSid: string;
  role: string;
  route: string;
  pool: string;
  status: string;
  admittedAt: string;
  endedAt: string | null;
  endReason: string | null;
  seconds: number | null;
  reservedMicros: number;
  publishedRateMicros: number | null;
};

export type PlannerReceipt =
  | { mode: "deterministic" }
  | {
      mode: "llm";
      model: string;
      endpoint: string;
      capMicros: number;
      committedMicros: number;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      costMicros: number;
      ttftMs: number[];
      interrupted: number;
      failed: number;
      turnsOverCap: number;
    };

export type Receipt = {
  generatedAt: string;
  transport: Transport["kind"];
  incident: { superseded?: boolean; id: string; service: string; title: string; stage: string; suspectRelease: string | null; targetRelease: string | null; openedAt: string; resolvedAt: string | null };
  probe: ProbeSettings | null;
  baseline: RunReceipt | null;
  verify: RunReceipt | null;
  diagnosis: { at: string; summary: string; snapshot: LockSnapshot } | null;
  rollback: { targetRelease: string; terminatedPids: number[]; keypadToAppliedMs: number | null; keypadToVerifiedMs: number | null; actuations: number } | null;
  refusals: { at: string; channel: string; reason: string; callSid: string | null }[];
  acceptedConfirmations: number;
  voice: {
    interrupts: { cancelMs: number | null; tokensSentBefore: number; activeReply: boolean }[];
    turns: { intent: string; firstTokenMs: number }[];
  };
  planner: PlannerReceipt;
  calls: CallReceipt[];
  pools: { pool: string; capMicros: number; reservedMicros: number; maxConcurrent: number; active: number }[];
  liveRelease: string | null;
  openQuestions: string[];
};

export type ReceiptSources = {
  ledger: Ledger;
  keypad: KeypadConfirmations;
  actuator: RollbackActuator;
  admissions: Admissions;
  transport: Transport;
  probe: ProbeSettings | null;
  liveRelease: string | null;
  planner: PlannerInfo;
  llmBudget: LlmBudget | null;
};

async function plannerReceipt(sources: ReceiptSources, incidentId: string): Promise<PlannerReceipt> {
  if (sources.planner.mode === "deterministic" || !sources.llmBudget) return { mode: "deterministic" };
  const spend = await sources.llmBudget.spend(incidentId);
  const sent = spend.calls.filter((c) => c.outcome !== "not_sent");
  return {
    mode: "llm",
    model: sources.planner.model,
    endpoint: sources.planner.endpoint,
    capMicros: spend.capMicros,
    committedMicros: spend.committedMicros,
    requests: sent.length,
    inputTokens: sent.reduce((n, c) => n + (c.inputTokens ?? 0), 0),
    outputTokens: sent.reduce((n, c) => n + (c.outputTokens ?? 0), 0),
    costMicros: sent.reduce((n, c) => n + c.costMicros, 0),
    ttftMs: sent.flatMap((c) => (c.ttftMs === null ? [] : [c.ttftMs])),
    interrupted: sent.filter((c) => c.outcome === "aborted").length,
    failed: sent.filter((c) => c.outcome === "failed").length,
    turnsOverCap: spend.turnsOverCap,
  };
}

export type LedgerReading = { receipt: Receipt; standing: Standing; actuations: ActuationTally };

export async function readLedger(sources: ReceiptSources, incidentId: string): Promise<LedgerReading> {
  const incident = await sources.ledger.incident(incidentId);
  if (!incident) throw new Error(`no incident ${incidentId}`);
  const [timeline, receipts, attempts, actuations, admissions, pools, planner] = await Promise.all([
    sources.ledger.timeline(incidentId),
    sources.ledger.probeReceipts(incidentId),
    sources.keypad.attempts(incidentId),
    sources.actuator.tally(incidentId),
    sources.admissions.forIncident(incidentId),
    sources.admissions.pools(),
    plannerReceipt(sources, incidentId),
  ]);
  const last = (kind: string) => timeline.filter((t) => t.kind === kind).at(-1);
  const diagnostic = timeline.filter((t) => t.kind === "diagnostic" && (t.detail.snapshot as LockSnapshot | undefined)?.blockers.length).at(-1) ?? last("diagnostic");
  const confirmed = last("keypad_confirmed");
  const applied = last("rollback_applied");
  const verified = last("verified");
  const between = (from: string, to: string) => new Date(to).getTime() - new Date(from).getTime();
  const standing = incidentStanding(incident, timeline, receipts);
  const evaluated = standing.verification && standing.verification.outcome !== "interrupted" ? standing.verification.receiptId : null;
  const receipt: Receipt = {
    generatedAt: new Date().toISOString(),
    transport: sources.transport.kind,
    incident: { superseded: incident.superseded, id: incident.id, service: incident.service, title: incident.title, stage: incident.stage, suspectRelease: incident.suspectRelease, targetRelease: incident.targetRelease, openedAt: incident.openedAt, resolvedAt: incident.resolvedAt },
    probe: sources.probe,
    baseline: (receipts.filter((r) => r.kind === "baseline").at(-1)?.receipt as RunReceipt | undefined) ?? null,
    verify: (receipts.find((r) => r.id === evaluated)?.receipt as RunReceipt | undefined) ?? null,
    diagnosis: diagnostic ? { at: diagnostic.at, summary: diagnostic.summary, snapshot: diagnostic.detail.snapshot as LockSnapshot } : null,
    rollback: applied
      ? {
          targetRelease: String(applied.detail.targetRelease),
          terminatedPids: (applied.detail.terminatedPids as number[]) ?? [],
          keypadToAppliedMs: typeof applied.detail.appliedMs === "number" ? applied.detail.appliedMs : null,
          keypadToVerifiedMs: confirmed && verified ? between(confirmed.at, verified.at) : null,
          actuations: actuations.attempts,
        }
      : null,
    refusals: attempts
      .filter((a) => a.outcome === "rejected")
      .map((a) => ({ at: a.at, channel: a.channel, reason: a.reason, callSid: a.callSid ? redactSid(a.callSid) : null })),
    acceptedConfirmations: attempts.filter((a) => a.outcome === "accepted").length,
    voice: {
      interrupts: timeline
        .filter((t) => t.kind === "interrupt")
        .map((t) => ({ cancelMs: (t.detail.cancelMs as number | null) ?? null, tokensSentBefore: Number(t.detail.tokensSentBefore ?? 0), activeReply: Boolean(t.detail.activeReply) })),
      turns: timeline.filter((t) => t.kind === "turn").map((t) => ({ intent: String(t.detail.intent), firstTokenMs: Number(t.detail.firstTokenMs) })),
    },
    planner: hasRunbook(incident) || alertNotes(incident, timeline) ? planner : { mode: "deterministic" },
    calls: admissions
      .filter((a) => a.callSid)
      .map((a) => {
        const durationMs = a.endedAt ? Math.max(0, between(a.admittedAt, a.endedAt)) : null;
        return {
          callSid: redactSid(a.callSid!),
          role: a.role,
          route: a.route,
          pool: a.pool,
          status: a.status,
          admittedAt: a.admittedAt,
          endedAt: a.endedAt,
          endReason: a.endReason,
          seconds: durationMs === null ? null : Math.round(durationMs / 1000),
          reservedMicros: a.reservedMicros,
          publishedRateMicros: durationMs === null ? null : publishedRateMicrosFor(a.route, durationMs),
        };
      }),
    pools,
    liveRelease: sources.liveRelease,
    openQuestions: incident.openQuestions,
  };
  return { receipt, standing, actuations };
}
