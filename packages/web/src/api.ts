export type Role = "primary-oncall" | "secondary-responder";
export type Route = "voice_sdk" | "pstn";
export type TransportKind = "local" | "twilio";

export type Thresholds = { maxErrorRate: number; maxP99Ms: number; minRequestsPerWindow: number };
export type ProbeSettings = { windowMs: number; rps: number; thresholds: Thresholds };

export type Config = {
  now: number;
  transport: TransportKind;
  phoneNumber: string | null;
  rollbackTarget: string;
  probe: ProbeSettings;
  trafficRps: number;
  proposalTtlMs: number;
  codeLength: number;
  maxCallSeconds: number;
};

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
  localCalls: { callSid: string; role: Role; route: Route }[];
};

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
export type Receipts = { live: Receipt | null; standing: Standing | null; actuations: ActuationTally | null; probeReachable: boolean; recorded: RecordedRun | null; tests: TestReceipt | null };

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

const post = <T>(path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  request<T>(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

export const api = {
  config: () => request<Config>("/api/config"),
  incident: () => request<Snapshot>("/api/incident"),
  receipts: () => request<Receipts>("/api/receipts"),
  traffic: (after: number) => request<{ stats: TrafficStats; samples: TrafficSample[] }>(`/api/traffic?after=${after}`),
  restage: () => post<{ incidentId: string }>("/api/sandbox/restage"),
  voiceToken: (role: Role, judgeCode: string | null) => post<{ token: string; identity: string }>("/api/voice-token", { role }, judgeCode ? { "x-judge-code": judgeCode } : {}),
  local: {
    start: (role: Role, route: Route) => post<{ callSid: string }>("/api/local/calls", { role, route }),
    say: (callSid: string, text: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/say`, { text }),
    interrupt: (callSid: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/interrupt`),
    dtmf: (callSid: string, digits: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/dtmf`, { digits }),
    hangup: (callSid: string) => post<{ ok: true }>(`/api/local/calls/${callSid}/hangup`),
  },
};
