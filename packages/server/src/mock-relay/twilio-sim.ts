import type { IncomingMessage, ServerResponse } from "node:http";
import { signTwilioRequest } from "../bridge/twilio.ts";
import { readBody, sendJson } from "../shared/http.ts";
import { MockRelayClient, sid } from "./client.ts";

export type SimConfig = { bridgeLocalUrl: string; publicBaseUrl: string; authToken: string; accountSid: string; apiKeySid: string; apiKeySecret: string };

export type CallUpdate = { at: string; accountSid: string; callSid: string; status: string | null; authorized: boolean };

export const SIM_REST_PREFIX = "/sim/twilio";

export type Dial = {
  callSid: string;
  status: number;
  twiml: string;
  rejected: boolean;
  relayUrl: string | null;
  actionUrl: string | null;
  parameters: Record<string, string>;
  from: string;
  to: string;
};

export function parseTwiml(twiml: string): Pick<Dial, "rejected" | "relayUrl" | "actionUrl" | "parameters"> {
  const attr = (tag: string, name: string) => new RegExp(`<${tag}\\b[^>]*\\b${name}="([^"]*)"`).exec(twiml)?.[1]?.replaceAll("&amp;", "&") ?? null;
  const parameters: Record<string, string> = {};
  for (const m of twiml.matchAll(/<Parameter name="([^"]*)" value="([^"]*)"\/>/g)) parameters[m[1]!] = m[2]!;
  return { rejected: /<Response><Reject\b/.test(twiml), relayUrl: attr("ConversationRelay", "url"), actionUrl: attr("Connect", "action"), parameters };
}

export class TwilioSim {
  readonly config: SimConfig;
  readonly restUpdates: CallUpdate[] = [];
  onCallCompleted: (callSid: string) => void = () => {};

  constructor(config: SimConfig) {
    this.config = config;
  }

  async webhook(path: string, params: Record<string, string>, options: { signature?: string } = {}): Promise<{ status: number; body: string }> {
    const signature = options.signature ?? signTwilioRequest(this.config.authToken, this.config.publicBaseUrl + path, params);
    const res = await fetch(this.config.bridgeLocalUrl + path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
      body: new URLSearchParams(params),
    });
    return { status: res.status, body: await res.text() };
  }

  async dialPstn(from: string, to: string, callSid = sid("CA"), incidentId?: string): Promise<Dial> {
    const res = await this.webhook("/twilio/voice", { CallSid: callSid, AccountSid: this.config.accountSid, From: from, To: to, ...(incidentId ? { IncidentId: incidentId } : {}), Direction: "inbound", CallStatus: "ringing" });
    return { callSid, status: res.status, twiml: res.body, ...parseTwiml(res.body), from, to };
  }

  async dialSdk(identity: string, callSid = sid("CA")): Promise<Dial> {
    const from = `client:${identity}`;
    const res = await this.webhook("/twilio/voice/sdk", { CallSid: callSid, AccountSid: this.config.accountSid, From: from, To: "", Direction: "inbound", CallStatus: "ringing", ApplicationSid: "AP-sim" });
    return { callSid, status: res.status, twiml: res.body, ...parseTwiml(res.body), from, to: "" };
  }

  async openRelay(dial: Dial): Promise<MockRelayClient> {
    if (!dial.relayUrl) throw new Error(`dial ${dial.callSid} has no relay url: ${dial.twiml}`);
    const local = new URL(dial.relayUrl);
    const bridge = new URL(this.config.bridgeLocalUrl);
    const client = await MockRelayClient.connect({
      localRelayUrl: `ws://${bridge.host}${local.pathname}${local.search}`,
      publicRelayUrl: dial.relayUrl,
      authToken: this.config.authToken,
    });
    client.sendSetup({ callSid: dial.callSid, accountSid: this.config.accountSid, from: dial.from, to: dial.to, customParameters: dial.parameters, callType: dial.from.startsWith("client:") ? "CLIENT" : "PSTN" });
    return client;
  }

  async connectAction(callSid: string, sessionId: string, sessionStatus: string, handoffData?: string): Promise<{ status: number; body: string }> {
    const params: Record<string, string> = { CallSid: callSid, AccountSid: this.config.accountSid, SessionId: sessionId, SessionStatus: sessionStatus, CallStatus: "in-progress" };
    if (handoffData) params.HandoffData = handoffData;
    return this.webhook("/twilio/connect-action", params);
  }

  async handleRest(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const match = /^\/2010-04-01\/Accounts\/(AC\w+)\/Calls\/(CA\w+)\.json$/.exec(path);
    if (req.method !== "POST" || !match) return sendJson(res, 404, { code: 20404, message: "not found" });
    const expected = `Basic ${Buffer.from(`${this.config.apiKeySid}:${this.config.apiKeySecret}`).toString("base64")}`;
    const authorized = req.headers.authorization === expected;
    const status = new URLSearchParams(await readBody(req)).get("Status");
    this.restUpdates.push({ at: new Date().toISOString(), accountSid: match[1]!, callSid: match[2]!, status, authorized });
    if (!authorized) return sendJson(res, 401, { code: 20003, message: "Authenticate" });
    if (status === "completed") this.onCallCompleted(match[2]!);
    sendJson(res, 200, { sid: match[2], account_sid: match[1], status: status === "completed" ? "completed" : "in-progress" });
  }
}
