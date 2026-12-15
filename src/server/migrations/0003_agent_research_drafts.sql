CREATE TABLE agent_research_drafts (
  id text PRIMARY KEY,
  run_id text NOT NULL,
  world_id text NOT NULL,
  investigation_id text NOT NULL,
  initiated_by_subject text NOT NULL,
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-research-draft/v1'),
  current_version integer NOT NULL CHECK (current_version > 0),
  projection_version integer NOT NULL CHECK (projection_version > 0),
  active_approval_version integer,
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  initial_input_hash text NOT NULL CHECK (initial_input_hash ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, run_id),
  UNIQUE (run_id, initiated_by_subject, idempotency_ref),
  FOREIGN KEY (run_id, world_id, investigation_id, initiated_by_subject)
    REFERENCES agent_runs (id, world_id, investigation_id, initiated_by_subject) ON DELETE RESTRICT,
  CHECK (active_approval_version IS NULL OR active_approval_version = current_version)
);

CREATE TABLE agent_research_draft_versions (
  draft_id text NOT NULL,
  run_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-research-draft-version/v1'),
  created_by_subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provenance_classification text NOT NULL CHECK (
    provenance_classification IN ('canonical_artifact', 'attributed_external', 'unverified', 'unknown')
  ),
  replayability_classification text NOT NULL CHECK (
    replayability_classification IN ('replayable', 'partially_replayable', 'not_replayable', 'unknown')
  ),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (draft_id, version),
  UNIQUE (draft_id, idempotency_ref),
  FOREIGN KEY (draft_id, run_id) REFERENCES agent_research_drafts (id, run_id) ON DELETE RESTRICT
);

CREATE TABLE agent_research_promotions (
  id text PRIMARY KEY,
  draft_id text NOT NULL,
  run_id text NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  approved_payload_hash text NOT NULL CHECK (approved_payload_hash ~ '^[0-9a-f]{64}$'),
  approved_by_subject text NOT NULL,
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-research-promotion/v1'),
  promoted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  idempotency_ref text NOT NULL CHECK (idempotency_ref ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (draft_id, draft_version),
  UNIQUE (draft_id, idempotency_ref),
  FOREIGN KEY (draft_id, run_id) REFERENCES agent_research_drafts (id, run_id) ON DELETE RESTRICT,
  FOREIGN KEY (draft_id, draft_version)
    REFERENCES agent_research_draft_versions (draft_id, version) ON DELETE RESTRICT
);

ALTER TABLE agent_research_drafts
  ADD CONSTRAINT agent_research_drafts_current_version_fk
  FOREIGN KEY (id, current_version)
  REFERENCES agent_research_draft_versions (draft_id, version)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE agent_research_drafts
  ADD CONSTRAINT agent_research_drafts_active_approval_fk
  FOREIGN KEY (id, active_approval_version)
  REFERENCES agent_research_promotions (draft_id, draft_version)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE agent_research_draft_events (
  event_sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  draft_id text NOT NULL,
  run_id text NOT NULL,
  aggregate_version integer NOT NULL CHECK (aggregate_version > 0),
  artifact_version integer NOT NULL CHECK (artifact_version > 0),
  event_type text NOT NULL CHECK (
    event_type IN ('draft.created', 'draft.revised', 'draft.promoted', 'draft.approval_invalidated')
  ),
  schema_version text NOT NULL CHECK (schema_version = 'mw-agent-research-event/v1'),
  occurred_at timestamptz NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind = 'human'),
  actor_subject text NOT NULL CHECK (length(actor_subject) BETWEEN 1 AND 255),
  idempotency_ref text CHECK (idempotency_ref IS NULL OR idempotency_ref ~ '^[0-9a-f]{64}$'),
  operation_hash text CHECK (operation_hash IS NULL OR operation_hash ~ '^[0-9a-f]{64}$'),
  event_payload jsonb NOT NULL CHECK (jsonb_typeof(event_payload) = 'object'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (draft_id, aggregate_version),
  UNIQUE (draft_id, idempotency_ref),
  FOREIGN KEY (draft_id, run_id) REFERENCES agent_research_drafts (id, run_id) ON DELETE RESTRICT,
  CHECK (
    (event_type = 'draft.approval_invalidated' AND idempotency_ref IS NULL AND operation_hash IS NULL)
    OR
    (event_type <> 'draft.approval_invalidated' AND idempotency_ref IS NOT NULL AND operation_hash IS NOT NULL)
  )
);

CREATE INDEX agent_research_drafts_run_created_idx
  ON agent_research_drafts (run_id, created_at DESC);
CREATE INDEX agent_research_draft_versions_created_idx
  ON agent_research_draft_versions (draft_id, version DESC);
CREATE INDEX agent_research_promotions_run_promoted_idx
  ON agent_research_promotions (run_id, promoted_at DESC);
CREATE INDEX agent_research_draft_events_draft_sequence_idx
  ON agent_research_draft_events (draft_id, event_sequence);
