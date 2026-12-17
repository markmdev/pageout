import { createServer, type Server } from "node:http";
import { sendJson } from "../shared/http.ts";
import { percentile } from "../probe/load.ts";

export type TrafficSample = { seq: number; sentAt: number; ok: boolean; ms: number };

type Sample = TrafficSample & { doneAt: number; release: string | null; failure: string | null };

export type TrafficStats = { windowMs: number; rps: number; requests: number; ok: number; errors: number; errorRate: number; p50Ms: number; p99Ms: number; lastRelease: string | null; transportFailures: number };

const KEEP_MS = 30_000;

export class StorefrontTraffic {
  private readonly samples: Sample[] = [];
  private seq = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly inflight = new Set<Promise<void>>();
  private readonly checkoutUrl: string;
  private readonly rps: number;
  private readonly windowMs: number;

  constructor(checkoutUrl: string, rps: number, windowMs = 10_000) {
    this.checkoutUrl = checkoutUrl;
    this.rps = rps;
    this.windowMs = windowMs;
  }

  start(): void {
    this.timer = setInterval(() => {
      const shot = this.one();
      this.inflight.add(shot);
      void shot.finally(() => this.inflight.delete(shot));
    }, 1000 / this.rps);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await Promise.all([...this.inflight]);
  }

  private async one(): Promise<void> {
    const sentAt = Date.now();
    const started = performance.now();
    let ok = false;
    let release: string | null = null;
    let failure: string | null = null;
    try {
      const res = await fetch(`${this.checkoutUrl}/checkout`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) });
      const body: { release?: string } = await res.json();
      ok = res.status === 201;
      release = body.release ?? null;
    } catch (error) {
      failure = (error as Error).name;
    }
    this.samples.push({ seq: ++this.seq, sentAt, doneAt: Date.now(), ok, ms: Math.round(performance.now() - started), release, failure });
    const cutoff = Date.now() - KEEP_MS;
    while (this.samples.length && this.samples[0]!.doneAt < cutoff) this.samples.shift();
  }

  since(seq: number): TrafficSample[] {
    return this.samples.filter((s) => s.seq > seq).map((s) => ({ seq: s.seq, sentAt: s.sentAt, ok: s.ok, ms: s.ms }));
  }

  stats(): TrafficStats {
    const cutoff = Date.now() - this.windowMs;
    const recent = this.samples.filter((s) => s.doneAt >= cutoff);
    const latencies = recent.map((s) => s.ms).sort((a, b) => a - b);
    const ok = recent.filter((s) => s.ok).length;
    return {
      windowMs: this.windowMs,
      rps: this.rps,
      requests: recent.length,
      ok,
      errors: recent.length - ok,
      errorRate: recent.length ? (recent.length - ok) / recent.length : 0,
      p50Ms: Math.round(percentile(latencies, 50)),
      p99Ms: Math.round(percentile(latencies, 99)),
      lastRelease: recent.findLast((s) => s.release)?.release ?? null,
      transportFailures: recent.filter((s) => s.failure).length,
    };
  }
}

export function createTrafficServer(traffic: StorefrontTraffic): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    if (req.method === "GET" && url.pathname === "/stats") return sendJson(res, 200, traffic.stats());
    if (req.method === "GET" && url.pathname === "/samples") {
      const after = Number(url.searchParams.get("after") ?? 0);
      return sendJson(res, 200, { stats: traffic.stats(), samples: traffic.since(Number.isFinite(after) ? after : 0) });
    }
    sendJson(res, 404, { error: "not_found" });
  });
}
