import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import pg from "pg";
import { prepareIncidentRouting } from "../db/incident-routing.ts";
import { GOOD_RELEASE, RECONCILER_APP_NAME, releaseName } from "../checkout/releases.ts";
import type { RunReceipt } from "../probe/runs.ts";
import { MockCallDriver } from "./mock-driver.ts";
import { SIM_REST_PREFIX, TwilioSim } from "../mock-relay/twilio-sim.ts";
import { HttpError, readBody, readJson, sendJson, sendXml } from "../shared/http.ts";
import { RollbackActuator } from "./actuator.ts";
import { Admissions, ROLES, type PoolConfig, type Role, type Pool, type Route } from "./admission.ts";
import { parseAlert, signAlert, SIGNATURE_HEADER, testAlert, verifyAlertSignature } from "./alerts.ts";
import { buildBriefing, spokenBriefing } from "./briefing.ts";
import { Bus, type BusEvent, type Listener } from "./bus.ts";
import type { Transport } from "./config.ts";
import { CODE_LENGTH, KeypadConfirmations } from "./keypad.ts";
import { frozen, hasRunbook, incidentStanding, Ledger, type Incident } from "./ledger.ts";
import type { LlmConfig } from "./planner/anthropic.ts";
import { LlmBudget } from "./planner/budget.ts";
import { LlmPlanner } from "./planner/llm.ts";
import { DeterministicPlanner, type Planner } from "./planner/planner.ts";
import { ProbeClient, ProbeSuperseded } from "./probe-client.ts";
import { readLedger, type Receipt } from "./receipt.ts";
import { RelayServer } from "./relay/server.ts";
import { stageFault } from "./sandbox.ts";
import { standingOf } from "./standing.ts";
import { admissionIdFromClient, CallControl, clientIdentity, hangupTwiml, mintVoiceToken, redactSid, rejectTwiml, relayTwiml, validateTwilioSignature, type TwilioConfig } from "./twilio.ts";
import { Watchdog } from "./watchdog.ts";

export type BridgeConfig = {
  databaseUrl: string;
  checkoutUrl: string;
  probeUrl: string;
  trafficUrl: string;
  checkoutAdminSecret: string;
  alertSecret: string;
  transport: Transport;
  twilio: TwilioConfig;
  llm: LlmConfig | null;
  maxCallSeconds: number;
  softCutoffMs: number;
  watchdogGraceSeconds: number;
  proposalTtlMs: number;
  tokenDelayMs: number;
  tokenTtlSeconds: number;
  pools: PoolConfig[];
  judgeNumbers: string[];
  roster: Record<Role, string>;
  judgeCode: string | null;
  webDir: string;
  receiptsDir: string;
  log?: (line: string) => void;
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
};
const SIMULATED_CALLER_WORD_MS = 70;
const APP_ROUTES = new Set(["/", "/results"]);
const SETUP_FIELDS_FOR_VIEWERS = ["type", "callType", "connectionType", "reconnectAttempt"] as const;

export type Bridge = Awaited<ReturnType<typeof createBridge>>;

function callerCookie(req: IncomingMessage): string | undefined {
  return /(?:^|;\s*)pageout_caller=([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
}

function browserOwner(req: IncomingMessage, res: ServerResponse): string {
  const cookie = callerCookie(req);
  if (cookie) return cookie;
  const id = randomUUID();
  res.setHeader("Set-Cookie", `pageout_caller=${id}; Path=/api; HttpOnly; SameSite=Strict`);
  return id;
}

export function eventForViewers(event: BusEvent): BusEvent {
  if (event.type !== "frame" && event.type !== "relay_note") return event;
  const callSid = redactSid(event.callSid);
  if (event.type === "relay_note") return { ...event, callSid };
  const frame = event.frame as Record<string, unknown>;
  if (frame.type !== "setup") return { ...event, callSid };
  return { ...event, callSid, frame: Object.fromEntries(SETUP_FIELDS_FOR_VIEWERS.filter((k) => k in frame).map((k) => [k, frame[k]])) };
}

function readAlert(body: string) {
  try {
    return parseAlert(body).alerts[0]!;
  } catch (error) {
    throw new HttpError(400, `invalid_alert: ${(error as Error).message}`);
  }
}

function displayPool<T extends { pool: string }>(row: T) {
  const pool = row.pool === "judge" ? "Dedicated review capacity" : row.pool === "public" ? "Public voice budget" : row.pool;
  return { ...row, pool };
}

function displayReceipt(receipt: Receipt): Receipt {
  return { ...receipt, pools: receipt.pools.map(displayPool), calls: receipt.calls.map(displayPool) };
}

const streamKey = (owner: string, id: string) => owner + ":" + id;

export async function createBridge(config: BridgeConfig) {
  const log = config.log ?? ((line: string) => console.log(line));
  const db = new pg.Pool({ connectionString: config.databaseUrl, max: 20, application_name: "pageout-bridge" });
  db.on("error", (error) => log(`bridge pool error: ${error.message}`));
  const saved = await readReceiptFile("verification.json") as { receipt: Receipt } | null;
  const recorded = saved && { ...saved, receipt: displayReceipt(saved.receipt) };
  await prepareIncidentRouting(db, recorded?.receipt.incident.id);
  const bus = new Bus();
  const ledger = new Ledger(db, (incidentId) => bus.emit({ type: "ledger", incidentId }));
  await ledger.recoverInterruptedVerifications();
  const savedIncident = recorded?.receipt.incident;
  const existing = savedIncident && await ledger.incident(savedIncident.id);
  const example = !existing || (existing.source === "public" && existing.openedAt === savedIncident?.openedAt && existing.resolvedAt) ? savedIncident : undefined;
  const keypad = new KeypadConfirmations(db, ledger, config.proposalTtlMs);
  const actuator = new RollbackActuator(db, config.checkoutUrl, config.checkoutAdminSecret);
  const admissions = new Admissions(db, config.maxCallSeconds, config.transport.kind);
  await admissions.configurePools(config.pools);
  const probe = new ProbeClient(config.probeUrl);
  const callControl = new CallControl(config.twilio);
  const llmBudget = config.llm ? new LlmBudget(db, config.llm) : null;
  await llmBudget?.configure();
  const planner: Planner = config.llm && llmBudget ? new LlmPlanner(config.llm, llmBudget, new DeterministicPlanner(), log) : new DeterministicPlanner();
  const liveRelease = (): Promise<{ release: string; since: string }> =>
    fetch(`${config.checkoutUrl}/version`, { cache: "no-store", signal: AbortSignal.timeout(2000) }).then((r) => r.json() as Promise<{ release: string; since: string }>);
  const publicRelayUrl = config.twilio.publicBaseUrl.replace(/^https:/, "wss:") + "/relay";
  const callerStreams = new Map<string, Listener>();
  const relay = new RelayServer(
    {
      ledger,
      keypad,
      actuator,
      admissions,
      probe,
      diagDb: db,
      bus,
      publishFrame(event, privateFrame) {
        // WHY: the local caller has no audio. Deliver its keypad speech and key presses directly, keeping them off the shared bus and replay.
        const call = local?.driver.calls.get(event.callSid);
        const caller = call && !call.ended ? callerStreams.get(streamKey(call.owner, event.incidentId)) : undefined;
        if (caller) caller({ ...event, frame: privateFrame });
        bus.emit(event, caller);
      },
      planner,
      liveRelease: async () => (await liveRelease()).release,
      accountSid: config.twilio.accountSid,
      tokenDelayMs: config.tokenDelayMs,
      softCutoffMs: config.softCutoffMs,
      transport: config.transport.kind,
      log,
    },
    { authToken: config.twilio.authToken, publicRelayUrl },
  );
  const watchdog = new Watchdog({ admissions, bus, callControl, ledger, keypad, relay, graceSeconds: config.watchdogGraceSeconds, log });
  const backgroundJobs = new Set<Promise<void>>();
  const track = (job: Promise<void>) => {
    backgroundJobs.add(job);
    void job.finally(() => backgroundJobs.delete(job));
  };
  let localUrl = "";

  const local =
    config.transport.kind === "local"
      ? (() => {
          const sim = new TwilioSim({
            bridgeLocalUrl: "",
            publicBaseUrl: config.twilio.publicBaseUrl,
            authToken: config.twilio.authToken,
            accountSid: config.twilio.accountSid,
            apiKeySid: config.twilio.apiKeySid,
            apiKeySecret: config.twilio.apiKeySecret,
          });
          return { sim, driver: new MockCallDriver(sim, config.roster, config.judgeNumbers[0]!, log) };
        })()
      : null;

  const twilioParams = async (req: IncomingMessage, pathAndQuery: string): Promise<Record<string, string>> => {
    const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
    const signature = req.headers["x-twilio-signature"]?.toString();
    if (!validateTwilioSignature(config.twilio.authToken, signature, config.twilio.publicBaseUrl + pathAndQuery, params)) {
      throw new HttpError(403, "invalid_twilio_signature");
    }
    if (params.AccountSid !== config.twilio.accountSid) throw new HttpError(403, "wrong_account");
    return params;
  };

  const connectTwiml = (role: Role, pool: Pool) =>
    relayTwiml({ actionUrl: `${config.twilio.publicBaseUrl}/twilio/connect-action`, relayUrl: publicRelayUrl, parameters: { role, pool } });

  async function issueToken(incidentId: string, role: Role, judgeCode: string | null): Promise<{ token: string; identity: string; expiresIn: number; pool: Pool } | { rejected: string }> {
    const pool: Pool = config.judgeCode && judgeCode === config.judgeCode ? "judge" : "public";
    const admitted = await admissions.admit({ incidentId, callSid: null, pool, route: "voice_sdk", role, holdSeconds: config.tokenTtlSeconds });
    if (!admitted.admitted) return { rejected: admitted.reason };
    const identity = clientIdentity(role, admitted.admission.admissionId);
    return { token: mintVoiceToken(config.twilio, identity, config.tokenTtlSeconds), identity, expiresIn: config.tokenTtlSeconds, pool };
  }

  const rosterByNumber = Object.fromEntries(Object.entries(config.roster).map(([role, number]) => [number, role as Role]));
  const trafficJson = async (path: string): Promise<unknown> => {
    try {
      const response = await fetch(`${config.trafficUrl}${path}`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return await response.json();
    } catch (error) {
      log(`traffic request failed: ${(error as Error).message}`);
    }
    throw new HttpError(503, "traffic_unreachable");
  };

  async function visible(owner?: string, id?: string): Promise<Incident[]> {
    const rows = await ledger.visibleIncidents(owner, id);
    if (recorded && example && (!id || id === example.id)) {
      const match = rows.find((i) => i.id === example.id);
      if (match) match.source = "recorded";
      else {
        rows.push({ ...example, source: "recorded", stage: example.stage as Incident["stage"], severity: "sev2", openQuestions: recorded.receipt.openQuestions });
      }
    }
    return rows;
  }

  async function selected(owner: string | undefined, id: unknown): Promise<Incident | null> {
    if (id === undefined) return ledger.latestIncident();
    if (typeof id !== "string" || !/^INC-\d+$/.test(id)) throw new HttpError(404, "no_such_incident");
    const [incident] = await visible(owner, id);
    if (!incident) throw new HttpError(404, "no_such_incident");
    return incident;
  }

  async function liveIncident(owner: string | undefined, id: unknown): Promise<Incident> {
    const incident = await selected(owner, id);
    if (!incident) throw new HttpError(404, "no_such_incident");
    if (incident.source === "recorded") throw new HttpError(409, "recorded_incident");
    return incident;
  }

  async function callable(owner: string | undefined, id: unknown): Promise<Incident> {
    const incident = await liveIncident(owner, id);
    if (incident.superseded) throw new HttpError(409, "not_current_checkout");
    if (incident.stage === "handed_off") throw new HttpError(409, "incident_handed_off");
    return incident;
  }

  const timelineForViewers = async (incidentId: string) =>
    (await ledger.timeline(incidentId)).map((t) => ({ ...t, callSid: t.callSid ? redactSid(t.callSid) : null }));

  async function savedProbe(incident: Incident) {
    const run = (await ledger.probeReceipts(incident.id)).at(-1)?.receipt as RunReceipt | undefined;
    const window = run?.windows[0];
    return run && window ? { rps: window.targetRps, windowMs: window.durationMs, thresholds: run.thresholds } : null;
  }

  async function snapshot(owner?: string, incidentId?: string) {
    const incident = await selected(owner, incidentId);
    if (!incident) return { incident: null };
    if (incident.source === "recorded" && recorded) {
      const receipt = recorded.receipt;
      const receipts = [receipt.baseline, receipt.verify].flatMap((run) => run ? [{ kind: run.kind, id: run.id, receipt: run }] : []);
      const standing = standingOf(incident.stage, receipt.verify ? [{ kind: "verified", detail: { receiptId: receipt.verify.id } }] : [], receipts);
      const completed = receipt.rollback?.actuations ?? 0;
      return {
        incident, recorded, runbook: null, standing: { ...standing, canRestage: false }, timeline: await timelineForViewers(incident.id), receipts,
        calls: [], localCalls: [], attempts: [], proposals: [], pools: receipt.pools,
        actuations: { attempts: completed, completed }, liveRelease: null, traffic: null,
      };
    }
    const runbook = hasRunbook(incident);
    const measuring = runbook && !frozen(incident);
    const [timeline, receipts, attempts, proposals, pools, actuations, release, briefing, traffic] = await Promise.all([
      timelineForViewers(incident.id),
      ledger.probeReceipts(incident.id),
      keypad.attempts(incident.id),
      keypad.proposals(incident.id),
      admissions.pools(),
      actuator.tally(incident.id),
      measuring ? liveRelease() : null,
      buildBriefing(ledger, keypad, incident.id),
      measuring ? trafficJson("/stats") : null,
    ]);
    return {
      incident,
      runbook: runbook ? incident.service : null,
      standing: incidentStanding(incident, timeline, receipts),
      timeline,
      receipts,
      attempts: attempts.map((a) => ({ ...a, callSid: a.callSid ? redactSid(a.callSid) : null })),
      proposals: proposals.map((p) => ({ id: p.id, status: p.status, action: p.action, targetRelease: releaseName(p.targetRelease), authorizedRole: p.authorizedRole, callSid: redactSid(p.callSid), expiresAt: p.expiresAt.toISOString() })),
      pools: pools.map(displayPool),
      actuations,
      liveRelease: release,
      traffic,
      briefing,
      spokenBriefing: spokenBriefing(briefing),
      calls: [...relay.sessions.values()].filter((s) => s.incidentId === incident.id).map((s) => ({ callSid: redactSid(s.callSid), role: s.role, deadlineAt: s.deadlineAt.toISOString(), ended: s.ended, metrics: s.metrics })),
      relayStats: relay.stats,
      localCalls: local ? local.driver.live().filter((c) => c.owner === owner && c.incidentId === incident.id).map((c) => ({ callSid: c.callSid, role: c.role, route: c.route })) : [],
    };
  }

  async function readReceiptFile(name: string): Promise<unknown> {
    try {
      return JSON.parse(releaseName(await readFile(join(config.receiptsDir, name), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function receipts(owner?: string, incidentId?: string) {
    const incident = await selected(owner, incidentId);
    const runbook = incident && hasRunbook(incident);
    const [probed, release, tests] = await Promise.all([
      runbook && !frozen(incident) ? probe.report() : { reachable: null, settings: runbook ? await savedProbe(incident) : null },
      runbook && !frozen(incident) ? liveRelease().then((served) => served.release, () => null) : null,
      readReceiptFile("tests.json"),
    ]);
    const read = incident && incident.source !== "recorded"
      ? await readLedger({ ledger, keypad, actuator, admissions, transport: config.transport, probe: probed.settings, liveRelease: release, planner: planner.info, llmBudget }, incident.id)
      : null;
    return { live: read ? displayReceipt(read.receipt) : null, standing: read?.standing ?? null, actuations: read?.actuations ?? null, probeReachable: probed.reachable, recorded, tests };
  }

  async function serveApp(res: ServerResponse, path: string): Promise<void> {
    const file = resolve(config.webDir, APP_ROUTES.has(path) ? "index.html" : `.${path}`);
    if (!file.startsWith(resolve(config.webDir) + sep)) throw new HttpError(404, "not_found");
    try {
      const body = await readFile(file);
      const hashed = path.startsWith("/assets/");
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-store" });
      res.end(body);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EISDIR" && code !== "ENOTDIR") throw error;
      if (file === resolve(config.webDir, "index.html")) throw new HttpError(404, "not_found");
      const shell = await readFile(join(config.webDir, "index.html")).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code === "ENOENT") throw new HttpError(404, "not_found");
        throw failure;
      });
      res.writeHead(404, { "content-type": MIME[".html"], "cache-control": "no-store" });
      res.end(shell);
    }
  }

  async function sse(req: IncomingMessage, res: ServerResponse, requestedId?: string): Promise<void> {
    const owner = local ? browserOwner(req, res) : callerCookie(req);
    let id = (await selected(owner, requestedId))?.id;
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    const register = () => {
      if (!local || !owner || !id) return;
      const key = streamKey(owner, id);
      if (!callerStreams.has(key)) callerStreams.set(key, write);
    };
    const unregister = () => {
      if (!owner || !id) return;
      const key = streamKey(owner, id);
      if (callerStreams.get(key) === write) callerStreams.delete(key);
    };
    const write = (event: BusEvent) => {
      if (!requestedId && event.type === "incident_opened" && event.runbook && event.incidentId !== id) {
        unregister();
        id = event.incidentId;
        register();
      }
      if (event.incidentId === id) res.write(`data: ${JSON.stringify(eventForViewers(event))}\n\n`);
    };
    if (id) for (const event of bus.replay(id)) write(event);
    register();
    const unsubscribe = bus.subscribe(write);
    const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    res.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      unregister();
    });
  }

  async function ingestAlert(res: ServerResponse, body: string, signature: string | undefined, owner?: string): Promise<void> {
    const check = verifyAlertSignature(config.alertSecret, body, signature, Math.floor(Date.now() / 1000));
    if (!check.ok) throw new HttpError(401, check.reason);
    const alert = readAlert(body);
    const { incident, created } = await ledger.openIncident({
      owner,
      fingerprint: alert.fingerprint,
      service: alert.labels.service!,
      title: alert.annotations.summary ?? alert.labels.alertname!,
      severity: alert.labels.severity ?? "sev3",
      suspectRelease: alert.labels.release ?? null,
    });
    if (created) {
      bus.emit({ type: "incident_opened", incidentId: incident.id, at: Date.now(), runbook: hasRunbook(incident) });
      await ledger.record(incident.id, "alert_ingested", "alertmanager", `${alert.labels.alertname} firing for ${alert.labels.service} (release ${alert.labels.release ?? "unknown"}).`, { alert });
    }
    if (created && hasRunbook(incident)) {
      track(
        probe
          .run(
            "baseline",
            null,
            (w) => bus.emit({ type: "probe_window", incidentId: incident.id, kind: "baseline", at: Date.now(), window: w }),
            (progress) => bus.emit({ type: "probe_progress", incidentId: incident.id, kind: "baseline", at: Date.now(), progress }),
          )
          .then(async (receipt) => {
            await ledger.addProbeReceipt(incident.id, receipt.id, "baseline", receipt.passed, receipt);
            await ledger.record(incident.id, "baseline_recorded", "probe", receipt.summary, { receiptId: receipt.id });
          })
          .catch(async (error: Error) => {
            if (!(error instanceof ProbeSuperseded)) return log(`baseline probe failed: ${error.stack}`);
            await ledger.record(incident.id, "baseline_superseded", "probe", "Checkout changed during the baseline. The unfinished measurement was discarded.");
          }),
      );
    }
    sendJson(res, created ? 201 : 200, { incidentId: incident.id, created });
  }

  async function localCallRoute(req: IncomingMessage, res: ServerResponse, method: string, path: string, driver: MockCallDriver): Promise<void> {
    const owner = browserOwner(req, res);
    if (method === "POST" && path === "/api/local/calls") {
      const body = await readJson<{ role?: Role; route?: Route; incidentId?: string }>(req);
      if (!body?.role || !ROLES.includes(body.role)) throw new HttpError(400, "unknown_role");
      if (body.route !== undefined && body.route !== "voice_sdk" && body.route !== "pstn") throw new HttpError(400, "unknown_route");
      const incident = await callable(owner, body.incidentId);
      const started = await driver.start(owner, incident.id, body.role, body.route ?? "voice_sdk", async (role) => {
        const issued = await issueToken(incident.id, role, config.judgeCode);
        return "rejected" in issued ? issued : { identity: issued.identity };
      });
      return sendJson(res, "rejected" in started ? 429 : 201, started);
    }
    const m = /^\/api\/local\/calls\/(CA\w+)\/(say|interrupt|dtmf|drop|hangup)$/.exec(path);
    if (method !== "POST" || !m) throw new HttpError(404, "not_found");
    const callSid = m[1]!;
    if (!driver.owns(owner, callSid)) throw new HttpError(404, "no_live_call");
    const call = driver.get(callSid);
    const body = await readJson<{ text?: string; digits?: string; incidentId?: string }>(req);
    if (body.incidentId !== undefined && call.incidentId !== body.incidentId) throw new HttpError(404, "no_live_call");
    if (m[2] === "say") await call.client.speak((body.text ?? "").slice(0, 400), SIMULATED_CALLER_WORD_MS);
    if (m[2] === "interrupt") call.client.interrupt();
    if (m[2] === "dtmf") call.client.dtmf((body.digits ?? "").replace(/[^0-9*#]/g, "").slice(0, 16));
    if (m[2] === "drop") await driver.dropAndReconnect(callSid);
    if (m[2] === "hangup") await driver.hangup(callSid);
    sendJson(res, 200, { ok: true });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://local");
    const path = url.pathname;
    const method = req.method ?? "GET";

    const incidentId = url.searchParams.get("incidentId") ?? undefined;
    if (method === "POST" && path === "/api/alerts/ingest") return ingestAlert(res, await readBody(req), req.headers[SIGNATURE_HEADER]?.toString());
    if (method === "POST" && path === "/api/alerts/test") {
      const body = JSON.stringify(testAlert(await readJson(req)));
      const signature = signAlert(config.alertSecret, body, Math.floor(Date.now() / 1000));
      return ingestAlert(res, body, signature, browserOwner(req, res));
    }
    if (method === "GET" && path === "/api/incidents") return sendJson(res, 200, await visible(browserOwner(req, res)));
    if (method === "GET" && path === "/api/config") {
      const callSettings = {
        now: Date.now(),
        modelEnabled: planner.info.mode === "llm",
        transport: config.transport.kind,
        phoneNumber: config.transport.kind === "twilio" ? config.transport.phoneNumber : null,
        rollbackTarget: GOOD_RELEASE,
        proposalTtlMs: config.proposalTtlMs,
        codeLength: CODE_LENGTH,
        maxCallSeconds: config.maxCallSeconds,
      };
      if (incidentId !== undefined) {
        const incident = await liveIncident(callerCookie(req), incidentId);
        if (!hasRunbook(incident)) return sendJson(res, 200, { ...callSettings, probe: null, trafficRps: null });
        if (frozen(incident)) {
          const settings = await savedProbe(incident);
          return sendJson(res, 200, { ...callSettings, probe: settings, trafficRps: settings ? 0 : null });
        }
      }
      const [probed, traffic] = await Promise.all([probe.report(), trafficJson("/stats") as Promise<{ rps: number }>]);
      if (!probed.settings) throw new HttpError(503, "probe_unreachable");
      return sendJson(res, 200, { ...callSettings, probe: probed.settings, probeReachable: probed.reachable, trafficRps: traffic.rps });
    }
    if (method === "GET" && path === "/api/incident") return sendJson(res, 200, await snapshot(callerCookie(req), incidentId));
    if (method === "GET" && path === "/api/traffic") {
      const selectedIncident = await selected(callerCookie(req), incidentId);
      if (selectedIncident && !hasRunbook(selectedIncident)) throw new HttpError(404, "no_traffic");
      if (selectedIncident && frozen(selectedIncident)) return sendJson(res, 200, { stats: null, samples: [] });
      const after = Number(url.searchParams.get("after") ?? 0);
      return sendJson(res, 200, await trafficJson(`/samples?after=${Number.isFinite(after) ? Math.max(0, Math.floor(after)) : 0}`));
    }
    if (method === "GET" && path === "/api/receipts") return sendJson(res, 200, await receipts(callerCookie(req), incidentId));
    if (method === "GET" && path === "/api/events") return sse(req, res, incidentId);
    if (method === "POST" && path === "/api/sandbox/restage") {
      const body = await readJson<{ incidentId?: string }>(req);
      const requested = body?.incidentId ?? incidentId;
      if (requested !== undefined) await liveIncident(callerCookie(req), requested);
      const staged = await stageFault({ checkoutUrl: config.checkoutUrl, checkoutAdminSecret: config.checkoutAdminSecret, alertSecret: config.alertSecret, ledger, admissions, ingestUrl: () => `${localUrl}/api/alerts/ingest` }, requested);
      return sendJson(res, 201, staged);
    }
    if (method === "POST" && path === "/api/voice-token") {
      if (config.transport.kind !== "twilio") throw new HttpError(404, "local_sandbox_has_no_voice_sdk");
      const body = await readJson<{ role?: Role; incidentId?: string }>(req);
      if (!body?.role || !ROLES.includes(body.role)) throw new HttpError(400, "unknown_role");
      const incident = await callable(callerCookie(req), body.incidentId);
      const issued = await issueToken(incident.id, body.role, req.headers["x-judge-code"]?.toString() ?? null);
      return sendJson(res, "rejected" in issued ? 429 : 200, "rejected" in issued ? issued : { ...issued, pool: issued.pool === "judge" ? "review" : "public" });
    }
    const approve = /^\/api\/incidents\/([\w-]+)\/approve$/.exec(path);
    if (method === "POST" && approve) {
      await callable(callerCookie(req), approve[1]);
      await keypad.refuseChannel(approve[1]!, "http_ui", null, "POST /approve from the web UI");
      return sendJson(res, 403, { error: "keypad_only", message: "Rollback approval only counts as keypad digits on the live call." });
    }

    if (method === "POST" && path === "/twilio/voice") {
      const params = await twilioParams(req, path + url.search);
      const pool: Pool = config.judgeNumbers.includes(params.To ?? "") ? "judge" : "public";
      const role = rosterByNumber[params.From ?? ""] ?? "primary-oncall";
      const incident = local && params.IncidentId ? await ledger.incident(params.IncidentId) : await ledger.latestIncident();
      if (!incident || incident.stage === "handed_off") return sendXml(res, 200, rejectTwiml());
      const admitted = await admissions.admit({ incidentId: incident.id, callSid: params.CallSid!, pool, route: "pstn", role });
      if (!admitted.admitted) {
        log(`rejected ${redactSid(params.CallSid!)}: ${admitted.reason}`);
        return sendXml(res, 200, rejectTwiml());
      }
      return sendXml(res, 200, connectTwiml(admitted.admission.role, admitted.admission.pool));
    }
    if (method === "POST" && path === "/twilio/voice/sdk") {
      const params = await twilioParams(req, path + url.search);
      const admissionId = admissionIdFromClient(params.From ?? "");
      if (!admissionId) return sendXml(res, 200, rejectTwiml());
      const bound = (await admissions.bindToken(admissionId, params.CallSid!)) ?? (await admissions.byCallSid(params.CallSid!));
      if (!bound?.incidentId || bound.admissionId !== admissionId || bound.status !== "active") return sendXml(res, 200, rejectTwiml());
      return sendXml(res, 200, connectTwiml(bound.role, bound.pool));
    }
    if (method === "POST" && path === "/twilio/connect-action") {
      const params = await twilioParams(req, path + url.search);
      const callSid = params.CallSid!;
      const ended = await admissions.end(callSid, `connect_action:${params.SessionStatus ?? "unknown"}`);
      relay.endCall(callSid);
      const incidentId = ended?.incidentId;
      if (incidentId) {
        await keypad.clearForCallEnded(incidentId, callSid);
        await ledger.record(incidentId, "call_ended", "twilio", `Relay session ${params.SessionStatus ?? "ended"}; <Connect action> answered <Hangup/>.`, { handoffData: params.HandoffData ?? null }, callSid);
        bus.emit({ type: "relay_note", incidentId, callSid, at: Date.now(), note: "call_ended", detail: { sessionStatus: params.SessionStatus ?? "unknown" } });
      }
      return sendXml(res, 200, hangupTwiml());
    }

    if (local && path.startsWith("/api/local/")) return localCallRoute(req, res, method, path, local.driver);
    if (local && path.startsWith(`${SIM_REST_PREFIX}/`)) return local.sim.handleRest(req, res, path.slice(SIM_REST_PREFIX.length));
    if ((method === "GET" || method === "HEAD") && path !== "/api" && !path.startsWith("/api/")) return serveApp(res, path);
    throw new HttpError(404, "not_found");
  }

  const server: Server = createServer((req, res) => {
    route(req, res).catch((error: Error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log(`bridge 500 ${req.method} ${req.url}: ${error.stack}`);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "internal_error" : error.message });
      else res.end();
    });
  });
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url ?? "/", "http://local").pathname !== "/relay") {
      socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    relay.handleUpgrade(req, socket, head);
  });

  return {
    server,
    db,
    bus,
    ledger,
    keypad,
    actuator,
    admissions,
    relay,
    watchdog,
    probe,
    local,
    issueToken,
    snapshot,
    receipts,
    reconcilerAppName: RECONCILER_APP_NAME,
    bindLocalUrl(url: string) {
      localUrl = url;
      if (!local) return;
      local.sim.config.bridgeLocalUrl = url;
      config.twilio.apiBase = `${url}${SIM_REST_PREFIX}`;
    },
    async settle(): Promise<void> {
      await Promise.all([...backgroundJobs]);
      await Promise.all([...relay.sessions.values()].map((s) => s.idle()));
    },
    async stop(): Promise<void> {
      await watchdog.stop();
      await local?.driver.closeAll();
      await relay.close();
      await Promise.all([...backgroundJobs]);
      await db.end();
    },
  };
}
