import { randomUUID } from "node:crypto";
import type pg from "pg";

export type LlmPricing = { capMicros: number; inputMicrosPerToken: number; outputMicrosPerToken: number };

export type LlmOutcome = "completed" | "aborted" | "failed" | "not_sent";

export type LlmSpend = {
  capMicros: number;
  committedMicros: number;
  calls: { outcome: string; inputTokens: number | null; outputTokens: number | null; costMicros: number; ttftMs: number | null }[];
  turnsOverCap: number;
};

export class LlmBudget {
  private readonly db: pg.Pool;
  readonly pricing: LlmPricing;

  constructor(db: pg.Pool, pricing: LlmPricing) {
    this.db = db;
    this.pricing = pricing;
  }

  async configure(): Promise<void> {
    await this.db.query("INSERT INTO pageout.llm_budget (cap_micros) VALUES ($1) ON CONFLICT (id) DO UPDATE SET cap_micros = EXCLUDED.cap_micros", [this.pricing.capMicros]);
  }

  costMicros(inputTokens: number, outputTokens: number): number {
    return Math.round((inputTokens * this.pricing.inputMicrosPerToken + outputTokens * this.pricing.outputMicrosPerToken) * 1000) / 1000;
  }

  async reserve(input: { incidentId: string; callSid: string; model: string; reserveMicros: number }): Promise<string | null> {
    const id = randomUUID();
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const admitted = await client.query("UPDATE pageout.llm_budget SET committed_micros = committed_micros + $1 WHERE committed_micros + $1 <= cap_micros RETURNING committed_micros", [input.reserveMicros]);
      await client.query(
        "INSERT INTO pageout.llm_calls (id, incident_id, call_sid, model, reserved_micros, outcome, cost_micros, finished_at) VALUES ($1, $2, $3, $4, $5, $6, 0, CASE WHEN $6 = 'over_cap' THEN clock_timestamp() END)",
        [id, input.incidentId, input.callSid, input.model, admitted.rowCount === 1 ? input.reserveMicros : 0, admitted.rowCount === 1 ? "reserved" : "over_cap"],
      );
      await client.query("COMMIT");
      return admitted.rowCount === 1 ? id : null;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async settle(id: string, used: { outcome: LlmOutcome; inputTokens: number | null; outputTokens: number | null; costMicros: number; ttftMs: number | null }): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const call = (
        await client.query<{ reserved_micros: string }>(
          `UPDATE pageout.llm_calls SET outcome = $2, input_tokens = $3, output_tokens = $4, cost_micros = $5, ttft_ms = $6, finished_at = clock_timestamp()
           WHERE id = $1 AND outcome = 'reserved' RETURNING reserved_micros`,
          [id, used.outcome, used.inputTokens, used.outputTokens, used.costMicros, used.ttftMs],
        )
      ).rows[0];
      if (call) await client.query("UPDATE pageout.llm_budget SET committed_micros = GREATEST(0, committed_micros - $1 + $2)", [call.reserved_micros, used.costMicros]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async spend(incidentId: string): Promise<LlmSpend> {
    const [budget, calls] = await Promise.all([
      this.db.query<{ cap_micros: string; committed_micros: string }>("SELECT cap_micros, committed_micros FROM pageout.llm_budget"),
      this.db.query("SELECT outcome, input_tokens, output_tokens, cost_micros, ttft_ms FROM pageout.llm_calls WHERE incident_id = $1 ORDER BY started_at", [incidentId]),
    ]);
    return {
      capMicros: Number(budget.rows[0]!.cap_micros),
      committedMicros: Number(budget.rows[0]!.committed_micros),
      calls: calls.rows.filter((r) => r.outcome !== "over_cap").map((r) => ({ outcome: r.outcome, inputTokens: r.input_tokens, outputTokens: r.output_tokens, costMicros: Number(r.cost_micros), ttftMs: r.ttft_ms })),
      turnsOverCap: calls.rows.filter((r) => r.outcome === "over_cap").length,
    };
  }
}
