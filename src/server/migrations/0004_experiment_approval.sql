CREATE TABLE agent_run_grants (
  id text PRIMARY KEY,
  run_id text NOT NULL,
  world_id text NOT NULL,
  investigation_id text NOT NULL,
  delegated_human_subject text NOT NULL,
  agent_id text NOT NULL,
  capabilities text[] NOT NULL CHECK (
    cardinality(capabilities) = 1
    AND capabilities[1] = 'experiment.execute.liquidity-stress-2'
  ),
  created_by_subject text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-run-grant/v1'),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  projection_version integer NOT NULL DEFAULT 1 CHECK (projection_version > 0),
  UNIQUE (id, run_id),
  UNIQUE (run_id),
  UNIQUE (run_id, idempotency_ref),
  FOREIGN KEY (run_id, world_id, investigation_id, delegated_human_subject)
    REFERENCES agent_runs (id, world_id, investigation_id, initiated_by_subject) ON DELETE RESTRICT,
  CHECK (length(delegated_human_subject) BETWEEN 1 AND 255),
  CHECK (length(created_by_subject) BETWEEN 1 AND 255),
  CHECK (length(agent_id) BETWEEN 1 AND 128),
  CHECK (expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

CREATE INDEX agent_run_grants_scope_idx
  ON agent_run_grants (world_id, investigation_id, delegated_human_subject, expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE agent_experiment_approvals (
  authorization_id text PRIMARY KEY,
  run_id text NOT NULL,
  world_id text NOT NULL,
  investigation_id text NOT NULL,
  snapshot_id text NOT NULL REFERENCES snapshots (id) ON DELETE RESTRICT,
  requesting_human_subject text NOT NULL,
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_input_hash text NOT NULL CHECK (request_input_hash ~ '^[0-9a-f]{64}$'),
  request jsonb NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  approval_envelope jsonb,
  approval_hash text CHECK (approval_hash IS NULL OR approval_hash ~ '^[0-9a-f]{64}$'),
  approved_by_subject text,
  approved_at timestamptz,
  consumed_at timestamptz,
  schema_version text NOT NULL CHECK (schema_version = 'mw-experiment-approval-request/v1'),
  created_at timestamptz NOT NULL,
  projection_version integer NOT NULL DEFAULT 1 CHECK (projection_version BETWEEN 1 AND 3),
  UNIQUE (authorization_id, run_id),
  UNIQUE (run_id, requesting_human_subject, idempotency_ref),
  FOREIGN KEY (run_id, world_id, investigation_id, requesting_human_subject)
    REFERENCES agent_runs (id, world_id, investigation_id, initiated_by_subject) ON DELETE RESTRICT,
  CHECK (request - ARRAY[
    'schema_version', 'authorization_id', 'snapshot_id', 'snapshot_hash', 'model_id',
    'model_version', 'parameters', 'world_id', 'investigation_id',
    'requesting_human_subject', 'agent_run_id', 'expires_at_epoch_ms'
  ]::text[] = '{}'::jsonb),
  CHECK (request ?& ARRAY[
    'schema_version', 'authorization_id', 'snapshot_id', 'snapshot_hash', 'model_id',
    'model_version', 'parameters', 'world_id', 'investigation_id',
    'requesting_human_subject', 'agent_run_id', 'expires_at_epoch_ms'
  ]::text[]),
  CHECK (request->>'schema_version' = 'mw-experiment-approval-request/v1'),
  CHECK (request->>'authorization_id' = authorization_id),
  CHECK (request->>'agent_run_id' = run_id),
  CHECK (request->>'world_id' = world_id),
  CHECK (request->>'investigation_id' = investigation_id),
  CHECK (request->>'requesting_human_subject' = requesting_human_subject),
  CHECK (request->>'snapshot_id' = snapshot_id),
  CHECK (request->>'model_id' = 'liquidity-stress'),
  CHECK (request->>'model_version' = 'liquidity-stress-2'),
  CHECK (request->>'snapshot_hash' ~ '^[0-9a-f]{64}$'),
  CHECK (request->>'expires_at_epoch_ms' ~ '^(0|[1-9][0-9]*)$'),
  CHECK (jsonb_typeof(request->'parameters') = 'object'),
  CHECK ((request->'parameters') ?& ARRAY['reserveHaircutPercent']::text[]),
  CHECK (((request->'parameters') - ARRAY['reserveHaircutPercent']::text[]) = '{}'::jsonb),
  CHECK (jsonb_typeof(request #> '{parameters,reserveHaircutPercent}') = 'number'),
  CHECK ((request #>> '{parameters,reserveHaircutPercent}')::numeric BETWEEN 0 AND 90),
  CHECK (
    (approval_envelope IS NULL AND approval_hash IS NULL
      AND approved_by_subject IS NULL AND approved_at IS NULL
      AND projection_version = 1 AND consumed_at IS NULL)
    OR
    (approval_envelope IS NOT NULL AND approval_hash IS NOT NULL
      AND approved_by_subject IS NOT NULL AND approved_at IS NOT NULL
      AND projection_version IN (2, 3))
  ),
  CHECK (
    approval_envelope IS NULL
    OR (
      approval_envelope - ARRAY[
        'approval_schema_version', 'request_hash', 'approved_by_subject', 'approved_at_epoch_ms'
      ]::text[] = '{}'::jsonb
      AND approval_envelope ?& ARRAY[
        'approval_schema_version', 'request_hash', 'approved_by_subject', 'approved_at_epoch_ms'
      ]::text[]
      AND approval_envelope->>'approval_schema_version' = 'mw-experiment-approval-envelope/v1'
      AND approval_envelope->>'request_hash' = request_hash
      AND approval_envelope->>'approved_by_subject' = approved_by_subject
      AND approval_envelope->>'approved_at_epoch_ms' ~ '^(0|[1-9][0-9]*)$'
    )
  ),
  CHECK (approved_by_subject IS NULL OR length(approved_by_subject) BETWEEN 1 AND 255),
  CHECK (consumed_at IS NULL OR (approval_envelope IS NOT NULL AND consumed_at >= approved_at))
);

CREATE INDEX agent_experiment_approvals_run_idx
  ON agent_experiment_approvals (run_id, created_at DESC);

CREATE INDEX agent_experiment_approvals_expiry_idx
  ON agent_experiment_approvals (((request->>'expires_at_epoch_ms')::bigint));

ALTER TABLE experiment_runs
  ADD COLUMN authorization_id text,
  ADD COLUMN authorization_request_hash text
    CHECK (authorization_request_hash IS NULL OR authorization_request_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE branches
  ADD COLUMN assumption_schema_version text
    CHECK (assumption_schema_version IS NULL OR assumption_schema_version = 'liquidity-stress-assumptions-1');

ALTER TABLE experiment_runs
  ADD CONSTRAINT experiment_runs_authorization_fk
  FOREIGN KEY (authorization_id) REFERENCES agent_experiment_approvals (authorization_id)
  ON DELETE RESTRICT;

CREATE UNIQUE INDEX experiment_runs_authorization_id_uq
  ON experiment_runs (authorization_id)
  WHERE authorization_id IS NOT NULL;

CREATE TABLE agent_experiment_events (
  event_sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  run_id text NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
  aggregate_type text NOT NULL CHECK (aggregate_type IN ('run_grant', 'experiment_approval')),
  aggregate_id text NOT NULL,
  grant_id text,
  authorization_id text,
  aggregate_version integer NOT NULL CHECK (aggregate_version > 0),
  event_type text NOT NULL CHECK (event_type IN (
    'run_grant.created', 'run_grant.revoked',
    'experiment_approval.requested', 'experiment_approval.approved',
    'experiment_approval.consumed'
  )),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-experiment-event/v1'),
  occurred_at timestamptz NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind = 'human'),
  actor_subject text NOT NULL CHECK (length(actor_subject) BETWEEN 1 AND 255),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  operation_hash text NOT NULL CHECK (operation_hash ~ '^[0-9a-f]{64}$'),
  event_payload jsonb NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (aggregate_type, aggregate_id, aggregate_version),
  UNIQUE (aggregate_type, aggregate_id, idempotency_ref),
  FOREIGN KEY (grant_id, run_id) REFERENCES agent_run_grants (id, run_id) ON DELETE RESTRICT,
  FOREIGN KEY (authorization_id, run_id)
    REFERENCES agent_experiment_approvals (authorization_id, run_id) ON DELETE RESTRICT,
  CHECK (
    (aggregate_type = 'run_grant' AND aggregate_id = grant_id
      AND grant_id IS NOT NULL AND authorization_id IS NULL
      AND event_type IN ('run_grant.created', 'run_grant.revoked'))
    OR
    (aggregate_type = 'experiment_approval' AND aggregate_id = authorization_id
      AND authorization_id IS NOT NULL AND grant_id IS NULL
      AND event_type IN (
        'experiment_approval.requested', 'experiment_approval.approved',
        'experiment_approval.consumed'
      ))
  )
);

CREATE INDEX agent_experiment_events_run_sequence_idx
  ON agent_experiment_events (run_id, event_sequence);
