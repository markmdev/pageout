DROP SCHEMA IF EXISTS shop CASCADE;
DROP SCHEMA IF EXISTS pageout CASCADE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'checkout_app') THEN CREATE ROLE checkout_app LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pageout_app') THEN CREATE ROLE pageout_app LOGIN; END IF;
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT checkout_app, pageout_app TO %I', current_user);
  END IF;
END $$;
GRANT pg_monitor, pg_signal_backend TO pageout_app;

CREATE SCHEMA shop AUTHORIZATION checkout_app;
CREATE SCHEMA pageout AUTHORIZATION pageout_app;

SET ROLE checkout_app;
CREATE TABLE shop.products (
  sku text PRIMARY KEY,
  name text NOT NULL,
  price_cents int NOT NULL,
  stock bigint NOT NULL
);
CREATE TABLE shop.orders (
  id bigserial PRIMARY KEY,
  sku text NOT NULL,
  qty int NOT NULL,
  amount_cents int NOT NULL,
  customer_id int NOT NULL,
  release text NOT NULL DEFAULT 'seed',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE shop.release_state (
  service text PRIMARY KEY,
  release text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text
);
RESET ROLE;

SET ROLE pageout_app;
CREATE SEQUENCE pageout.incident_seq START 409;
CREATE TABLE pageout.incidents (
  id text PRIMARY KEY,
  owner_id uuid,
  service text NOT NULL,
  title text NOT NULL,
  severity text NOT NULL,
  stage text NOT NULL,
  fingerprint text NOT NULL,
  suspect_release text,
  target_release text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  open_questions jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE pageout.timeline (
  id bigserial PRIMARY KEY,
  incident_id text NOT NULL REFERENCES pageout.incidents(id),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL,
  actor text NOT NULL,
  call_sid text,
  summary text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX timeline_incident ON pageout.timeline(incident_id, id);

CREATE TABLE pageout.budget_pools (
  pool text PRIMARY KEY,
  cap_micros bigint NOT NULL,
  reserved_micros bigint NOT NULL DEFAULT 0,
  max_concurrent int NOT NULL,
  active int NOT NULL DEFAULT 0,
  CHECK (reserved_micros <= cap_micros),
  CHECK (active >= 0 AND active <= max_concurrent)
);
CREATE TABLE pageout.admissions (
  admission_id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES pageout.incidents(id),
  call_sid text UNIQUE,
  pool text NOT NULL REFERENCES pageout.budget_pools(pool),
  route text NOT NULL,
  role text NOT NULL,
  reserved_micros bigint NOT NULL,
  status text NOT NULL,
  admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text
);

CREATE TABLE pageout.proposals (
  id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES pageout.incidents(id),
  action text NOT NULL,
  target_release text NOT NULL,
  authorized_role text NOT NULL,
  call_sid text NOT NULL,
  session_id text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz
);
CREATE UNIQUE INDEX one_pending_proposal ON pageout.proposals(incident_id) WHERE status = 'pending';

CREATE TABLE pageout.keypad_attempts (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  incident_id text NOT NULL,
  proposal_id text,
  call_sid text,
  channel text NOT NULL,
  outcome text NOT NULL,
  reason text NOT NULL
);

CREATE TABLE pageout.actuations (
  idempotency_key text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES pageout.incidents(id),
  action text NOT NULL,
  target_release text NOT NULL,
  proposal_id text NOT NULL REFERENCES pageout.proposals(id),
  status text NOT NULL,
  terminated_pids int[] NOT NULL DEFAULT '{}',
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);

CREATE TABLE pageout.llm_budget (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  cap_micros numeric(20,3) NOT NULL,
  committed_micros numeric(20,3) NOT NULL DEFAULT 0 CHECK (committed_micros >= 0)
);
CREATE TABLE pageout.llm_calls (
  id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES pageout.incidents(id),
  call_sid text NOT NULL,
  model text NOT NULL,
  reserved_micros numeric(20,3) NOT NULL,
  outcome text NOT NULL,
  input_tokens int,
  output_tokens int,
  cost_micros numeric(20,3) NOT NULL,
  ttft_ms real,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);

CREATE TABLE pageout.probe_receipts (
  id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES pageout.incidents(id),
  kind text NOT NULL,
  passed boolean NOT NULL,
  receipt jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
RESET ROLE;
