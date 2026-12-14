import "dotenv/config";
import pg from "pg";

async function migrate() {
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL
  });

  await pool.query(`
  CREATE TABLE IF NOT EXISTS worlds (
    id text PRIMARY KEY,
    name text NOT NULL,
    scope text NOT NULL,
    owner_id text NOT NULL,
    head_sequence bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    subject text NOT NULL UNIQUE,
    display_name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS world_members (
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner','editor','experimenter','viewer','agent')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (world_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS document_permissions (
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    document_id text NOT NULL,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission text NOT NULL CHECK (permission IN ('read','write','publish')),
    PRIMARY KEY (world_id, document_id, user_id, permission)
  );

  CREATE TABLE IF NOT EXISTS world_events (
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    sequence bigint NOT NULL,
    type text NOT NULL,
    actor_id text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (world_id, sequence)
  );

  CREATE TABLE IF NOT EXISTS observations (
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

  ALTER TABLE observations ADD COLUMN IF NOT EXISTS endpoint text;
  ALTER TABLE observations ADD COLUMN IF NOT EXISTS provider_observed_at timestamptz;
  ALTER TABLE observations ADD COLUMN IF NOT EXISTS market_state jsonb;
  ALTER TABLE observations ADD COLUMN IF NOT EXISTS completeness text NOT NULL DEFAULT 'unknown';

  CREATE TABLE IF NOT EXISTS snapshots (
    id text PRIMARY KEY,
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    sequence bigint NOT NULL,
    manifest_hash text NOT NULL,
    canonical_manifest jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS branches (
    id text PRIMARY KEY,
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    snapshot_id text NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    name text NOT NULL,
    assumptions jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS experiment_runs (
    id text PRIMARY KEY,
    branch_id text NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    model_version text NOT NULL,
    input_hash text NOT NULL,
    inputs jsonb NOT NULL,
    outputs jsonb NOT NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS investigations (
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

  CREATE TABLE IF NOT EXISTS hypotheses (
    id text PRIMARY KEY,
    investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
    statement text NOT NULL,
    evidence_for jsonb NOT NULL DEFAULT '[]'::jsonb,
    evidence_against jsonb NOT NULL DEFAULT '[]'::jsonb,
    confidence_basis text NOT NULL,
    status text NOT NULL DEFAULT 'proposed',
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS evidence (
    id text PRIMARY KEY,
    investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
    kind text NOT NULL,
    source text NOT NULL,
    observation_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    summary text NOT NULL,
    quality text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS y_updates (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    document_id text NOT NULL,
    actor_id text,
    update_base64 text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS membership_invites (
    id text PRIMARY KEY,
    world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner','editor','experimenter','viewer','agent')),
    invited_by text NOT NULL REFERENCES users(id),
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz,
    accepted_by text REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now()
  );
  -- The first onboarding draft stored the raw token. A table created by it keeps its
  -- rows, gains the new columns, and no longer requires the raw token. Its old invites
  -- have no hash and so cannot be accepted.
  ALTER TABLE membership_invites ADD COLUMN IF NOT EXISTS token_hash text;
  ALTER TABLE membership_invites ADD COLUMN IF NOT EXISTS accepted_by text;
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'membership_invites' AND column_name = 'token') THEN
      ALTER TABLE membership_invites ALTER COLUMN token DROP NOT NULL;
    END IF;
  END $$;
  CREATE UNIQUE INDEX IF NOT EXISTS membership_invites_token_hash ON membership_invites (token_hash);

  CREATE TABLE IF NOT EXISTS attestations (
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
  `);

  await pool.query(`
  INSERT INTO worlds (id, name, scope, owner_id)
  VALUES ('solana-main', 'Solana Market World', 'solana', 'local-user')
  ON CONFLICT (id) DO NOTHING;
  `);

  if (process.env.NODE_ENV !== "production" && process.env.MW_ALLOW_DEV_AUTH === "true") {
    await pool.query(`
    INSERT INTO users (id, subject, display_name)
    VALUES ('dev-user', 'dev-user', 'Development User')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO world_members (world_id, user_id, role)
    VALUES ('solana-main', 'dev-user', 'owner')
    ON CONFLICT (world_id, user_id) DO NOTHING;
    `);
  }

  await pool.end();
}

migrate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
