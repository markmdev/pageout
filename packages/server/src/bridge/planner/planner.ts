import type { Role } from "../admission.ts";
import type { Request } from "../relay/intents.ts";

export const TOOL_NAMES = ["inspect_locks", "get_incident_status", "propose_rollback", "reverify_recovery", "prepare_handoff"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export type ToolOutcome = { result: Record<string, unknown>; spoken: boolean };

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export type ChatMessage = { role: "user" | "assistant"; content: string | ContentBlock[] };

export type Turn = {
  text: string;
  request: Request;
  reference?: { service: string; title: string; severity?: string; notes: string };
  incidentId: string;
  role: Role;
  callSid: string;
  memory: ChatMessage[];
  redact?: (value: string) => string;
  tools: Record<ToolName, () => Promise<ToolOutcome>>;
  scripted: { checkLocks(): Promise<void>; status(): Promise<void>; brief(): Promise<void>; repeat(): Promise<void>; menu(): Promise<void> };
  say(text: string): Promise<void>;
  speak<T>(produce: (emit: (delta: string) => void, signal: AbortSignal) => Promise<T>): Promise<T | null>;
  interrupted(): boolean;
  label(intent: string): void;
  note(note: string, detail: Record<string, unknown>): void;
};

export type PlannerInfo = { mode: "deterministic" } | { mode: "llm"; model: string; endpoint: string };

export interface Planner {
  readonly info: PlannerInfo;
  plan(turn: Turn): Promise<void>;
}

export class DeterministicPlanner implements Planner {
  readonly info: PlannerInfo = { mode: "deterministic" };

  async plan(turn: Turn): Promise<void> {
    if (turn.reference) {
      const excerpt = turn.reference.notes.slice(0, 360);
      return turn.say("I can only read the notes right now. " + excerpt + (turn.reference.notes.length > excerpt.length ? "… The rest is on the incident." : ""));
    }
    switch (turn.request.kind) {
      case "check_locks":
        return turn.scripted.checkLocks();
      case "rollback":
        await turn.tools.propose_rollback();
        return;
      case "verify":
        if (!(await turn.tools.reverify_recovery()).spoken) await turn.scripted.status();
        return;
      case "status":
        return turn.scripted.status();
      case "brief":
        return turn.scripted.brief();
      case "repeat":
        return turn.scripted.repeat();
      case "handoff":
        await turn.tools.prepare_handoff();
        return;
      case "unknown":
        return turn.scripted.menu();
    }
  }
}
