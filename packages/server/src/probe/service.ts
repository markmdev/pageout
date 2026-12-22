import { createServer, type Server } from "node:http";
import { optionalEnv } from "../shared/env.ts";
import { HttpError, readJson, sendJson } from "../shared/http.ts";
import type { LoadSpec } from "./load.ts";
import { executeRun, type RunKind, type Thresholds } from "./runs.ts";

export type ProbeOptions = { checkoutUrl: string; windowMs: number; rps: number; thresholds: Thresholds; log?: (line: string) => void };

const KINDS: RunKind[] = ["calibration", "baseline", "verify"];

class RunSuperseded extends Error {}

export function createProbeService(options: ProbeOptions): { server: Server } {
  const log = options.log ?? ((line: string) => console.log(line));
  let current: { kind: RunKind; stop: AbortController; done: Promise<void> } | null = null;
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://local").pathname;
      if (req.method === "GET" && path === "/healthz") {
        sendJson(res, 200, { ok: true, busy: current !== null, windowMs: options.windowMs, rps: options.rps, thresholds: options.thresholds });
        return;
      }
      if (req.method !== "POST" || path !== "/runs") throw new HttpError(404, "not_found");
      const body = await readJson<{ kind?: RunKind; expectedRelease?: string }>(req);
      if (!body.kind || !KINDS.includes(body.kind)) throw new HttpError(400, "kind must be calibration, baseline or verify");
      if (body.kind === "verify" && !body.expectedRelease) throw new HttpError(400, "verify needs expectedRelease");
      while (current) {
        const running = current;
        if (!(body.kind === "verify" && running.kind === "baseline") && !running.stop.signal.aborted) throw new HttpError(409, "probe_busy");
        running.stop.abort(new RunSuperseded());
        await running.done;
        if (current === running) current = null;
      }
      const stop = new AbortController();
      const spec: LoadSpec = { checkoutUrl: options.checkoutUrl, durationMs: options.windowMs, rps: options.rps, requestTimeoutMs: 3000 };
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      res.on("close", () => {
        if (!res.writableEnded) stop.abort(new Error("the caller of this run disconnected"));
      });
      const run = executeRun(
        body.kind,
        body.expectedRelease ?? null,
        spec,
        options.thresholds,
        (window) => {
          // WHY: checkout can switch releases before the recovery probe starts. A mixed window is no longer a no-action baseline.
          if (body.kind === "baseline" && window.releaseBefore !== window.releaseAfter) throw new RunSuperseded();
          res.write(JSON.stringify({ type: "window", window }) + "\n");
        },
        (progress) => res.write(JSON.stringify({ type: "progress", progress }) + "\n"),
        stop.signal,
      ).then(
        (receipt) => {
          log(`probe ${receipt.kind}: ${receipt.summary}`);
          res.end(JSON.stringify({ type: "done", receipt }) + "\n");
        },
        (error: Error) => {
          const reason = stop.signal.aborted ? (stop.signal.reason as Error) : error;
          log(`probe ${body.kind} run ${reason instanceof RunSuperseded ? "superseded by a verify run" : `failed: ${reason.message}`}`);
          res.end(JSON.stringify(reason instanceof RunSuperseded ? { type: "superseded" } : { type: "failed", error: reason.message }) + "\n");
        },
      );
      const mine = { kind: body.kind, stop, done: run };
      current = mine;
      await run;
      if (current === mine) current = null;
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
