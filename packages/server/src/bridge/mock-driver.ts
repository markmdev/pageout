import type { Role, Route } from "./admission.ts";
import type { MockRelayClient } from "../mock-relay/client.ts";
import type { TwilioSim } from "../mock-relay/twilio-sim.ts";

export type MockCall = { callSid: string; role: Role; route: Route; client: MockRelayClient; ended: boolean; owner: string; incidentId: string };

export class MockCallDriver {
  readonly calls = new Map<string, MockCall>();
  private readonly sim: TwilioSim;
  private readonly roster: Record<Role, string>;
  private readonly inboundNumber: string;
  private readonly log: (line: string) => void;

  constructor(sim: TwilioSim, roster: Record<Role, string>, inboundNumber: string, log: (line: string) => void) {
    this.sim = sim;
    this.roster = roster;
    this.inboundNumber = inboundNumber;
    this.log = log;
    sim.onCallCompleted = (callSid) => {
      const call = this.calls.get(callSid);
      if (!call || call.ended) return;
      call.ended = true;
      call.client.close(1000).catch((error: Error) => this.log(`mock call ${callSid} close failed: ${error.message}`));
    };
  }

  async start(owner: string, incidentId: string, role: Role, route: Route, issueToken: (role: Role) => Promise<{ identity: string } | { rejected: string }>): Promise<{ callSid: string } | { rejected: string }> {
    let dial;
    if (route === "voice_sdk") {
      const token = await issueToken(role);
      if ("rejected" in token) return token;
      dial = await this.sim.dialSdk(token.identity);
    } else {
      dial = await this.sim.dialPstn(this.roster[role], this.inboundNumber, undefined, incidentId);
    }
    if (dial.rejected) return { rejected: "twiml_reject" };
    const client = await this.sim.openRelay(dial);
    const call: MockCall = { callSid: dial.callSid, role, route, client, ended: false, owner, incidentId };
    this.calls.set(dial.callSid, call);
    client.onEnd((end) => {
      if (call.ended) return;
      call.ended = true;
      this.sim
        .connectAction(call.callSid, client.setup.sessionId, "ended", end.handoffData)
        .then(() => client.close(1000))
        .catch((error: Error) => this.log(`mock call ${call.callSid} end handling failed: ${error.message}`));
    });
    return { callSid: dial.callSid };
  }

  live(): MockCall[] {
    return [...this.calls.values()].filter((c) => !c.ended);
  }

  owns(owner: string | undefined, callSid: string): boolean {
    const call = this.calls.get(callSid);
    return !!call && !call.ended && call.owner === owner;
  }

  get(callSid: string): MockCall {
    const call = this.calls.get(callSid);
    if (!call || call.ended) throw new Error(`no live mock call ${callSid}`);
    return call;
  }

  async hangup(callSid: string): Promise<void> {
    const call = this.get(callSid);
    call.ended = true;
    await call.client.close(1000);
    await this.sim.connectAction(callSid, call.client.setup.sessionId, "completed");
  }

  async dropAndReconnect(callSid: string): Promise<void> {
    const call = this.get(callSid);
    await call.client.drop();
    await call.client.reconnect();
  }

  async closeAll(): Promise<void> {
    for (const call of this.live()) {
      call.ended = true;
      await call.client.close(1000);
    }
  }
}
