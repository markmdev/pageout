import type pg from "pg";
import { releaseName } from "../checkout/releases.ts";
import { standingOf } from "./standing.ts";
import { sourcesFor, type Stage } from "./stages.ts";
import { maskSpeech } from "./relay/speech.ts";
import { HttpError } from "../shared/http.ts";

export const CHECKOUT_SERVICE = "checkout-service";
export const OPEN_TEST_LIMIT = 5;

export type Incident = {
  id: string;
  superseded?: boolean;
  response?: "acknowledged" | "handoff_prepared";
  source: "public" | "test" | "team";
  serviceId?: string;
  service: string;
  title: string;
  severity: string;
  stage: Stage;
  suspectRelease: string | null;
  targetRelease: string | null;
  openedAt: string;
  resolvedAt: string | null;
  openQuestions: string[];
};

export function hasRunbook(incident: Pick<Incident, "service" | "source">): boolean {
  return incident.source === "public" && incident.service === CHECKOUT_SERVICE;
}

export function incidentStanding(
  incident: Incident,
  timeline: TimelineEntry[],
  receipts: { id: string; kind: string; receipt: unknown }[],
) {
  const standing = standingOf(incident.stage, timeline, receipts, hasRunbook(incident));
  return incident.superseded ? { ...standing, canProposeRollback: false, canReverify: false, canRestage: false } : standing;
}

export function alertNotes(incident: Incident, timeline: TimelineEntry[]): string | undefined {
  if (incident.source !== "test") return undefined;
  const alert = timeline.find((entry) => entry.kind === "alert_ingested")?.detail.alert as
    { annotations?: { description?: string } } | undefined;
  return alert?.annotations?.description;
}

export function frozen(incident: Incident): boolean {
  return Boolean(incident.superseded || incident.stage === "resolved" || incident.stage === "handed_off");
}

function storedEvidence<T>(value: T): T {
  const serialized = JSON.stringify(value);
  const display = releaseName(serialized);
  return serialized === display ? value : JSON.parse(display);
}

export type TimelineEntry = {
  id: number;
  at: string;
  kind: string;
  actor: string;
  callSid: string | null;
  summary: string;
  detail: Record<string, unknown>;
};

export type TimelineKind =
  | "dial"
  | "answered"
  | "missed"
  | "health"
  | "check"
  | "transcript"
  | "fix"
  | "exhausted"
  | "fault_staged"
  | "alert_ingested"
  | "acknowledged"
  | "baseline_recorded"
  | "baseline_superseded"
  | "call_started"
  | "call_reconnected"
  | "call_ended"
  | "interrupt"
  | "turn"
  | "diagnostic"
  | "proposal_created"
  | "proposal_cleared"
  | "keypad_rejected"
  | "keypad_confirmed"
  | "rollback_applied"
  | "rollback_failed"
  | "probe_window"
  | "closed"
  | "verified"
  | "verify_failed"
  | "verify_restarted"
  | "handoff_prepared"
  | "handoff_briefed"
  | "approval_refused"
  | "deadline_cutoff"
  | "watchdog_completed";

export class StageConflict extends Error {}

const INCIDENTS = `SELECT i.*,
  (i.owner_id IS NULL AND i.service_id IS NULL AND i.service = '${CHECKOUT_SERVICE}' AND i.id <> (
    SELECT id FROM pageout.incidents WHERE owner_id IS NULL AND service_id IS NULL AND service = i.service ORDER BY opened_at DESC, id DESC LIMIT 1
  )) AS superseded,
  (SELECT kind FROM pageout.timeline WHERE incident_id = i.id AND kind IN ('acknowledged', 'handoff_prepared') ORDER BY id DESC LIMIT 1) AS response
  FROM pageout.incidents i`;

export class Ledger {
  readonly pool: pg.Pool;
  private readonly onChange: (incidentId: string) => void;

  constructor(pool: pg.Pool, onChange: (incidentId: string) => void) {
    this.pool = pool;
    this.onChange = onChange;
  }

  notify(incidentId: string): void {
    this.onChange(incidentId);
  }

  // WHY: a job can outlive its call. A dedicated connection holds only the lock, so progress stays visible and a crash releases ownership.
  async runExclusive<T>(resource: string, busy: string, work: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [resource]);
      if (!rows[0].acquired) throw new HttpError(409, busy);
      const result = await work();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async recoverInterruptedVerifications(): Promise<void> {
    await this.pool.query(
      `WITH interrupted AS (
         UPDATE pageout.incidents SET stage = 'verify_failed'
         WHERE stage = 'verifying' AND pg_try_advisory_xact_lock(hashtextextended(id, 0))
         RETURNING id
       )
       INSERT INTO pageout.timeline (incident_id, kind, actor, summary, detail)
       SELECT id, 'verify_failed', 'probe', 'The bridge restarted before the independent probe finished. The rollback is applied.',
              jsonb_build_object('reason', 'Bridge restarted during verification')
       FROM interrupted`,
    );
  }

  async openIncident(input: {
    fingerprint: string;
    service: string;
    title: string;
    severity: string;
    suspectRelease: string | null;
    owner?: string;
    serviceId?: string;
    visitor?: string;
  }): Promise<{ incident: Incident; created: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (input.owner) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.owner]);
        const count = await client.query(
          "SELECT count(*)::int AS n FROM pageout.incidents WHERE owner_id = $1 AND stage NOT IN ('resolved', 'handed_off')",
          [input.owner],
        );
        if (count.rows[0].n >= OPEN_TEST_LIMIT) throw new HttpError(429, "open_test_limit");
      }
      const inserted = await client.query(
        `INSERT INTO pageout.incidents (id, service, title, severity, stage, fingerprint, suspect_release, owner_id, service_id, visitor)
         VALUES ('INC-' || nextval('pageout.incident_seq'), $1, $2, $3, 'ingested', $4, $5, $6, $7, $8)
         ON CONFLICT (fingerprint) WHERE stage NOT IN ('resolved','handed_off') DO NOTHING RETURNING *`,
        [input.service, input.title, input.severity, input.fingerprint, input.suspectRelease, input.owner, input.serviceId, input.visitor],
      );
      const row =
        inserted.rows[0] ??
        (
          await client.query(
            "SELECT * FROM pageout.incidents WHERE fingerprint = $1 AND stage NOT IN ('resolved','handed_off') AND owner_id IS NOT DISTINCT FROM $2",
            [input.fingerprint, input.owner],
          )
        ).rows[0];
      if (!row) throw new HttpError(409, "duplicate_alert");
      await client.query("COMMIT");
      return { incident: toIncident(row), created: inserted.rowCount === 1 };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async incident(id: string): Promise<Incident | null> {
    const row = (await this.pool.query(INCIDENTS + " WHERE i.id = $1", [id])).rows[0];
    return row ? toIncident(row) : null;
  }

  async visibleIncidents(owner?: string, id?: string, workspace = false): Promise<Incident[]> {
    const rows = await this.pool.query(
      INCIDENTS +
        ` WHERE (
        (i.service_id IS NULL AND (i.owner_id IS NULL OR i.owner_id = $1) AND ((NOT $3 AND i.visitor IS NULL) OR i.visitor=$1))
        OR EXISTS (SELECT FROM pageout.services s JOIN pageout.members m ON m.team=s.team JOIN pageout.sessions a ON a.member=m.id
          WHERE s.id=i.service_id AND a.owner=$1 AND a.expires>now())
      ) AND ($2::text IS NULL OR i.id = $2) ORDER BY opened_at DESC, id DESC`,
      [owner, id, workspace],
    );
    return rows.rows.map(toIncident);
  }

  async latestIncident(service = CHECKOUT_SERVICE): Promise<Incident | null> {
    const row = (
      await this.pool.query(
        "SELECT * FROM pageout.incidents WHERE owner_id IS NULL AND service_id IS NULL AND service = $1 ORDER BY opened_at DESC, id DESC LIMIT 1",
        [service],
      )
    ).rows[0];
    return row ? toIncident(row) : null;
  }

  async record(
    incidentId: string,
    kind: TimelineKind,
    actor: string,
    summary: string,
    detail: Record<string, unknown> = {},
    callSid: string | null = null,
    client: pg.PoolClient | pg.Pool = this.pool,
  ): Promise<void> {
    await client.query("INSERT INTO pageout.timeline (incident_id, kind, actor, call_sid, summary, detail) VALUES ($1, $2, $3, $4, $5, $6)", [
      incidentId,
      kind,
      actor,
      callSid,
      summary,
      detail,
    ]);
    if (client === this.pool) this.onChange(incidentId);
  }

  async transition(incidentId: string, to: Stage, client: pg.PoolClient | pg.Pool = this.pool): Promise<void> {
    const from = sourcesFor(to);
    const updated = await client.query(
      `UPDATE pageout.incidents SET stage = $2, resolved_at = CASE WHEN $2 = 'resolved' THEN now() ELSE resolved_at END
       WHERE id = $1 AND stage = ANY($3::text[]) RETURNING id`,
      [incidentId, to, from],
    );
    if (updated.rowCount !== 1) {
      const current = (await client.query<{ stage: string }>("SELECT stage FROM pageout.incidents WHERE id = $1", [incidentId])).rows[0]?.stage;
      throw new StageConflict(`${incidentId} cannot move ${current} -> ${to}`);
    }
    if (client === this.pool) this.onChange(incidentId);
  }

  async setTarget(incidentId: string, targetRelease: string): Promise<void> {
    await this.pool.query("UPDATE pageout.incidents SET target_release = $2 WHERE id = $1", [incidentId, targetRelease]);
  }

  async setOpenQuestions(incidentId: string, questions: string[]): Promise<void> {
    await this.pool.query("UPDATE pageout.incidents SET open_questions = $2 WHERE id = $1", [incidentId, JSON.stringify(questions)]);
    this.onChange(incidentId);
  }

  async timeline(incidentId: string): Promise<TimelineEntry[]> {
    const rows = (await this.pool.query("SELECT * FROM pageout.timeline WHERE incident_id = $1 ORDER BY id", [incidentId])).rows;
    // WHY: older incidents stored caller speech both as refusal text and as keys in the saved handoff counts.
    for (const { kind, detail } of rows) {
      if (kind === "approval_refused" && typeof detail.detail === "string") detail.detail = maskSpeech(detail.detail);
      if (kind !== "handoff_briefed" || !detail.briefing?.refusedApprovals) continue;
      const counts: Record<string, number> = {};
      for (const [reason, count] of Object.entries<number>(detail.briefing.refusedApprovals)) {
        const label = maskSpeech(reason);
        counts[label] = (counts[label] ?? 0) + count;
      }
      detail.briefing.refusedApprovals = counts;
    }
    return rows.map((r) => {
      const entry = {
        id: Number(r.id),
        at: r.at.toISOString(),
        kind: r.kind,
        actor: r.actor,
        callSid: r.call_sid,
        summary: r.summary,
        detail: r.detail,
      };
      return [
        "diagnostic",
        "rollback_applied",
        "verified",
        "verify_failed",
        "probe_window",
        "proposal_created",
        "fault_staged",
        "baseline_recorded",
      ].includes(r.kind)
        ? storedEvidence(entry)
        : entry;
    });
  }

  async addProbeReceipt(incidentId: string, id: string, kind: string, passed: boolean, receipt: unknown): Promise<void> {
    await this.pool.query(
      "INSERT INTO pageout.probe_receipts (id, incident_id, kind, passed, receipt) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING",
      [id, incidentId, kind, passed, JSON.stringify(receipt)],
    );
    this.onChange(incidentId);
  }

  async probeReceipts(incidentId: string): Promise<{ id: string; kind: string; passed: boolean; receipt: unknown; recordedAt: string }[]> {
    const rows = (await this.pool.query("SELECT * FROM pageout.probe_receipts WHERE incident_id = $1 ORDER BY recorded_at", [incidentId])).rows;
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      passed: r.passed,
      receipt: storedEvidence(r.receipt),
      recordedAt: r.recorded_at.toISOString(),
    }));
  }
}

function toIncident(row: Record<string, any>): Incident {
  return {
    id: row.id,
    superseded: row.superseded || undefined,
    response: row.response ?? undefined,
    serviceId: row.service_id ?? undefined,
    source: row.service_id ? "team" : row.owner_id ? "test" : "public",
    service: row.service,
    title: row.title,
    severity: row.severity,
    stage: row.stage,
    suspectRelease: row.suspect_release && releaseName(row.suspect_release),
    targetRelease: row.target_release && releaseName(row.target_release),
    openedAt: row.opened_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString() ?? null,
    openQuestions: row.open_questions.map(releaseName),
  };
}
