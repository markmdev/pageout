import { createServer, type Server } from "node:http";
import { optionalEnv } from "../shared/env.ts";
import { HttpError, readJson, sendJson } from "../shared/http.ts";
import type { LoadSpec } from "./load.ts";
import { executeRun, type RunKind, type Thresholds } from "./runs.ts";

export type ProbeOptions = { checkoutUrl: string; windowMs: number; rps: number; thresholds: Thresholds; log?: (line: string) => void };

const KINDS: RunKind[] = ["calibration", "baseline", "verify"];

export function createProbeService(options: ProbeOptions): { server: Server } {
  const log = options.log ?? ((line: string) => console.log(line));
  let busy = false;
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://local").pathname;
      if (req.method === "GET" && path === "/healthz") {
        sendJson(res, 200, { ok: true, busy, windowMs: options.windowMs, rps: options.rps, thresholds: options.thresholds });
        return;
      }
      if (req.method !== "POST" || path !== "/runs") throw new HttpError(404, "not_found");
      const body = await readJson<{ kind?: RunKind; expectedRelease?: string }>(req);
      if (!body.kind || !KINDS.includes(body.kind)) throw new HttpError(400, "kind must be calibration, baseline or verify");
      if (body.kind === "verify" && !body.expectedRelease) throw new HttpError(400, "verify needs expectedRelease");
      if (busy) throw new HttpError(409, "probe_busy");
      busy = true;
      const spec: LoadSpec = { checkoutUrl: options.checkoutUrl, durationMs: options.windowMs, rps: options.rps, requestTimeoutMs: 3000 };
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      try {
        const receipt = await executeRun(
          body.kind,
          body.expectedRelease ?? null,
          spec,
          options.thresholds,
          (window) => res.write(JSON.stringify({ type: "window", window }) + "\n"),
          (progress) => res.write(JSON.stringify({ type: "progress", progress }) + "\n"),
        );
        log(`probe ${receipt.kind}: ${receipt.summary}`);
        res.end(JSON.stringify({ type: "done", receipt }) + "\n");
      } catch (error) {
        log(`probe run failed: ${(error as Error).message}`);
        res.end(JSON.stringify({ type: "failed", error: (error as Error).message }) + "\n");
      } finally {
        busy = false;
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: (error as Error).message });
    }
  });
  return { server };
}

export function thresholdsFromEnv(env: NodeJS.ProcessEnv): Thresholds {
  return {
    maxErrorRate: Number(optionalEnv("PROBE_MAX_ERROR_RATE", env) ?? 0.01),
    maxP99Ms: Number(optionalEnv("PROBE_P99_MS", env) ?? 150),
    minRequestsPerWindow: Number(optionalEnv("PROBE_MIN_REQUESTS", env) ?? 100),
  };
}
