import { randomUUID } from "node:crypto";
import type pg from "pg";

export type Pool = "judge" | "public";
export type Route = "pstn" | "voice_sdk";
export type Role = "primary-oncall" | "secondary-responder";

export const ROLES: Role[] = ["primary-oncall", "secondary-responder"];

export type PoolConfig = { pool: Pool; capMicros: number; maxConcurrent: number };

export const RATES_MICROS_PER_MIN = { pstn: 8_500, voice_sdk: 4_000, relay: 70_000 } as const;
export const MODEL_RESERVE_MICROS = 150_000;

export function reserveMicrosFor(route: Route, maxCallSeconds: number): number {
  const billedMinutes = Math.ceil((maxCallSeconds + 5) / 60);
  return billedMinutes * (RATES_MICROS_PER_MIN[route] + RATES_MICROS_PER_MIN.relay) + MODEL_RESERVE_MICROS;
}

export type Admission = {
  admissionId: string;
  callSid: string | null;
  pool: Pool;
  route: Route;
  role: Role;
  reservedMicros: number;
  status: "token_issued" | "active" | "ended";
  deadlineAt: Date;
};

export type AdmitResult = { admitted: true; admission: Admission; duplicate: boolean } | { admitted: false; reason: "over_budget" | "over_concurrency" | "unknown_pool" };

export class Admissions {
  private readonly db: pg.Pool;
  readonly maxCallSeconds: number;

  constructor(db: pg.Pool, maxCallSeconds: number) {
    this.db = db;
    this.maxCallSeconds = maxCallSeconds;
  }

  async configurePools(pools: PoolConfig[]): Promise<void> {
    for (const p of pools) {
      await this.db.query(
        `INSERT INTO pageout.budget_pools (pool, cap_micros, max_concurrent) VALUES ($1, $2, $3)
         ON CONFLICT (pool) DO UPDATE SET cap_micros = EXCLUDED.cap_micros, max_concurrent = EXCLUDED.max_concurrent`,
        [p.pool, p.capMicros, p.maxConcurrent],
      );
    }
  }

  async admit(input: { callSid: string | null; pool: Pool; route: Route; role: Role; holdSeconds?: number }): Promise<AdmitResult> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const poolRow = (await client.query("SELECT * FROM pageout.budget_pools WHERE pool = $1 FOR UPDATE", [input.pool])).rows[0];
      if (!poolRow) {
        await client.query("ROLLBACK");
        return { admitted: false, reason: "unknown_pool" };
      }
      if (input.callSid) {
        const existing = (await client.query("SELECT * FROM pageout.admissions WHERE call_sid = $1", [input.callSid])).rows[0];
        if (existing) {
          await client.query("COMMIT");
          return { admitted: true, admission: toAdmission(existing), duplicate: true };
        }
      }
      const reserve = reserveMicrosFor(input.route, this.maxCallSeconds);
      if (Number(poolRow.reserved_micros) + reserve > Number(poolRow.cap_micros)) {
        await client.query("ROLLBACK");
        return { admitted: false, reason: "over_budget" };
      }
      if (poolRow.active >= poolRow.max_concurrent) {
        await client.query("ROLLBACK");
        return { admitted: false, reason: "over_concurrency" };
      }
      await client.query("UPDATE pageout.budget_pools SET reserved_micros = reserved_micros + $2, active = active + 1 WHERE pool = $1", [input.pool, reserve]);
      const row = (
        await client.query(
          `INSERT INTO pageout.admissions (admission_id, call_sid, pool, route, role, reserved_micros, status, deadline_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8)) RETURNING *`,
          [randomUUID(), input.callSid, input.pool, input.route, input.role, reserve, input.callSid ? "active" : "token_issued", input.holdSeconds ?? this.maxCallSeconds],
        )
      ).rows[0];
      await client.query("COMMIT");
      return { admitted: true, admission: toAdmission(row), duplicate: false };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async bindToken(admissionId: string, callSid: string): Promise<Admission | null> {
    const row = (
      await this.db.query(
        `UPDATE pageout.admissions SET call_sid = $2, status = 'active', deadline_at = clock_timestamp() + make_interval(secs => $3)
         WHERE admission_id = $1 AND status = 'token_issued' AND deadline_at > clock_timestamp() RETURNING *`,
        [admissionId, callSid, this.maxCallSeconds],
      )
    ).rows[0];
    return row ? toAdmission(row) : null;
  }

  async byCallSid(callSid: string): Promise<Admission | null> {
    const row = (await this.db.query("SELECT * FROM pageout.admissions WHERE call_sid = $1", [callSid])).rows[0];
    return row ? toAdmission(row) : null;
  }

  async end(callSid: string, reason: string): Promise<boolean> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const row = (
        await client.query(
          "UPDATE pageout.admissions SET status = 'ended', ended_at = clock_timestamp(), end_reason = $2 WHERE call_sid = $1 AND status = 'active' RETURNING pool",
          [callSid, reason],
        )
      ).rows[0];
      if (row) await client.query("UPDATE pageout.budget_pools SET active = active - 1 WHERE pool = $1", [row.pool]);
      await client.query("COMMIT");
      return Boolean(row);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async expireUnusedTokens(): Promise<number> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const rows = (
        await client.query(
          `UPDATE pageout.admissions SET status = 'ended', ended_at = clock_timestamp(), end_reason = 'token_unused'
           WHERE status = 'token_issued' AND deadline_at <= clock_timestamp() RETURNING pool, reserved_micros`,
        )
      ).rows;
      for (const r of rows) {
        await client.query("UPDATE pageout.budget_pools SET active = active - 1, reserved_micros = GREATEST(0, reserved_micros - $2) WHERE pool = $1", [r.pool, r.reserved_micros]);
      }
      await client.query("COMMIT");
      return rows.length;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async overdue(graceSeconds: number): Promise<Admission[]> {
    const rows = (
      await this.db.query(
        "SELECT * FROM pageout.admissions WHERE status = 'active' AND deadline_at + make_interval(secs => $1) <= clock_timestamp()",
        [graceSeconds],
      )
    ).rows;
    return rows.map(toAdmission);
  }

  async since(openedAt: string): Promise<(Admission & { admittedAt: string; endedAt: string | null; endReason: string | null })[]> {
    const rows = (await this.db.query("SELECT * FROM pageout.admissions WHERE admitted_at >= $1 ORDER BY admitted_at", [openedAt])).rows;
    return rows.map((r) => ({ ...toAdmission(r), admittedAt: r.admitted_at.toISOString(), endedAt: r.ended_at?.toISOString() ?? null, endReason: r.end_reason }));
  }

  async liveCount(): Promise<number> {
    return Number((await this.db.query("SELECT count(*) FROM pageout.admissions WHERE status <> 'ended'")).rows[0].count);
  }

  async pools(): Promise<{ pool: string; capMicros: number; reservedMicros: number; maxConcurrent: number; active: number }[]> {
    const rows = (await this.db.query("SELECT * FROM pageout.budget_pools ORDER BY pool")).rows;
    return rows.map((r) => ({ pool: r.pool, capMicros: Number(r.cap_micros), reservedMicros: Number(r.reserved_micros), maxConcurrent: r.max_concurrent, active: r.active }));
  }
}

function toAdmission(row: Record<string, any>): Admission {
  return {
    admissionId: row.admission_id,
    callSid: row.call_sid,
    pool: row.pool,
    route: row.route,
    role: row.role,
    reservedMicros: Number(row.reserved_micros),
    status: row.status,
    deadlineAt: row.deadline_at,
  };
}
