import { setTimeout as delay } from "node:timers/promises";

export type WindowReceipt = {
  index: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  targetRps: number;
  requests: number;
  ok: number;
  errors: number;
  errorRate: number;
  statusCounts: Record<string, number>;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  releaseBefore: string;
  releaseAfter: string;
  sequence: string;
};

export type WindowProgress = { index: number; requests: number; errors: number };

export type LoadSpec = { checkoutUrl: string; durationMs: number; rps: number; requestTimeoutMs: number };

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

export async function readRelease(checkoutUrl: string): Promise<string> {
  const res = await fetch(`${checkoutUrl}/version`, {
    headers: { "cache-control": "no-cache" },
    cache: "no-store",
    signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) throw new Error(`GET /version answered ${res.status}`);
  const body = (await res.json()) as { release?: unknown };
  if (typeof body.release !== "string") throw new Error("GET /version returned no release marker");
  return body.release;
}

async function oneCheckout(spec: LoadSpec, stop: AbortSignal): Promise<{ status: string; ms: number }> {
  const started = performance.now();
  try {
    const res = await fetch(`${spec.checkoutUrl}/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json", "cache-control": "no-cache" },
      body: JSON.stringify({}),
      cache: "no-store",
      signal: AbortSignal.any([AbortSignal.timeout(spec.requestTimeoutMs), stop]),
    });
    await res.arrayBuffer();
    return { status: String(res.status), ms: performance.now() - started };
  } catch (error) {
    const name = (error as Error).name;
    return { status: name === "TimeoutError" ? "timeout" : "network_error", ms: performance.now() - started };
  }
}

export async function runWindow(spec: LoadSpec, index: number, onProgress: (progress: WindowProgress) => void, stop: AbortSignal): Promise<WindowReceipt> {
  const releaseBefore = await readRelease(spec.checkoutUrl);
  const total = Math.round((spec.durationMs / 1000) * spec.rps);
  const interval = 1000 / spec.rps;
  const startedAt = new Date();
  const start = performance.now();
  const inflight: Promise<{ status: string; ms: number }>[] = [];
  const progress: WindowProgress = { index, requests: 0, errors: 0 };
  for (let i = 0; i < total; i++) {
    const wait = start + i * interval - performance.now();
    if (wait > 0) await delay(wait, undefined, { signal: stop });
    stop.throwIfAborted();
    inflight.push(
      oneCheckout(spec, stop).then((result) => {
        progress.requests++;
        if (!result.status.startsWith("2")) progress.errors++;
        if (progress.requests % spec.rps === 0 || progress.requests === total) onProgress({ ...progress });
        return result;
      }),
    );
  }
  const results = await Promise.all(inflight);
  stop.throwIfAborted();
  const endedAt = new Date();
  const releaseAfter = await readRelease(spec.checkoutUrl);
  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
  const statusCounts: Record<string, number> = {};
  for (const r of results) statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  const ok = results.filter((r) => r.status.startsWith("2")).length;
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    index,
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    durationMs: Math.round(performance.now() - start),
    targetRps: spec.rps,
    requests: results.length,
    ok,
    errors: results.length - ok,
    errorRate: results.length ? (results.length - ok) / results.length : 1,
    statusCounts,
    p50Ms: round(percentile(latencies, 50)),
    p95Ms: round(percentile(latencies, 95)),
    p99Ms: round(percentile(latencies, 99)),
    maxMs: round(latencies.at(-1) ?? 0),
    releaseBefore,
    releaseAfter,
    sequence: results.map((r) => (r.status.startsWith("2") ? "0" : "1")).join(""),
  };
}
