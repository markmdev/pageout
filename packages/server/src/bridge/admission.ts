import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Transport } from "./config.ts";

export type Pool = "reserved" | "public";
export type Route = "pstn" | "voice_sdk";
export type Role = "primary-oncall" | "secondary-responder";
export type AdmissionTarget =
  | { incidentId: string; checkoutUntil?: string }
  | { stage: () => Promise<{ incidentId: string }>; checkoutUntil: string };

export const ROLES: Role[] = ["primary-oncall", "secondary-responder"];

export type PoolConfig = { pool: Pool; capMicros: number; maxConcurrent: number };

export const RATES_MICROS_PER_MIN = { pstn: 8_500, voice_sdk: 4_000, relay: 70_000 } as const;
export const MODEL_RESERVE_MICROS = 150_000;

export function publishedRateMicrosFor(route: Route, durationMs: number): number {
  const minutes = Math.max(1, Math.ceil(durationMs / 60_000));
  return minutes * (RATES_MICROS_PER_MIN[route] + RATES_MICROS_PER_MIN.relay);
}

export function reserveMicrosFor(route: Route, maxCallSeconds: number): number {
  return publishedRateMicrosFor(route, (maxCallSeconds + 5) * 1000) + MODEL_RESERVE_MICROS;
}

export type Admission = {
  admissionId: string;
  incidentId: string | null;
  callSid: string | null;
  pool: Pool;
  route: Route;
  role: Role;
  reservedMicros: number;
  status: "token_issued" | "active" | "ended";
  deadlineAt: Date;
};

export type AdmitResult =
  { admitted: true; admission: Admission; duplicate: boolean } | { admitted: false; reason: "over_budget" | "over_concurrency" | "unknown_pool" };

const recentSpend = `SELECT coalesce(sum(reserved_micros),0) FROM pageout.admissions
  WHERE pool = p.pool AND (status <> 'ended' OR (ended_at > now()-interval '24 hours' AND end_reason IS DISTINCT FROM 'token_unused'))`;

export class Admissions {
  private readonly db: pg.Pool;
  private readonly transport: Transport["kind"];
  readonly maxCallSeconds: number;

  constructor(db: pg.Pool, maxCallSeconds: number, transport: Transport["kind"]) {
    this.db = db;
    this.maxCallSeconds = maxCallSeconds;
    this.transport = transport;
  }

  async configurePools(pools: PoolConfig[]): Promise<void> {
    for (const p of pools) {
      await this.db.query(
        `INSERT INTO pageout.budget_pools (pool, cap_micros, max_concurrent) VALUES ($1, $2, $3)
         ON CONFLICT (pool) DO UPDATE SET reserved_micros=least(pageout.budget_pools.reserved_micros,EXCLUDED.cap_micros), cap_micros = EXCLUDED.cap_micros, max_concurrent = EXCLUDED.max_concurrent`,
        [p.pool, p.capMicros, p.maxConcurrent],
      );
    }
  }

  async admit(input: AdmissionTarget & {
    callSid: string | null;
    pool: Pool;
    route: Route;
    role: Role;
    holdSeconds?: number;
  }): Promise<AdmitResult> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const poolRow = (
        await client.query(
          `SELECT *, (CASE WHEN checkout_until > clock_timestamp() THEN checkout_until END)
             IS NOT DISTINCT FROM $2::timestamptz AS checkout_available
           FROM pageout.budget_pools WHERE pool = $1 FOR UPDATE`,
          [input.pool, input.checkoutUntil],
        )
      ).rows[0];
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
      const spent = Number(
        (await client.query(`SELECT (${recentSpend}) AS amount FROM pageout.budget_pools p WHERE pool=$1`, [input.pool])).rows[0].amount,
      );
      if (spent + reserve > Number(poolRow.cap_micros)) {
        await client.query("ROLLBACK");
        return { admitted: false, reason: "over_budget" };
      }
      if (poolRow.active >= poolRow.max_concurrent || !poolRow.checkout_available) {
        await client.query("ROLLBACK");
        return { admitted: false, reason: "over_concurrency" };
      }
      if ("incidentId" in input) {
        await client.query("UPDATE pageout.budget_pools SET reserved_micros = $2, active = active + 1 WHERE pool = $1", [input.pool, spent + reserve]);
        const row = (
          await client.query(
            `INSERT INTO pageout.admissions (admission_id, call_sid, pool, route, role, reserved_micros, status, deadline_at, incident_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8), $9) RETURNING *`,
            [
              randomUUID(),
              input.callSid,
              input.pool,
              input.route,
              input.role,
              reserve,
              input.callSid ? "active" : "token_issued",
              input.holdSeconds ?? this.maxCallSeconds,
              input.incidentId,
            ],
          )
        ).rows[0];
        await client.query("COMMIT");
        return { admitted: true, admission: toAdmission(row), duplicate: false };
      }
      await client.query("ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const { stage, ...request } = input;
    const { incidentId } = await stage();
    return this.admit({ ...request, incidentId });
  }

  async bindToken(admissionId: string, callSid: string): Promise<Admission | null> {
    const row = (
      await this.db.query(
        `UPDATE pageout.admissions AS a SET call_sid = $2, status = 'active', admitted_at = clock_timestamp(), deadline_at = clock_timestamp() + make_interval(secs => $3)
         WHERE admission_id = $1 AND status = 'token_issued' AND deadline_at > clock_timestamp()
           AND EXISTS (SELECT 1 FROM pageout.incidents WHERE id = a.incident_id AND stage <> 'handed_off' AND (service_id IS NULL OR (a.member IS NOT NULL AND resolved_at IS NULL))) RETURNING *`,
        [admissionId, callSid, this.maxCallSeconds],
      )
    ).rows[0];
    return row ? toAdmission(row) : null;
  }

  async byCallSid(callSid: string): Promise<Admission | null> {
    const row = (await this.db.query("SELECT * FROM pageout.admissions WHERE call_sid = $1", [callSid])).rows[0];
    return row ? toAdmission(row) : null;
  }

  async end(callSid: string, reason: string): Promise<Admission | null> {
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const row = (
        await client.query(
          "UPDATE pageout.admissions SET status = 'ended', ended_at = clock_timestamp(), end_reason = $2 WHERE call_sid = $1 AND status = 'active' RETURNING *",
          [callSid, reason],
        )
      ).rows[0];
      if (row) {
        let spend = 0;
        if (this.transport === "twilio") {
          const model = await client.query("SELECT coalesce(sum(cost_micros), 0) AS cost FROM pageout.llm_calls WHERE call_sid = $1", [callSid]);
          spend = publishedRateMicrosFor(row.route, row.ended_at.getTime() - row.admitted_at.getTime()) + Math.ceil(Number(model.rows[0].cost));
        }
        await client.query(
          "UPDATE pageout.budget_pools SET active = active - 1, reserved_micros = LEAST(cap_micros, greatest(0,reserved_micros - $2 + $3)) WHERE pool = $1",
          [row.pool, row.reserved_micros, spend],
        );
        await client.query("UPDATE pageout.admissions SET reserved_micros = $2 WHERE admission_id = $1", [row.admission_id, spend]);
        row.reserved_micros = spend;
      }
      await client.query("COMMIT");
      return row ? toAdmission(row) : null;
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
          `UPDATE pageout.admissions SET status = 'ended', ended_at = clock_timestamp(), end_reason = 'token_unused',reserved_micros=0
           WHERE status = 'token_issued' AND deadline_at <= clock_timestamp() RETURNING pool, reserved_micros`,
        )
      ).rows;
      for (const pool of [...new Set(rows.map((r) => r.pool))].sort()) {
        await client.query("SELECT FROM pageout.budget_pools WHERE pool=$1 FOR UPDATE", [pool]);
        await client.query(`UPDATE pageout.budget_pools p SET active=active-$2,reserved_micros=least(cap_micros,(${recentSpend})) WHERE pool=$1`, [
          pool,
          rows.filter((r) => r.pool === pool).length,
        ]);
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

  async forIncident(incidentId: string): Promise<(Admission & { admittedAt: string; endedAt: string | null; endReason: string | null })[]> {
    const rows = (await this.db.query("SELECT * FROM pageout.admissions WHERE incident_id = $1 ORDER BY admitted_at", [incidentId])).rows;
    return rows.map((r) => ({
      ...toAdmission(r),
      admittedAt: r.admitted_at.toISOString(),
      endedAt: r.ended_at?.toISOString() ?? null,
      endReason: r.end_reason,
    }));
  }

  async liveCount(incidentId: string): Promise<number> {
    return Number(
      (await this.db.query("SELECT count(*) FROM pageout.admissions WHERE incident_id = $1 AND status <> 'ended'", [incidentId])).rows[0].count,
    );
  }

  async pools(): Promise<{ pool: string; capMicros: number; reservedMicros: number; maxConcurrent: number; active: number }[]> {
    const rows = (
      await this.db.query(
        `SELECT pool,cap_micros,active,max_concurrent,(${recentSpend}) AS reserved_micros FROM pageout.budget_pools p WHERE pool IN ('public','reserved') ORDER BY pool`,
      )
    ).rows;
    return rows.map((r) => ({
      pool: r.pool,
      capMicros: Number(r.cap_micros),
      reservedMicros: Number(r.reserved_micros),
      maxConcurrent: r.max_concurrent,
      active: r.active,
    }));
  }
}

function toAdmission(row: Record<string, any>): Admission {
  return {
    admissionId: row.admission_id,
    incidentId: row.incident_id,
    callSid: row.call_sid,
    pool: row.pool,
    route: row.route,
    role: row.role,
    reservedMicros: Number(row.reserved_micros),
    status: row.status,
    deadlineAt: row.deadline_at,
  };
}
