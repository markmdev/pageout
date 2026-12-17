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

export function judgeWindow(window: WindowReceipt, thresholds: Thresholds, expectedRelease: string | null): WindowVerdict {
  const failures: string[] = [];
  if (expectedRelease && (window.releaseBefore !== expectedRelease || window.releaseAfter !== expectedRelease)) {
    failures.push(`release marker ${window.releaseBefore}/${window.releaseAfter} is not ${expectedRelease}`);
  }
  if (window.requests < thresholds.minRequestsPerWindow) failures.push(`${window.requests} requests < ${thresholds.minRequestsPerWindow}`);
  if (window.errorRate >= thresholds.maxErrorRate) {
    failures.push(`error rate ${(window.errorRate * 100).toFixed(1)}% ≥ ${(thresholds.maxErrorRate * 100).toFixed(1)}%`);
  }
  if (window.p99Ms >= thresholds.maxP99Ms) failures.push(`p99 ${window.p99Ms} ms ≥ ${thresholds.maxP99Ms} ms`);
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
    const verdict = judgeWindow(await runWindow(spec, i, onProgress, stop), thresholds, expectedRelease);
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
