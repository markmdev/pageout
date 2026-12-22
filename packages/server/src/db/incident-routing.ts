import type pg from "pg";

export async function prepareIncidentRouting(db: pg.Pool, recordedId?: string): Promise<void> {
  // WHY: hosted databases keep their ledger across deploys. Only an actual call start can identify a pre-upgrade admission.
  await db.query(`
    ALTER TABLE pageout.incidents ADD COLUMN IF NOT EXISTS owner_id uuid;
    ALTER TABLE pageout.admissions ADD COLUMN IF NOT EXISTS incident_id text REFERENCES pageout.incidents(id);
    UPDATE pageout.admissions a SET incident_id = t.incident_id
      FROM pageout.timeline t
      WHERE a.incident_id IS NULL AND a.call_sid = t.call_sid AND t.kind = 'call_started';
    CREATE INDEX IF NOT EXISTS admissions_incident ON pageout.admissions(incident_id);
    CREATE INDEX IF NOT EXISTS incidents_owner ON pageout.incidents(owner_id);
  `);
  const sequence = recordedId && /^INC-(\d+)$/.exec(recordedId)?.[1];
  if (sequence) {
    await db.query(
      "SELECT setval('pageout.incident_seq', $1) FROM pageout.incident_seq WHERE last_value < $1 OR (last_value = $1 AND NOT is_called)",
      [sequence],
    );
  }
}
