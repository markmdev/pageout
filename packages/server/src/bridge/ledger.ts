import type pg from "pg";
import { sourcesFor, type Stage } from "./stages.ts";
import { maskSpeech } from "./relay/speech.ts";

export type Incident = {
  id: string;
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
  | "fault_staged"
  | "alert_ingested"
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
  | "verified"
  | "verify_failed"
  | "verify_restarted"
  | "handoff_prepared"
  | "handoff_briefed"
  | "approval_refused"
  | "deadline_cutoff"
  | "watchdog_completed";

export class StageConflict extends Error {}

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

  async openIncident(input: { fingerprint: string; service: string; title: string; severity: string; suspectRelease: string | null }): Promise<{ incident: Incident; created: boolean }> {
    const inserted = await this.pool.query(
      `INSERT INTO pageout.incidents (id, service, title, severity, stage, fingerprint, suspect_release)
       VALUES ('INC-' || nextval('pageout.incident_seq'), $1, $2, $3, 'ingested', $4, $5)
       ON CONFLICT (fingerprint) DO NOTHING RETURNING id`,
      [input.service, input.title, input.severity, input.fingerprint, input.suspectRelease],
    );
    const created = inserted.rowCount === 1;
    const id =
      inserted.rows[0]?.id ??
      (await this.pool.query<{ id: string }>("SELECT id FROM pageout.incidents WHERE fingerprint = $1", [input.fingerprint])).rows[0]!.id;
    return { incident: (await this.incident(id))!, created };
  }

  async incident(id: string): Promise<Incident | null> {
    const row = (await this.pool.query("SELECT * FROM pageout.incidents WHERE id = $1", [id])).rows[0];
    return row ? toIncident(row) : null;
  }

  async latestIncident(): Promise<Incident | null> {
    const row = (await this.pool.query("SELECT * FROM pageout.incidents ORDER BY opened_at DESC LIMIT 1")).rows[0];
    return row ? toIncident(row) : null;
  }

  async record(incidentId: string, kind: TimelineKind, actor: string, summary: string, detail: Record<string, unknown> = {}, callSid: string | null = null, client: pg.PoolClient | pg.Pool = this.pool): Promise<void> {
    await client.query(
      "INSERT INTO pageout.timeline (incident_id, kind, actor, call_sid, summary, detail) VALUES ($1, $2, $3, $4, $5, $6)",
      [incidentId, kind, actor, callSid, summary, detail],
    );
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
    return rows.map((r) => ({ id: Number(r.id), at: r.at.toISOString(), kind: r.kind, actor: r.actor, callSid: r.call_sid, summary: r.summary, detail: r.detail }));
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
    return rows.map((r) => ({ id: r.id, kind: r.kind, passed: r.passed, receipt: r.receipt, recordedAt: r.recorded_at.toISOString() }));
  }
}

function toIncident(row: Record<string, any>): Incident {
  return {
    id: row.id,
    service: row.service,
    title: row.title,
    severity: row.severity,
    stage: row.stage,
    suspectRelease: row.suspect_release,
    targetRelease: row.target_release,
    openedAt: row.opened_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString() ?? null,
    openQuestions: row.open_questions,
  };
}
