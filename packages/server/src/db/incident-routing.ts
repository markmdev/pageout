import { readFile } from "node:fs/promises";
import type pg from "pg";

export async function prepareIncidentRouting(db: pg.Pool): Promise<void> {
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
  await db.query(await readFile(new URL("./workspace.sql", import.meta.url), "utf8"));
}
