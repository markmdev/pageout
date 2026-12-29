import { randomUUID } from "node:crypto";
import { runWindow, type LoadSpec, type WindowProgress, type WindowReceipt } from "./load.ts";

export type Thresholds = { maxErrorRate: number; maxP99Ms: number; minRequestsPerWindow: number };

export type RunKind = "calibration" | "baseline" | "verify";

export type WindowVerdict = WindowReceipt & { passed: boolean; failures: string[] };

export type RunReceipt = {
  id: string;
  kind: RunKind;
  expectedRelease: string | null;
  thresholds: Thresholds;
  windows: WindowVerdict[];
  passed: boolean;
  summary: string;
  startedAt: string;
  endedAt: string;
};

export type Miss =
  | { kind: "release"; before: string; after: string; expected: string }
  | { kind: "volume"; requests: number; min: number }
  | { kind: "errors"; errorRate: number; maxErrorRate: number }
  | { kind: "latency"; p99Ms: number; maxP99Ms: number };

type Measured = Pick<WindowReceipt, "requests" | "errorRate" | "p99Ms" | "releaseBefore" | "releaseAfter">;

export function windowMisses(window: Measured, thresholds: Thresholds, expectedRelease: string | null): Miss[] {
  const misses: Miss[] = [];
  if (expectedRelease && (window.releaseBefore !== expectedRelease || window.releaseAfter !== expectedRelease)) {
    misses.push({ kind: "release", before: window.releaseBefore, after: window.releaseAfter, expected: expectedRelease });
  }
  if (window.requests < thresholds.minRequestsPerWindow) misses.push({ kind: "volume", requests: window.requests, min: thresholds.minRequestsPerWindow });
  if (window.errorRate >= thresholds.maxErrorRate) misses.push({ kind: "errors", errorRate: window.errorRate, maxErrorRate: thresholds.maxErrorRate });
  if (window.p99Ms >= thresholds.maxP99Ms) misses.push({ kind: "latency", p99Ms: window.p99Ms, maxP99Ms: thresholds.maxP99Ms });
  return misses;
}

export function describeMiss(miss: Miss): string {
  switch (miss.kind) {
    case "release":
      return `release marker ${miss.before}/${miss.after} is not ${miss.expected}`;
    case "volume":
      return `${miss.requests} requests < ${miss.min}`;
    case "errors":
      return `error rate ${(miss.errorRate * 100).toFixed(1)}% ≥ ${(miss.maxErrorRate * 100).toFixed(1)}%`;
    case "latency":
      return `p99 ${miss.p99Ms} ms ≥ ${miss.maxP99Ms} ms`;
  }
}

export function assessWindow(window: WindowReceipt, thresholds: Thresholds, expectedRelease: string | null): WindowVerdict {
  const failures = windowMisses(window, thresholds, expectedRelease).map(describeMiss);
  return { ...window, passed: failures.length === 0, failures };
}

export const WINDOWS_BY_KIND: Record<RunKind, number> = { calibration: 1, baseline: 1, verify: 3 };

export async function executeRun(
  kind: RunKind,
  expectedRelease: string | null,
  spec: LoadSpec,
  thresholds: Thresholds,
  onWindow: (window: WindowVerdict) => void,
  onProgress: (progress: WindowProgress) => void,
  stop: AbortSignal,
): Promise<RunReceipt> {
  const startedAt = new Date().toISOString();
  const windows: WindowVerdict[] = [];
  for (let i = 1; i <= WINDOWS_BY_KIND[kind]; i++) {
    const verdict = assessWindow(await runWindow(spec, i, onProgress, stop), thresholds, expectedRelease);
    windows.push(verdict);
    onWindow(verdict);
  }
  const passed = windows.every((w) => w.passed);
  const pct = (w: WindowVerdict) => `${(w.errorRate * 100).toFixed(1)}%`;
  const summary =
    kind === "verify"
      ? passed
        ? `Recovered: ${expectedRelease} on /version and ${windows.length}/${windows.length} windows clean (${windows.map((w) => `${w.errors}/${w.requests} errors, p99 ${w.p99Ms} ms`).join("; ")}).`
        : `Not recovered: ${windows.filter((w) => !w.passed).length}/${windows.length} windows failed (${windows.flatMap((w) => w.failures).join("; ")}).`
      : `${kind === "baseline" ? "No-action baseline" : "Calibration"} on ${windows[0]!.releaseBefore}: ${windows[0]!.errors}/${windows[0]!.requests} errors (${pct(windows[0]!)}), p50 ${windows[0]!.p50Ms} ms, p99 ${windows[0]!.p99Ms} ms.`;
  return { id: randomUUID(), kind, expectedRelease, thresholds, windows, passed, summary, startedAt, endedAt: new Date().toISOString() };
}
