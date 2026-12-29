import type pg from "pg";
import type { Admissions } from "../admission.ts";
import type { RollbackActuator } from "../actuator.ts";
import type { Bus, FrameEvent } from "../bus.ts";
import type { KeypadConfirmations } from "../keypad.ts";
import type { Ledger } from "../ledger.ts";
import type { Phones } from "../phones.ts";
import type { Planner } from "../planner/planner.ts";
import type { ProbeClient } from "../probe-client.ts";
import type { Services } from "../services.ts";
import type { DtmfMessage, OutboundMessage } from "./protocol.ts";

export type RelayDeps = {
  ledger: Ledger;
  phones: Phones;
  services: Services;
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
