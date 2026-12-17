export type SetupMessage = {
  type: "setup";
  sessionId: string;
  callSid: string;
  accountSid: string;
  parentCallSid?: string;
  from: string;
  to: string;
  forwardedFrom?: string;
  callType?: string;
  callerName?: string;
  direction: string;
  callStatus?: string;
  customParameters?: Record<string, string>;
  connectionType?: "initial" | "reconnect";
  reconnectAttempt?: number;
};

export type PromptMessage = { type: "prompt"; voicePrompt: string; lang: string; last: boolean };
export type InterruptMessage = { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs: number };
export type DtmfMessage = { type: "dtmf"; digit: string };
export type InfoMessage = { type: "info"; name: string; value?: unknown };
export type ErrorMessage = { type: "error"; description: string };

export type InboundMessage = SetupMessage | PromptMessage | InterruptMessage | DtmfMessage | InfoMessage | ErrorMessage;

export type TextMessage = { type: "text"; token: string; last: boolean; interruptible?: boolean; preemptible?: boolean; lang?: string };
export type EndMessage = { type: "end"; handoffData?: string };
export type SendDigitsMessage = { type: "sendDigits"; digits: string };

export type OutboundMessage = TextMessage | EndMessage | SendDigitsMessage;

export type ParseResult = { ok: true; message: InboundMessage } | { ok: false; reason: string };

const DIGIT = /^[0-9*#ABCD]$/;

function isString(v: unknown): v is string {
  return typeof v === "string";
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every(isString);
}

export function parseInbound(raw: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, reason: "malformed_json" };
    throw error;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "not_an_object" };
  const m = value as Record<string, unknown>;
  switch (m.type) {
    case "setup":
      if (!isString(m.sessionId) || !isString(m.callSid) || !isString(m.accountSid) || !isString(m.from) || !isString(m.to)) {
        return { ok: false, reason: "setup_missing_fields" };
      }
      if (m.connectionType !== undefined && m.connectionType !== "initial" && m.connectionType !== "reconnect") return { ok: false, reason: "bad_connection_type" };
      return {
        ok: true,
        message: {
          type: "setup",
          sessionId: m.sessionId,
          callSid: m.callSid,
          accountSid: m.accountSid,
          from: m.from,
          to: m.to,
          direction: isString(m.direction) ? m.direction : "inbound",
          ...(isString(m.parentCallSid) && { parentCallSid: m.parentCallSid }),
          ...(isString(m.forwardedFrom) && { forwardedFrom: m.forwardedFrom }),
          ...(isString(m.callType) && { callType: m.callType }),
          ...(isString(m.callerName) && { callerName: m.callerName }),
          ...(isString(m.callStatus) && { callStatus: m.callStatus }),
          ...(isStringRecord(m.customParameters) && { customParameters: m.customParameters }),
          ...(m.connectionType !== undefined && { connectionType: m.connectionType }),
          ...(typeof m.reconnectAttempt === "number" && { reconnectAttempt: m.reconnectAttempt }),
        },
      };
    case "prompt":
      if (!isString(m.voicePrompt) || typeof m.last !== "boolean") return { ok: false, reason: "prompt_missing_fields" };
      return { ok: true, message: { type: "prompt", voicePrompt: m.voicePrompt, lang: isString(m.lang) ? m.lang : "en-US", last: m.last } };
    case "interrupt":
      if (!isString(m.utteranceUntilInterrupt) || typeof m.durationUntilInterruptMs !== "number") return { ok: false, reason: "interrupt_missing_fields" };
      return { ok: true, message: { type: "interrupt", utteranceUntilInterrupt: m.utteranceUntilInterrupt, durationUntilInterruptMs: m.durationUntilInterruptMs } };
    case "dtmf":
      if (!isString(m.digit) || !DIGIT.test(m.digit)) return { ok: false, reason: "dtmf_bad_digit" };
      return { ok: true, message: { type: "dtmf", digit: m.digit } };
    case "info":
      if (!isString(m.name)) return { ok: false, reason: "info_missing_name" };
      return { ok: true, message: { type: "info", name: m.name, value: m.value } };
    case "error":
      return { ok: true, message: { type: "error", description: isString(m.description) ? m.description : "" } };
    default:
      return { ok: false, reason: `unknown_type:${String(m.type)}` };
  }
}
