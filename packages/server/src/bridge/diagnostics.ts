import type pg from "pg";
import { setTimeout as delay } from "node:timers/promises";

export type Blocker = {
  pid: number;
  applicationName: string;
  release: string | null;
  query: string;
  heldMs: number;
  locks: { relation: string; mode: string }[];
  waitingPids: number[];
};

export type LockSnapshot = { sampledAt: string; blockers: Blocker[]; waitingTotal: number; samples: number };

const BLOCKING_SQL = `
  SELECT b.pid, b.application_name, b.query, (extract(epoch FROM clock_timestamp() - b.xact_start) * 1000)::int AS held_ms,
         array_agg(DISTINCT w.pid) FILTER (WHERE w.pid IS NOT NULL) AS waiting
  FROM pg_stat_activity b
  LEFT JOIN LATERAL (
    SELECT a.pid FROM pg_stat_activity a WHERE b.pid = ANY(pg_blocking_pids(a.pid))
  ) w ON true
  WHERE b.datname = current_database()
    AND b.xact_start IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.pid = b.pid AND l.granted AND n.nspname = 'shop'
        AND l.mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')
    )
  GROUP BY b.pid, b.application_name, b.query, b.xact_start`;

const LOCKS_SQL = `
  SELECT l.pid, n.nspname || '.' || c.relname AS relation, l.mode
  FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE l.granted AND n.nspname = 'shop' AND l.pid = ANY($1::int[]) AND c.relkind = 'r'
    AND l.mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')`;

async function sample(db: pg.Pool, attempt: number): Promise<LockSnapshot> {
  const rows = (await db.query(BLOCKING_SQL)).rows;
  const pids = rows.map((r) => r.pid as number);
  const locks = (await db.query(LOCKS_SQL, [pids])).rows;
  const waitingTotal = (
    await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")
  ).rows[0]!.n;
  return {
    sampledAt: new Date().toISOString(),
    waitingTotal,
    samples: attempt,
    blockers: rows.map((r) => ({
      pid: r.pid,
      applicationName: r.application_name,
      release: /@(v[\w.-]+)$/.exec(r.application_name)?.[1] ?? null,
      query: r.query,
      heldMs: r.held_ms,
      locks: locks.filter((l) => l.pid === r.pid).map((l) => ({ relation: l.relation, mode: l.mode })),
      waitingPids: r.waiting ?? [],
    })),
  };
}

const severity = (s: LockSnapshot) => (s.blockers.length ? 1_000_000 : 0) + s.waitingTotal * 10_000 + (s.blockers[0]?.heldMs ?? 0);

export async function inspectLocks(db: pg.Pool, options: { windowMs?: number; intervalMs?: number; enoughWaiting?: number; enoughHeldMs?: number } = {}): Promise<LockSnapshot> {
  const deadline = Date.now() + (options.windowMs ?? 1500);
  let worst: LockSnapshot | null = null;
  for (let attempt = 1; ; attempt++) {
    const current = await sample(db, attempt);
    if (!worst || severity(current) > severity(worst)) worst = current;
    const top = worst.blockers[0];
    if (top && worst.waitingTotal >= (options.enoughWaiting ?? 3) && top.heldMs >= (options.enoughHeldMs ?? 1000)) return worst;
    if (Date.now() >= deadline) return { ...worst, samples: attempt };
    await delay(options.intervalMs ?? 100);
  }
}
