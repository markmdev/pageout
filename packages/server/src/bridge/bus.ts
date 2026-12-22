import type { WindowProgress } from "../probe/load.ts";

export type BusEvent =
  | { type: "ledger"; incidentId: string }
  | { type: "incident_opened"; incidentId: string; at: number; runbook: boolean }
  | { type: "frame"; incidentId: string; direction: "in" | "out"; callSid: string; role: string; at: number; frame: unknown }
  | { type: "relay_note"; incidentId: string; callSid: string; at: number; note: string; detail?: Record<string, unknown> }
  | { type: "probe_window"; incidentId: string; kind: string; at: number; window: unknown }
  | { type: "probe_progress"; incidentId: string; kind: string; at: number; progress: WindowProgress };

export type FrameEvent = Extract<BusEvent, { type: "frame" }>;
export type Listener = (event: BusEvent) => void;

const REPLAY_LIMIT = 20_000;

export class Bus {
  private readonly listeners = new Set<Listener>();
  private readonly history: BusEvent[] = [];

  emit(event: BusEvent, except?: Listener): void {
    if (event.type !== "ledger") {
      this.history.push(event);
      if (this.history.length > REPLAY_LIMIT) this.history.shift();
    }
    for (const listener of this.listeners) if (listener !== except) listener(event);
  }

  replay(incidentId: string): readonly BusEvent[] {
    return this.history.filter((event) => event.incidentId === incidentId);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
