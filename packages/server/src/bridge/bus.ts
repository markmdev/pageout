import { EventEmitter } from "node:events";
import type { WindowProgress } from "../probe/load.ts";

export type BusEvent =
  | { type: "ledger"; incidentId: string }
  | { type: "incident_opened"; incidentId: string; at: number }
  | { type: "frame"; direction: "in" | "out"; callSid: string; role: string; at: number; frame: unknown }
  | { type: "relay_note"; callSid: string; at: number; note: string; detail?: Record<string, unknown> }
  | { type: "probe_window"; incidentId: string; kind: string; at: number; window: unknown }
  | { type: "probe_progress"; incidentId: string; kind: string; at: number; progress: WindowProgress };

const REPLAY_LIMIT = 20_000;

export class Bus {
  private readonly emitter = new EventEmitter();
  private history: BusEvent[] = [];

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(event: BusEvent): void {
    if (event.type === "incident_opened") this.history = [];
    if (event.type !== "ledger") {
      this.history.push(event);
      if (this.history.length > REPLAY_LIMIT) this.history.shift();
    }
    this.emitter.emit("event", event);
  }

  replay(): readonly BusEvent[] {
    return this.history;
  }

  subscribe(listener: (event: BusEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }
}
