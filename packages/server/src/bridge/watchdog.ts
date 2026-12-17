import type { Admissions } from "./admission.ts";
import type { KeypadConfirmations } from "./keypad.ts";
import type { Ledger } from "./ledger.ts";
import type { RelayServer } from "./relay/server.ts";
import type { CallControl } from "./twilio.ts";

export type SweepResult = { completed: string[]; failed: { callSid: string; error: string }[]; expiredTokens: number; expiredProposals: number };

export class Watchdog {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly deps: {
    admissions: Admissions;
    callControl: CallControl;
    ledger: Ledger;
    keypad: KeypadConfirmations;
    relay: RelayServer;
    graceSeconds: number;
    currentIncidentId: () => Promise<string | null>;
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
      try {
        await this.deps.callControl.complete(callSid);
      } catch (error) {
        result.failed.push({ callSid, error: (error as Error).message });
        this.deps.log(`watchdog could not complete ${callSid}: ${(error as Error).message}`);
        continue;
      }
      await this.deps.admissions.end(callSid, "watchdog_completed");
      this.deps.relay.endCall(callSid);
      const incidentId = await this.deps.currentIncidentId();
      if (incidentId) {
        await this.deps.ledger.record(incidentId, "watchdog_completed", "watchdog", `Call passed its deadline; completed via the Calls REST API.`, { deadlineAt: admission.deadlineAt.toISOString() }, callSid);
      }
      result.completed.push(callSid);
    }
    result.expiredTokens = await this.deps.admissions.expireUnusedTokens();
    const incidentId = await this.deps.currentIncidentId();
    if (incidentId) result.expiredProposals = await this.deps.keypad.expireStale(incidentId);
    return result;
  }
}
