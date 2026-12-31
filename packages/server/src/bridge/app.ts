import { Services, Vault } from "./services.ts";
import { Phones, type Limits } from "./phones.ts";
import { incidentRecord } from "./record.ts";
import { Workspace } from "./workspace.ts";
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
import { Admissions, ROLES, type AdmissionTarget, type PoolConfig, type Role, type Pool, type Route } from "./admission.ts";
import { parseAlert, SIGNATURE_HEADER, verifyAlertSignature } from "./alerts.ts";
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
import { stageFault, withCheckout } from "./sandbox.ts";
import {
  admissionIdFromClient,
  CallControl,
  clientIdentity,
  hangupTwiml,
  mintVoiceToken,
  redactSid,
  rejectTwiml,
  relayTwiml,
  sayTwiml,
  validateTwilioSignature,
  type TwilioConfig,
} from "./twilio.ts";
import { Watchdog } from "./watchdog.ts";

export type BridgeConfig = {
  databaseUrl: string;
  checkoutUrl: string;
  probeUrl: string;
  trafficUrl: string;
  checkoutAdminSecret: string;
  alertSecret: string;
  transport: Transport;
  limits: Limits;
  twilio: TwilioConfig;
  llm: LlmConfig | null;
  maxCallSeconds: number;
  softCutoffMs: number;
  watchdogGraceSeconds: number;
  proposalTtlMs: number;
  tokenDelayMs: number;
  tokenTtlSeconds: number;
  pools: PoolConfig[];
  reservedNumbers: string[];
  roster: Record<Role, string>;
  recoveryIntervalMs: number;
  webDir: string;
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
const APP_ROUTES = new Set(["/", "/app", "/privacy"]);
const SETUP_FIELDS_FOR_VIEWERS = ["type", "callType", "connectionType", "reconnectAttempt"] as const;

export type Bridge = Awaited<ReturnType<typeof createBridge>>;

function callerCookie(req: IncomingMessage): string | undefined {
  return /(?:^|;\s*)pageout_caller=([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
}

function browserOwner(req: IncomingMessage, res: ServerResponse): string {
  const cookie = callerCookie(req);
  if (cookie) return cookie;
  const id = randomUUID();
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `pageout_caller=${id}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}`);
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
    return parseAlert(body).alerts.filter((a) => a.status === "firing");
  } catch (error) {
    throw new HttpError(400, `invalid_alert: ${(error as Error).message}`);
  }
}

function displayPool<T extends { pool: string }>(row: T) {
  const pool = row.pool === "public" ? "Browser" : "Calls";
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
  await prepareIncidentRouting(db);
  const bus = new Bus();
  const ledger = new Ledger(db, (incidentId) => bus.emit({ type: "ledger", incidentId }));
  await ledger.recoverInterruptedVerifications();
  const keypad = new KeypadConfirmations(db, ledger, config.proposalTtlMs);
  const actuator = new RollbackActuator(db, config.checkoutUrl, config.checkoutAdminSecret);
  const admissions = new Admissions(db, config.maxCallSeconds, config.transport.kind);
  await admissions.configurePools(config.pools);
  const probe = new ProbeClient(config.probeUrl);
  const callControl = new CallControl(config.twilio);
  const vault = new Vault(config.alertSecret);
  const phones = new Phones(ledger, vault, config, callControl);
  const services = new Services(ledger, vault, config.recoveryIntervalMs);
  const workspace = new Workspace(services, phones);
  const sweep = setInterval(() => phones.sweep().catch((error:Error) => log("Dial cleanup failed: "+error.name)), 15000).unref();
  const llmBudget = config.llm ? new LlmBudget(db, config.llm) : null;
  await llmBudget?.configure();
  const planner: Planner =
    config.llm && llmBudget ? new LlmPlanner(config.llm, llmBudget, new DeterministicPlanner(), log) : new DeterministicPlanner();
  const liveRelease = (): Promise<{ release: string; since: string }> =>
    fetch(`${config.checkoutUrl}/version`, { cache: "no-store", signal: AbortSignal.timeout(2000) }).then(
      (r) => r.json() as Promise<{ release: string; since: string }>,
    );
  const publicRelayUrl = config.twilio.publicBaseUrl.replace(/^https:/, "wss:") + "/relay";
  const callerStreams = new Map<string, Listener>();
  const relay = new RelayServer(
    {
      ledger,
      keypad,
      phones,
      services,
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
          return { sim, driver: new MockCallDriver(sim, config.roster, config.reservedNumbers[0]!, log) };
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

  async function connectPhone(target: AdmissionTarget, callSid: string, pool: Pool, role: Role = "primary-oncall") {
    const entry = await admissions.admit({ ...target, callSid, role, route: "pstn", pool });
    if (!entry.admitted) {
      if (entry.reason === "over_budget") return hangupTwiml("PageOut has reached its daily limit for calls. Please try again later.");
      if (entry.reason === "over_concurrency") return hangupTwiml("All lines are busy. Please try again shortly.");
      return hangupTwiml("PageOut is unavailable. Please try again later.");
    }
    if (entry.admission.status !== "active") return hangupTwiml("This call has ended.");
    return connectTwiml(entry.admission.role, entry.admission.pool);
  }

  async function issueToken(
    incidentId: string,
    role: Role,
    pool: Pool,
    owner?: string,
  ): Promise<{ token: string; identity: string; expiresIn: number; pool: Pool } | { rejected: string }> {
    const admitted = await admissions.admit({
      incidentId,
      callSid: null,
      pool,
      route: "voice_sdk",
      role,
      holdSeconds: config.tokenTtlSeconds,
    });
    if (!admitted.admitted) return { rejected: admitted.reason };
    if (owner)
      await db.query(
        `UPDATE pageout.admissions a SET member=m.id FROM pageout.sessions x JOIN pageout.members m ON x.member=m.id
      JOIN pageout.services s ON s.team=m.team JOIN pageout.incidents i ON i.service_id=s.id
      WHERE a.admission_id=$1 AND x.owner=$2 AND x.expires>now() AND i.id=a.incident_id`,
        [admitted.admission.admissionId, owner],
      );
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
    return ledger.visibleIncidents(owner, id);
  }

  async function selected(owner: string | undefined, id: unknown): Promise<Incident | null> {
    if (id === undefined) {
      const current = await ledger.latestIncident();
      return current ? ((await ledger.visibleIncidents(owner, current.id))[0] ?? null) : null;
    }
    if (typeof id !== "string" || !/^INC-\d+$/.test(id)) throw new HttpError(404, "no_such_incident");
    const [incident] = await visible(owner, id);
    if (!incident) throw new HttpError(404, "no_such_incident");
    return incident;
  }

  async function liveIncident(owner: string | undefined, id: unknown): Promise<Incident> {
    const incident = await selected(owner, id);
    if (!incident) throw new HttpError(404, "no_such_incident");
    return incident;
  }

  async function callable(owner: string | undefined, id: unknown): Promise<Incident> {
    const incident = await liveIncident(owner, id);
    if (incident.serviceId && incident.resolvedAt) throw new HttpError(409, "incident_closed");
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
      proposals: proposals.map((p) => ({
        id: p.id,
        status: p.status,
        action: p.action,
        targetRelease: releaseName(p.targetRelease),
        authorizedRole: p.authorizedRole,
        callSid: redactSid(p.callSid),
        expiresAt: p.expiresAt.toISOString(),
      })),
      pools: pools.map(displayPool),
      actuations,
      liveRelease: release,
      traffic,
      briefing,
      spokenBriefing: spokenBriefing(briefing),
      calls: [...relay.sessions.values()]
        .filter((s) => s.incidentId === incident.id)
        .map((s) => ({
          callSid: redactSid(s.callSid),
          role: s.role,
          deadlineAt: s.deadlineAt.toISOString(),
          ended: s.ended,
          metrics: s.metrics,
        })),
      relayStats: relay.stats,
      localCalls: local
        ? local.driver
            .live()
            .filter((c) => c.owner === owner && c.incidentId === incident.id)
            .map((c) => ({ callSid: c.callSid, role: c.role, route: c.route }))
        : [],
    };
  }

  async function receipts(owner?: string, incidentId?: string) {
    const incident = await selected(owner, incidentId);
    const runbook = incident && hasRunbook(incident);
    const [probed, release] = await Promise.all([
      runbook && !frozen(incident) ? probe.report() : { reachable: null, settings: runbook ? await savedProbe(incident) : null },
      runbook && !frozen(incident)
        ? liveRelease().then(
            (served) => served.release,
            () => null,
          )
        : null,
    ]);
    const read = incident
      ? await readLedger(
          {
            ledger,
            keypad,
            actuator,
            admissions,
            transport: config.transport,
            probe: probed.settings,
            liveRelease: release,
            planner: planner.info,
            llmBudget,
          },
          incident.id,
        )
      : null;
    return {
      live: read ? displayReceipt(read.receipt) : null,
      standing: read?.standing ?? null,
      actuations: read?.actuations ?? null,
      probeReachable: probed.reachable,
    };
  }

  async function serveApp(res: ServerResponse, path: string): Promise<void> {
    const file = resolve(config.webDir, APP_ROUTES.has(path) ? "index.html" : `.${path}`);
    if (!file.startsWith(resolve(config.webDir) + sep)) throw new HttpError(404, "not_found");
    try {
      const body = await readFile(file);
      const hashed = path.startsWith("/assets/");
      res.writeHead(200, {
        "content-type": MIME[extname(file)] ?? "application/octet-stream",
        "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-store",
      });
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

  const viewers = new Map<ServerResponse, string>();
  phones.revoke = async (owners, sids) => {
    for (const [response, owner] of viewers) if (owners.includes(owner)) response.end();
    for (const sid of sids) relay.endCall(sid);
    for (const sid of sids) {
      const ended = await admissions.end(sid, "access_revoked");
      if (ended?.incidentId) await keypad.clearForCallEnded(ended.incidentId, sid);
    }
    await admissions.expireUnusedTokens();
  };
  async function sse(req: IncomingMessage, res: ServerResponse, requestedId?: string): Promise<void> {
    const owner = local ? browserOwner(req, res) : callerCookie(req);
    let id = (await selected(owner, requestedId))?.id;
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    if (owner) viewers.set(res, owner);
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
      if (local && !requestedId && event.type === "incident_opened" && event.runbook && event.incidentId !== id) {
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
      viewers.delete(res);
      clearInterval(heartbeat);
      unsubscribe();
      unregister();
    });
  }

  async function ingestAlert(res: ServerResponse, body: string, signature: string | undefined, owner?: string): Promise<void> {
    const check = verifyAlertSignature(config.alertSecret, body, signature, Math.floor(Date.now() / 1000));
    if (!check.ok) throw new HttpError(401, check.reason);
    const alerts = readAlert(body);
    const visitor = !owner ? JSON.parse(body).visitor : undefined;
    const results = [];
    for (const alert of alerts) {
      if (!alert.labels.service) throw new HttpError(400, "invalid_alert");

      const { incident, created } = await ledger.openIncident({
        owner,
        fingerprint: alert.fingerprint,
        visitor,
        service: alert.labels.service!,
        title: alert.annotations.summary ?? alert.labels.alertname!,
        severity: alert.labels.severity ?? "sev3",
        suspectRelease: alert.labels.release ?? null,
      });
      if (created) {
        if (!visitor) bus.emit({ type: "incident_opened", incidentId: incident.id, at: Date.now(), runbook: hasRunbook(incident) });
        await ledger.record(
          incident.id,
          "alert_ingested",
          "alertmanager",
          `${alert.labels.alertname} firing for ${alert.labels.service} (release ${alert.labels.release ?? "unknown"}).`,
          { alert },
        );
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
              for (const session of relay.sessions.values()) {
                if (session.incidentId === incident.id) session.baselineReady(receipt.windows[0]!);
              }
              await ledger.record(incident.id, "baseline_recorded", "probe", receipt.summary, { receiptId: receipt.id });
            })
            .catch(async (error: Error) => {
              if (!(error instanceof ProbeSuperseded)) return log(`baseline probe failed: ${error.stack}`);
              await ledger.record(
                incident.id,
                "baseline_superseded",
                "probe",
                "Checkout changed during the baseline. The unfinished measurement was discarded.",
              );
            }),
        );
      }
      results.push({ incidentId: incident.id, created });
    }
    sendJson(res, results.some((r) => r.created) ? 201 : 200, results.length === 1 ? results[0] : { incidents: results });
  }

  async function localCallRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    path: string,
    driver: MockCallDriver,
  ): Promise<void> {
    const owner = browserOwner(req, res);
    if (method === "POST" && path === "/api/local/calls") {
      const body = await readJson<{ role?: Role; route?: Route; incidentId?: string }>(req);
      if (!body?.role || !ROLES.includes(body.role)) throw new HttpError(400, "unknown_role");
      if (body.route !== undefined && body.route !== "voice_sdk" && body.route !== "pstn") throw new HttpError(400, "unknown_route");
      const incident = await callable(owner, body.incidentId);
      const started = await driver.start(owner, incident.id, body.role, body.route ?? "voice_sdk", async (role) => {
        const issued = await issueToken(incident.id, role, incident.serviceId ? "reserved" : "public", owner);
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
    if (method === "POST" && path.startsWith("/api/workspace") && req.headers["sec-fetch-site"] === "cross-site")
      throw new HttpError(403, "wrong_origin");
    if (path === "/api/contact.vcf" && method === "GET" && phones.number) {
      res.writeHead(200, { "content-type": "text/vcard", "content-disposition": "attachment; filename=PageOut.vcf" });
      res.end(["BEGIN:VCARD", "VERSION:3.0", "FN:PageOut", "TEL;TYPE=VOICE:" + phones.number, "END:VCARD", ""].join("\r\n"));
      return;
    }
    const sampleConfig = (visitor?: string) => ({
      visitor,
      checkoutUrl: config.checkoutUrl,
      checkoutAdminSecret: config.checkoutAdminSecret,
      alertSecret: config.alertSecret,
      ledger,
      admissions,
      ingestUrl: () => localUrl + "/api/alerts/ingest",
    });
    if (path.startsWith("/api/workspace") || path.startsWith("/api/hooks/")) {
      const owner = browserOwner(req, res);
      return workspace.route(req, res, url, owner, () => stageFault(sampleConfig(owner)));
    }
    const dial = /^\/twilio\/dials\/([a-f0-9-]+)(?:\/(answer|status))?$/.exec(path);
    if (method === "POST" && dial && phones.number) {
      const params = await twilioParams(req, path + url.search);
      const xml = await phones.webhook(dial[1]!, dial[2] ?? "", params, (id, team) =>
        connectPhone({ incidentId: id }, params.CallSid!, team ? "reserved" : "public"),
      );
      if (dial[2] === "status" && ["completed", "busy", "no-answer", "failed", "canceled"].includes(params.CallStatus!)) {
        const ended = await admissions.end(params.CallSid!, "status_callback");
        if (ended?.incidentId) await keypad.clearForCallEnded(ended.incidentId, params.CallSid!);
        relay.endCall(params.CallSid!);
      }
      return sendXml(res, 200, xml);
    }
    if (method === "POST" && path === "/api/alerts/ingest")
      return ingestAlert(res, await readBody(req), req.headers[SIGNATURE_HEADER]?.toString());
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
    if (method === "GET" && path === "/api/record") {
      const incident = await liveIncident(callerCookie(req), incidentId);
      return sendJson(res, 200, await incidentRecord(incident, ledger, keypad, relay, phones));
    }
    if (method === "GET" && path === "/api/incident") return sendJson(res, 200, await snapshot(callerCookie(req), incidentId));
    if (method === "GET" && path === "/api/traffic") {
      const selectedIncident = await selected(callerCookie(req), incidentId);
      if (selectedIncident && !hasRunbook(selectedIncident)) throw new HttpError(404, "no_traffic");
      if (selectedIncident && frozen(selectedIncident)) return sendJson(res, 200, { stats: null, samples: [] });
      const after = Number(url.searchParams.get("after") ?? 0);
      return sendJson(res, 200, await trafficJson(`/samples?after=${Number.isFinite(after) ? Math.max(0, Math.floor(after)) : 0}`));
    }
    if (local && method === "GET" && path === "/api/local/measurements")
      return sendJson(res, 200, await receipts(callerCookie(req), incidentId));
    if (method === "GET" && path === "/api/events") return sse(req, res, incidentId);
    if (local && method === "POST" && path === "/api/sandbox/restage") {
      const body = await readJson<{ incidentId?: string }>(req);
      const requested = body?.incidentId ?? incidentId;
      if (requested !== undefined) await liveIncident(callerCookie(req), requested);
      const staged = await stageFault(sampleConfig(), requested);
      return sendJson(res, 201, staged);
    }
    if (method === "POST" && path === "/api/voice-token") {
      if (config.transport.kind !== "twilio") throw new HttpError(404, "local_sandbox_has_no_voice_sdk");
      const body = await readJson<{ role?: Role; incidentId?: string }>(req);
      if (!body?.role || !ROLES.includes(body.role)) throw new HttpError(400, "unknown_role");
      const incident = await callable(callerCookie(req), body.incidentId);
      const issued = await issueToken(incident.id, body.role, incident.serviceId ? "reserved" : "public", callerCookie(req));
      return sendJson(
        res,
        "rejected" in issued ? 429 : 200,
        "rejected" in issued ? issued : { ...issued, pool: issued.pool === "reserved" ? "reserved" : "public" },
      );
    }
    const approve = /^\/api\/incidents\/([\w-]+)\/approve$/.exec(path);
    if (method === "POST" && approve) {
      await callable(callerCookie(req), approve[1]);
      await keypad.refuseChannel(approve[1]!, "http_ui", null, "POST /approve from the web UI");
      return sendJson(res, 403, { error: "keypad_only", message: "Rollback approval only counts as keypad digits on the live call." });
    }

    if (method === "POST" && path === "/twilio/voice") {
      const params = await twilioParams(req, path + url.search);
      if (config.transport.kind === "twilio") {
        if (!phones.number || params.To !== phones.number) return sendXml(res, 200, rejectTwiml());
        if (params.Digits !== "1")
          return sendXml(
            res,
            200,
            `<Response><Gather action="/twilio/voice" numDigits="1">${sayTwiml(
              "Welcome to PageOut. Press one for a sample checkout call. We save a written transcript.",
            )}</Gather><Hangup/></Response>`,
          );
        try {
          const xml = await withCheckout(sampleConfig(randomUUID()), (stage, checkoutUntil) =>
            connectPhone({ stage, checkoutUntil }, params.CallSid!, "public"),
          );
          return sendXml(res, 200, xml);
        } catch (error) {
          if (!(error instanceof HttpError) || error.status !== 409) throw error;
          return sendXml(res, 200, hangupTwiml("Another call is running. Please try again shortly."));
        }
      }
      const pool: Pool = config.reservedNumbers.includes(params.To ?? "") ? "reserved" : "public";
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
      await db.query("UPDATE pageout.dials SET state='ended' WHERE sid=$1 AND state='answered'", [callSid]);
      const incidentId = ended?.incidentId;
      if (incidentId) {
        await keypad.clearForCallEnded(incidentId, callSid);
        await ledger.record(
          incidentId,
          "call_ended",
          "twilio",
          `Relay session ${params.SessionStatus ?? "ended"}; <Connect action> answered <Hangup/>.`,
          { handoffData: params.HandoffData ?? null },
          callSid,
        );
        bus.emit({
          type: "relay_note",
          incidentId,
          callSid,
          at: Date.now(),
          note: "call_ended",
          detail: { sessionStatus: params.SessionStatus ?? "unknown" },
        });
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
      const status = error instanceof HttpError ? error.status : (error as pg.DatabaseError).code === "23505" ? 409 : 500;
      if (status === 500) log(`Request failed: ${error.name}`);
      if (!res.headersSent)
        sendJson(res, status, { error: error instanceof HttpError ? error.message : status === 409 ? "conflict" : "internal_error" });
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
    phones,
    services,
    connectPhone,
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
      clearInterval(sweep);
      await watchdog.stop();
      await local?.driver.closeAll();
      await relay.close();
      await Promise.all([...backgroundJobs]);
      await db.end();
    },
  };
}
