import type { Bus } from "./bus.ts";
import type { Admissions } from "./admission.ts";
import type { KeypadConfirmations } from "./keypad.ts";
import type { Ledger } from "./ledger.ts";
import type { RelayServer } from "./relay/server.ts";
import { redactSid, type CallControl } from "./twilio.ts";

export type SweepResult = { completed: string[]; failed: { callSid: string; error: string }[]; expiredTokens: number; expiredProposals: number };

export class Watchdog {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly deps: {
    admissions: Admissions;
    bus: Bus;
    callControl: CallControl;
    ledger: Ledger;
    keypad: KeypadConfirmations;
    relay: RelayServer;
    graceSeconds: number;
    log: (line: string) => void;
  };

  constructor(deps: Watchdog["deps"]) {
    this.deps = deps;
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.sweep()
        .then(() => undefined, (error: Error) => this.deps.log(`watchdog sweep failed: ${error.stack}`))
        .finally(() => (this.running = null));
    }, intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async sweep(): Promise<SweepResult> {
    const result: SweepResult = { completed: [], failed: [], expiredTokens: 0, expiredProposals: 0 };
    for (const admission of await this.deps.admissions.overdue(this.deps.graceSeconds)) {
      const callSid = admission.callSid!;
      let alreadyEnded: boolean;
      try {
        alreadyEnded = (await this.deps.callControl.complete(callSid)).alreadyEnded;
      } catch (error) {
        result.failed.push({ callSid, error: (error as Error).message });
        this.deps.log(`watchdog could not complete ${redactSid(callSid)}: ${(error as Error).message}`);
        continue;
      }
      const ended = await this.deps.admissions.end(callSid, alreadyEnded ? "watchdog_already_ended" : "watchdog_completed");
      this.deps.relay.endCall(callSid);
      const incidentId = ended?.incidentId;
      if (incidentId) {
        this.deps.bus.emit({ type: "relay_note", incidentId, callSid, at: Date.now(), note: "call_ended", detail: { sessionStatus: "deadline" } });
        await this.deps.keypad.clearForCallEnded(incidentId, callSid);
        await this.deps.ledger.record(
          incidentId,
          "watchdog_completed",
          "watchdog",
          alreadyEnded ? "Call passed its deadline; Twilio reported it had already ended, so its line was released." : "Call passed its deadline; completed via the Calls REST API.",
          { deadlineAt: admission.deadlineAt.toISOString(), alreadyEnded },
          callSid,
        );
      }
      result.completed.push(callSid);
    }
    result.expiredTokens = await this.deps.admissions.expireUnusedTokens();
    result.expiredProposals = await this.deps.keypad.expireStale();
    return result;
  }
}
