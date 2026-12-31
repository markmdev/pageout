CREATE TABLE IF NOT EXISTS pageout.teams (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
 ring int NOT NULL DEFAULT 30, rotation timestamptz, cover uuid, cover_until timestamptz
);
CREATE TABLE IF NOT EXISTS pageout.members (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), team uuid NOT NULL REFERENCES pageout.teams,
 name text NOT NULL, phone text NOT NULL, contact text NOT NULL, position int NOT NULL,
 UNIQUE(team, contact)
);
ALTER TABLE pageout.admissions ADD COLUMN IF NOT EXISTS member uuid REFERENCES pageout.members;
ALTER TABLE pageout.budget_pools ADD COLUMN IF NOT EXISTS checkout_until timestamptz;
CREATE TABLE IF NOT EXISTS pageout.sessions (
 owner uuid PRIMARY KEY, member uuid NOT NULL REFERENCES pageout.members, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS pageout.invites (
 digest text PRIMARY KEY, team uuid NOT NULL REFERENCES pageout.teams, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS pageout.services (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), team uuid NOT NULL REFERENCES pageout.teams,
 name text NOT NULL, runbook text NOT NULL, health text NOT NULL, digest text UNIQUE NOT NULL,
 received timestamptz, UNIQUE(team,name)
);
CREATE TABLE IF NOT EXISTS pageout.releases (
 service uuid NOT NULL REFERENCES pageout.services, version text NOT NULL, at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pageout.requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service uuid NOT NULL REFERENCES pageout.services,
 kind text NOT NULL CHECK(kind IN ('check','fix')), name text NOT NULL, description text NOT NULL,
 url text NOT NULL, payload text NOT NULL, credential text NOT NULL, retired boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS request_names ON pageout.requests(service,lower(name)) WHERE NOT retired;

ALTER TABLE pageout.incidents ADD COLUMN IF NOT EXISTS service_id uuid REFERENCES pageout.services;
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='pageout' AND table_name='incidents' AND column_name='visitor') THEN
   ALTER TABLE pageout.incidents ADD COLUMN visitor uuid;
   UPDATE pageout.incidents SET visitor=gen_random_uuid() WHERE owner_id IS NULL AND service_id IS NULL;
 END IF;
END $$;
ALTER TABLE pageout.services ADD COLUMN IF NOT EXISTS retired boolean NOT NULL DEFAULT false;
ALTER TABLE pageout.services DROP CONSTRAINT IF EXISTS services_team_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS service_names ON pageout.services(team,name) WHERE NOT retired;
CREATE INDEX IF NOT EXISTS admissions_by_day ON pageout.admissions(pool,ended_at);
ALTER TABLE pageout.incidents ADD COLUMN IF NOT EXISTS alert_started timestamptz;
ALTER TABLE pageout.incidents ADD COLUMN IF NOT EXISTS paging_group text;
CREATE INDEX IF NOT EXISTS paging_groups ON pageout.incidents(service_id,paging_group) WHERE resolved_at IS NULL;
ALTER TABLE pageout.incidents DROP CONSTRAINT IF EXISTS incidents_fingerprint_key;
CREATE UNIQUE INDEX IF NOT EXISTS active_alert ON pageout.incidents(fingerprint) WHERE stage NOT IN ('resolved','handed_off');

CREATE TABLE IF NOT EXISTS pageout.blocked (contact text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pageout.dials (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sid text UNIQUE, contact text NOT NULL, visitor text NOT NULL,
 incident text REFERENCES pageout.incidents, member uuid REFERENCES pageout.members, remaining uuid[] NOT NULL,
 purpose text NOT NULL, challenge text, signup jsonb, owner uuid, cost bigint NOT NULL,
 state text NOT NULL DEFAULT 'ringing', placed timestamptz NOT NULL DEFAULT now(), deadline timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS dials_by_day ON pageout.dials(placed);
CREATE UNIQUE INDEX IF NOT EXISTS active_page ON pageout.dials(incident)
 WHERE member IS NOT NULL AND state IN ('ringing','waiting','answered');
DO $$ BEGIN
 IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='pageout' AND table_name='llm_calls' AND column_name='cost_micros' AND data_type='bigint') THEN
   ALTER TABLE pageout.llm_budget ALTER COLUMN committed_micros TYPE numeric(20,3);
   ALTER TABLE pageout.llm_calls ALTER COLUMN cost_micros TYPE numeric(20,3), ALTER COLUMN reserved_micros TYPE numeric(20,3);
 END IF;
END $$;
