import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import type { WebSocket } from "ws";
import { BAD_RELEASE, GOOD_RELEASE } from "../../checkout/releases.ts";
import type { RunReceipt } from "../../probe/runs.ts";
import type { Admissions, Role } from "../admission.ts";
import type { RollbackActuator } from "../actuator.ts";
import { buildBriefing, lockSummary, rollbackRefusal, spokenBriefing, spokenId, spokenObserved, spokenRelease, spokenStanding, spokenVerification } from "../briefing.ts";
import type { Bus, FrameEvent } from "../bus.ts";
import { inspectLocks } from "../diagnostics.ts";
import { APPROVER_ROLE, type KeypadConfirmations, type Proposal } from "../keypad.ts";
import type { Incident, Ledger } from "../ledger.ts";
import type { ChatMessage, Planner, ToolOutcome, Turn } from "../planner/planner.ts";
import type { ProbeClient } from "../probe-client.ts";
import { standingOf, type Standing } from "../standing.ts";
import { classify, isRefusal, type Refusal, type Request } from "./intents.ts";
import { maskSpeech } from "./speech.ts";
import type { DtmfMessage, InfoMessage, InterruptMessage, OutboundMessage, SetupMessage } from "./protocol.ts";

export type RelayDeps = {
  ledger: Ledger;
  keypad: KeypadConfirmations;
  actuator: RollbackActuator;
  admissions: Admissions;
  probe: ProbeClient;
  diagDb: pg.Pool;
  bus: Bus;
  publishFrame(event: FrameEvent, privateFrame: DtmfMessage | OutboundMessage): void;
  planner: Planner;
  liveRelease: () => Promise<string>;
  accountSid: string;
  tokenDelayMs: number;
  softCutoffMs: number;
  transport: "local" | "twilio";
  log: (line: string) => void;
};

export type InterruptMetric = {
  receivedAt: number;
  stoppedAt: number | null;
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs: number;
  tokensSentBefore: number;
  activeReply: boolean;
};

type Stream = { abort: AbortController; epoch: number; sent: number; text: string };
type RollbackOffer = { open: true } | { open: false; wrongRole: boolean; why: string };

const SINGLE_DIGIT_TOKEN = /^\d(?=\D*$)/;

const RECONNECTABLE_CLOSE = new Set([1001, 1006, 1011, 1012, 1013]);
const CLEAR_KEY = "*";
const DTMF_BUFFER_LIMIT = 8;
const PLAYOUT_QUIET_MS = 250;
const PLAYOUT_POLL_MS = 40;

export class RelaySession {
  readonly callSid: string;
  readonly sessionId: string;
  readonly role: Role;
  readonly incidentId: string;
  readonly deadlineAt: Date;
  private readonly deps: RelayDeps;
  private socket: WebSocket | null = null;
  private dtmfBuffer = "";
  private speech: Promise<void> = Promise.resolve();
  private turns: Promise<void> = Promise.resolve();
  private epoch = 0;
  private stream: Stream | null = null;
  private lastReply = "";
  private lastReplyCarriesCode = false;
  private lastTokenAt = 0;
  private agentQuietSince: number | null = null;
  private readonly memory: ChatMessage[] = [];
  private cutoffTimer: NodeJS.Timeout | null = null;
  private turnStartedAt: number | null = null;
  private turnIntent = "";
  private poundAt = 0;
  private writes: Promise<void> = Promise.resolve();
  rollbackJob: Promise<void> | null = null;
  ended = false;
  readonly metrics: { interrupts: InterruptMetric[]; staleTokens: number; reconnects: number; tokensSent: number } = { interrupts: [], staleTokens: 0, reconnects: 0, tokensSent: 0 };

  constructor(deps: RelayDeps, setup: SetupMessage, role: Role, incidentId: string, deadlineAt: Date) {
    this.deps = deps;
    this.callSid = setup.callSid;
    this.sessionId = setup.sessionId;
    this.role = role;
    this.incidentId = incidentId;
    this.deadlineAt = deadlineAt;
  }

  attach(socket: WebSocket): void {
    this.socket = socket;
  }

  detach(socket: WebSocket, code: number): boolean {
    if (this.socket !== socket) return false;
    this.socket = null;
    this.cancelSpeech();
    return RECONNECTABLE_CLOSE.has(code) && !this.ended;
  }

  armCutoff(): void {
    const wait = this.deadlineAt.getTime() - Date.now() - this.deps.softCutoffMs;
    this.cutoffTimer = setTimeout(() => this.enqueue(() => this.softCutoff()), Math.max(0, wait));
  }

  dispose(): void {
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
        this.background(() => this.deps.ledger.record(this.incidentId, "turn", this.role, `Reply began ${ms} ms after the caller's turn (${intent}).`, { intent, firstTokenMs: ms }, this.callSid));
      }
    }
    this.deps.publishFrame({ type: "frame", direction: "out", callSid: this.callSid, role: this.role, at: Date.now(), frame: companionFrame }, frame);
  }

  private background(work: () => Promise<void>): void {
    this.writes = this.writes.then(work).catch((error: Error) => this.deps.log(`relay ${this.callSid} ledger write failed: ${error.stack}`));
  }

  private note(note: string, detail?: Record<string, unknown>): void {
    this.deps.bus.emit({ type: "relay_note", callSid: this.callSid, at: Date.now(), note, detail });
  }

  say(text: string, options: { carriesCode?: boolean } = {}): Promise<void> {
    const epoch = this.epoch;
    this.lastReply = text;
    this.lastReplyCarriesCode = Boolean(options.carriesCode);
    const maskCode = this.lastReplyCarriesCode;
    this.speech = this.speech
      .then(() => (epoch === this.epoch && !this.ended ? this.streamText(text, epoch, maskCode) : undefined))
      .catch((error: Error) => this.deps.log(`relay ${this.callSid} speech failed: ${error.stack}`));
    return this.speech;
  }

  private async streamText(text: string, epoch: number, maskCode: boolean): Promise<void> {
    const abort = new AbortController();
    const stream: Stream = { abort, epoch, sent: 0, text };
    this.stream = stream;
    const tokens = text.match(/\S+\s*/g) ?? [text];
    try {
      for (let i = 0; i < tokens.length; i++) {
        if (abort.signal.aborted) break;
        const frame = { type: "text" as const, token: tokens[i]!, last: i === tokens.length - 1 };
        this.send(frame, epoch, maskCode ? { ...frame, token: frame.token.replace(SINGLE_DIGIT_TOKEN, "•") } : frame);
        stream.sent++;
        if (i < tokens.length - 1) await delay(this.deps.tokenDelayMs, undefined, { signal: abort.signal });
      }
    } catch (error) {
      if ((error as Error).name !== "AbortError") throw error;
    } finally {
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
        this.lastReply = stream.text.trim();
        this.lastReplyCarriesCode = false;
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
    this.turns = this.turns.then(work).catch((error: Error) => {
      this.deps.log(`relay ${this.callSid} turn failed: ${error.stack}`);
      this.note("turn_failed", { message: error.message });
      return this.say(`Something failed on my side: ${error.message}. Nothing else changed.`);
    });
  }

  idle(): Promise<void> {
    return Promise.all([this.turns, this.speech, this.rollbackJob ?? Promise.resolve(), this.writes]).then(() => undefined);
  }

  onInterrupt(message: InterruptMessage): void {
    const receivedAt = performance.now();
    const current = this.cancelSpeech();
    const metric: InterruptMetric = {
      receivedAt,
      stoppedAt: current ? performance.now() : null,
      utteranceUntilInterrupt: message.utteranceUntilInterrupt,
      durationUntilInterruptMs: message.durationUntilInterruptMs,
      tokensSentBefore: current?.sent ?? 0,
      activeReply: Boolean(current),
    };
    this.metrics.interrupts.push(metric);
    const cancelMs = metric.stoppedAt === null ? null : round2(metric.stoppedAt - receivedAt);
    this.note("interrupt_cancelled_reply", { ...metric, cancelMs });
    this.background(() =>
      this.deps.ledger.record(
        this.incidentId,
        "interrupt",
        this.role,
        current ? `Caller interrupted; the reply was cancelled in ${cancelMs} ms after ${metric.tokensSentBefore} tokens.` : "Caller interrupted while the bridge was silent.",
        { cancelMs, tokensSentBefore: metric.tokensSentBefore, activeReply: metric.activeReply },
        this.callSid,
      ),
    );
  }

  onPrompt(text: string): void {
    const heardAt = performance.now();
    this.enqueue(() => {
      this.turnStartedAt = heardAt;
      return this.handleTurn(text);
    });
  }

  // WHY: with events="speaker-events" Twilio reports when its text-to-speech starts and stops, which is the only signal that queued speech has actually been played to the caller.
  onInfo(message: InfoMessage): void {
    if (message.name !== "agentSpeaking") return;
    this.agentQuietSince = message.value === "off" ? performance.now() : null;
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
        await this.deps.ledger.record(this.incidentId, "call_reconnected", this.role, `Relay socket reconnected (attempt ${setup.reconnectAttempt ?? "?"}); deadline and pending proposal unchanged.`, { reconnectAttempt: setup.reconnectAttempt ?? null }, this.callSid);
      });
      return;
    }
    this.enqueue(() => this.greet());
  }

  private async greet(): Promise<void> {
    const cleared = await this.deps.keypad.clearForNewCall(this.incidentId, this.callSid);
    await this.deps.ledger.record(this.incidentId, "call_started", this.role, `${roleName(this.role)} joined on a new call${cleared ? "; the unfinished keypad proposal was cleared" : ""}.`, { cleared }, this.callSid);
    this.note("call_started", { role: this.role, cleared });
    const { incident, standing } = await this.standing();
    if (this.role !== APPROVER_ROLE || standing.state === "recovered") return this.brief();
    if (!this.rollbackOffer(standing).open) {
      await this.say(`PageOut, ${spokenId(this.incidentId)}. ${await this.spokenNow(incident, standing)}`);
      return;
    }
    const baseline = await this.latestReceipt("baseline");
    const w = baseline?.windows[0];
    const impact = w
      ? `With no action, the independent probe saw ${w.errors} of ${w.requests} checkouts fail, p99 ${Math.round(w.p99Ms)} milliseconds.`
      : "The independent baseline probe is still running.";
    await this.say(
      `PageOut, ${spokenId(this.incidentId)}. Checkout is returning 503s since ${spokenRelease(incident.suspectRelease ?? BAD_RELEASE)} went out. ${impact} Based on the deploy timing, I propose rolling checkout back to ${spokenRelease(GOOD_RELEASE)}. Say roll back and I'll give you a keypad code, or tell me what to check first.`,
    );
  }

  private async standing(): Promise<{ incident: Incident; standing: Standing }> {
    const [incident, timeline, receipts] = await Promise.all([this.deps.ledger.incident(this.incidentId), this.deps.ledger.timeline(this.incidentId), this.deps.ledger.probeReceipts(this.incidentId)]);
    return { incident: incident!, standing: standingOf(incident!.stage, timeline, receipts) };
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
    await this.say(`I can check the Postgres locks,${this.rollbackOffer(standing).open ? " roll checkout back with a keypad code," : ""} give the status, or hand off to the next responder.`);
  }

  private async brief(): Promise<void> {
    const briefing = await buildBriefing(this.deps.ledger, this.deps.keypad, this.incidentId);
    await this.say(spokenBriefing(briefing));
    if (this.role !== APPROVER_ROLE) {
      await this.deps.ledger.record(this.incidentId, "handoff_briefed", this.role, `${roleName(this.role)} was briefed from the incident ledger on a fresh call.`, { briefing }, this.callSid);
      this.note("handoff_briefed", { role: this.role });
      const incident = await this.deps.ledger.incident(this.incidentId);
      if (incident?.stage === "resolved") await this.deps.ledger.transition(this.incidentId, "handed_off");
    }
  }

  private async latestReceipt(kind: string): Promise<RunReceipt | undefined> {
    return (await this.deps.ledger.probeReceipts(this.incidentId)).filter((r) => r.kind === kind).at(-1)?.receipt as RunReceipt | undefined;
  }

  private async handleTurn(raw: string): Promise<void> {
    const intent = classify(raw, { proposalPending: (await this.deps.keypad.pending(this.incidentId)) !== null });
    const text = maskSpeech(raw);
    this.turnIntent = intent.kind;
    this.note("intent", { text, intent: intent.kind });
    if (isRefusal(intent)) return this.refuseSpoken(intent, text);
    await this.deps.planner.plan(this.turn(text, intent));
  }

  private async refuseSpoken(refusal: Refusal, text: string): Promise<void> {
    switch (refusal.kind) {
      case "prompt_injection":
        await this.refuse("prompt_injection", text);
        await this.say("I can't skip the keypad confirmation, whatever the instruction. Nothing changed.");
        return;
      case "spoken_digits":
        await this.refuse("spoken_digits", `spoke ${refusal.digits.length} digits`);
        await this.say("I only take the code from your phone's keypad, so I ignored the spoken numbers. Nothing changed. Enter the code on the keypad, then pound.");
        return;
      case "caller_id_claim":
        await this.refuse("caller_id", text);
        await this.say("Your number alone can't approve a change. Key the code on your keypad instead.");
        return;
      case "spoken_approval":
        await this.refuse("spoken_approval", text);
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
      tools: {
        inspect_locks: async () => ({ result: (await this.inspectLocks()).report, spoken: false }),
        get_incident_status: async () => ({ result: await this.incidentStatus(), spoken: false }),
        propose_rollback: () => this.propose(),
        reverify_recovery: () => this.reverify(),
        prepare_handoff: () => this.handoff(),
      },
      scripted: {
        checkLocks: () => this.checkLocks(),
        status: () => this.status(),
        brief: () => this.brief(),
        repeat: () => this.say(this.lastReply || "Nothing to repeat yet.", { carriesCode: this.lastReplyCarriesCode }),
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

  private async inspectLocks(): Promise<{ summary: string; blockerPid: number | null; fromBadRelease: boolean; report: Record<string, unknown> }> {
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
        blockers: snapshot.blockers.map((b) => ({ pid: b.pid, application: b.applicationName, release: b.release, heldMs: b.heldMs, locks: b.locks, blocking: b.waitingPids.length, query: b.query })),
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
      `${found.summary} That reconciler only ships in ${spokenRelease(BAD_RELEASE)}, so killing the process alone won't stick: it restarts. A rollback to ${spokenRelease(GOOD_RELEASE)} removes it${offer.open ? `, and I'll terminate process ${found.blockerPid} as part of the rollback. Say roll back for a keypad code.` : `. ${offer.why}`}`,
    );
  }

  private async propose(): Promise<ToolOutcome> {
    const offer = this.rollbackOffer((await this.standing()).standing);
    if (!offer.open && offer.wrongRole) {
      await this.refuse("wrong_role", `${this.role} asked for a rollback`);
      await this.say(`${offer.why} I can brief you on what happened.`);
      return { result: { proposed: false, reason: "only the primary on-call can open a rollback proposal" }, spoken: true };
    }
    if (!offer.open) {
      await this.say(offer.why);
      return { result: { proposed: false, reason: offer.why }, spoken: true };
    }
    const { proposal, code } = await this.deps.keypad.propose({ incidentId: this.incidentId, callSid: this.callSid, sessionId: this.sessionId, role: this.role });
    this.dtmfBuffer = "";
    const expiresInSeconds = Math.round(this.deps.keypad.ttlMs / 1000);
    this.note("proposal_created", { proposalId: proposal.id, expiresAt: proposal.expiresAt.toISOString(), action: proposal.action, targetRelease: proposal.targetRelease });
    await this.say(
      `Rollback ready: checkout to ${spokenRelease(GOOD_RELEASE)}, and terminate the blocking reconciler. To confirm, key ${code.split("").join(", ")}, then pound. The code expires in ${expiresInSeconds} seconds. Saying it won't count.`,
      { carriesCode: true },
    );
    return { result: { proposed: true, proposalId: proposal.id, targetRelease: proposal.targetRelease, expiresInSeconds }, spoken: true };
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
    const result = await this.deps.keypad.confirm({ incidentId: this.incidentId, callSid: this.callSid, sessionId: this.sessionId, role: this.role, digits });
    if (!result.accepted) {
      this.note("keypad_rejected", { reason: result.reason, digits: digits.length });
      await this.say(rejectionLine(result.reason, digits), { carriesCode: result.reason === "no_pending_proposal" });
      return;
    }
    this.note("keypad_accepted", { proposalId: result.proposal.id });
    this.rollbackJob = this.runRollback(result.proposal).catch(async (error: Error) => {
      this.deps.log(`rollback did not complete: ${error.stack}`);
      const observedRelease = await this.observedRelease();
      await this.deps.ledger.record(this.incidentId, "rollback_failed", "pageout", `Rollback did not complete: ${error.message}`, { observedRelease }, this.callSid);
      await this.say(`The rollback did not complete: ${error.message}. ${spokenObserved(observedRelease)} Nothing is verified.`);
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
    await this.deps.ledger.transition(this.incidentId, "verifying");
    await this.verifyRecovery(
      proposal.targetRelease,
      (seconds) =>
        `Rolled back${result.terminatedPids.length ? `, and process ${result.terminatedPids.join(" and ")} is terminated` : ". The reconciler was between lock cycles, so it simply stopped"}. Now the independent probe: three ${seconds}-second windows of real checkouts.`,
    );
  }

  private async verifyRecovery(targetRelease: string, opening: (windowSeconds: number) => string): Promise<void> {
    try {
      const settings = await this.deps.probe.settings();
      void this.say(opening(Math.round(settings.windowMs / 1000)));
      await delay(1500);
      await this.probeRecovery(targetRelease);
    } catch (error) {
      const reason = (error as Error).message;
      this.deps.log(`verification did not finish: ${(error as Error).stack}`);
      if ((await this.deps.ledger.incident(this.incidentId))?.stage !== "verifying") return;
      await this.deps.ledger.transition(this.incidentId, "verify_failed");
      await this.deps.ledger.record(this.incidentId, "verify_failed", "probe", `The independent probe did not finish: ${reason}. The rollback itself is applied.`, { reason }, this.callSid);
      this.note("verify_failed", { failed: 0, reason });
      await this.say("The rollback is applied, but the probe did not finish, so recovery is not verified yet. Say verify and I'll probe again.");
    }
  }

  private async probeRecovery(targetRelease: string): Promise<void> {
    const writes: Promise<void>[] = [];
    const receipt = await this.deps.probe.run(
      "verify",
      targetRelease,
      (w) => {
        this.deps.bus.emit({ type: "probe_window", incidentId: this.incidentId, kind: "verify", at: Date.now(), window: w });
        writes.push(this.deps.ledger.record(this.incidentId, "probe_window", "probe", `Window ${w.index}: ${w.errors}/${w.requests} failed, p99 ${w.p99Ms} ms, /version ${w.releaseAfter}.`, { window: w }, this.callSid));
        void this.say(`Window ${w.index}: ${w.errors} of ${w.requests} failed, p99 ${Math.round(w.p99Ms)} milliseconds.`);
      },
      (progress) => this.deps.bus.emit({ type: "probe_progress", incidentId: this.incidentId, kind: "verify", at: Date.now(), progress }),
    );
    await Promise.all(writes);
    await this.deps.ledger.addProbeReceipt(this.incidentId, receipt.id, "verify", receipt.passed, receipt);
    if (receipt.passed) {
      await this.deps.ledger.transition(this.incidentId, "resolved");
      await this.deps.ledger.record(this.incidentId, "verified", "probe", receipt.summary, { receiptId: receipt.id }, this.callSid);
      this.note("verified", { windows: receipt.windows.length, requests: receipt.windows.reduce((n, w) => n + w.requests, 0), errors: receipt.windows.reduce((n, w) => n + w.errors, 0) });
      await this.say(`Recovered. Checkout reports ${spokenRelease(targetRelease)} and all three windows are clean. It's in the ledger. Say hand off and I'll brief the next responder.`);
    } else {
      await this.deps.ledger.transition(this.incidentId, "verify_failed");
      await this.deps.ledger.record(this.incidentId, "verify_failed", "probe", receipt.summary, { receiptId: receipt.id }, this.callSid);
      this.note("verify_failed", { failed: receipt.windows.filter((w) => !w.passed).length });
      const { standing } = await this.standing();
      await this.say(`Not recovered yet. ${spokenVerification(standing) ?? receipt.summary} Say verify and I'll probe again.`);
    }
  }

  private async reverify(): Promise<ToolOutcome> {
    const { incident, standing } = await this.standing();
    if (!standing.canReverify || !incident.targetRelease) return { result: { started: false, reason: `the incident is ${incident.stage}; the probe only reruns after a failed verification` }, spoken: false };
    const targetRelease = incident.targetRelease;
    await this.deps.ledger.transition(this.incidentId, "verifying");
    await this.deps.ledger.record(this.incidentId, "verify_restarted", this.role, "The caller asked for the independent probe again. Nothing else changed.", {}, this.callSid);
    this.note("verify_restarted");
    this.rollbackJob = this.verifyRecovery(targetRelease, (seconds) => `Probing again: three ${seconds}-second windows of real checkouts. Nothing else changes.`).catch((error: Error) =>
      this.deps.log(`verification could not be recorded: ${error.stack}`),
    );
    return { result: { started: true, targetRelease }, spoken: true };
  }

  private async incidentStatus(): Promise<Record<string, unknown>> {
    const [{ incident, standing }, baseline, pending, liveRelease] = await Promise.all([this.standing(), this.latestReceipt("baseline"), this.deps.keypad.pending(this.incidentId), this.deps.liveRelease()]);
    const w = baseline?.windows[0];
    return {
      incidentId: this.incidentId,
      stage: incident.stage,
      suspectRelease: incident.suspectRelease,
      rollbackTarget: incident.targetRelease ?? GOOD_RELEASE,
      checkoutReportsRelease: liveRelease,
      noActionBaseline: w ? { index: w.index, failed: w.errors, requests: w.requests, p99Ms: w.p99Ms, passed: w.passed } : "not measured",
      rollbackCanBeProposed: this.rollbackOffer(standing).open,
      probeCanRunAgain: standing.canReverify,
      verification: standing.verification ?? (standing.state === "verifying" ? "the probe is measuring now" : "not run yet"),
      keypadProposalPending: pending !== null,
      openQuestions: incident.openQuestions,
    };
  }

  private async status(): Promise<void> {
    const { incident, standing } = await this.standing();
    if (!standing.canProposeRollback) {
      await this.say(`${spokenId(this.incidentId)}. ${await this.spokenNow(incident, standing)}`);
      return;
    }
    const w = (await this.latestReceipt("baseline"))?.windows[0];
    await this.say(
      `${spokenId(this.incidentId)} is ${incident.stage.replace("_", " ")}. ${w ? `With no action, ${w.errors} of ${w.requests} checkouts failed, p99 ${Math.round(w.p99Ms)} milliseconds.` : "The baseline probe is still running."}`,
    );
  }

  private async handoff(): Promise<ToolOutcome> {
    const incident = (await this.deps.ledger.incident(this.incidentId))!;
    await this.deps.ledger.record(this.incidentId, "handoff_prepared", this.role, `${roleName(this.role)} ended the call; the ledger holds the briefing for the next responder.`, { stage: incident.stage }, this.callSid);
    await this.say(`Handing off. Everything is in ${spokenId(this.incidentId)} for the next responder. Goodbye.`);
    await this.end({ reason: "handoff", incidentId: this.incidentId, stage: incident.stage });
    return { result: { ended: true }, spoken: true };
  }

  private async softCutoff(): Promise<void> {
    if (this.ended) return;
    this.cancelSpeech();
    await this.deps.ledger.record(this.incidentId, "deadline_cutoff", "pageout", "Call reached its time limit; ended cleanly with handoff data.", { deadlineAt: this.deadlineAt.toISOString() }, this.callSid);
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

function roleName(role: Role): string {
  return role === "primary-oncall" ? "Primary on-call" : "Secondary responder";
}

function rejectionLine(reason: string, digits: string): string {
  switch (reason) {
    case "no_pending_proposal":
      return `Got ${digits.length ? digits.split("").join(" ") : "no digits"}. Nothing is waiting for a code, so nothing changed.`;
    case "code_already_used":
      return "That code was already used once. Nothing changed.";
    case "wrong_code":
      return "That code doesn't match. Nothing changed. Try again.";
    case "wrong_length":
      return "That wasn't four digits. Nothing changed. Key all four, then pound.";
    case "expired":
      return "That code expired. Nothing changed. Say roll back for a new one.";
    case "too_many_attempts":
      return "Too many wrong codes. Nothing changed. Say roll back for a new one.";
    case "wrong_call":
    case "wrong_session":
      return "That code belongs to another call. Nothing changed.";
    case "wrong_role":
      return "Only the primary on-call can confirm. Nothing changed.";
    default:
      return `Rejected: ${reason}. Nothing changed.`;
  }
}
