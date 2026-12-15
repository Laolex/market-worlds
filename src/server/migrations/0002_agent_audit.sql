CREATE UNIQUE INDEX investigations_world_id_id_uq
  ON investigations (world_id, id);

CREATE TABLE agent_runs (
  id text PRIMARY KEY,
  world_id text NOT NULL,
  investigation_id text NOT NULL,
  initiated_by_subject text NOT NULL,
  agent_id text NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind = 'agent'),
  workflow_version text NOT NULL CHECK (length(workflow_version) BETWEEN 1 AND 128),
  capability_profile_ref text NOT NULL CHECK (length(capability_profile_ref) BETWEEN 1 AND 255),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-run/v1'),
  state text NOT NULL CHECK (state IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  terminal_at timestamptz,
  retention_expires_at timestamptz,
  retention_policy_version text NOT NULL DEFAULT 'mw-run-retention-12m/v1'
    CHECK (retention_policy_version = 'mw-run-retention-12m/v1'),
  termination_reason text,
  safe_error_code text,
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  projection_version integer NOT NULL DEFAULT 1 CHECK (projection_version > 0),
  UNIQUE (id, world_id, investigation_id, initiated_by_subject),
  UNIQUE (world_id, initiated_by_subject, idempotency_ref),
  FOREIGN KEY (world_id, investigation_id)
    REFERENCES investigations (world_id, id) ON DELETE RESTRICT,
  CHECK (
    (state = 'pending' AND started_at IS NULL AND terminal_at IS NULL
      AND retention_expires_at IS NULL AND termination_reason IS NULL AND safe_error_code IS NULL)
    OR
    (state = 'running' AND started_at IS NOT NULL AND terminal_at IS NULL
      AND retention_expires_at IS NULL AND termination_reason IS NULL AND safe_error_code IS NULL)
    OR
    (state = 'completed' AND started_at IS NOT NULL AND terminal_at IS NOT NULL
      AND terminal_at >= started_at AND retention_expires_at IS NOT NULL
      AND retention_expires_at = terminal_at + interval '12 months'
      AND termination_reason IS NULL AND safe_error_code IS NULL)
    OR
    (state = 'failed' AND terminal_at IS NOT NULL
      AND retention_expires_at IS NOT NULL
      AND retention_expires_at = terminal_at + interval '12 months'
      AND (started_at IS NULL OR terminal_at >= started_at)
      AND termination_reason IS NOT NULL AND safe_error_code IS NOT NULL
      AND termination_reason ~ '^[a-z][a-z0-9_]{0,79}$'
      AND safe_error_code ~ '^[a-z][a-z0-9_]{0,79}$')
    OR
    (state = 'cancelled' AND terminal_at IS NOT NULL
      AND retention_expires_at IS NOT NULL
      AND retention_expires_at = terminal_at + interval '12 months'
      AND (started_at IS NULL OR terminal_at >= started_at)
      AND termination_reason IS NOT NULL
      AND termination_reason ~ '^[a-z][a-z0-9_]{0,79}$' AND safe_error_code IS NULL)
  )
);

CREATE TABLE agent_stages (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
  stage_sequence integer NOT NULL CHECK (stage_sequence > 0),
  stage_type text NOT NULL CHECK (length(stage_type) BETWEEN 1 AND 80),
  agent_id text NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
  config_version text NOT NULL CHECK (length(config_version) BETWEEN 1 AND 128),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-stage/v1'),
  state text NOT NULL CHECK (state IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  terminal_at timestamptz,
  termination_reason text,
  safe_error_code text,
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  output_hash text CHECK (output_hash IS NULL OR output_hash ~ '^[0-9a-f]{64}$'),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  projection_version integer NOT NULL DEFAULT 1 CHECK (projection_version > 0),
  UNIQUE (id, run_id),
  UNIQUE (id, run_id, agent_id, stage_type),
  UNIQUE (run_id, stage_sequence),
  UNIQUE (run_id, idempotency_ref),
  CHECK (
    (state = 'pending' AND started_at IS NULL AND terminal_at IS NULL
      AND termination_reason IS NULL AND safe_error_code IS NULL AND output_hash IS NULL)
    OR
    (state = 'running' AND started_at IS NOT NULL AND terminal_at IS NULL
      AND termination_reason IS NULL AND safe_error_code IS NULL AND output_hash IS NULL)
    OR
    (state = 'completed' AND started_at IS NOT NULL AND terminal_at IS NOT NULL
      AND terminal_at >= started_at
      AND termination_reason IS NULL AND safe_error_code IS NULL AND output_hash IS NOT NULL)
    OR
    (state = 'failed' AND terminal_at IS NOT NULL
      AND (started_at IS NULL OR terminal_at >= started_at)
      AND termination_reason IS NOT NULL AND safe_error_code IS NOT NULL
      AND termination_reason ~ '^[a-z][a-z0-9_]{0,79}$'
      AND safe_error_code ~ '^[a-z][a-z0-9_]{0,79}$')
    OR
    (state = 'cancelled' AND terminal_at IS NOT NULL
      AND (started_at IS NULL OR terminal_at >= started_at)
      AND termination_reason IS NOT NULL
      AND termination_reason ~ '^[a-z][a-z0-9_]{0,79}$' AND safe_error_code IS NULL)
  )
);

CREATE TABLE agent_tool_invocations (
  id text PRIMARY KEY,
  run_id text NOT NULL,
  stage_id text NOT NULL,
  world_id text NOT NULL,
  investigation_id text NOT NULL,
  initiated_by_subject text NOT NULL,
  executing_agent_id text NOT NULL,
  stage_type text NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind = 'agent'),
  tool_identifier text NOT NULL CHECK (length(tool_identifier) BETWEEN 1 AND 128),
  tool_catalog_version text NOT NULL CHECK (length(tool_catalog_version) BETWEEN 1 AND 128),
  capability_requested text NOT NULL CHECK (length(capability_requested) BETWEEN 1 AND 128),
  grant_ref text CHECK (grant_ref IS NULL OR length(grant_ref) BETWEEN 1 AND 128),
  authorization_outcome text NOT NULL CHECK (authorization_outcome IN ('allowed', 'denied')),
  state text NOT NULL CHECK (state IN ('running', 'denied', 'succeeded', 'failed', 'cancelled')),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-tool-invocation/v1'),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  output_hash text CHECK (output_hash IS NULL OR output_hash ~ '^[0-9a-f]{64}$'),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  terminal_at timestamptz,
  duration_ms bigint CHECK (duration_ms IS NULL OR duration_ms >= 0),
  safe_error_code text,
  projection_version integer NOT NULL DEFAULT 1 CHECK (projection_version > 0),
  UNIQUE (id, run_id),
  UNIQUE (run_id, idempotency_ref),
  FOREIGN KEY (run_id, world_id, investigation_id, initiated_by_subject)
    REFERENCES agent_runs (id, world_id, investigation_id, initiated_by_subject) ON DELETE RESTRICT,
  FOREIGN KEY (stage_id, run_id, executing_agent_id, stage_type)
    REFERENCES agent_stages (id, run_id, agent_id, stage_type) ON DELETE RESTRICT,
  CHECK (
    (authorization_outcome = 'denied' AND state = 'denied' AND terminal_at IS NOT NULL
      AND terminal_at = started_at
      AND duration_ms = 0 AND safe_error_code ~ '^[a-z][a-z0-9_]{0,79}$'
      AND safe_error_code IS NOT NULL AND output_hash IS NULL)
    OR
    (authorization_outcome = 'allowed' AND grant_ref IS NOT NULL AND state = 'running'
      AND terminal_at IS NULL AND duration_ms IS NULL AND safe_error_code IS NULL
      AND output_hash IS NULL)
    OR
    (authorization_outcome = 'allowed' AND grant_ref IS NOT NULL AND state = 'succeeded'
      AND terminal_at IS NOT NULL AND terminal_at >= started_at AND duration_ms IS NOT NULL
      AND safe_error_code IS NULL
      AND output_hash IS NOT NULL)
    OR
    (authorization_outcome = 'allowed' AND grant_ref IS NOT NULL AND state IN ('failed', 'cancelled')
      AND terminal_at IS NOT NULL AND terminal_at >= started_at AND duration_ms IS NOT NULL
      AND safe_error_code IS NOT NULL
      AND safe_error_code ~ '^[a-z][a-z0-9_]{0,79}$')
  )
);

CREATE TABLE agent_audit_holds (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
  target_type text NOT NULL CHECK (target_type IN ('run', 'stage', 'tool_invocation')),
  stage_id text,
  tool_invocation_id text,
  owner_subject text NOT NULL CHECK (length(owner_subject) BETWEEN 1 AND 255),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  review_at timestamptz NOT NULL,
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-audit-hold/v1'),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (id, run_id),
  UNIQUE (run_id, idempotency_ref),
  CHECK (review_at >= created_at),
  FOREIGN KEY (stage_id, run_id) REFERENCES agent_stages (id, run_id) ON DELETE RESTRICT,
  FOREIGN KEY (tool_invocation_id, run_id)
    REFERENCES agent_tool_invocations (id, run_id) ON DELETE RESTRICT,
  CHECK (
    (target_type = 'run' AND stage_id IS NULL AND tool_invocation_id IS NULL)
    OR (target_type = 'stage' AND stage_id IS NOT NULL AND tool_invocation_id IS NULL)
    OR (target_type = 'tool_invocation' AND stage_id IS NULL AND tool_invocation_id IS NOT NULL)
  )
);

CREATE TABLE agent_audit_hold_releases (
  hold_id text PRIMARY KEY,
  run_id text NOT NULL,
  released_by_subject text NOT NULL CHECK (length(released_by_subject) BETWEEN 1 AND 255),
  release_reason text NOT NULL CHECK (length(release_reason) BETWEEN 1 AND 500),
  released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-audit-hold-release/v1'),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (run_id, idempotency_ref),
  FOREIGN KEY (hold_id, run_id) REFERENCES agent_audit_holds (id, run_id) ON DELETE RESTRICT
);

CREATE TABLE agent_audit_events (
  event_sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  run_id text NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
  aggregate_type text NOT NULL CHECK (aggregate_type IN ('run', 'stage', 'tool_invocation', 'legal_hold')),
  aggregate_id text NOT NULL,
  stage_id text,
  tool_invocation_id text,
  hold_id text,
  aggregate_version integer,
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 128),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-audit-event/v1'),
  occurred_at timestamptz NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('human', 'agent', 'security_operator')),
  actor_subject text NOT NULL CHECK (length(actor_subject) BETWEEN 1 AND 255),
  actor_agent_id text,
  idempotency_ref text CHECK (idempotency_ref IS NULL OR idempotency_ref ~ '^[0-9a-f]{64}$'),
  operation_hash text CHECK (operation_hash IS NULL OR operation_hash ~ '^[0-9a-f]{64}$'),
  event_payload jsonb NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (aggregate_type, aggregate_id, aggregate_version),
  UNIQUE (aggregate_type, aggregate_id, idempotency_ref),
  FOREIGN KEY (stage_id, run_id) REFERENCES agent_stages (id, run_id) ON DELETE RESTRICT,
  FOREIGN KEY (tool_invocation_id, run_id)
    REFERENCES agent_tool_invocations (id, run_id) ON DELETE RESTRICT,
  FOREIGN KEY (hold_id, run_id) REFERENCES agent_audit_holds (id, run_id) ON DELETE RESTRICT,
  CHECK (
    (aggregate_type = 'run' AND aggregate_id = run_id
      AND stage_id IS NULL AND tool_invocation_id IS NULL AND hold_id IS NULL)
    OR
    (aggregate_type = 'stage' AND aggregate_id = stage_id
      AND stage_id IS NOT NULL AND tool_invocation_id IS NULL AND hold_id IS NULL)
    OR
    (aggregate_type = 'tool_invocation' AND aggregate_id = tool_invocation_id
      AND stage_id IS NOT NULL AND tool_invocation_id IS NOT NULL AND hold_id IS NULL)
    OR
    (aggregate_type = 'legal_hold' AND aggregate_id = hold_id
      AND stage_id IS NULL AND tool_invocation_id IS NULL AND hold_id IS NOT NULL)
  ),
  CHECK (
    (actor_kind = 'agent' AND actor_agent_id IS NOT NULL AND actor_agent_id = actor_subject)
    OR (actor_kind IN ('human', 'security_operator') AND actor_agent_id IS NULL)
  ),
  CHECK (
    (event_type = 'audit.accessed' AND aggregate_type = 'run' AND aggregate_version IS NULL
      AND idempotency_ref IS NULL AND operation_hash IS NULL)
    OR
    (event_type <> 'audit.accessed' AND aggregate_version IS NOT NULL
      AND aggregate_version > 0 AND idempotency_ref IS NOT NULL AND operation_hash IS NOT NULL)
  )
);

CREATE INDEX agent_runs_scope_created_idx ON agent_runs (world_id, investigation_id, created_at DESC);
CREATE INDEX agent_runs_expiry_idx ON agent_runs (retention_expires_at) WHERE retention_expires_at IS NOT NULL;
CREATE INDEX agent_stages_run_sequence_idx ON agent_stages (run_id, stage_sequence);
CREATE INDEX agent_tool_invocations_run_started_idx ON agent_tool_invocations (run_id, started_at DESC);
CREATE INDEX agent_audit_events_run_sequence_idx ON agent_audit_events (run_id, event_sequence);
CREATE INDEX agent_audit_holds_run_target_idx
  ON agent_audit_holds (run_id, target_type, stage_id, tool_invocation_id);
