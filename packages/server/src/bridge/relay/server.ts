import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { relaySignatureUrl, validateTwilioSignature } from "../twilio.ts";
import { parseInbound, type InboundMessage, type SetupMessage } from "./protocol.ts";
import { RelaySession, type RelayDeps } from "./session.ts";
import { maskSpeech } from "./speech.ts";

export type RelayServerOptions = { authToken: string; publicRelayUrl: string; currentIncidentId: () => Promise<string | null> };

export class RelayServer {
  readonly sessions = new Map<string, RelaySession>();
  readonly stats = { unsignedUpgrades: 0, malformedFrames: 0, framesBeforeSetup: 0, rejectedSetups: 0, duplicateSetups: 0 };
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly deps: RelayDeps;
  private readonly options: RelayServerOptions;

  constructor(deps: RelayDeps, options: RelayServerOptions) {
    this.deps = deps;
    this.options = options;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const signature = req.headers["x-twilio-signature"]?.toString();
    const signedUrl = relaySignatureUrl(this.options.publicRelayUrl, new URL(req.url ?? "/relay", "http://local").search);
    if (!validateTwilioSignature(this.options.authToken, signature, signedUrl, {})) {
      this.stats.unsignedUpgrades++;
      this.deps.log(`relay upgrade refused: bad X-Twilio-Signature for ${signedUrl}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
  }

  bySid(callSid: string): RelaySession | undefined {
    for (const s of this.sessions.values()) if (s.callSid === callSid) return s;
    return undefined;
  }

  endCall(callSid: string): void {
    const session = this.bySid(callSid);
    if (!session) return;
    session.dispose();
    this.sessions.delete(session.sessionId);
  }

  async close(): Promise<void> {
    for (const s of this.sessions.values()) s.dispose();
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve, reject) => this.wss.close((err) => (err ? reject(err) : resolve())));
  }

  private onConnection(ws: WebSocket): void {
    let session: RelaySession | null = null;
    let ready: Promise<RelaySession | null> | null = null;
    ws.on("message", (data) => {
      const parsed = parseInbound(data.toString());
      if (!parsed.ok) {
        this.stats.malformedFrames++;
        this.deps.bus.emit({ type: "relay_note", callSid: session?.callSid ?? "unknown", at: Date.now(), note: "malformed_frame_ignored", detail: { reason: maskSpeech(parsed.reason) } });
        return;
      }
      const message = parsed.message;
      if (message.type === "setup") {
        if (ready) {
          this.stats.duplicateSetups++;
          return;
        }
        ready = this.setup(ws, message).then((s) => (session = s));
        return;
      }
      if (!ready) {
        this.stats.framesBeforeSetup++;
        this.deps.bus.emit({ type: "relay_note", callSid: "unknown", at: Date.now(), note: "frame_before_setup_ignored", detail: { type: message.type } });
        return;
      }
      if (session) this.dispatch(session, message);
      else
        ready
          .then((s) => s && this.dispatch(s, message))
          .catch((error: Error) => this.deps.log(`relay dispatch after setup failed: ${error.stack}`));
    });
    ws.on("close", (code) => {
      if (!session) return;
      const reconnectable = session.detach(ws, code);
      this.deps.bus.emit({ type: "relay_note", callSid: session.callSid, at: Date.now(), note: reconnectable ? "socket_dropped_awaiting_reconnect" : "socket_closed", detail: { code } });
    });
    ws.on("error", (error) => this.deps.log(`relay socket error: ${error.message}`));
  }

  private async setup(ws: WebSocket, setup: SetupMessage): Promise<RelaySession | null> {
    try {
      const reject = (reason: string) => {
        this.stats.rejectedSetups++;
        this.deps.bus.emit({ type: "relay_note", callSid: setup.callSid, at: Date.now(), note: "setup_rejected", detail: { reason } });
        ws.close(1008, reason);
        return null;
      };
      if (setup.accountSid !== this.deps.accountSid) return reject("wrong_account");
      const admission = await this.deps.admissions.byCallSid(setup.callSid);
      if (!admission || admission.status !== "active") return reject("call_not_admitted");
      this.deps.bus.emit({ type: "frame", direction: "in", callSid: setup.callSid, role: admission.role, at: Date.now(), frame: setup });
      if (setup.connectionType === "reconnect") {
        let existing = this.sessions.get(setup.sessionId);
        if (existing && existing.callSid !== setup.callSid) return reject("session_call_mismatch");
        if (!existing) {
          const incidentId = await this.options.currentIncidentId();
          if (!incidentId) return reject("no_open_incident");
          existing = new RelaySession(this.deps, setup, admission.role, incidentId, admission.deadlineAt);
          this.sessions.set(setup.sessionId, existing);
          existing.armCutoff();
        }
        existing.attach(ws);
        existing.onConnected(setup);
        return existing;
      }
      if (this.sessions.has(setup.sessionId) || this.bySid(setup.callSid)) return reject("duplicate_initial_setup");
      const incidentId = await this.options.currentIncidentId();
      if (!incidentId) return reject("no_open_incident");
      const session = new RelaySession(this.deps, setup, admission.role, incidentId, admission.deadlineAt);
      this.sessions.set(setup.sessionId, session);
      session.attach(ws);
      session.armCutoff();
      session.onConnected(setup);
      return session;
    } catch (error) {
      this.deps.log(`relay setup failed: ${(error as Error).stack}`);
      ws.close(1011, "setup_failed");
      return null;
    }
  }

  private dispatch(session: RelaySession, message: InboundMessage): void {
    const inbound = { type: "frame", direction: "in", callSid: session.callSid, role: session.role, at: Date.now() } as const;
    switch (message.type) {
      case "prompt":
        this.deps.bus.emit({ ...inbound, frame: { ...message, voicePrompt: maskSpeech(message.voicePrompt) } });
        if (message.last) session.onPrompt(message.voicePrompt);
        return;
      case "interrupt": {
        const frame = { ...message, utteranceUntilInterrupt: maskSpeech(message.utteranceUntilInterrupt) };
        this.deps.bus.emit({ ...inbound, frame });
        session.onInterrupt(frame);
        return;
      }
      case "dtmf": {
        const frame = /\d/.test(message.digit) ? { ...message, digit: "•" } : message;
        this.deps.publishFrame({ ...inbound, frame }, message);
        session.onDtmf(message);
        return;
      }
      case "info": {
        const value = message.name === "agentSpeaking" && (message.value === "on" || message.value === "off") ? message.value : undefined;
        this.deps.bus.emit({ ...inbound, frame: { type: "info", name: maskSpeech(message.name), value } });
        session.onInfo(message);
        return;
      }
      case "error": {
        const description = maskSpeech(message.description);
        this.deps.bus.emit({ ...inbound, frame: { ...message, description } });
        this.deps.log(`relay error from Twilio on ${session.callSid}: ${description}`);
        return;
      }
      case "setup":
        return;
    }
  }
}
