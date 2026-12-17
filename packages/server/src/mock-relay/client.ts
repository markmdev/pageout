import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { signTwilioRequest } from "../bridge/twilio.ts";
import type { EndMessage, InboundMessage, OutboundMessage, SetupMessage } from "../bridge/relay/protocol.ts";

export type Received = { at: number; frame: OutboundMessage };

export function sid(prefix: string): string {
  return prefix + randomBytes(16).toString("hex");
}

export type MockRelayOptions = { localRelayUrl: string; publicRelayUrl: string; authToken: string; signature?: string };

export class MockRelayClient {
  readonly received: Received[] = [];
  private ws: WebSocket;
  private readonly options: MockRelayOptions;
  private listeners = new Set<() => void>();
  private endHandlers = new Set<(end: EndMessage) => void>();
  private setupFrame: SetupMessage | null = null;
  private reconnects = 0;
  private replyStart = 0;
  closeCode: number | null = null;

  private constructor(ws: WebSocket, options: MockRelayOptions) {
    this.ws = ws;
    this.options = options;
    this.bind(ws);
  }

  static async connect(options: MockRelayOptions): Promise<MockRelayClient> {
    const ws = await MockRelayClient.open(options);
    return new MockRelayClient(ws, options);
  }

  private static open(options: MockRelayOptions): Promise<WebSocket> {
    const signature = options.signature ?? signTwilioRequest(options.authToken, options.publicRelayUrl, {});
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(options.localRelayUrl, { headers: { "x-twilio-signature": signature } });
      ws.once("open", () => resolve(ws));
      ws.once("unexpected-response", (_req, res) => reject(new Error(`relay upgrade answered ${res.statusCode}`)));
      ws.once("error", reject);
    });
  }

  private bind(ws: WebSocket): void {
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as OutboundMessage;
      this.received.push({ at: performance.now(), frame });
      if (frame.type === "end") for (const handler of this.endHandlers) handler(frame);
      this.notify();
    });
    ws.on("close", (code) => {
      if (ws === this.ws) this.closeCode = code;
      this.notify();
    });
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  onEnd(handler: (end: EndMessage) => void): void {
    this.endHandlers.add(handler);
  }

  get socketOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get setup(): SetupMessage {
    if (!this.setupFrame) throw new Error("setup not sent yet");
    return this.setupFrame;
  }

  send(frame: InboundMessage): void {
    this.ws.send(JSON.stringify(frame));
  }

  raw(text: string): void {
    this.ws.send(text);
  }

  sendSetup(fields: Partial<SetupMessage> & Pick<SetupMessage, "callSid" | "accountSid" | "from" | "to">): SetupMessage {
    const setup: SetupMessage = {
      type: "setup",
      sessionId: fields.sessionId ?? sid("VX"),
      direction: "inbound",
      callType: "PSTN",
      callStatus: "RINGING",
      connectionType: "initial",
      customParameters: {},
      ...fields,
    };
    this.setupFrame = setup;
    this.replyStart = this.received.length;
    this.send(setup);
    return setup;
  }

  prompt(text: string, options: { partials?: boolean } = {}): void {
    if (options.partials ?? true) {
      const words = text.split(/\s+/);
      for (let i = 1; i < words.length; i++) this.send({ type: "prompt", voicePrompt: words.slice(0, i).join(" "), lang: "en-US", last: false });
    }
    this.replyStart = this.received.length;
    this.send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
  }

  async speak(text: string, wordMs: number): Promise<void> {
    const words = text.split(/\s+/);
    for (let i = 1; i < words.length && this.socketOpen; i++) {
      this.send({ type: "prompt", voicePrompt: words.slice(0, i).join(" "), lang: "en-US", last: false });
      await delay(wordMs);
    }
    if (!this.socketOpen) return;
    this.replyStart = this.received.length;
    this.send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
  }

  heard(): string {
    return this.received
      .slice(this.replyStart)
      .map((r) => (r.frame.type === "text" ? r.frame.token : ""))
      .join("");
  }

  interrupt(): { utterance: string; tokensBefore: number } {
    const utterance = this.heard();
    const tokensBefore = this.received.length;
    this.send({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: Math.round(utterance.length * 55) });
    return { utterance, tokensBefore };
  }

  dtmf(keys: string): void {
    this.replyStart = this.received.length;
    for (const digit of keys) this.send({ type: "dtmf", digit });
  }

  info(name: string, value?: unknown): void {
    this.send({ type: "info", name, value });
  }

  texts(fromIndex = 0): string {
    return this.received
      .slice(fromIndex)
      .map((r) => (r.frame.type === "text" ? r.frame.token : ""))
      .join("");
  }

  waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(check);
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}; heard: ${this.texts().slice(-400)}`));
      }, timeoutMs);
      const check = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve();
      };
      this.listeners.add(check);
    });
  }

  waitForText(fragment: string | RegExp, timeoutMs = 10_000, fromIndex = 0): Promise<void> {
    const match = () => {
      const text = this.texts(fromIndex);
      return typeof fragment === "string" ? text.includes(fragment) : fragment.test(text);
    };
    return this.waitFor(match, timeoutMs, `text ${fragment}`);
  }

  waitForReplyEnd(fromIndex: number, timeoutMs = 10_000): Promise<void> {
    return this.waitFor(
      () => this.received.slice(fromIndex).some((r) => r.frame.type === "text" && r.frame.last),
      timeoutMs,
      "a reply with last:true",
    );
  }

  waitForEnd(timeoutMs = 10_000): Promise<OutboundMessage & { type: "end" }> {
    return this.waitFor(() => this.received.some((r) => r.frame.type === "end"), timeoutMs, "end frame").then(
      () => this.received.find((r) => r.frame.type === "end")!.frame as OutboundMessage & { type: "end" },
    );
  }

  waitForClose(timeoutMs = 5_000): Promise<number> {
    return this.waitFor(() => this.closeCode !== null, timeoutMs, "socket close").then(() => this.closeCode!);
  }

  drop(): Promise<void> {
    const ws = this.ws;
    return new Promise((resolve) => {
      ws.once("close", () => resolve());
      ws.terminate();
    });
  }

  async reconnect(): Promise<void> {
    this.reconnects++;
    this.ws = await MockRelayClient.open(this.options);
    this.closeCode = null;
    this.bind(this.ws);
    this.send({ ...this.setup, connectionType: "reconnect", reconnectAttempt: this.reconnects });
  }

  close(code = 1000): Promise<void> {
    const ws = this.ws;
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      ws.once("close", () => resolve());
      ws.close(code);
    });
  }
}
