import { describeMiss, windowMisses, type Miss, type RunReceipt } from "../probe/runs.ts";
import type { Stage } from "./stages.ts";

export type StandingState = "open" | "applying" | "apply_failed" | "verifying" | "not_verified" | "recovered";

export type MissedWindow = { window: number; requests: number; errors: number; misses: Miss[]; text: string };

export type Verification =
  | { outcome: "passed"; receiptId: string; windows: number; requests: number; errors: number; worstP99Ms: number }
  | { outcome: "missed"; receiptId: string; windows: number; missed: MissedWindow[] }
  | { outcome: "interrupted"; reason: string };

export type Standing = {
  state: StandingState;
  canProposeRollback: boolean;
  canReverify: boolean;
  canRestage: boolean;
  verification: Verification | null;
};

const STATE_OF: Record<Stage, StandingState> = {
  ingested: "open",
  diagnosing: "open",
  proposed: "open",
  confirmed: "applying",
  applying: "applying",
  apply_failed: "apply_failed",
  verifying: "verifying",
  verify_failed: "not_verified",
  resolved: "recovered",
  handed_off: "recovered",
};

const ALLOWED: Record<StandingState, Pick<Standing, "canProposeRollback" | "canReverify" | "canRestage">> = {
  open: { canProposeRollback: true, canReverify: false, canRestage: false },
  applying: { canProposeRollback: false, canReverify: false, canRestage: false },
  apply_failed: { canProposeRollback: false, canReverify: false, canRestage: true },
  verifying: { canProposeRollback: false, canReverify: false, canRestage: false },
  not_verified: { canProposeRollback: false, canReverify: true, canRestage: true },
  recovered: { canProposeRollback: false, canReverify: false, canRestage: true },
};

export const canRestage = (stage: Stage): boolean => ALLOWED[STATE_OF[stage]].canRestage;

type Entry = { kind: string; detail: Record<string, unknown> };
type StoredReceipt = { id: string; kind: string; receipt: unknown };

const VERIFICATION_MARKS = new Set(["rollback_applied", "verify_restarted", "verified", "verify_failed"]);

function evaluated(receiptId: string, receipt: RunReceipt): Verification {
  if (receipt.passed) {
    return {
      outcome: "passed",
      receiptId,
      windows: receipt.windows.length,
      requests: receipt.windows.reduce((n, w) => n + w.requests, 0),
      errors: receipt.windows.reduce((n, w) => n + w.errors, 0),
      worstP99Ms: Math.max(...receipt.windows.map((w) => w.p99Ms)),
    };
  }
  const missed = receipt.windows.flatMap((w) => {
    const misses = windowMisses(w, receipt.thresholds, receipt.expectedRelease);
    return misses.length ? [{ window: w.index, requests: w.requests, errors: w.errors, misses, text: misses.map(describeMiss).join(" · ") }] : [];
  });
  return { outcome: "missed", receiptId, windows: receipt.windows.length, missed };
}

function latestVerification(state: StandingState, timeline: Entry[], receipts: StoredReceipt[]): Verification | null {
  if (state !== "not_verified" && state !== "recovered") return null;
  const mark = timeline.findLast((t) => VERIFICATION_MARKS.has(t.kind));
  if (!mark || (mark.kind !== "verified" && mark.kind !== "verify_failed")) return null;
  const stored = receipts.find((r) => r.kind === "verify" && r.id === mark.detail.receiptId);
  if (stored) return evaluated(stored.id, stored.receipt as RunReceipt);
  return { outcome: "interrupted", reason: typeof mark.detail.reason === "string" ? mark.detail.reason : "" };
}

export function standingOf(stage: Stage, timeline: Entry[], receipts: StoredReceipt[], runbook = true): Standing {
  if (!runbook) return { state: "open", canProposeRollback: false, canReverify: false, canRestage: false, verification: null };
  const state = STATE_OF[stage];
  return { state, ...ALLOWED[state], verification: latestVerification(state, timeline, receipts) };
}
