import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { GOOD_RELEASE, RECONCILER_APP_NAME } from "../checkout/releases.ts";
import { ROLLBACK_ACTION, type Proposal } from "./keypad.ts";

export const ALLOWLIST = { [ROLLBACK_ACTION]: { targetRelease: GOOD_RELEASE } } as const;

export type ActuationResult = {
  idempotencyKey: string;
  replayed: boolean;
  status: "applied" | "failed";
  targetRelease: string;
  terminatedPids: number[];
  releaseResponse: unknown;
};

export type ActuationTally = { attempts: number; completed: number };

export class RollbackActuator {
  private readonly db: pg.Pool;
  private readonly checkoutUrl: string;
  private readonly adminSecret: string;

  constructor(db: pg.Pool, checkoutUrl: string, adminSecret: string) {
    this.db = db;
    this.checkoutUrl = checkoutUrl;
    this.adminSecret = adminSecret;
  }

  async warmCheckoutPool(): Promise<void> {
    const res = await fetch(`${this.checkoutUrl}/admin/warm`, {
      method: "POST",
      headers: { "x-admin-secret": this.adminSecret },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`checkout /admin/warm answered ${res.status}`);
  }

  async execute(proposal: Proposal): Promise<ActuationResult> {
    const allowed = ALLOWLIST[proposal.action as keyof typeof ALLOWLIST];
    if (!allowed || allowed.targetRelease !== proposal.targetRelease) throw new Error(`action ${proposal.action} -> ${proposal.targetRelease} is not allowlisted`);
    if (proposal.status !== "consumed") throw new Error(`proposal ${proposal.id} is ${proposal.status}, not consumed`);
    const claimed = await this.db.query(
      `INSERT INTO pageout.actuations (idempotency_key, incident_id, action, target_release, proposal_id, status)
       VALUES ($1, $2, $3, $4, $5, 'running') ON CONFLICT (idempotency_key) DO NOTHING RETURNING idempotency_key`,
      [proposal.idempotencyKey, proposal.incidentId, proposal.action, proposal.targetRelease, proposal.id],
    );
    if (claimed.rowCount === 0) {
      const existing = (await this.db.query("SELECT * FROM pageout.actuations WHERE idempotency_key = $1", [proposal.idempotencyKey])).rows[0];
      return { idempotencyKey: proposal.idempotencyKey, replayed: true, status: existing.status, targetRelease: existing.target_release, terminatedPids: existing.terminated_pids, releaseResponse: null };
    }
    try {
      const res = await fetch(`${this.checkoutUrl}/admin/release`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-secret": this.adminSecret },
        body: JSON.stringify({ release: allowed.targetRelease, idempotencyKey: proposal.idempotencyKey }),
        signal: AbortSignal.timeout(5000),
      });
      const releaseResponse = await res.json();
      if (!res.ok) throw new Error(`checkout /admin/release answered ${res.status}: ${JSON.stringify(releaseResponse)}`);
      const blockers = (await this.db.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [RECONCILER_APP_NAME])).rows;
      const terminated: number[] = [];
      for (const { pid } of blockers) {
        const killed = (await this.db.query<{ ok: boolean }>("SELECT pg_terminate_backend($1, 5000) AS ok", [pid])).rows[0]!.ok;
        if (killed) terminated.push(pid);
      }
      if (terminated.length > 0) {
        const drainDeadline = Date.now() + 2000;
        while (Date.now() < drainDeadline) {
          const { waiters } = (
            await this.db.query<{ waiters: number }>(
              `SELECT count(*)::int AS waiters
               FROM pg_locks l
               JOIN pg_class c ON c.oid = l.relation
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'shop' AND c.relname = 'products'
                 AND (NOT l.granted OR l.mode = 'ShareRowExclusiveLock')`,
            )
          ).rows[0]!;
          if (waiters === 0) break;
          await delay(50);
        }
        await delay(250);
      }
      await this.db.query("UPDATE pageout.actuations SET status = 'applied', terminated_pids = $2, finished_at = clock_timestamp() WHERE idempotency_key = $1", [proposal.idempotencyKey, terminated]);
      return { idempotencyKey: proposal.idempotencyKey, replayed: false, status: "applied", targetRelease: allowed.targetRelease, terminatedPids: terminated, releaseResponse };
    } catch (error) {
      await this.db.query("UPDATE pageout.actuations SET status = 'failed', finished_at = clock_timestamp() WHERE idempotency_key = $1", [proposal.idempotencyKey]);
      throw error;
    }
  }

  async tally(incidentId: string): Promise<ActuationTally> {
    const counted = await this.db.query<ActuationTally>(
      "SELECT count(*)::int AS attempts, (count(*) FILTER (WHERE status = 'applied'))::int AS completed FROM pageout.actuations WHERE incident_id = $1",
      [incidentId],
    );
    return counted.rows[0]!;
  }
}
