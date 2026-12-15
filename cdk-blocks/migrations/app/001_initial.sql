-- Initial schema, translated from src/server/migrate.ts.
-- Plain PostgreSQL 17 on Aurora; unqualified names resolve to schema `app`.

CREATE TABLE worlds (
  id text PRIMARY KEY,
  name text NOT NULL,
  scope text NOT NULL,
  owner_id text NOT NULL,
  head_sequence bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id text PRIMARY KEY,
  subject text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE world_members (
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','editor','experimenter','viewer','agent')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, user_id)
);

CREATE TABLE document_permissions (
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  document_id text NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission IN ('read','write','publish')),
  PRIMARY KEY (world_id, document_id, user_id, permission)
);

CREATE TABLE world_events (
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  sequence bigint NOT NULL,
  type text NOT NULL,
  actor_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, sequence)
);

CREATE TABLE observations (
  id text PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  sequence bigint NOT NULL,
  pool_address text NOT NULL,
  metric text NOT NULL,
  value numeric,
  units text NOT NULL,
  source text NOT NULL,
  source_observed_at timestamptz,
  retrieved_at timestamptz NOT NULL,
  payload_hash text NOT NULL,
  endpoint text,
  provider_observed_at timestamptz,
  market_state jsonb,
  completeness text NOT NULL DEFAULT 'unknown',
  UNIQUE (world_id, sequence)
);

CREATE TABLE snapshots (
  id text PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  sequence bigint NOT NULL,
  manifest_hash text NOT NULL,
  canonical_manifest jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id text PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  snapshot_id text NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  name text NOT NULL,
  assumptions jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE experiment_runs (
  id text PRIMARY KEY,
  branch_id text NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  model_version text NOT NULL,
  input_hash text NOT NULL,
  inputs jsonb NOT NULL,
  outputs jsonb NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE investigations (
  id text PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  pool_address text NOT NULL,
  question text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  conclusion text,
  version integer NOT NULL DEFAULT 1,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hypotheses (
  id text PRIMARY KEY,
  investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  statement text NOT NULL,
  evidence_for jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_against jsonb NOT NULL DEFAULT '[]'::jsonb,
  confidence_basis text NOT NULL,
  status text NOT NULL DEFAULT 'proposed',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE evidence (
  id text PRIMARY KEY,
  investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  source text NOT NULL,
  observation_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary text NOT NULL,
  quality text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE y_updates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  document_id text NOT NULL,
  actor_id text,
  update_base64 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE attestations (
  id text PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  investigation_id text REFERENCES investigations(id) ON DELETE SET NULL,
  manifest_hash text NOT NULL,
  canonical_manifest jsonb NOT NULL,
  network text NOT NULL DEFAULT 'devnet',
  signer text,
  transaction_signature text,
  status text NOT NULL DEFAULT 'prepared',
  memo text,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
