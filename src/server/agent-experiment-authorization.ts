import crypto from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { canonicalJson, sha256Hex } from "./attestation.ts";
import {
  canonicalJsonJcs,
  hashIdempotencyKey,
  sha256Hex as sha256Utf8
} from "./agent-audit-canonical.ts";
import { roleCanWriteDraft, type WorldRole } from "./collaboration-security.ts";
import { runLiquidityStress, type MarketInputs } from "./market-state.ts";

export const EXPERIMENT_APPROVAL_REQUEST_SCHEMA = "mw-experiment-approval-request/v1";
export const EXPERIMENT_APPROVAL_ENVELOPE_SCHEMA = "mw-experiment-approval-envelope/v1";
export const EXPERIMENT_APPROVAL_LIFETIME_MS = 60 * 60 * 1000;
export const LIQUIDITY_STRESS_MODEL_ID = "liquidity-stress";
export const LIQUIDITY_STRESS_MODEL_VERSION = "liquidity-stress-2";
export const LIQUIDITY_STRESS_PARAMETER_SCHEMA = "liquidity-stress-assumptions-1";
export const LIQUIDITY_STRESS_CAPABILITY = "experiment.execute.liquidity-stress-2";

export type ExperimentParameters = {
  reserveHaircutPercent: number;
};

export type ExperimentApprovalRequest = {
  schema_version: typeof EXPERIMENT_APPROVAL_REQUEST_SCHEMA;
  authorization_id: string;
  snapshot_id: string;
  snapshot_hash: string;
  model_id: typeof LIQUIDITY_STRESS_MODEL_ID;
  model_version: typeof LIQUIDITY_STRESS_MODEL_VERSION;
  parameters: ExperimentParameters;
  world_id: string;
  investigation_id: string;
  requesting_human_subject: string;
  agent_run_id: string;
  expires_at_epoch_ms: number;
};

export type ExperimentApprovalEnvelope = {
  approval_schema_version: typeof EXPERIMENT_APPROVAL_ENVELOPE_SCHEMA;
  request_hash: string;
  approved_by_subject: string;
  approved_at_epoch_ms: number;
};

export type ExperimentApprovalPreview = {
  request: ExperimentApprovalRequest;
  canonicalRequest: string;
  requestHash: string;
};

export type EligibleExperimentRun = {
  id: string;
  agentId: string;
  grantExpiresAt: string;
};

export type ExperimentExecution = {
  authorizationId: string;
  requestHash: string;
  branch: {
    id: string;
    worldId: string;
    snapshotId: string;
    name: string;
    assumptionSchemaVersion: typeof LIQUIDITY_STRESS_PARAMETER_SCHEMA;
    assumptions: ExperimentParameters;
  };
  result: {
    id: string;
    inputsHash: string;
    authorizationRequestHash: string;
    modelVersion: typeof LIQUIDITY_STRESS_MODEL_VERSION;
    inputs: Record<string, unknown>;
    outputs: ReturnType<typeof runLiquidityStress>;
  };
};

export type AgentExperimentErrorCode =
  | "invalid_input"
  | "world_membership_required"
  | "world_write_permission_required"
  | "human_actor_required"
  | "run_not_found"
  | "run_not_active"
  | "grant_not_found"
  | "grant_expired"
  | "grant_revoked"
  | "grant_scope_denied"
  | "investigation_not_found"
  | "snapshot_not_found"
  | "snapshot_integrity_violation"
  | "insufficient_snapshot_data"
  | "request_not_found"
  | "request_expired"
  | "approval_required"
  | "approval_already_recorded"
  | "approval_actor_mismatch"
  | "request_hash_mismatch"
  | "idempotency_conflict"
  | "integrity_violation";

export class AgentExperimentError extends Error {
  constructor(readonly code: AgentExperimentErrorCode) {
    super(code);
    this.name = "AgentExperimentError";
  }
}

type AgentRunRow = QueryResultRow & {
  id: string;
  world_id: string;
  investigation_id: string;
  initiated_by_subject: string;
  agent_id: string;
  state: string;
};

type AgentRunGrantRow = QueryResultRow & {
  id: string;
  run_id: string;
  world_id: string;
  investigation_id: string;
  delegated_human_subject: string;
  agent_id: string;
  capabilities: string[];
  created_by_subject: string;
  created_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  idempotency_ref: string;
  request_hash: string;
  projection_version: number;
};

type ApprovalRow = QueryResultRow & {
  authorization_id: string;
  run_id: string;
  world_id: string;
  investigation_id: string;
  snapshot_id: string;
  requesting_human_subject: string;
  idempotency_ref: string;
  request_input_hash: string;
  request: ExperimentApprovalRequest;
  request_hash: string;
  approval_envelope: ExperimentApprovalEnvelope | null;
  approval_hash: string | null;
  approved_by_subject: string | null;
  approved_at: Date | string | null;
  consumed_at: Date | string | null;
  projection_version: number;
};

type SnapshotRow = QueryResultRow & {
  id: string;
  world_id: string;
  sequence: number | string;
  manifest_hash: string;
  canonical_manifest: Record<string, unknown>;
};

type Now = () => number;

const HUMAN_WRITE_ROLES: readonly WorldRole[] = ["owner", "editor", "experimenter"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  return actual.length === required.length && actual.every((key, index) => key === required[index]);
}

function requireText(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum) {
    throw new AgentExperimentError("invalid_input");
  }
  return value;
}

function requireEpoch(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new AgentExperimentError("invalid_input");
  }
  return Number(value);
}

function validateParameters(value: unknown): ExperimentParameters {
  if (!isRecord(value) || !hasExactKeys(value, ["reserveHaircutPercent"])) {
    throw new AgentExperimentError("invalid_input");
  }
  const amount = value.reserveHaircutPercent;
  if (typeof amount !== "number" || !Number.isFinite(amount) ||
      amount < 0 || amount > 90) {
    throw new AgentExperimentError("invalid_input");
  }
  return { reserveHaircutPercent: amount };
}

function domainHash(domain: string, value: unknown): string {
  return sha256Utf8(`${domain}\0${canonicalJsonJcs(value)}`);
}

function requestHash(request: ExperimentApprovalRequest): string {
  return domainHash("market-worlds:experiment-approval-request:v1", request);
}

function approvalHash(envelope: ExperimentApprovalEnvelope): string {
  return domainHash("market-worlds:experiment-approval-envelope:v1", envelope);
}

function eventHash(event: object): string {
  return domainHash("market-worlds:agent-experiment-event:v1", event);
}

function timestampEpoch(value: Date | string | null): number | null {
  if (value === null) return null;
  const epoch = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new AgentExperimentError("integrity_violation");
  }
  return epoch;
}

function rowDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new AgentExperimentError("integrity_violation");
  return date;
}

function readRequest(value: unknown): ExperimentApprovalRequest {
  const keys = [
    "schema_version",
    "authorization_id",
    "snapshot_id",
    "snapshot_hash",
    "model_id",
    "model_version",
    "parameters",
    "world_id",
    "investigation_id",
    "requesting_human_subject",
    "agent_run_id",
    "expires_at_epoch_ms"
  ];
  if (!isRecord(value) || !hasExactKeys(value, keys) ||
      value.schema_version !== EXPERIMENT_APPROVAL_REQUEST_SCHEMA ||
      typeof value.authorization_id !== "string" ||
      typeof value.snapshot_id !== "string" ||
      typeof value.snapshot_hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.snapshot_hash) ||
      value.model_id !== LIQUIDITY_STRESS_MODEL_ID ||
      value.model_version !== LIQUIDITY_STRESS_MODEL_VERSION ||
      typeof value.world_id !== "string" ||
      typeof value.investigation_id !== "string" ||
      typeof value.requesting_human_subject !== "string" ||
      typeof value.agent_run_id !== "string") {
    throw new AgentExperimentError("integrity_violation");
  }
  const parameters = validateParameters(value.parameters);
  const expiresAt = requireEpoch(value.expires_at_epoch_ms);
  return {
    schema_version: EXPERIMENT_APPROVAL_REQUEST_SCHEMA,
    authorization_id: requireText(value.authorization_id, 128),
    snapshot_id: requireText(value.snapshot_id, 128),
    snapshot_hash: value.snapshot_hash,
    model_id: LIQUIDITY_STRESS_MODEL_ID,
    model_version: LIQUIDITY_STRESS_MODEL_VERSION,
    parameters,
    world_id: requireText(value.world_id, 128),
    investigation_id: requireText(value.investigation_id, 128),
    requesting_human_subject: requireText(value.requesting_human_subject, 255),
    agent_run_id: requireText(value.agent_run_id, 128),
    expires_at_epoch_ms: expiresAt
  };
}

function readEnvelope(value: unknown): ExperimentApprovalEnvelope {
  const keys = [
    "approval_schema_version",
    "request_hash",
    "approved_by_subject",
    "approved_at_epoch_ms"
  ];
  if (!isRecord(value) || !hasExactKeys(value, keys) ||
      value.approval_schema_version !== EXPERIMENT_APPROVAL_ENVELOPE_SCHEMA ||
      typeof value.request_hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.request_hash) ||
      typeof value.approved_by_subject !== "string") {
    throw new AgentExperimentError("integrity_violation");
  }
  return {
    approval_schema_version: EXPERIMENT_APPROVAL_ENVELOPE_SCHEMA,
    request_hash: value.request_hash,
    approved_by_subject: requireText(value.approved_by_subject, 255),
    approved_at_epoch_ms: requireEpoch(value.approved_at_epoch_ms)
  };
}

function verifyApprovalRow(row: ApprovalRow): {
  request: ExperimentApprovalRequest;
  envelope: ExperimentApprovalEnvelope | null;
} {
  const request = readRequest(row.request);
  if (request.authorization_id !== row.authorization_id ||
      request.agent_run_id !== row.run_id ||
      request.world_id !== row.world_id ||
      request.investigation_id !== row.investigation_id ||
      request.snapshot_id !== row.snapshot_id ||
      request.requesting_human_subject !== row.requesting_human_subject ||
      requestHash(request) !== row.request_hash) {
    throw new AgentExperimentError("integrity_violation");
  }
  if (row.approval_envelope === null) {
    if (row.approval_hash !== null || row.approved_by_subject !== null || row.approved_at !== null) {
      throw new AgentExperimentError("integrity_violation");
    }
    return { request, envelope: null };
  }
  const envelope = readEnvelope(row.approval_envelope);
  if (envelope.request_hash !== row.request_hash ||
      envelope.approved_by_subject !== row.approved_by_subject ||
      envelope.approved_at_epoch_ms !== timestampEpoch(row.approved_at) ||
      approvalHash(envelope) !== row.approval_hash) {
    throw new AgentExperimentError("integrity_violation");
  }
  return { request, envelope };
}

async function inTransaction<T>(
  pool: Pool,
  action: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let open = false;
  try {
    await client.query("BEGIN");
    open = true;
    const result = await action(client);
    await client.query("COMMIT");
    open = false;
    return result;
  } catch (error) {
    if (open) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Experiment transaction and rollback both failed");
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function lockHumanMemberships(
  client: PoolClient,
  worldId: string,
  subjects: readonly string[]
): Promise<void> {
  const uniqueSubjects = [...new Set(subjects)].sort();
  const result = await client.query<{ subject: string; role: string }>(
    `SELECT u.subject, m.role
       FROM world_members m
       JOIN users u ON u.id = m.user_id
      WHERE m.world_id = $1 AND u.subject = ANY($2::text[])
      ORDER BY u.subject
      FOR SHARE OF m`,
    [worldId, uniqueSubjects]
  );
  const roles = new Map(result.rows.map((row) => [row.subject, row.role]));
  for (const subject of uniqueSubjects) {
    const role = roles.get(subject);
    if (!role) throw new AgentExperimentError("world_membership_required");
    if (role === "agent") throw new AgentExperimentError("human_actor_required");
    if (!HUMAN_WRITE_ROLES.includes(role as WorldRole) || !roleCanWriteDraft(role as WorldRole)) {
      throw new AgentExperimentError("world_write_permission_required");
    }
  }
}

async function lockRun(
  client: PoolClient,
  runId: string,
  worldId: string,
  investigationId: string,
  requester: string,
  mode: "share" | "update",
  requireActive = true
): Promise<AgentRunRow> {
  const result = await client.query<AgentRunRow>(
    `SELECT id,world_id,investigation_id,initiated_by_subject,agent_id,state
       FROM agent_runs WHERE id = $1 FOR ${mode === "share" ? "SHARE" : "UPDATE"}`,
    [runId]
  );
  const run = result.rows[0];
  if (!run || run.world_id !== worldId || run.investigation_id !== investigationId ||
      run.initiated_by_subject !== requester) {
    throw new AgentExperimentError("run_not_found");
  }
  if (requireActive && run.state !== "running") {
    throw new AgentExperimentError("run_not_active");
  }
  return run;
}

function assertGrantActive(
  grant: AgentRunGrantRow,
  run: AgentRunRow,
  now: number
): void {
  if (grant.revoked_at !== null) throw new AgentExperimentError("grant_revoked");
  const expiresAt = timestampEpoch(grant.expires_at);
  if (expiresAt === null || expiresAt <= now) throw new AgentExperimentError("grant_expired");
  if (grant.run_id !== run.id || grant.world_id !== run.world_id ||
      grant.investigation_id !== run.investigation_id ||
      grant.delegated_human_subject !== run.initiated_by_subject ||
      grant.agent_id !== run.agent_id ||
      !grant.capabilities.includes(LIQUIDITY_STRESS_CAPABILITY)) {
    throw new AgentExperimentError("grant_scope_denied");
  }
}

async function lockGrant(
  client: PoolClient,
  run: AgentRunRow,
  mode: "share" | "update"
): Promise<AgentRunGrantRow> {
  const result = await client.query<AgentRunGrantRow>(
    `SELECT * FROM agent_run_grants WHERE run_id = $1 FOR ${mode === "share" ? "SHARE" : "UPDATE"}`,
    [run.id]
  );
  const grant = result.rows[0];
  if (!grant) throw new AgentExperimentError("grant_not_found");
  return grant;
}

async function loadSnapshot(
  client: PoolClient,
  snapshotId: string,
  worldId: string,
  investigationId: string
): Promise<{ row: SnapshotRow; market: MarketInputs }> {
  const result = await client.query<SnapshotRow>(
    `SELECT id,world_id,sequence,manifest_hash,canonical_manifest
       FROM snapshots WHERE id=$1 AND world_id=$2`,
    [snapshotId, worldId]
  );
  const snapshot = result.rows[0];
  if (!snapshot) throw new AgentExperimentError("snapshot_not_found");
  if (!/^[0-9a-f]{64}$/.test(snapshot.manifest_hash) ||
      sha256Hex(canonicalJson(snapshot.canonical_manifest)) !== snapshot.manifest_hash) {
    throw new AgentExperimentError("snapshot_integrity_violation");
  }
  const investigation = await client.query<{ pool_address: string; status: string }>(
    "SELECT pool_address,status FROM investigations WHERE id=$1 AND world_id=$2",
    [investigationId, worldId]
  );
  const record = investigation.rows[0];
  if (!record) throw new AgentExperimentError("investigation_not_found");
  if (record.status === "published") throw new AgentExperimentError("world_write_permission_required");
  const manifest = snapshot.canonical_manifest;
  const input = manifest.marketInputs;
  if (!isRecord(input) || input.poolAddress !== record.pool_address ||
      typeof input.reserveUsd !== "number" || !Number.isFinite(input.reserveUsd) ||
      input.reserveUsd <= 0 ||
      typeof input.volume24hUsd !== "number" || !Number.isFinite(input.volume24hUsd) ||
      input.volume24hUsd <= 0 ||
      typeof input.observationId !== "string" ||
      typeof input.source !== "string" ||
      typeof input.retrievedAt !== "string" ||
      (input.providerObservedAt !== null && typeof input.providerObservedAt !== "string")) {
    throw new AgentExperimentError("insufficient_snapshot_data");
  }
  const sequence = Number(snapshot.sequence);
  const observationSequence = Number(input.observationSequence);
  if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(observationSequence)) {
    throw new AgentExperimentError("snapshot_integrity_violation");
  }
  return {
    row: snapshot,
    market: {
      poolAddress: record.pool_address,
      reserveUsd: input.reserveUsd,
      volume24hUsd: input.volume24hUsd,
      currency: "USD",
      observationId: input.observationId,
      observationSequence,
      source: input.source,
      retrievedAt: input.retrievedAt,
      providerObservedAt: input.providerObservedAt as string | null
    }
  };
}

async function insertEvent(
  client: PoolClient,
  input: {
    runId: string;
    aggregateType: "run_grant" | "experiment_approval";
    aggregateId: string;
    grantId?: string;
    authorizationId?: string;
    version: number;
    eventType:
      | "run_grant.created"
      | "run_grant.revoked"
      | "experiment_approval.requested"
      | "experiment_approval.approved"
      | "experiment_approval.consumed";
    actorSubject: string;
    idempotencyRef: string;
    operationHash: string;
    occurredAt: number;
    details: Record<string, unknown>;
  }
): Promise<void> {
  const eventId = crypto.randomUUID();
  const eventPayload = {
    event_id: eventId,
    run_id: input.runId,
    aggregate_type: input.aggregateType,
    aggregate_id: input.aggregateId,
    aggregate_version: input.version,
    event_type: input.eventType,
    schema_version: "mw-agent-experiment-event/v1",
    occurred_at_epoch_ms: input.occurredAt,
    actor_kind: "human",
    actor_subject: input.actorSubject,
    idempotency_ref: input.idempotencyRef,
    operation_hash: input.operationHash,
    details: input.details
  };
  await client.query(
    `INSERT INTO agent_experiment_events (
       event_id,run_id,aggregate_type,aggregate_id,grant_id,authorization_id,
       aggregate_version,event_type,schema_version,occurred_at,actor_kind,
       actor_subject,idempotency_ref,operation_hash,event_payload,payload_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'mw-agent-experiment-event/v1',
       $9,'human',$10,$11,$12,$13::jsonb,$14)`,
    [
      eventId, input.runId, input.aggregateType, input.aggregateId,
      input.grantId ?? null, input.authorizationId ?? null, input.version,
      input.eventType, new Date(input.occurredAt), input.actorSubject,
      input.idempotencyRef, input.operationHash, canonicalJsonJcs(eventPayload),
      eventHash(eventPayload)
    ]
  );
}

function preview(row: ApprovalRow): ExperimentApprovalPreview {
  const { request } = verifyApprovalRow(row);
  return {
    request,
    canonicalRequest: canonicalJsonJcs(request),
    requestHash: row.request_hash
  };
}

function executionFromRows(
  authorizationId: string,
  row: QueryResultRow
): ExperimentExecution {
  return {
    authorizationId,
    requestHash: row.authorization_request_hash,
    branch: {
      id: row.branch_id,
      worldId: row.world_id,
      snapshotId: row.snapshot_id,
      name: row.name,
      assumptionSchemaVersion: row.assumption_schema_version,
      assumptions: row.assumptions
    },
    result: {
      id: row.id,
      inputsHash: row.input_hash,
      authorizationRequestHash: row.authorization_request_hash,
      modelVersion: row.model_version,
      inputs: row.inputs,
      outputs: row.outputs
    }
  };
}

export function createAgentExperimentAuthorizationService(
  pool: Pool,
  options: { now?: Now } = {}
) {
  const now = options.now ?? Date.now;

  async function grantRun(input: {
    runId: string;
    createdBySubject: string;
    expiresAtEpochMs: number;
    idempotencyKey: string;
  }): Promise<{ id: string; runId: string; expiresAt: string; revokedAt: string | null }> {
    const runId = requireText(input.runId, 128);
    const createdBySubject = requireText(input.createdBySubject, 255);
    const expiresAtEpochMs = requireEpoch(input.expiresAtEpochMs);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);

    return inTransaction(pool, async (client) => {
      const runLookup = await client.query<AgentRunRow>(
        `SELECT id,world_id,investigation_id,initiated_by_subject,agent_id,state
           FROM agent_runs WHERE id=$1`,
        [runId]
      );
      const run = runLookup.rows[0];
      if (!run) throw new AgentExperimentError("run_not_found");
      await lockHumanMemberships(client, run.world_id, [createdBySubject, run.initiated_by_subject]);
      const lockedRun = await lockRun(
        client, runId, run.world_id, run.investigation_id, run.initiated_by_subject, "update", false
      );
      const request = {
        schema_version: "mw-agent-run-grant/v1",
        run_id: lockedRun.id,
        world_id: lockedRun.world_id,
        investigation_id: lockedRun.investigation_id,
        delegated_human_subject: lockedRun.initiated_by_subject,
        agent_id: lockedRun.agent_id,
        capabilities: [LIQUIDITY_STRESS_CAPABILITY],
        created_by_subject: createdBySubject,
        expires_at_epoch_ms: expiresAtEpochMs,
        idempotency_ref: idempotencyRef
      };
      const requestHashValue = domainHash("market-worlds:agent-run-grant-request:v1", request);
      const existing = await client.query<AgentRunGrantRow>(
        "SELECT * FROM agent_run_grants WHERE run_id=$1 FOR UPDATE",
        [lockedRun.id]
      );
      if (existing.rowCount) {
        const grant = existing.rows[0]!;
        if (grant.idempotency_ref !== idempotencyRef || grant.request_hash !== requestHashValue) {
          throw new AgentExperimentError("idempotency_conflict");
        }
        return {
          id: grant.id,
          runId: grant.run_id,
          expiresAt: rowDate(grant.expires_at).toISOString(),
          revokedAt: grant.revoked_at ? rowDate(grant.revoked_at).toISOString() : null
        };
      }
      if (lockedRun.state !== "running") throw new AgentExperimentError("run_not_active");
      const currentTime = now();
      if (expiresAtEpochMs <= currentTime) throw new AgentExperimentError("invalid_input");
      const grantId = crypto.randomUUID();
      await client.query(
        `INSERT INTO agent_run_grants (
           id,run_id,world_id,investigation_id,delegated_human_subject,agent_id,
           capabilities,created_by_subject,created_at,expires_at,schema_version,
           idempotency_ref,request_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'mw-agent-run-grant/v1',$11,$12)`,
        [
          grantId, lockedRun.id, lockedRun.world_id, lockedRun.investigation_id,
          lockedRun.initiated_by_subject, lockedRun.agent_id,
          [LIQUIDITY_STRESS_CAPABILITY], createdBySubject, new Date(currentTime),
          new Date(expiresAtEpochMs), idempotencyRef, requestHashValue
        ]
      );
      await insertEvent(client, {
        runId: lockedRun.id,
        aggregateType: "run_grant",
        aggregateId: grantId,
        grantId,
        version: 1,
        eventType: "run_grant.created",
        actorSubject: createdBySubject,
        idempotencyRef,
        operationHash: requestHashValue,
        occurredAt: currentTime,
        details: { expires_at_epoch_ms: expiresAtEpochMs, capabilities: [LIQUIDITY_STRESS_CAPABILITY] }
      });
      return {
        id: grantId,
        runId: lockedRun.id,
        expiresAt: new Date(expiresAtEpochMs).toISOString(),
        revokedAt: null
      };
    });
  }

  async function revokeRunGrant(input: {
    grantId: string;
    revokedBySubject: string;
    idempotencyKey: string;
  }): Promise<{ id: string; revokedAt: string }> {
    const grantId = requireText(input.grantId, 128);
    const revokedBySubject = requireText(input.revokedBySubject, 255);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const lookup = await client.query<AgentRunGrantRow>(
        "SELECT * FROM agent_run_grants WHERE id=$1",
        [grantId]
      );
      const found = lookup.rows[0];
      if (!found) throw new AgentExperimentError("grant_not_found");
      await lockHumanMemberships(client, found.world_id, [revokedBySubject]);
      const grant = await lockGrant(
        client,
        {
          id: found.run_id,
          world_id: found.world_id,
          investigation_id: found.investigation_id,
          initiated_by_subject: found.delegated_human_subject,
          agent_id: found.agent_id,
          state: "running"
        },
        "update"
      );
      if (grant.id !== grantId) throw new AgentExperimentError("grant_not_found");
      const operationHash = domainHash(
        "market-worlds:agent-run-grant-revocation:v1",
        { grant_id: grant.id, run_id: grant.run_id, revoked_by_subject: revokedBySubject }
      );
      if (grant.revoked_at !== null) {
        const prior = await client.query(
          `SELECT 1 FROM agent_experiment_events
            WHERE aggregate_type='run_grant' AND aggregate_id=$1
              AND event_type='run_grant.revoked' AND idempotency_ref=$2
              AND operation_hash=$3`,
          [grant.id, idempotencyRef, operationHash]
        );
        if (!prior.rowCount) throw new AgentExperimentError("grant_revoked");
        return { id: grant.id, revokedAt: rowDate(grant.revoked_at).toISOString() };
      }
      const currentTime = now();
      const revokedAt = new Date(currentTime);
      await client.query(
        `UPDATE agent_run_grants
            SET revoked_at=$2, projection_version=projection_version+1
          WHERE id=$1 AND revoked_at IS NULL`,
        [grant.id, revokedAt]
      );
      await insertEvent(client, {
        runId: grant.run_id,
        aggregateType: "run_grant",
        aggregateId: grant.id,
        grantId: grant.id,
        version: Number(grant.projection_version) + 1,
        eventType: "run_grant.revoked",
        actorSubject: revokedBySubject,
        idempotencyRef,
        operationHash,
        occurredAt: currentTime,
        details: { revoked_at_epoch_ms: currentTime }
      });
      return { id: grant.id, revokedAt: revokedAt.toISOString() };
    });
  }

  async function listEligibleRuns(input: {
    worldId: string;
    investigationId: string;
    subject: string;
  }): Promise<EligibleExperimentRun[]> {
    const worldId = requireText(input.worldId, 128);
    const investigationId = requireText(input.investigationId, 128);
    const subject = requireText(input.subject, 255);
    return inTransaction(pool, async (client) => {
      await lockHumanMemberships(client, worldId, [subject]);
      const result = await client.query<{
        id: string;
        agent_id: string;
        grant_expires_at: Date | string;
      }>(
        `SELECT r.id,r.agent_id,g.expires_at AS grant_expires_at
           FROM agent_runs r
           JOIN agent_run_grants g ON g.run_id=r.id
          WHERE r.world_id=$1 AND r.investigation_id=$2
            AND r.initiated_by_subject=$3 AND r.state='running'
            AND g.revoked_at IS NULL AND g.expires_at > $4
            AND $5 = ANY(g.capabilities)
          ORDER BY r.created_at DESC,r.id`,
        [
          worldId, investigationId, subject, new Date(now()),
          LIQUIDITY_STRESS_CAPABILITY
        ]
      );
      return result.rows.map((row) => ({
        id: row.id,
        agentId: row.agent_id,
        grantExpiresAt: rowDate(row.grant_expires_at).toISOString()
      }));
    });
  }

  async function createApprovalRequest(input: {
    worldId: string;
    investigationId: string;
    snapshotId: string;
    agentRunId: string;
    parameters: unknown;
    requestingHumanSubject: string;
    idempotencyKey: string;
  }): Promise<ExperimentApprovalPreview> {
    const worldId = requireText(input.worldId, 128);
    const investigationId = requireText(input.investigationId, 128);
    const snapshotId = requireText(input.snapshotId, 128);
    const agentRunId = requireText(input.agentRunId, 128);
    const requester = requireText(input.requestingHumanSubject, 255);
    const parameters = validateParameters(input.parameters);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    const inputHash = domainHash("market-worlds:experiment-approval-input:v1", {
      snapshot_id: snapshotId,
      model_id: LIQUIDITY_STRESS_MODEL_ID,
      model_version: LIQUIDITY_STRESS_MODEL_VERSION,
      parameters,
      world_id: worldId,
      investigation_id: investigationId,
      requesting_human_subject: requester,
      agent_run_id: agentRunId
    });
    return inTransaction(pool, async (client) => {
      await lockHumanMemberships(client, worldId, [requester]);
      const run = await lockRun(
        client, agentRunId, worldId, investigationId, requester, "share", false
      );
      const grant = await lockGrant(client, run, "share");
      const existing = await client.query<ApprovalRow>(
        `SELECT * FROM agent_experiment_approvals
          WHERE run_id=$1 AND requesting_human_subject=$2 AND idempotency_ref=$3
          FOR UPDATE`,
        [run.id, requester, idempotencyRef]
      );
      if (existing.rowCount) {
        const row = existing.rows[0]!;
        if (row.request_input_hash !== inputHash) {
          throw new AgentExperimentError("idempotency_conflict");
        }
        return preview(row);
      }
      const currentTime = now();
      if (run.state !== "running") throw new AgentExperimentError("run_not_active");
      assertGrantActive(grant, run, currentTime);
      const { row: snapshot } = await loadSnapshot(
        client, snapshotId, worldId, investigationId
      );
      const authorizationId = crypto.randomUUID();
      const request: ExperimentApprovalRequest = {
        schema_version: EXPERIMENT_APPROVAL_REQUEST_SCHEMA,
        authorization_id: authorizationId,
        snapshot_id: snapshot.id,
        snapshot_hash: snapshot.manifest_hash,
        model_id: LIQUIDITY_STRESS_MODEL_ID,
        model_version: LIQUIDITY_STRESS_MODEL_VERSION,
        parameters,
        world_id: worldId,
        investigation_id: investigationId,
        requesting_human_subject: requester,
        agent_run_id: run.id,
        expires_at_epoch_ms: currentTime + EXPERIMENT_APPROVAL_LIFETIME_MS
      };
      const calculatedRequestHash = requestHash(request);
      const result = await client.query<ApprovalRow>(
        `INSERT INTO agent_experiment_approvals (
           authorization_id,run_id,world_id,investigation_id,snapshot_id,
           requesting_human_subject,idempotency_ref,request_input_hash,request,
           request_hash,schema_version,created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,
           'mw-experiment-approval-request/v1',$11)
         ON CONFLICT (run_id,requesting_human_subject,idempotency_ref) DO NOTHING
         RETURNING *`,
        [
          authorizationId, run.id, worldId, investigationId, snapshotId,
          requester, idempotencyRef, inputHash, canonicalJsonJcs(request),
          calculatedRequestHash, new Date(currentTime)
        ]
      );
      if (!result.rowCount) {
        const raced = await client.query<ApprovalRow>(
          `SELECT * FROM agent_experiment_approvals
            WHERE run_id=$1 AND requesting_human_subject=$2 AND idempotency_ref=$3
            FOR UPDATE`,
          [run.id, requester, idempotencyRef]
        );
        const row = raced.rows[0];
        if (!row) throw new AgentExperimentError("idempotency_conflict");
        if (row.request_input_hash !== inputHash) {
          throw new AgentExperimentError("idempotency_conflict");
        }
        return preview(row);
      }
      const row = result.rows[0]!;
      await insertEvent(client, {
        runId: run.id,
        aggregateType: "experiment_approval",
        aggregateId: authorizationId,
        authorizationId,
        version: 1,
        eventType: "experiment_approval.requested",
        actorSubject: requester,
        idempotencyRef,
        operationHash: calculatedRequestHash,
        occurredAt: currentTime,
        details: { request_hash: calculatedRequestHash }
      });
      return preview(row);
    });
  }

  async function approve(input: {
    authorizationId: string;
    approvedBySubject: string;
  }): Promise<{ envelope: ExperimentApprovalEnvelope; approvalHash: string }> {
    const authorizationId = requireText(input.authorizationId, 128);
    const approvedBySubject = requireText(input.approvedBySubject, 255);
    return inTransaction(pool, async (client) => {
      const lookup = await client.query<ApprovalRow>(
        "SELECT * FROM agent_experiment_approvals WHERE authorization_id=$1",
        [authorizationId]
      );
      const existing = lookup.rows[0];
      if (!existing) throw new AgentExperimentError("request_not_found");
      await lockHumanMemberships(
        client, existing.world_id, [existing.requesting_human_subject, approvedBySubject]
      );
      const run = await lockRun(
        client, existing.run_id, existing.world_id, existing.investigation_id,
        existing.requesting_human_subject, "share"
      );
      const grant = await lockGrant(client, run, "share");
      const locked = await client.query<ApprovalRow>(
        "SELECT * FROM agent_experiment_approvals WHERE authorization_id=$1 FOR UPDATE",
        [authorizationId]
      );
      const row = locked.rows[0];
      if (!row) throw new AgentExperimentError("request_not_found");
      const { request, envelope } = verifyApprovalRow(row);
      const currentTime = now();
      assertGrantActive(grant, run, currentTime);
      if (request.expires_at_epoch_ms <= currentTime) {
        throw new AgentExperimentError("request_expired");
      }
      if (envelope) {
        if (envelope.approved_by_subject !== approvedBySubject) {
          throw new AgentExperimentError("approval_already_recorded");
        }
        return { envelope, approvalHash: row.approval_hash! };
      }
      const newEnvelope: ExperimentApprovalEnvelope = {
        approval_schema_version: EXPERIMENT_APPROVAL_ENVELOPE_SCHEMA,
        request_hash: row.request_hash,
        approved_by_subject: approvedBySubject,
        approved_at_epoch_ms: currentTime
      };
      const calculatedApprovalHash = approvalHash(newEnvelope);
      const envelopeJson = canonicalJsonJcs(newEnvelope);
      await client.query(
        `UPDATE agent_experiment_approvals
            SET approval_envelope=$2::jsonb,approval_hash=$3,
                approved_by_subject=$4,approved_at=$5,projection_version=2
          WHERE authorization_id=$1 AND approval_envelope IS NULL`,
        [
          authorizationId, envelopeJson, calculatedApprovalHash,
          approvedBySubject, new Date(currentTime)
        ]
      );
      const idempotencyRef = sha256Hex(`approve:${authorizationId}:${approvedBySubject}`);
      await insertEvent(client, {
        runId: run.id,
        aggregateType: "experiment_approval",
        aggregateId: authorizationId,
        authorizationId,
        version: 2,
        eventType: "experiment_approval.approved",
        actorSubject: approvedBySubject,
        idempotencyRef,
        operationHash: calculatedApprovalHash,
        occurredAt: currentTime,
        details: { approval_hash: calculatedApprovalHash }
      });
      return { envelope: newEnvelope, approvalHash: calculatedApprovalHash };
    });
  }

  async function execute(input: {
    authorizationId: string;
    requestHash: string;
    executingHumanSubject: string;
  }): Promise<ExperimentExecution> {
    const authorizationId = requireText(input.authorizationId, 128);
    const submittedHash = requireText(input.requestHash, 64);
    if (!/^[0-9a-f]{64}$/.test(submittedHash)) {
      throw new AgentExperimentError("invalid_input");
    }
    const executingHumanSubject = requireText(input.executingHumanSubject, 255);
    return inTransaction(pool, async (client) => {
      const lookup = await client.query<ApprovalRow>(
        "SELECT * FROM agent_experiment_approvals WHERE authorization_id=$1",
        [authorizationId]
      );
      const existing = lookup.rows[0];
      if (!existing) throw new AgentExperimentError("request_not_found");
      await lockHumanMemberships(
        client,
        existing.world_id,
        [
          existing.requesting_human_subject,
          ...(existing.approved_by_subject ? [existing.approved_by_subject] : []),
          executingHumanSubject
        ]
      );
      const run = await lockRun(
        client, existing.run_id, existing.world_id, existing.investigation_id,
        existing.requesting_human_subject, "share", false
      );
      const grant = await lockGrant(client, run, "share");
      const locked = await client.query<ApprovalRow>(
        "SELECT * FROM agent_experiment_approvals WHERE authorization_id=$1 FOR UPDATE",
        [authorizationId]
      );
      const row = locked.rows[0];
      if (!row) throw new AgentExperimentError("request_not_found");
      const { request, envelope } = verifyApprovalRow(row);
      if (row.request_hash !== submittedHash) {
        throw new AgentExperimentError("request_hash_mismatch");
      }
      if (!envelope) throw new AgentExperimentError("approval_required");
      if (envelope.approved_by_subject !== executingHumanSubject) {
        throw new AgentExperimentError("approval_actor_mismatch");
      }
      if (row.consumed_at !== null) {
        const prior = await client.query(
          `SELECT r.id,r.branch_id,r.model_version,r.input_hash,r.authorization_request_hash,
                  r.inputs,r.outputs,b.world_id,b.snapshot_id,b.name,b.assumption_schema_version,
                  b.assumptions
             FROM experiment_runs r
             JOIN branches b ON b.id=r.branch_id
            WHERE r.authorization_id=$1`,
          [authorizationId]
        );
        const execution = prior.rows[0];
        if (!execution || execution.authorization_request_hash !== row.request_hash) {
          throw new AgentExperimentError("integrity_violation");
        }
        return executionFromRows(authorizationId, execution);
      }
      if (run.state !== "running") throw new AgentExperimentError("run_not_active");
      const currentTime = now();
      if (request.expires_at_epoch_ms <= currentTime) {
        throw new AgentExperimentError("request_expired");
      }
      assertGrantActive(grant, run, currentTime);
      if (grant.id.length === 0) throw new AgentExperimentError("integrity_violation");
      const { row: snapshot, market } = await loadSnapshot(
        client, request.snapshot_id, request.world_id, request.investigation_id
      );
      if (snapshot.manifest_hash !== request.snapshot_hash) {
        throw new AgentExperimentError("snapshot_integrity_violation");
      }
      const assumptions = request.parameters;
      const branchId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const branchName = `Liquidity stress ${assumptions.reserveHaircutPercent}%`;
      const branchAssumptions = { reserveHaircutPercent: assumptions.reserveHaircutPercent };
      const inputs = {
        reserveHaircutPercent: assumptions.reserveHaircutPercent,
        assumptionSchemaVersion: LIQUIDITY_STRESS_PARAMETER_SCHEMA,
        snapshotId: snapshot.id,
        snapshotSequence: Number(snapshot.sequence),
        snapshotHash: snapshot.manifest_hash,
        market,
        modelVersion: LIQUIDITY_STRESS_MODEL_VERSION
      };
      const outputs = runLiquidityStress(market, assumptions.reserveHaircutPercent);
      const inputsHash = sha256Hex(canonicalJson(inputs));

      const consumed = await client.query(
        `UPDATE agent_experiment_approvals
            SET consumed_at=$2,projection_version=3
          WHERE authorization_id=$1 AND consumed_at IS NULL`,
        [authorizationId, new Date(currentTime)]
      );
      if (consumed.rowCount !== 1) throw new AgentExperimentError("integrity_violation");
      await client.query(
        `INSERT INTO branches (
           id,world_id,snapshot_id,name,assumptions,assumption_schema_version
         ) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
        [
          branchId, request.world_id, snapshot.id, branchName,
          canonicalJsonJcs(branchAssumptions), LIQUIDITY_STRESS_PARAMETER_SCHEMA
        ]
      );
      await client.query(
        `INSERT INTO experiment_runs (
           id,branch_id,model_version,input_hash,inputs,outputs,status,
           authorization_id,authorization_request_hash
         ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,'completed',$7,$8)`,
        [
          runId, branchId, LIQUIDITY_STRESS_MODEL_VERSION, inputsHash,
          canonicalJsonJcs(inputs), canonicalJsonJcs(outputs),
          authorizationId, row.request_hash
        ]
      );
      await insertEvent(client, {
        runId: run.id,
        aggregateType: "experiment_approval",
        aggregateId: authorizationId,
        authorizationId,
        version: 3,
        eventType: "experiment_approval.consumed",
        actorSubject: executingHumanSubject,
        idempotencyRef: sha256Hex(`execute:${authorizationId}:${row.request_hash}`),
        operationHash: row.request_hash,
        occurredAt: currentTime,
        details: {
          experiment_run_id: runId,
          branch_id: branchId,
          input_hash: inputsHash
        }
      });
      return {
        authorizationId,
        requestHash: row.request_hash,
        branch: {
          id: branchId,
          worldId: request.world_id,
          snapshotId: snapshot.id,
          name: branchName,
          assumptionSchemaVersion: LIQUIDITY_STRESS_PARAMETER_SCHEMA,
          assumptions: branchAssumptions
        },
        result: {
          id: runId,
          inputsHash,
          authorizationRequestHash: row.request_hash,
          modelVersion: LIQUIDITY_STRESS_MODEL_VERSION,
          inputs,
          outputs
        }
      };
    });
  }

  return {
    grantRun,
    revokeRunGrant,
    listEligibleRuns,
    createApprovalRequest,
    approve,
    execute
  };
}
