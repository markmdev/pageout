export type Role = "primary-oncall" | "secondary-responder";
export type Member = { id: string; name: string };
export type Service = {
  id: string;
  name: string;
  runbook: string;
  health: string;
  received?: string;
  releases: { version: string; at: string }[];
  requests: { name: string; description: string; id: string; url: string; kind: string; hasKey: boolean }[];
};
export type Incident = {
  id: string;
  title: string;
  stage: string;
  serviceId?: string;
  service: string;
  openedAt: string;
  resolvedAt: string | null;
  superseded?: boolean;
};
export type Workspace = {
  phone: string | null;
  local: boolean;
  team?: { name: string; id: string; rotation: string | null; ring: number; cover: string | null; cover_until: string | null };
  member?: string;
  memberId?: string;
  teams?: Member[];
  members?: Member[];
  order?: string[];
  services?: Service[];
  incidents: Incident[];
};
export type RecordView = {
  title: string;
  service: string;
  released?: string;
  summary: string;
  finding?: string;
  transcript: { actor: string; text: string; at: string }[];
  timeline: { at: string; text: string }[];
  current?: string;
  onPhone: boolean;
  status: string;
  stage: string;
  recovered: boolean;
  handoff: boolean;
  count: number;
  pending?: { name: string; expires: string; rejected: boolean };
  before?: { errors: number; requests: number };
  after?: { errors: number; requests: number };
};
const errors: Record<string, string> = {
  invalid_order: "The call order changed. Refresh and try again.",
  signin_required: "Your session ended. Sign in again to make changes.",
  member_missing: "This teammate is no longer in the workspace.",
  service_missing: "This service is no longer available.",
  already_calling: "PageOut is already calling a responder.",
  page_closed: "This incident has already closed.",
  invalid_field: "Check the fields and try again.",
  public_https_required: "Use a public HTTPS address without a query string or a private network address.",
  invalid_key: "Use a key without spaces.",
  invalid_json: "Check your JSON and try again.",
  invalid_ring: "Choose between 10 and 60 seconds.",
  invalid_cover: "Choose a teammate and a future end time.",
  conflict: "That name is already in use.",
  invalid_number: "Enter a complete US or Canadian phone number, like +1 415 555 0134.",
  unsupported_number: "Use a standard US or Canadian phone number. We can’t call toll-free or premium numbers.",
  fix_running: "This fix is running. Wait for it to finish before changing it.",
  request_changed: "This action has changed. Reopen the service to see the latest version.",
  country: "We can call the US and Canada. Try a browser call instead.",
  phone_unavailable: "Phone calls are unavailable right now. Try the browser instead.",
  call_limit: "You’ve reached the call limit. Try tomorrow or talk in the browser.",
  spend_limit: "Phone calls are done for today. You can still talk in the browser.",
  blocked_number: "This number has opted out of sample and verification calls.",
  incident_in_progress: "Another sample call is running. Please try again in a few minutes.",
  call_in_progress: "Someone is on a call. Try again when they finish.",
  invite_expired: "This invite has expired. Ask for a new one.",
  over_budget: "Calls are unavailable right now.",
  over_concurrency: "All lines are busy. Please try again soon.",
  no_account: "We couldn’t find a workspace for that number.",
  "no-answer": "We couldn’t confirm the number. Try again.",
  busy: "The line was busy. Try again in a minute.",
  voicemail: "The call went to voicemail. Try again.",
  blocked: "You’ve opted out of sample and verification calls.",
  31401: "Allow microphone access for this site and try again.",
  31402: "Connect a microphone and try again.",
};
export function problem(error: unknown) {
  const code = typeof error === "string" ? error : String((error as { code?: number | string })?.code ?? "");
  return errors[code] ?? "That didn’t go through. Check your connection and try again.";
}
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
export async function api<T = void>(path: string, body?: unknown): Promise<T> {
  const res = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json();
  if (!res.ok || data.rejected) throw new ApiError(res.status, data.error || data.rejected);
  return data;
}
export const clock = (at: string) => new Date(at).toISOString().slice(11, 16);
