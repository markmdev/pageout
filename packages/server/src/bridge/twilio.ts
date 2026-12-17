import twilio from "twilio";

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

export function signTwilioRequest(authToken: string, url: string, params: Record<string, string>): string {
  return twilio.getExpectedTwilioSignature(authToken, url, params);
}

function esc(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export const RELAY_ATTRIBUTES = {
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

export function hangupTwiml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`;
}

export function mintVoiceToken(config: TwilioConfig, identity: string, ttlSeconds: number): string {
  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(config.accountSid, config.apiKeySid, config.apiKeySecret, { identity, ttl: ttlSeconds });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: config.twimlAppSid, incomingAllow: false }));
  return token.toJwt();
}

export class CallControl {
  private readonly config: TwilioConfig;

  constructor(config: TwilioConfig) {
    this.config = config;
  }

  async complete(callSid: string): Promise<{ status: number; body: unknown }> {
    const url = `${this.config.apiBase}/2010-04-01/Accounts/${this.config.accountSid}/Calls/${callSid}.json`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${this.config.apiKeySid}:${this.config.apiKeySecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ Status: "completed" }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`Twilio Calls update for ${callSid} answered ${res.status}`);
    return { status: res.status, body };
  }
}
