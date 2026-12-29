export type Role = "primary-oncall" | "secondary-responder";
export type Route = "voice_sdk" | "pstn";
export type TransportKind = "local" | "twilio";

export type Thresholds = { maxErrorRate: number; maxP99Ms: number; minRequestsPerWindow: number };
export type ProbeSettings = { windowMs: number; rps: number; thresholds: Thresholds };

export type CallSettings = {
  now: number;
  modelEnabled?: boolean;
  transport: TransportKind;
  phoneNumber: string | null;
  rollbackTarget: string;
  proposalTtlMs: number;
  codeLength: number;
  maxCallSeconds: number;
};
export type CheckoutConfig = CallSettings & { probe: ProbeSettings; trafficRps: number };
export type Config = CheckoutConfig | (CallSettings & { probe: null; trafficRps: null });

export type PlannerReceipt =
  | { mode: "deterministic" }
  | {
      mode: "llm";
      model: string;
      endpoint: string;
      capMicros: number;
      committedMicros: number;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      costMicros: number;
      ttftMs: number[];
      interrupted: number;
      failed: number;
      turnsOverCap: number;
    };

export type ProbeWindow = {
  index: number;
  startedAt: string;
  endedAt: string;
  requests: number;
  errors: number;
  errorRate: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  releaseBefore: string;
  releaseAfter: string;
  sequence: string;
  passed: boolean;
  failures: string[];
};

export type RunReceipt = {
  id: string;
  kind: "calibration" | "baseline" | "verify";
  expectedRelease: string | null;
  thresholds: Thresholds;
  windows: ProbeWindow[];
  passed: boolean;
  summary: string;
  startedAt: string;
  endedAt: string;
};

export type Blocker = {
  pid: number;
  applicationName: string;
  release: string | null;
  query: string;
  heldMs: number;
  locks: { relation: string; mode: string }[];
  waitingPids: number[];
};
export type LockSnapshot = { sampledAt: string; blockers: Blocker[]; waitingTotal: number; samples: number };

export type Stage = "ingested" | "diagnosing" | "proposed" | "confirmed" | "applying" | "verifying" | "resolved" | "verify_failed" | "apply_failed" | "handed_off";

export type MissedWindow = { window: number; requests: number; errors: number; text: string };
export type Verification =
  | { outcome: "passed"; receiptId: string; windows: number; requests: number; errors: number; worstP99Ms: number }
  | { outcome: "missed"; receiptId: string; windows: number; missed: MissedWindow[] }
  | { outcome: "interrupted"; reason: string };
export type Standing = {
  state: "open" | "applying" | "apply_failed" | "verifying" | "not_verified" | "recovered";
  canProposeRollback: boolean;
  canReverify: boolean;
  canRestage: boolean;
  verification: Verification | null;
};

export type Incident = {
  superseded?: boolean;
  response?: "acknowledged" | "handoff_prepared";
  id: string;
  service: string;
  title: string;
  severity: string;
  stage: Stage;
  suspectRelease: string | null;
  targetRelease: string | null;
  openedAt: string;
  resolvedAt: string | null;
  openQuestions: string[];
};

export type IncidentSummary = Incident & { source: "public" | "test" | "recorded" };
export type TestAlert = { serviceName: string; summary: string; severity: "sev1" | "sev2" | "sev3" | "sev4" | "sev5" };
export type TestAlertResult = { incidentId: string; created: boolean };

export type TimelineEntry = { id: number; at: string; kind: string; actor: string; summary: string; detail: Record<string, unknown>; callSid: string | null };
export type ProposalView = { id: string; status: "pending" | "consumed" | "expired" | "superseded" | "cleared_new_call" | "cleared_call_ended"; action: string; targetRelease: string; authorizedRole: Role; callSid: string; expiresAt: string };
export type TrafficStats = { windowMs: number; rps: number; requests: number; ok: number; errors: number; errorRate: number; p50Ms: number; p99Ms: number; lastRelease: string | null; transportFailures: number };
export type TrafficSample = { seq: number; sentAt: number; ok: boolean; ms: number };
export type Pool = { pool: string; capMicros: number; reservedMicros: number; maxConcurrent: number; active: number };

export type ActuationTally = { attempts: number; completed: number };

export type Snapshot = {
  incident: Incident | null;
  standing: Standing;
  timeline: TimelineEntry[];
  receipts: { kind: RunReceipt["kind"]; receipt: RunReceipt }[];
  proposals: ProposalView[];
  pools: Pool[];
  actuations: ActuationTally;
  liveRelease: { release: string; since: string };
  traffic: TrafficStats;
  calls: { callSid: string; role: Role; ended: boolean }[];
  localCalls: { callSid: string; role: Role; route: Route }[];
};

export type IncidentSnapshot = Omit<Snapshot, "incident" | "liveRelease" | "traffic"> & {
  incident: IncidentSummary;
  recorded?: RecordedRun;
  spokenBriefing?: string;
  briefing?: { acknowledgedBy?: Role; context?: string };
} & (
  | { runbook: "checkout-service"; liveRelease: Snapshot["liveRelease"] | null; traffic: TrafficStats | null }
  | { runbook: null; liveRelease: null; traffic: null }
);

export type CallReceipt = {
  callSid: string;
  role: Role;
  route: Route;
  pool: string;
  status: string;
  admittedAt: string;
  endedAt: string | null;
  endReason: string | null;
  seconds: number | null;
  reservedMicros: number;
  publishedRateMicros: number | null;
};

export type Receipt = {
  generatedAt: string;
  transport: TransportKind;
  incident: Omit<Incident, "severity" | "openQuestions">;
  probe: ProbeSettings | null;
  baseline: RunReceipt | null;
  verify: RunReceipt | null;
  diagnosis: { at: string; summary: string; snapshot: LockSnapshot } | null;
  rollback: { targetRelease: string; terminatedPids: number[]; keypadToAppliedMs: number | null; keypadToVerifiedMs: number | null; actuations: number } | null;
  refusals: { at: string; channel: string; reason: string; callSid: string | null }[];
  acceptedConfirmations: number;
  voice: { interrupts: { cancelMs: number | null; tokensSentBefore: number; activeReply: boolean }[]; turns: { intent: string; firstTokenMs: number }[] };
  planner: PlannerReceipt;
  calls: CallReceipt[];
  pools: Pool[];
  liveRelease: string | null;
  openQuestions: string[];
};

export type RecordedRun = {
  generatedAt: string;
  scope: string;
  calibration: RunReceipt | null;
  intake: { tamperedAlertStatus: number; httpApproveStatus: number } | null;
  briefing: { words: number; spoken: string } | null;
  receipt: Receipt;
};

export type TestReceipt = { generatedAt: string; passed: number; failed: number; tests: { file: string; name: string; passed: boolean; durationMs: number }[] };
export type Receipts = { live: Receipt | null; standing: Standing | null; actuations: ActuationTally | null; probeReachable: boolean | null; recorded: RecordedRun | null; tests: TestReceipt | null };

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

export class BridgeUnreachable extends Error {
  constructor(cause: unknown) {
    super("the bridge could not be reached", { cause });
  }
}

const READ_TIMEOUT_MS = 15_000;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init).catch((failure: unknown) => {
    throw new BridgeUnreachable(failure);
  });
  const body = (await res.json().catch((failure: unknown) => {
    if (failure instanceof SyntaxError) return null;
    throw failure;
  })) as Record<string, unknown> | null;
  if (!res.ok || body === null) throw new ApiError(res.status, String(body?.error ?? body?.rejected ?? "request_failed"));
  return body as T;
}

const read = <T>(path: string) => request<T>(path, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });

const post = <T>(path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  request<T>(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

export const listIncidents = () => read<IncidentSummary[]>("/api/incidents");
export const sendTestAlert = (input: TestAlert | { context: string }) => post<TestAlertResult>("/api/alerts/test", input);

const scope = (path: string, incidentId?: string) =>
  incidentId === undefined ? path : path + (path.includes("?") ? "&" : "?") + "incidentId=" + encodeURIComponent(incidentId);

function incident(): Promise<Snapshot>;
function incident(incidentId: string): Promise<IncidentSnapshot>;
function incident(incidentId?: string) {
  return read<Snapshot | IncidentSnapshot>(scope("/api/incident", incidentId));
}

export const api = {
  config: (incidentId?: string) => read<Config>(scope("/api/config", incidentId)),
  listIncidents,
  sendTestAlert,
  incident,
  events: (incidentId?: string) => new EventSource(scope("/api/events", incidentId)),
  receipts: (incidentId?: string) => read<Receipts>(scope("/api/receipts", incidentId)),
  traffic: (after: number, incidentId?: string) => read<{ stats: TrafficStats | null; samples: TrafficSample[] }>(scope(`/api/traffic?after=${after}`, incidentId)),
  restage: (incidentId?: string) => post<{ incidentId: string }>("/api/sandbox/restage", { incidentId }),
  voiceToken: (role: Role, judgeCode: string | null, incidentId?: string) =>
    post<{ token: string; identity: string; pool: "public" | "review" }>("/api/voice-token", { role, incidentId }, judgeCode ? { "x-judge-code": judgeCode } : {}),
  local: {
    start: (role: Role, route: Route, incidentId?: string) => post<{ callSid: string }>("/api/local/calls", { role, route, incidentId }),
    say: (callSid: string, text: string, incidentId?: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/say`, { text, incidentId }),
    interrupt: (callSid: string, incidentId?: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/interrupt`, { incidentId }),
    dtmf: (callSid: string, digits: string, incidentId?: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/dtmf`, { digits, incidentId }),
    hangup: (callSid: string, incidentId?: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/hangup`, { incidentId }),
  },
};
