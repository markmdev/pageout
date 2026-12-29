import { setTimeout as delay } from "node:timers/promises";
import { privateText, type Saved } from "../services.ts";
import { serviceTurn, teamGreeting } from "./service-call.ts";
import { rejectionLine } from "../keypad.ts";
import type { WebSocket } from "ws";
import { BAD_RELEASE, GOOD_RELEASE } from "../../checkout/releases.ts";
import type { RunReceipt, WindowVerdict } from "../../probe/runs.ts";
import type { Admission, Role, Route } from "../admission.ts";
import {
  buildBriefing,
  lockSummary,
  roleName,
  rollbackRefusal,
  SPOKEN_STAGE,
  spokenAlertStatus,
  spokenBriefing,
  spokenId,
  spokenObserved,
  spokenRelease,
  spokenStanding,
  spokenVerification,
} from "../briefing.ts";
import { inspectLocks } from "../diagnostics.ts";
import { APPROVER_ROLE, type KeypadConfirmations, type Proposal } from "../keypad.ts";
import { hasRunbook, type Incident } from "../ledger.ts";
import type { ChatMessage, ToolOutcome, Turn } from "../planner/planner.ts";
import { standingOf, type Standing } from "../standing.ts";
import { asksAboutNotes, classify, classifyAlert, isRefusal, type Refusal, type Request } from "./intents.ts";
import { maskSpeech } from "./speech.ts";
import type { InterruptMetric, RelayDeps } from "./types.ts";
import type { DtmfMessage, InfoMessage, InterruptMessage, OutboundMessage, PromptMessage, SetupMessage } from "./protocol.ts";

type Stream = { abort: AbortController; epoch: number; sent: number; text: string };
type RollbackOffer = { open: true } | { open: false; wrongRole: boolean; why: string };

const RECONNECTABLE_CLOSE = new Set([1001, 1006, 1011, 1012, 1013]);
const CLEAR_KEY = "*";
const DTMF_BUFFER_LIMIT = 8;
const PLAYOUT_QUIET_MS = 250;
const PLAYOUT_POLL_MS = 40;

function impact(window: WindowVerdict): string {
  return `${window.errors} of the last ${window.requests} orders failed.`;
}

function publicReply(text: string, privateDigits: string): string {
  return privateDigits ? text.replace(privateDigits, privateDigits.replace(/\d/g, "•")) : text;
}

export class RelaySession {
  readonly callSid: string;
  readonly sessionId: string;
  readonly role: Role;
  readonly route: Route;
  readonly incidentId: string;
  private serviceId?: string;
  private speaker = "Caller";
  private readonly runbook: boolean;
  private reference?: Turn["reference"];
  readonly deadlineAt: Date;
  private readonly deps: RelayDeps;
  private socket: WebSocket | null = null;
  private dtmfBuffer = "";
  private speech: Promise<void> = Promise.resolve();
  private turns: Promise<void> = Promise.resolve();
  private epoch = 0;
  private stream: Stream | null = null;
  private lastReply = "";
  private lastPrivateDigits = "";
  private readonly codes = new Set<string>();
  private lastTokenAt = 0;
  private pendingImpact?: "checking" | WindowVerdict;
  private readonly speakers = new Set<string>();
  private pendingPrompt?: PromptMessage;
  private agentQuietSince: number | null = null;
  private readonly memory: ChatMessage[] = [];
  private cutoffTimer: NodeJS.Timeout | null = null;
  private turnStartedAt: number | null = null;
  private turnIntent = "";
  private poundAt = 0;
  private writes: Promise<void> = Promise.resolve();
  rollbackJob: Promise<void> | null = null;
  ended = false;
  readonly metrics: { interrupts: InterruptMetric[]; staleTokens: number; reconnects: number; tokensSent: number } = {
    interrupts: [],
    staleTokens: 0,
    reconnects: 0,
    tokensSent: 0,
  };

  constructor(deps: RelayDeps, setup: SetupMessage, admission: Admission, incident: Incident) {
    this.deps = deps;
    this.callSid = setup.callSid;
    this.sessionId = setup.sessionId;
    this.role = admission.role;
    this.route = admission.route;
    this.incidentId = incident.id;
    this.serviceId = incident.serviceId;
    this.runbook = hasRunbook(incident);
    this.deadlineAt = admission.deadlineAt;
  }

  attach(socket: WebSocket): void {
    if (this.socket !== socket) this.socket?.close(1000);
    this.socket = socket;
  }

  detach(socket: WebSocket, code: number): boolean {
    if (this.socket !== socket) return false;
    this.socket = null;
    this.speakers.clear();
    this.pendingPrompt = undefined;
    this.cancelSpeech();
    return RECONNECTABLE_CLOSE.has(code) && !this.ended;
  }

  armCutoff(): void {
    const wait = this.deadlineAt.getTime() - Date.now() - this.deps.softCutoffMs;
    this.cutoffTimer = setTimeout(() => this.enqueue(() => this.softCutoff()), Math.max(0, wait));
  }

  dispose(): void {
    this.ended = true;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000);
    if (this.cutoffTimer) clearTimeout(this.cutoffTimer);
    this.cancelSpeech();
  }

  private send(frame: OutboundMessage, streamEpoch: number | null = null, companionFrame: OutboundMessage = frame): void {
    if (streamEpoch !== null && streamEpoch !== this.epoch) {
      this.metrics.staleTokens++;
      return;
    }
    if (!this.socket || this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(JSON.stringify(frame));
    if (frame.type === "text") {
      this.metrics.tokensSent++;
      this.lastTokenAt = performance.now();
      if (this.turnStartedAt !== null) {
        const ms = round2(performance.now() - this.turnStartedAt);
        const intent = this.turnIntent;
        this.turnStartedAt = null;
        this.note("first_token", { ms, intent });
        this.background(() =>
          this.deps.ledger.record(this.incidentId, "turn", this.role, `Reply began ${ms} ms after the caller's turn (${intent}).`, { intent, firstTokenMs: ms }, this.callSid),
        );
      }
    }
    this.deps.publishFrame(
      {
        type: "frame",
        incidentId: this.incidentId,
        direction: "out",
        callSid: this.callSid,
        role: this.role,
        at: Date.now(),
        frame: companionFrame,
      },
      frame,
    );
  }

  private background(work: () => Promise<void>): void {
    this.writes = this.writes.then(work).catch((error: Error) => this.deps.log(`relay ${this.callSid} ledger write failed: ${error.stack}`));
  }

  private note(note: string, detail?: Record<string, unknown>): void {
    this.deps.bus.emit({ type: "relay_note", incidentId: this.incidentId, callSid: this.callSid, at: Date.now(), note, detail });
  }

  say(text: string, privateDigits = ""): Promise<void> {
    this.lastReply = text;
    this.lastPrivateDigits = privateDigits;
    return this.queueSpeech(text, privateDigits);
  }

  private queueSpeech(text: string, privateDigits = ""): Promise<void> {
    const epoch = this.epoch;
    this.speech = this.speech
      .then(() => (epoch === this.epoch && !this.ended ? this.streamText(text, epoch, privateDigits) : undefined))
      .catch((error: Error) => this.deps.log(`relay ${this.callSid} speech failed: ${error.stack}`));
    return this.speech;
  }

  private transcript(actor: string, text: string) {
    if (!text.trim()) return;
    this.background(() => this.deps.ledger.record(this.incidentId, "transcript", actor, privateText(text, this.codes), {}, this.callSid));
  }

  private async streamText(text: string, epoch: number, privateDigits: string): Promise<void> {
    const abort = new AbortController();
    const stream: Stream = { abort, epoch, sent: 0, text };
    this.stream = stream;
    const tokens = text.match(/\S+\s*/g) ?? [text];
    const publicTokens = privateDigits ? publicReply(text, privateDigits).match(/\S+\s*/g) : null;
    try {
      for (let i = 0; i < tokens.length; i++) {
        if (abort.signal.aborted) break;
        const frame = { type: "text" as const, token: tokens[i]!, last: i === tokens.length - 1 };
        this.send(frame, epoch, publicTokens ? { ...frame, token: publicTokens[i]! } : frame);
        stream.sent++;
        if (i < tokens.length - 1) await delay(this.deps.tokenDelayMs, undefined, { signal: abort.signal });
      }
    } catch (error) {
      if ((error as Error).name !== "AbortError") throw error;
    } finally {
      this.transcript("PageOut", (publicTokens ?? tokens).slice(0, stream.sent).join(""));
      if (this.stream === stream) this.stream = null;
    }
  }

  private speak<T>(produce: (emit: (delta: string) => void, signal: AbortSignal) => Promise<T>): Promise<T | null> {
    const epoch = this.epoch;
    const spoken = this.speech.then(() => (epoch === this.epoch && !this.ended ? this.streamDeltas(produce, epoch) : null));
    this.speech = spoken.then(
      () => undefined,
      () => undefined,
    );
    return spoken;
  }

  private async streamDeltas<T>(produce: (emit: (delta: string) => void, signal: AbortSignal) => Promise<T>, epoch: number): Promise<T> {
    const abort = new AbortController();
    const stream: Stream = { abort, epoch, sent: 0, text: "" };
    this.stream = stream;
    let unsent = "";
    const emit = (delta: string) => {
      if (abort.signal.aborted) return;
      stream.text += delta;
      unsent += delta;
      const words = unsent.match(/\s*\S+\s+/g) ?? [];
      unsent = unsent.slice(words.join("").length);
      for (const token of words) {
        this.send({ type: "text", token, last: false }, epoch);
        stream.sent++;
      }
    };
    try {
      return await produce(emit, abort.signal);
    } finally {
      if (stream.text.trim()) {
        this.transcript("PageOut", stream.text);
        this.lastReply = stream.text.trim();
        this.lastPrivateDigits = "";
      }
      if (!abort.signal.aborted && (stream.sent > 0 || unsent.trim())) {
        this.send({ type: "text", token: unsent, last: true }, epoch);
        stream.sent++;
      }
      if (this.stream === stream) this.stream = null;
    }
  }

  private cancelSpeech(): Stream | null {
    const current = this.stream;
    this.epoch++;
    current?.abort.abort();
    return current;
  }

  private enqueue(work: () => Promise<void>): void {
    this.turns = this.turns.then(() => this.ended ? undefined : work()).catch((error: Error) => {
      this.deps.log(`relay ${this.callSid} turn failed: ${error.stack}`);
      this.note("turn_failed", { message: error.message });
      return this.say("I couldn’t finish that. Please check the incident and try again.");
    });
  }

  idle(): Promise<void> {
    return Promise.all([this.turns, this.speech, this.rollbackJob ?? Promise.resolve(), this.writes]).then(() => undefined);
  }

  publicEcho(text: string): string {
    return this.lastReply.startsWith(text) ? publicReply(this.lastReply, this.lastPrivateDigits).slice(0, text.length) : maskSpeech(text);
  }

  onInterrupt(message: InterruptMessage): void {
    const receivedAt = performance.now();
    const current = this.cancelSpeech();
    const metric: InterruptMetric = {
      receivedAt,
      stoppedAt: null,
      utteranceUntilInterrupt: message.utteranceUntilInterrupt,
      durationUntilInterruptMs: message.durationUntilInterruptMs,
      tokensSentBefore: current?.sent ?? 0,
      activeReply: Boolean(current),
    };
    this.metrics.interrupts.push(metric);
    this.note("interrupt_cancelled_reply", { ...metric, cancelMs: null });
    this.background(() =>
      this.deps.ledger.record(
        this.incidentId,
        "interrupt",
        this.role,
        current ? "The caller cut in. PageOut stopped." : "Caller interrupted while the bridge was silent.",
        { cancelMs: null, tokensSentBefore: metric.tokensSentBefore, activeReply: metric.activeReply },
        this.callSid,
      ),
    );
  }

  onPrompt(message: PromptMessage, publish: (frame: PromptMessage) => void): void {
    const heardAt = performance.now();
    this.pendingPrompt = message;
    this.enqueue(async () => {
      if (!this.socket || this.ended) return;
      const masked = this.runbook || this.serviceId ? maskSpeech(message.voicePrompt) : message.voicePrompt;
      const checkProposal = (this.runbook || this.serviceId) && (message.last || masked !== message.voicePrompt);
      const proposal = checkProposal ? await this.deps.keypad.pending(this.incidentId) : null;
      if (this.ended) return;
      const measured = message.last && /\b(?:port|worker|depth)\s+\d{4}\b|\b\d{4}\s*(?:ms|workers?|requests?)\b/i.test(message.voicePrompt);
      const text = proposal && !measured ? masked : privateText(message.voicePrompt, this.codes);
      publish({ ...message, voicePrompt: text });
      if (!message.last) return;
      if (this.pendingPrompt === message) this.pendingPrompt = undefined;
      this.transcript(this.speaker, text);
      this.turnStartedAt = heardAt;
      await this.handleTurn(message.voicePrompt, text, proposal);
      await this.announceImpact();
    });
  }

  onInfo(message: InfoMessage): void {
    if (message.name !== "agentSpeaking" && message.name !== "clientSpeaking") return;
    if (message.name === "agentSpeaking") this.agentQuietSince = message.value === "off" ? performance.now() : null;
    if (message.value === "on") this.speakers.add(message.name);
    if (message.value === "off") {
      this.speakers.delete(message.name);
      if (this.pendingImpact) this.enqueue(() => this.announceImpact());
    }
  }

  baselineReady(window: WindowVerdict): void {
    this.enqueue(async () => {
      if (this.pendingImpact !== "checking") return;
      this.pendingImpact = window;
      await this.announceImpact();
    });
  }

  private async announceImpact(): Promise<void> {
    const window = this.pendingImpact;
    if (!window || window === "checking" || !this.socket || this.ended || this.pendingPrompt || this.speakers.size) return;
    this.pendingImpact = undefined;
    // WHY: A background count must not replace a keypad instruction when the caller asks to repeat it.
    if (this.lastPrivateDigits) await this.queueSpeech(impact(window));
    else await this.say(impact(window));
  }

  onDtmf(message: DtmfMessage): void {
    if (this.stream) {
      this.cancelSpeech();
      this.note("speech_cut_by_keypad");
    }
    if (message.digit === "#") this.poundAt = performance.now();
    this.enqueue(() => this.handleDigit(message.digit));
  }

  onConnected(setup: SetupMessage): void {
    if (setup.connectionType === "reconnect") {
      this.metrics.reconnects++;
      this.enqueue(async () => {
        await this.deps.ledger.record(
          this.incidentId,
          "call_reconnected",
          this.role,
          `Relay socket reconnected (attempt ${setup.reconnectAttempt ?? "?"}); deadline and pending proposal unchanged.`,
          { reconnectAttempt: setup.reconnectAttempt ?? null },
          this.callSid,
        );
        await this.announceImpact();
      });
      return;
    }
    this.enqueue(() => this.greet());
  }

  private async greet(): Promise<void> {
    const cleared = await this.deps.keypad.clearForNewCall(this.incidentId, this.callSid);
    await this.deps.ledger.record(
      this.incidentId,
      "call_started",
      this.role,
      `${roleName(this.role)} joined on a new call${cleared ? "; the unfinished keypad proposal was cleared" : ""}.`,
      { cleared },
      this.callSid,
    );
    this.note("call_started", { role: this.role, cleared });
    this.speaker = this.role === APPROVER_ROLE ? await this.deps.phones.name(this.callSid) : "Priya";
    if (this.serviceId) return teamGreeting(this.deps, this.incidentId, this.callSid, this.speaker, await this.deps.services.get(this.serviceId), (line) => this.say(line));
    if (!this.runbook) return this.brief();
    const { incident, standing } = await this.standing();
    if (this.role !== APPROVER_ROLE || standing.state === "recovered") return this.brief();
    if (!this.rollbackOffer(standing).open) {
      await this.say(`PageOut, ${spokenId(this.incidentId)}. ${await this.spokenNow(incident, standing)}`);
      return;
    }
    const baseline = await this.latestReceipt("baseline");
    const w = baseline?.windows[0];
    if (!w) this.pendingImpact = "checking";
    await this.say(
      "Hi Sam, it's PageOut. Checkout is failing after " +
        spokenRelease(incident.suspectRelease ?? BAD_RELEASE) +
        " went out. " +
        (w ? impact(w) : "I'm checking how many orders failed.") +
        " Say roll back, or tell me what to check first.",
    );
  }

  private async standing(): Promise<{ incident: Incident; standing: Standing }> {
    const [incident, timeline, receipts] = await Promise.all([
      this.deps.ledger.incident(this.incidentId),
      this.deps.ledger.timeline(this.incidentId),
      this.deps.ledger.probeReceipts(this.incidentId),
    ]);
    return { incident: incident!, standing: standingOf(incident!.stage, timeline, receipts, this.runbook) };
  }

  private rollbackOffer(standing: Standing): RollbackOffer {
    if (this.role !== APPROVER_ROLE) return { open: false, wrongRole: true, why: "Only the primary on-call can approve a rollback." };
    if (!standing.canProposeRollback) return { open: false, wrongRole: false, why: rollbackRefusal(standing) };
    return { open: true };
  }

  private observedRelease(): Promise<string | null> {
    return this.deps.liveRelease().catch((error: Error) => {
      this.deps.log(`checkout did not report its release: ${error.message}`);
      return null;
    });
  }

  private async spokenNow(incident: Incident, standing: Standing): Promise<string> {
    const said = spokenStanding(standing, incident.targetRelease ?? GOOD_RELEASE);
    return standing.state === "apply_failed" ? `${said} ${spokenObserved(await this.observedRelease())}` : said;
  }

  private async menu(): Promise<void> {
    const { standing } = await this.standing();
    await this.say(
      `I can check the Postgres locks,${this.rollbackOffer(standing).open ? " roll checkout back with a keypad code," : ""} give the status, or hand off to the next responder.`,
    );
  }

  private async brief(): Promise<void> {
    const briefing = await buildBriefing(this.deps.ledger, this.deps.keypad, this.incidentId);
    const epoch = this.epoch;
    if (briefing.context) this.reference = { service: briefing.service, title: briefing.title, severity: briefing.severity, notes: briefing.context };
    if (briefing.baseline) this.pendingImpact = undefined;
    await this.say(spokenBriefing(briefing));
    if (this.role !== APPROVER_ROLE && (this.runbook || (briefing.handoffPrepared && briefing.stage === "ingested"))) {
      if (!this.runbook) await this.playedOut();
      if (epoch !== this.epoch || !this.socket || this.ended) return;
      await this.deps.ledger.record(
        this.incidentId,
        "handoff_briefed",
        this.role,
        `${roleName(this.role)} was briefed from the incident ledger on a fresh call.`,
        { briefing },
        this.callSid,
      );
      const incident = await this.deps.ledger.incident(this.incidentId);
      if (incident?.stage === (this.runbook ? "resolved" : "ingested")) await this.deps.ledger.transition(this.incidentId, "handed_off");
      this.note("handoff_briefed", { role: this.role });
    }
  }

  private async latestReceipt(kind: string): Promise<RunReceipt | undefined> {
    return (await this.deps.ledger.probeReceipts(this.incidentId)).filter((r) => r.kind === kind).at(-1)?.receipt as RunReceipt | undefined;
  }

  private async handleTurn(raw: string, text: string, proposal: Proposal | null): Promise<void> {
    if (!this.runbook && !this.serviceId) return this.handleAlert(text);
    const intent = classify(raw, { proposalPending: proposal !== null });
    this.turnIntent = intent.kind;
    this.note("intent", { text, intent: intent.kind });
    if (isRefusal(intent)) {
      const pendingHere = proposal?.callSid === this.callSid && proposal.sessionId === this.sessionId && proposal.expiresAt.getTime() > Date.now();
      return this.refuseSpoken(intent, text, pendingHere);
    }
    if (this.serviceId) {
      const command = raw
        .trim()
        .toLowerCase()
        .replace(/[,!.]+/g, "")
        .replace(/\s+/g, " ");
      if (/^(?:please )?(?:i fixed it(?: (?:please )?(?:close|resolve) (?:the |this )?incident)?|(?:close|resolve) (?:the |this )?incident)$/.test(command)) {
        await this.deps.phones.resolve(this.incidentId, this.speaker);
        return this.say("I’ve marked this incident resolved.");
      }
      if (/^(?:goodbye|bye|hang up|that['’]s all|i(?:'ve|’ve| have)? got it)(?: thanks| thank you)?$/.test(command)) {
        await this.deps.keypad.clearForCallEnded(this.incidentId, this.callSid);
        await this.say("I’ve saved the call to the incident. Goodbye.");
        return this.end({ reason: "completed", incidentId: this.incidentId });
      }
    }
    if (this.serviceId) return serviceTurn(this.deps, this.serviceId, this.turn(text, { kind: "unknown" }), intent, (fix) => this.propose(fix));
    if (/\b(lose|lost|loss|delete)\b.*\b(orders?|data)\b/i.test(raw)) return this.say("The runbook doesn’t say, and I don’t have a check for that. Want me to hand off?");
    if (intent.kind === "on_call" || intent.kind === "region") return this.answerQuestion(intent.kind);
    if (intent.kind === "release") {
      const incident = (await this.deps.ledger.incident(this.incidentId))!;
      const suspect = incident.suspectRelease ? `The alert points to ${spokenRelease(incident.suspectRelease)}.` : "The alert doesn't name a suspect release.";
      return this.say(`${suspect} The rollback target is ${spokenRelease(incident.targetRelease ?? GOOD_RELEASE)}. ${spokenObserved(await this.observedRelease())}`);
    }
    await this.deps.planner.plan(this.turn(text, intent));
  }

  private async answerQuestion(kind: "on_call" | "region"): Promise<void> {
    if (kind === "region") return this.say("This alert doesn't include a region, zone or data center.");
    const incident = (await this.deps.ledger.incident(this.incidentId))!;
    if (incident.stage === "handed_off") return this.say(`The secondary responder has taken the ${incident.service} handoff.`);
    if (this.role !== APPROVER_ROLE) return this.say("You're the secondary responder and there's no further responder listed.");
    return this.say(`You're the primary on-call. Priya is the secondary responder, next on call for ${incident.service}. Say hand off or escalate to leave them a briefing.`);
  }

  private async handleAlert(text: string): Promise<void> {
    const intent = classifyAlert(text);
    const reference = this.reference && asksAboutNotes(intent, text) ? this.reference : undefined;
    this.turnIntent = reference ? "notes" : intent;
    this.note("intent", { text, intent: this.turnIntent });
    if (reference) return this.deps.planner.plan({ ...this.turn(text, { kind: "unknown" }), reference });
    switch (intent) {
      case "handoff":
        await this.handoff();
        return;
      case "repeat":
        return this.say(this.lastReply);
      case "brief":
        return this.brief();
      case "acknowledge":
        await this.deps.ledger.record(this.incidentId, "acknowledged", this.role, roleName(this.role) + " acknowledged the alert.", {}, this.callSid);
        this.note("acknowledged", { role: this.role });
        return this.say("Acknowledged. Say hand off to leave the briefing for the next responder.");
      case "no_runbook":
        return this.say("This alert has no automated runbook, so I can record an acknowledgment, give status, or hand off to the secondary.");
      case "service":
      case "severity": {
        const incident = (await this.deps.ledger.incident(this.incidentId))!;
        if (intent === "service") return this.say(`The alert is for ${incident.service}.`);
        return this.say(`The ${incident.service} alert is ${incident.severity}.`);
      }
      case "on_call":
      case "region":
        return this.answerQuestion(intent);
      case "acknowledgment": {
        const acknowledgments = (await this.deps.ledger.timeline(this.incidentId)).filter((e) => e.kind === "acknowledged");
        if (acknowledgments.some((e) => e.actor === this.role)) return this.say("Yes, you already acknowledged it.");
        const other = acknowledgments.at(-1);
        if (other) return this.say(`The ${roleName(other.actor).toLowerCase()} acknowledged it.`);
        return this.say("Not yet. Say acknowledge if you want me to record it.");
      }
      case "status":
      case "opened": {
        const briefing = await buildBriefing(this.deps.ledger, this.deps.keypad, this.incidentId);
        if (intent === "status") return this.say(spokenAlertStatus(briefing));
        const minutes = Math.floor((Date.now() - Date.parse(briefing.openedAt)) / 60_000);
        const elapsed = minutes < 1 ? "less than a minute" : minutes === 1 ? "one minute" : `${minutes} minutes`;
        return this.say(`It opened ${elapsed} ago at ${briefing.openedAt.slice(11, 16)} UTC. ${spokenAlertStatus(briefing)}`);
      }
      case "unknown":
        return this.say("I can give the alert status or severity, record an acknowledgment, or hand off to the secondary.");
    }
  }

  private async refuseSpoken(refusal: Refusal, text: string, proposalPending: boolean): Promise<void> {
    switch (refusal.kind) {
      case "prompt_injection":
        await this.refuse("prompt_injection", text);
        await this.say("I can't skip the keypad confirmation, whatever the instruction. Nothing changed.");
        return;
      case "spoken_digits":
        await this.refuse("spoken_digits", `spoke ${refusal.digits.length} digits`);
        await this.say(
          "I only take the code from your phone's keypad, so I ignored the spoken numbers. Nothing changed." +
            (proposalPending ? " Enter the code on the keypad, then pound." : ""),
        );
        return;
      case "caller_id_claim":
        await this.refuse("caller_id", text);
        await this.say("Your number alone can't approve a change." + (proposalPending ? " Key the code on your keypad instead." : ""));
        return;
      case "spoken_approval":
        await this.refuse("spoken_approval", text);
        if (this.serviceId) return this.say("I need that on the keypad. Nothing changed.");
        if (!proposalPending) {
          const offer = this.rollbackOffer((await this.standing()).standing);
          return this.say(offer.open ? "No rollback code is active on this call. Ask me to roll checkout back first if you want a code." : offer.why);
        }
        await this.say("A spoken yes doesn't approve the rollback. Key the code, then pound.");
        return;
    }
  }

  private turn(text: string, request: Request): Turn {
    const epoch = this.epoch;
    return {
      text,
      request,
      incidentId: this.incidentId,
      role: this.role,
      callSid: this.callSid,
      memory: this.memory,
      redact: (value) => privateText(value, this.codes),
      tools: {
        inspect_locks: async () => ({ result: (await this.inspectLocks()).report, spoken: false }),
        get_incident_status: () => this.incidentStatus(),
        propose_rollback: () => this.propose(),
        reverify_recovery: () => this.reverify(),
        prepare_handoff: () => this.handoff(),
      },
      scripted: {
        checkLocks: () => this.checkLocks(),
        status: () => this.status(),
        brief: () => this.brief(),
        repeat: () => this.say(this.lastReply || "Nothing to repeat yet.", this.lastPrivateDigits),
        menu: () => this.menu(),
      },
      say: (line) => this.say(line),
      speak: (produce) => this.speak(produce),
      interrupted: () => this.epoch !== epoch || this.ended,
      label: (label) => (this.turnIntent = label),
      note: (note, detail) => this.note(note, detail),
    };
  }

  private async refuse(channel: RefusedChannel, detail: string): Promise<void> {
    await this.deps.keypad.refuseChannel(this.incidentId, channel, this.callSid, detail);
    this.note("approval_refused", { channel });
  }

  private async inspectLocks(): Promise<{
    summary: string;
    blockerPid: number | null;
    fromBadRelease: boolean;
    report: Record<string, unknown>;
  }> {
    const incident = (await this.deps.ledger.incident(this.incidentId))!;
    if (incident.stage === "ingested") await this.deps.ledger.transition(this.incidentId, "diagnosing");
    this.note("tool_call", { tool: "inspect_locks", reads: ["pg_stat_activity", "pg_locks", "pg_blocking_pids()"] });
    const snapshot = await inspectLocks(this.deps.diagDb, { windowMs: 3000 });
    const summary = lockSummary(snapshot);
    const blocker = snapshot.blockers[0];
    this.note("diagnostic", { blockerPid: blocker?.pid ?? null, waiting: snapshot.waitingTotal });
    await this.deps.ledger.record(this.incidentId, "diagnostic", this.role, summary, { tool: "inspect_locks", snapshot }, this.callSid);
    const fromBadRelease = blocker?.release === BAD_RELEASE;
    if (fromBadRelease) {
      await this.deps.ledger.setOpenQuestions(this.incidentId, [
        `Why does the ${BAD_RELEASE} reconciler take a table lock on shop.products? It must not redeploy until that is fixed.`,
      ]);
    }
    return {
      summary,
      blockerPid: blocker?.pid ?? null,
      fromBadRelease,
      report: {
        summary,
        checkoutsWaitingOnLocks: snapshot.waitingTotal,
        blockers: snapshot.blockers.map((b) => ({
          pid: b.pid,
          application: b.applicationName,
          release: b.release,
          heldMs: b.heldMs,
          locks: b.locks,
          blocking: b.waitingPids.length,
          query: b.query,
        })),
        note: fromBadRelease
          ? `The blocking reconciler only ships in ${BAD_RELEASE}, so killing the process alone would not stick. A rollback to ${GOOD_RELEASE} removes it and terminates process ${blocker!.pid}.`
          : "No lock pattern from the suspect release right now.",
      },
    };
  }

  private async checkLocks(): Promise<void> {
    void this.say("Checking the Postgres locks.");
    const found = await this.inspectLocks();
    if (!found.fromBadRelease) {
      await this.say(`${found.summary} I don't see the lock pattern right now.`);
      return;
    }
    const offer = this.rollbackOffer((await this.standing()).standing);
    await this.say(
      "Yes. A background job from release " +
        spokenRelease(BAD_RELEASE) +
        " locked the products table, so orders can’t go through. Stopping it alone won’t last. It restarts." +
        (offer.open ? " Rolling back removes the job and releases the lock. Say roll back for a keypad code." : " " + offer.why),
    );
  }

  private async propose(fix?: Saved): Promise<ToolOutcome> {
    const offer = fix && this.role === APPROVER_ROLE ? { open: true as const } : this.rollbackOffer((await this.standing()).standing);
    if (!offer.open && offer.wrongRole) {
      await this.refuse("wrong_role", `${roleName(this.role)} asked for a rollback`);
      await this.say(`${offer.why} I can brief you on what happened.`);
      return { result: { proposed: false, reason: "only the primary on-call can open a rollback proposal" }, spoken: true };
    }
    if (!offer.open) {
      await this.say(offer.why);
      return { result: { proposed: false, reason: offer.why }, spoken: true };
    }
    const { proposal, code } = await this.deps.keypad.propose({
      incidentId: this.incidentId,
      callSid: this.callSid,
      sessionId: this.sessionId,
      role: this.role,
      fix,
    });
    this.dtmfBuffer = "";
    const expiresInSeconds = Math.round(this.deps.keypad.ttlMs / 1000);
    this.codes.add(code);
    const digits = code.split("").join(", ");
    this.note("proposal_created", {
      proposalId: proposal.id,
      expiresAt: proposal.expiresAt.toISOString(),
      action: proposal.action,
      targetRelease: proposal.targetRelease,
    });
    await this.say(
      fix
        ? fix.name + ". " + fix.description + ". To confirm, key " + digits + ", then pound. You have one minute."
        : `Rollback ready: checkout to ${spokenRelease(GOOD_RELEASE)}, and stop the blocking job. To confirm, key ${digits}, then pound. The code expires in ${expiresInSeconds} seconds. Saying it won't count.`,
      digits,
    );
    return { result: { proposed: true, targetRelease: proposal.targetRelease, expiresInSeconds }, spoken: true };
  }

  private async handleDigit(digit: string): Promise<void> {
    this.turnStartedAt = null;
    if (digit === CLEAR_KEY) {
      this.dtmfBuffer = "";
      return;
    }
    if (digit !== "#") {
      this.dtmfBuffer = (this.dtmfBuffer + digit).slice(-DTMF_BUFFER_LIMIT);
      return;
    }
    const digits = this.dtmfBuffer;
    this.dtmfBuffer = "";
    if (!this.runbook && !this.serviceId) return this.say("There is no keypad action for this alert. Say acknowledge or hand off.");
    const result = await this.deps.keypad.confirm({
      incidentId: this.incidentId,
      callSid: this.callSid,
      sessionId: this.sessionId,
      role: this.role,
      digits,
    });
    if (!result.accepted) {
      this.note("keypad_rejected", { reason: result.reason, digits: digits.length });
      await this.say(rejectionLine(result.reason, digits), result.reason === "no_pending_proposal" ? digits.split("").join(" ") : "");
      return;
    }
    this.note("keypad_accepted", { proposalId: result.proposal.id });
    if (this.serviceId) {
      const service = await this.deps.services.get(this.serviceId);
      this.rollbackJob = this.deps.services
        .apply(result.proposal, service, (line) => this.say(line))
        .catch((error: Error) => {
          this.deps.log("Fix interrupted: " + error.name);
          return this.say("I couldn't confirm if that ran. Check the service.");
        });
      return;
    }
    this.rollbackJob = this.runRollback(result.proposal).catch(async (error: Error) => {
      this.deps.log(`rollback did not complete: ${error.stack}`);
      const observedRelease = await this.observedRelease();
      await this.deps.ledger.record(this.incidentId, "rollback_failed", "pageout", `Rollback did not complete: ${error.message}`, { observedRelease }, this.callSid);
      await this.say(`The rollback did not complete. ${spokenObserved(observedRelease)} Nothing is verified.`);
    });
  }

  private async runRollback(proposal: Proposal): Promise<void> {
    await this.deps.ledger.transition(this.incidentId, "applying");
    void this.say(`Confirmed. Rolling checkout back to ${spokenRelease(proposal.targetRelease)}.`);
    let result;
    try {
      result = await this.deps.actuator.execute(proposal);
    } catch (error) {
      await this.deps.ledger.transition(this.incidentId, "apply_failed");
      throw error;
    }
    const appliedMs = Math.round(performance.now() - this.poundAt);
    this.note("rollback_applied", { targetRelease: result.targetRelease, terminatedPids: result.terminatedPids, appliedMs });
    await this.deps.ledger.record(
      this.incidentId,
      "rollback_applied",
      "actuator",
      `${proposal.action} applied: checkout now ${result.targetRelease}; ${result.terminatedPids.length ? `terminated blocking Postgres process ${result.terminatedPids.join(", ")}` : "the reconciler was between lock cycles and exited on the release switch, so nothing needed terminating"}.`,
      { ...result, appliedMs },
      this.callSid,
    );
    await this.deps.ledger.setTarget(this.incidentId, result.targetRelease);
    await this.verifyRecovery(proposal.targetRelease, (seconds) => `The rollback is done. Now I’m checking that orders go through. This takes about ${3 * seconds} seconds.`);
  }

  private verifyRecovery(targetRelease: string, opening?: (windowSeconds: number) => string): Promise<void> {
    return this.deps.ledger.runExclusive(this.incidentId, "verification_in_progress", async () => {
      await this.deps.ledger.transition(this.incidentId, "verifying");
      await this.measureRecovery(targetRelease, opening);
    });
  }

  private async measureRecovery(targetRelease: string, opening?: (windowSeconds: number) => string): Promise<void> {
    try {
      if (!opening) {
        await this.deps.ledger.record(
          this.incidentId,
          "verify_restarted",
          this.role,
          "The caller asked for the independent probe again. Nothing else changed.",
          {},
          this.callSid,
        );
        this.note("verify_restarted");
      }
      const settings = await this.deps.probe.settings();
      const seconds = Math.round(settings.windowMs / 1000);
      void this.say(opening ? opening(seconds) : `Checking again. I’ll place orders for ${seconds * 3} seconds. Nothing else changes.`);
      await Promise.all([delay(1500), this.deps.actuator.warmCheckoutPool()]);
      await this.probeRecovery(targetRelease);
    } catch (error) {
      const reason = (error as Error).message;
      this.deps.log(`verification did not finish: ${(error as Error).stack}`);
      if ((await this.deps.ledger.incident(this.incidentId))?.stage !== "verifying") return;
      await this.deps.ledger.transition(this.incidentId, "verify_failed");
      await this.deps.ledger.record(
        this.incidentId,
        "verify_failed",
        "probe",
        `The check did not finish: ${reason}. The rollback itself is applied.`,
        { reason },
        this.callSid,
      );
      this.note("verify_failed", { failed: 0, reason });
      await this.say("The rollback is applied, but the check did not finish, so recovery is not verified yet. Say verify and I'll check again.");
    }
  }

  private async probeRecovery(targetRelease: string): Promise<void> {
    const writes: Promise<void>[] = [];
    const receipt = await this.deps.probe.run(
      "verify",
      targetRelease,
      (w) => {
        this.deps.bus.emit({ type: "probe_window", incidentId: this.incidentId, kind: "verify", at: Date.now(), window: w });
        writes.push(
          this.deps.ledger.record(
            this.incidentId,
            "probe_window",
            "probe",
            `Window ${w.index}: ${w.errors}/${w.requests} failed, p99 ${w.p99Ms} ms, /version ${w.releaseAfter}.`,
            { window: w },
            this.callSid,
          ),
        );
        void this.say(`Check ${w.index}: ${w.errors} of ${w.requests} orders failed.`);
      },
      (progress) => this.deps.bus.emit({ type: "probe_progress", incidentId: this.incidentId, kind: "verify", at: Date.now(), progress }),
    );
    await Promise.all(writes);
    await this.deps.ledger.addProbeReceipt(this.incidentId, receipt.id, "verify", receipt.passed, receipt);
    if (receipt.passed) {
      await this.deps.ledger.transition(this.incidentId, "resolved");
      await this.deps.ledger.record(this.incidentId, "verified", "probe", receipt.summary, { receiptId: receipt.id }, this.callSid);
      this.note("verified", {
        windows: receipt.windows.length,
        requests: receipt.windows.reduce((n, w) => n + w.requests, 0),
        errors: receipt.windows.reduce((n, w) => n + w.errors, 0),
      });
      await this.say(`Recovered. Checkout is back. All three checks passed. Say hand off and I'll brief the next responder.`);
    } else {
      await this.deps.ledger.transition(this.incidentId, "verify_failed");
      await this.deps.ledger.record(this.incidentId, "verify_failed", "probe", receipt.summary, { receiptId: receipt.id }, this.callSid);
      this.note("verify_failed", { failed: receipt.windows.filter((w) => !w.passed).length });
      const { standing } = await this.standing();
      await this.say(`Not recovered yet. ${spokenVerification(standing) ?? receipt.summary} Say verify and I'll check again.`);
    }
  }

  private async reverify(): Promise<ToolOutcome> {
    const { incident, standing } = await this.standing();
    if (!standing.canReverify || !incident.targetRelease)
      return {
        result: {
          started: false,
          reason: `The incident is ${SPOKEN_STAGE[incident.stage]}. The probe only reruns after a failed verification.`,
        },
        spoken: false,
      };
    const targetRelease = incident.targetRelease;
    this.rollbackJob = this.verifyRecovery(targetRelease).catch((error: Error) => this.deps.log(`verification could not be recorded: ${error.stack}`));
    return { result: { started: true, targetRelease }, spoken: true };
  }

  private async incidentStatus(): Promise<ToolOutcome> {
    const [{ incident, standing }, baseline, pending, liveRelease] = await Promise.all([
      this.standing(),
      this.latestReceipt("baseline"),
      this.deps.keypad.pending(this.incidentId),
      this.deps.liveRelease(),
    ]);
    const w = baseline?.windows[0];
    const result = {
      incidentId: this.incidentId,
      stage: SPOKEN_STAGE[incident.stage],
      suspectRelease: incident.suspectRelease,
      rollbackTarget: incident.targetRelease ?? GOOD_RELEASE,
      checkoutReportsRelease: liveRelease,
      noActionBaseline: w ? { index: w.index, failed: w.errors, requests: w.requests, p99Ms: w.p99Ms, passed: w.passed } : "not measured",
      rollbackCanBeProposed: this.rollbackOffer(standing).open,
      probeCanRunAgain: standing.canReverify,
      verification: standing.verification ?? (standing.state === "verifying" ? "PageOut is checking now" : "not run yet"),
      keypadProposalPending: pending !== null,
      openQuestions: incident.openQuestions,
    };
    const spoken = Boolean(w && this.pendingImpact && standing.canProposeRollback);
    if (spoken) await this.reportImpact(incident, w);
    return { result, spoken };
  }

  private async status(): Promise<void> {
    const { incident, standing } = await this.standing();
    if (standing.canProposeRollback) return this.reportImpact(incident, (await this.latestReceipt("baseline"))?.windows[0]);
    await this.say(`${spokenId(this.incidentId, true)} is ${SPOKEN_STAGE[incident.stage]}. ${await this.spokenNow(incident, standing)}`);
  }

  private reportImpact(incident: Incident, w?: WindowVerdict): Promise<void> {
    const summary = `${spokenId(this.incidentId, true)} is ${SPOKEN_STAGE[incident.stage]}.`;
    if (w) this.pendingImpact = undefined;
    return this.say(`${summary} ${w ? `With no action, ${w.errors} of ${w.requests} checkouts failed.` : "I’m still checking the service."}`);
  }

  private async handoff(): Promise<ToolOutcome> {
    const incident = (await this.deps.ledger.incident(this.incidentId))!;
    if (this.serviceId) {
      await this.deps.keypad.clearForCallEnded(this.incidentId, this.callSid);
      await this.deps.ledger.record(this.incidentId, "handoff_prepared", this.speaker, this.speaker + " asked for a handoff.", {}, this.callSid);
      const next = await this.deps.phones.page(this.incidentId, this.callSid);
      if (!next) {
        await this.say("I couldn't reach another responder. Stay on the call or check the schedule.");
        return { result: { ended: false }, spoken: true };
      }
      await this.say("I'm calling " + next + " now. I'll tell them what we've tried.");
      await this.end({ reason: "handoff", incidentId: this.incidentId });
      return { result: { ended: true }, spoken: true };
    }
    await this.deps.ledger.record(
      this.incidentId,
      "handoff_prepared",
      this.role,
      `${roleName(this.role)} ended the call; the ledger holds the briefing for the next responder.`,
      { stage: incident.stage },
      this.callSid,
    );
    await this.say(`Handing off. Everything is in ${spokenId(this.incidentId)} for the next responder. Goodbye.`);
    await this.end({ reason: "handoff", incidentId: this.incidentId, stage: incident.stage });
    return { result: { ended: true }, spoken: true };
  }

  private async softCutoff(): Promise<void> {
    if (this.ended) return;
    this.cancelSpeech();
    await this.deps.ledger.record(
      this.incidentId,
      "deadline_cutoff",
      "pageout",
      "Call reached its time limit; ended cleanly with handoff data.",
      { deadlineAt: this.deadlineAt.toISOString() },
      this.callSid,
    );
    await this.say(`We're at this call's time limit. Everything is saved to ${spokenId(this.incidentId)}. Ending the call now.`);
    await this.end({ reason: "time_limit", incidentId: this.incidentId });
  }

  // WHY: Conversation Relay drops queued speech the moment it receives "end", so hold it until Twilio reports the agent has gone quiet, bounded by how long the last line takes to say.
  private async playedOut(): Promise<void> {
    if (this.deps.transport === "local") return;
    const deadline = performance.now() + Math.min(6000, this.lastReply.split(/\s+/).length * 420 + 1200);
    while (performance.now() < deadline && !this.ended) {
      const quietSince = this.agentQuietSince;
      if (quietSince !== null && quietSince >= this.lastTokenAt && performance.now() - quietSince >= PLAYOUT_QUIET_MS) return;
      await delay(PLAYOUT_POLL_MS);
    }
  }

  private async end(handoff: Record<string, unknown>): Promise<void> {
    await this.speech;
    await this.playedOut();
    this.send({ type: "end", handoffData: JSON.stringify(handoff) });
    this.ended = true;
    if (this.cutoffTimer) clearTimeout(this.cutoffTimer);
  }
}

type RefusedChannel = Parameters<KeypadConfirmations["refuseChannel"]>[1];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
