import type { Server } from "node:http";
import { close, listen } from "../src/shared/http.ts";
import { resetDatabase } from "../src/db/reset.ts";
import { createCheckoutService, type CheckoutService } from "../src/checkout/service.ts";
import { createProbeService } from "../src/probe/service.ts";
import type { Thresholds } from "../src/probe/runs.ts";
import { createBridge, type Bridge, type BridgeConfig } from "../src/bridge/app.ts";
import type { Role } from "../src/bridge/admission.ts";
import { bridgeConfigFromEnv, localSandboxCredentials } from "../src/bridge/config.ts";
import { TwilioSim } from "../src/mock-relay/twilio-sim.ts";
import { signAlert, checkoutAlert } from "../src/bridge/alerts.ts";
import { BAD_RELEASE, RECONCILER_APP_NAME } from "../src/checkout/releases.ts";
import { requireEnv } from "../src/shared/env.ts";
import { createTrafficServer, StorefrontTraffic } from "../src/traffic/generator.ts";

export type Stack = {
  checkout: CheckoutService;
  checkoutUrl: string;
  bridge: Bridge;
  bridgeUrl: string;
  sim: TwilioSim;
  config: BridgeConfig;
  probeThresholds: Thresholds;
  logs: string[];
  probeServer: Server;
  injectFault(): Promise<void>;
  loseNextReleaseResponse(): void;
  fireAlert(): Promise<{ status: number; body: { incidentId: string; created: boolean } }>;
  stop(): Promise<void>;
};

export type StackOptions = Partial<
  Pick<
    BridgeConfig,
    | "maxCallSeconds"
    | "softCutoffMs"
    | "proposalTtlMs"
    | "tokenDelayMs"
    | "watchdogGraceSeconds"
    | "pools"
    | "tokenTtlSeconds"
    | "llm"
    | "recoveryIntervalMs"
  >
> & {
  transport?: BridgeConfig["transport"];
  twilioApiBase?: string;
  probeWindowMs?: number;
  probeRps?: number;
  trafficRps?: number;
  checkoutIdleTimeoutMs?: number;
};

export const PUBLIC_BASE_URL = "https://pageout.example";

let databaseReady = false;

export async function freshDatabase(): Promise<void> {
  await resetDatabase(requireEnv("DATABASE_ADMIN_URL"), {
    checkout: decodeURIComponent(new URL(requireEnv("CHECKOUT_DATABASE_URL")).password),
    bridge: decodeURIComponent(new URL(requireEnv("BRIDGE_DATABASE_URL")).password),
  });
  databaseReady = true;
}

export async function startStack(options: StackOptions = {}): Promise<Stack> {
  if (!databaseReady) await freshDatabase();
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const servers: Server[] = [];
  const checkout = createCheckoutService({
    databaseUrl: requireEnv("CHECKOUT_DATABASE_URL"),
    adminSecret: requireEnv("CHECKOUT_ADMIN_SECRET"),
    idleTimeoutMillis: options.checkoutIdleTimeoutMs,
    log,
  });
  await checkout.ready;
  let releaseResponseLost = false;
  checkout.server.prependListener("request", (req, res) => {
    if (!releaseResponseLost || req.method !== "POST" || req.url !== "/admin/release") return;
    releaseResponseLost = false;
    res.end = () => {
      req.socket.destroy();
      return res;
    };
  });
  const checkoutUrl = `http://127.0.0.1:${await listen(checkout.server, 0)}`;
  servers.push(checkout.server);
  // WHY: these tests prove the incident logic, not host speed. The p99 bar is unit-tested on its own; here it is set where a loaded host cannot fail a healthy window.
  const probeThresholds: Thresholds = { maxErrorRate: 0.01, maxP99Ms: 5000, minRequestsPerWindow: 100 };
  const probe = createProbeService({
    checkoutUrl,
    windowMs: options.probeWindowMs ?? 2000,
    rps: options.probeRps ?? 60,
    thresholds: probeThresholds,
    log,
  });
  const probeUrl = `http://127.0.0.1:${await listen(probe.server, 0)}`;
  servers.push(probe.server);
  const traffic = new StorefrontTraffic(checkoutUrl, options.trafficRps ?? 5);
  const trafficServer = createTrafficServer(traffic);
  const trafficUrl = `http://127.0.0.1:${await listen(trafficServer, 0)}`;
  servers.push(trafficServer);
  if (options.trafficRps !== 0) traffic.start();
  const base = bridgeConfigFromEnv({ ...process.env, CHECKOUT_URL: checkoutUrl, PROBE_URL: probeUrl, TRAFFIC_URL: trafficUrl });
  const config: BridgeConfig = {
    ...base,
    transport: options.transport ?? { kind: "local" },
    twilio: { ...localSandboxCredentials(PUBLIC_BASE_URL), apiBase: options.twilioApiBase ?? "" },
    llm: options.llm ?? null,
    recoveryIntervalMs: options.recoveryIntervalMs ?? 35,
    tokenDelayMs: options.tokenDelayMs ?? 8,
    proposalTtlMs: options.proposalTtlMs ?? 60_000,
    maxCallSeconds: options.maxCallSeconds ?? 240,
    softCutoffMs: options.softCutoffMs ?? 15_000,
    watchdogGraceSeconds: options.watchdogGraceSeconds ?? 5,
    tokenTtlSeconds: options.tokenTtlSeconds ?? 120,
    pools: options.pools ?? base.pools,
    log,
  };
  const bridge = await createBridge(config);
  const bridgeUrl = `http://127.0.0.1:${await listen(bridge.server, 0)}`;
  bridge.bindLocalUrl(bridgeUrl);
  servers.push(bridge.server);

  return {
    checkout,
    checkoutUrl,
    bridge,
    bridgeUrl,
    sim:
      bridge.local?.sim ??
      new TwilioSim({
        bridgeLocalUrl: bridgeUrl,
        publicBaseUrl: PUBLIC_BASE_URL,
        authToken: config.twilio.authToken,
        accountSid: config.twilio.accountSid,
        apiKeySid: config.twilio.apiKeySid,
        apiKeySecret: config.twilio.apiKeySecret,
      }),
    config,
    probeThresholds,
    logs,
    probeServer: probe.server,
    async injectFault() {
      const res = await fetch(`${checkoutUrl}/admin/release`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-secret": requireEnv("CHECKOUT_ADMIN_SECRET") },
        body: JSON.stringify({ release: BAD_RELEASE, idempotencyKey: `fault-${Date.now()}` }),
      });
      if (!res.ok) throw new Error(`fault injection answered ${res.status}`);
    },
    loseNextReleaseResponse() {
      releaseResponseLost = true;
    },
    async fireAlert() {
      const body = JSON.stringify(checkoutAlert(BAD_RELEASE));
      const res = await fetch(`${bridgeUrl}/api/alerts/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pageout-signature": signAlert(config.alertSecret, body, Math.floor(Date.now() / 1000)),
        },
        body,
      });
      return { status: res.status, body: (await res.json()) as { incidentId: string; created: boolean } };
    },
    async stop() {
      await traffic.stop();
      await bridge.stop();
      await checkout.stop();
      for (const s of servers.reverse()) await close(s);
    },
  };
}

export async function sdkDial(stack: Stack, role: Role = "primary-oncall", id = "INC-409") {
  const token = await stack.bridge.issueToken(id, role, "public");
  if (!("identity" in token)) throw new Error("SDK admission refused");
  return stack.sim.dialSdk(token.identity);
}

export const keypadInstruction = /key ((?:\d, ){3}\d), then pound/;

export function codeFrom(text: string): string {
  const match = keypadInstruction.exec(text);
  if (!match) throw new Error("Missing complete keypad instruction");
  return match[1]!.replaceAll(", ", "");
}

export function wrongCode(code: string): string {
  return code
    .split("")
    .map((d) => String((Number(d) + 1) % 10))
    .join("");
}

export async function waitUntil(stack: Stack, deadline: Date): Promise<void> {
  const { setTimeout: timer } = await import("node:timers/promises");
  // WHY: Postgres enforces the deadline on its own clock, which can trail the test process on another host.
  for (;;) {
    const { rows } = await stack.bridge.db.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    const remaining = deadline.getTime() - rows[0]!.now.getTime();
    if (remaining < 0) return;
    await timer(remaining + 1);
  }
}

export type Call = Awaited<ReturnType<typeof placeCall>>;

export async function placeCall(stack: Stack, role: Role, greeted: string | RegExp) {
  const dial = await stack.sim.dialPstn(stack.config.roster[role], stack.config.reservedNumbers[0]!);
  const line = await stack.sim.openRelay(dial);
  await line.waitForText(greeted, 15_000);
  await line.waitForReplyEnd(0);
  const settled = async () => {
    const session = stack.bridge.relay.bySid(dial.callSid)!;
    await session.idle();
    await line.waitFor(
      () => line.received.filter((r) => r.frame.type === "text").length >= session.metrics.tokensSent,
      5_000,
      "every spoken token to arrive",
    );
  };
  const hangUp = async () => {
    await line.close();
    await stack.sim.connectAction(dial.callSid, line.setup.sessionId, "completed");
  };
  const ask = async (text: string, until: string | RegExp, timeoutMs = 15_000) => {
    const from = line.received.length;
    line.prompt(text);
    await line.waitForText(until, timeoutMs, from);
    await line.waitForReplyEnd(from);
    await settled();
    return line.texts(from);
  };
  const key = async (digits: string, until: string | RegExp, timeoutMs = 30_000) => {
    const from = line.received.length;
    line.dtmf(digits);
    await line.waitForText(until, timeoutMs, from);
    await settled();
    return line.texts(from);
  };
  return { dial, line, greeting: line.texts(), hangUp, ask, key };
}

export async function freshIncident(stack: Stack): Promise<string> {
  for (const session of [...stack.bridge.relay.sessions.values()])
    await stack.sim.connectAction(session.callSid, session.sessionId, "completed");
  const current = await stack.bridge.ledger.latestIncident();
  if (current) await stack.bridge.ledger.pool.query("UPDATE pageout.incidents SET stage = 'handed_off' WHERE id = $1", [current.id]);
  const staged = await fetch(`${stack.bridgeUrl}/api/sandbox/restage`, { method: "POST" });
  if (staged.status !== 201) throw new Error(`restaging the fault answered ${staged.status}`);
  await stack.bridge.settle();
  return ((await staged.json()) as { incidentId: string }).incidentId;
}

export async function whileDown<Result>(server: Server, work: () => Promise<Result>): Promise<Result> {
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  try {
    return await work();
  } finally {
    await listen(server, port);
  }
}

export type IncidentState = { stage: string; proposals: string[]; actuations: number; release: string };

export async function incidentState(stack: Stack, incidentId = "INC-409"): Promise<IncidentState> {
  const [incident, proposals, actuations, version] = await Promise.all([
    stack.bridge.ledger.incident(incidentId),
    stack.bridge.keypad.proposals(incidentId),
    stack.bridge.actuator.tally(incidentId),
    fetch(`${stack.checkoutUrl}/version`).then((r) => r.json() as Promise<{ release: string }>),
  ]);
  return { stage: incident!.stage, proposals: proposals.map((p) => p.status), actuations: actuations.attempts, release: version.release };
}

export function spokenWords(code: string): string {
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  return code
    .split("")
    .map((d) => words[Number(d)])
    .join(" ");
}

export async function waitForReconcilerLock(stack: Stack, timeoutMs = 15_000): Promise<number> {
  const { setTimeout: timer } = await import("node:timers/promises");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = (
      await stack.bridge.db.query<{ pid: number }>(
        `SELECT a.pid
         FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
         JOIN pg_class c ON c.oid = l.relation
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE a.application_name = $1 AND l.granted AND l.mode = 'ShareRowExclusiveLock'
           AND n.nspname = 'shop' AND c.relname = 'products'`,
        [RECONCILER_APP_NAME],
      )
    ).rows[0];
    if (row) return row.pid;
    await timer(50);
  }
  throw new Error("the reconciler never took its lock");
}

export type ViewerEvents = {
  events: Record<string, unknown>[];
  cookie: string;
  text(): string;
  waitFor(match: (event: Record<string, unknown>) => boolean): Promise<void>;
  close(): Promise<void>;
};

export async function viewerEvents(stack: Stack, incidentId?: string, cookie = ""): Promise<ViewerEvents> {
  const abort = new AbortController();
  const res = await fetch(stack.bridgeUrl + "/api/events" + (incidentId ? "?incidentId=" + incidentId : ""), {
    headers: { cookie },
    signal: abort.signal,
  });
  const events: Record<string, unknown>[] = [];
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  let raw = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for await (const chunk of res.body!) {
        const text = decoder.decode(chunk, { stream: true });
        raw += text;
        buffered += text;
        const blocks = buffered.split("\n\n");
        buffered = blocks.pop()!;
        for (const block of blocks) {
          if (!block.startsWith("data: ")) continue;
          const event = JSON.parse(block.slice(6)) as Record<string, unknown>;
          events.push(event);
          for (const notify of listeners) notify(event);
        }
      }
    } catch (error) {
      if ((error as Error).name !== "AbortError") throw error;
    }
  })();
  return {
    events,
    cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "",
    text: () => raw,
    async waitFor(match) {
      if (events.some(match)) return;
      await new Promise<void>((resolve, reject) => {
        const check = (event: Record<string, unknown>) => {
          if (!match(event)) return;
          clearTimeout(timer);
          listeners.delete(check);
          resolve();
        };
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error("missing expected event on the viewer stream"));
        }, 5000);
        listeners.add(check);
      });
    },
    async close() {
      abort.abort();
      await reading;
    },
  };
}
