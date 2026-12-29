import twilio from "twilio";
import type { Role } from "./admission.ts";

export type TwilioConfig = {
  accountSid: string;
  authToken: string;
  apiKeySid: string;
  apiKeySecret: string;
  twimlAppSid: string;
  apiBase: string;
  publicBaseUrl: string;
};

export function validateTwilioSignature(authToken: string, signature: string | undefined, url: string, params: Record<string, string>): boolean {
  if (!signature) return false;
  return twilio.validateRequest(authToken, signature, url, params);
}

// WHY: Twilio signs the wss:// URL it dialed, with or without :443. The SDK's own port fallback only knows https, so give it the explicit-port form: it tries that and the bare host.
export function relaySignatureUrl(publicRelayUrl: string, search: string): string {
  const url = /^wss:\/\/[^/:]+(\/|$)/.test(publicRelayUrl) ? publicRelayUrl.replace(/^(wss:\/\/[^/]+)/, "$1:443") : publicRelayUrl;
  return url + search;
}

const IDENTITY_ROLE: Record<Role, string> = { "primary-oncall": "primary", "secondary-responder": "secondary" };

// WHY: Voice SDK identities may only hold letters, digits and underscores (error 31105 otherwise), so the admission id travels without its dashes.
export function clientIdentity(role: Role, admissionId: string): string {
  return `pageout_${IDENTITY_ROLE[role]}_${admissionId.replaceAll("-", "")}`;
}

export function admissionIdFromClient(from: string): string | null {
  const hex = /^client:pageout_(?:primary|secondary)_([0-9a-f]{32})$/.exec(from)?.[1];
  return hex ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null;
}

export function signTwilioRequest(authToken: string, url: string, params: Record<string, string>): string {
  return twilio.getExpectedTwilioSignature(authToken, url, params);
}

function esc(value: string): string {
  const xml = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, "");
  return xml.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export const RELAY_ATTRIBUTES = {
  ttsProvider: "Google",
  voice: "en-US-Chirp3-HD-Aoede",
  interruptible: "any",
  reportInputDuringAgentSpeech: "any",
  dtmfDetection: "true",
  turnDetection: "true",
  partialPrompts: "true",
  events: "speaker-events tokens-played config-updated",
  applicationReconnect: "true",
} as const;

export function redactSid(sid: string): string {
  return `${sid.slice(0, 2)}…${sid.slice(-4)}`;
}

export function relayTwiml(input: { actionUrl: string; relayUrl: string; parameters: Record<string, string> }): string {
  const attrs = Object.entries({ url: input.relayUrl, ...RELAY_ATTRIBUTES })
    .map(([k, v]) => `${k}="${esc(v)}"`)
    .join(" ");
  const params = Object.entries(input.parameters)
    .map(([name, value]) => `<Parameter name="${esc(name)}" value="${esc(value)}"/>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect action="${esc(input.actionUrl)}"><ConversationRelay ${attrs}>${params}</ConversationRelay></Connect></Response>`;
}

export function rejectTwiml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>`;
}

export function sayTwiml(message: string): string {
  const { ttsProvider, voice } = RELAY_ATTRIBUTES;
  return `<Say voice="${ttsProvider}.${voice}">${esc(message)}</Say>`;
}

export function hangupTwiml(message?: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${message ? sayTwiml(message) : ""}<Hangup/></Response>`;
}

export function mintVoiceToken(config: TwilioConfig, identity: string, ttlSeconds: number): string {
  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(config.accountSid, config.apiKeySid, config.apiKeySecret, { identity, ttl: ttlSeconds });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: config.twimlAppSid, incomingAllow: false }));
  return token.toJwt();
}

const CALL_NOT_IN_PROGRESS = 21220;

function twilioErrorCode(body: string): number | null {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    return typeof code === "number" ? code : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export class CallControl {
  private readonly config: TwilioConfig;

  constructor(config: TwilioConfig) {
    this.config = config;
  }

  async dial(params: Record<string, string>): Promise<string> {
    const { apiBase, accountSid, apiKeySid, apiKeySecret } = this.config;
    const result = await fetch(apiBase + "/2010-04-01/Accounts/" + accountSid + "/Calls.json", {
      method: "POST",
      headers: { authorization: "Basic " + Buffer.from(apiKeySid + ":" + apiKeySecret).toString("base64") },
      body: new URLSearchParams(params),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!result.ok) throw new Error("Unable to place call");
    const { sid } = (await result.json()) as { sid: string };
    if (!/^CA[0-9a-f]{32}$/i.test(sid)) throw new Error("Invalid call id");
    return sid;
  }

  async complete(callSid: string, status: "completed" | "canceled" = "completed"): Promise<{ status: number; alreadyEnded: boolean }> {
    const url = `${this.config.apiBase}/2010-04-01/Accounts/${this.config.accountSid}/Calls/${callSid}.json`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${this.config.apiKeySid}:${this.config.apiKeySecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ Status: status }),
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    if (res.ok) return { status: res.status, alreadyEnded: false };
    // WHY: Twilio answers 404, or 400 with code 21220 ("Call is not in-progress"), when the call has already ended. Error bodies from the edge are not always JSON.
    if (res.status === 404 || (res.status === 400 && twilioErrorCode(text) === CALL_NOT_IN_PROGRESS)) return { status: res.status, alreadyEnded: true };
    throw new Error(`Twilio Calls update for ${redactSid(callSid)} answered ${res.status}`);
  }
}
