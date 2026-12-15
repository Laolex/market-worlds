import crypto from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { hashCanonicalJson, hashIdempotencyKey } from "./agent-audit-canonical.ts";
import type { WorldRole } from "./collaboration-security.ts";

const RUN_SCHEMA = "mw-agent-run/v1";
const STAGE_SCHEMA = "mw-agent-stage/v1";
const TOOL_SCHEMA = "mw-agent-tool-invocation/v1";
const HOLD_SCHEMA = "mw-agent-audit-hold/v1";
const HOLD_RELEASE_SCHEMA = "mw-agent-audit-hold-release/v1";
const EVENT_SCHEMA = "mw-agent-audit-event/v1";
const SAFE_CODE = /^[a-z][a-z0-9_]{0,79}$/;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,254}$/;
const HASH = /^[0-9a-f]{64}$/;

export type RunState = "pending" | "running" | "completed" | "failed" | "cancelled";
export type StageState = RunState;
export type InvocationState = "running" | "denied" | "succeeded" | "failed" | "cancelled";
export type AuditActor =
  | { kind: "human"; subject: string }
  | { kind: "agent"; subject: string; agentId: string }
  | { kind: "security_operator"; subject: string };

export type AgentRunRow = QueryResultRow & {
  id: string;
  world_id: string;
  investigation_id: string;
  initiated_by_subject: string;
  agent_id: string;
  actor_kind: "agent";
  workflow_version: string;
  capability_profile_ref: string;
  schema_version: string;
  state: RunState;
  created_at: Date;
  started_at: Date | null;
  terminal_at: Date | null;
  retention_expires_at: Date | null;
  termination_reason: string | null;
  safe_error_code: string | null;
  idempotency_ref: string;
  request_hash: string;
  projection_version: number;
};

export type AgentStageRow = QueryResultRow & {
  id: string;
  run_id: string;
  stage_sequence: number;
  stage_type: string;
  agent_id: string;
  config_version: string;
  schema_version: string;
  state: StageState;
  created_at: Date;
  started_at: Date | null;
  terminal_at: Date | null;
  termination_reason: string | null;
  safe_error_code: string | null;
  input_hash: string;
  output_hash: string | null;
  idempotency_ref: string;
  request_hash: string;
  projection_version: number;
};

export type AgentToolInvocationRow = QueryResultRow & {
  id: string;
  run_id: string;
  stage_id: string;
  world_id: string;
  investigation_id: string;
  initiated_by_subject: string;
  executing_agent_id: string;
  stage_type: string;
  actor_kind: "agent";
  tool_identifier: string;
  tool_catalog_version: string;
  capability_requested: string;
  grant_ref: string | null;
  authorization_outcome: "allowed" | "denied";
  state: InvocationState;
  schema_version: string;
  input_hash: string;
  output_hash: string | null;
  idempotency_ref: string;
  request_hash: string;
  started_at: Date;
  terminal_at: Date | null;
  duration_ms: string | null;
  safe_error_code: string | null;
  projection_version: number;
};

export type AgentAuditEventRow = QueryResultRow & {
  event_sequence: string;
  event_id: string;
  run_id: string;
  aggregate_type: "run" | "stage" | "tool_invocation" | "legal_hold";
  aggregate_id: string;
  stage_id: string | null;
  tool_invocation_id: string | null;
  hold_id: string | null;
  aggregate_version: number | null;
  event_type: string;
  schema_version: string;
  occurred_at: Date;
  actor_kind: AuditActor["kind"];
  actor_subject: string;
  actor_agent_id: string | null;
  idempotency_ref: string | null;
  operation_hash: string | null;
  event_payload: unknown;
  payload_hash: string;
};

export type AgentAuditHoldRow = QueryResultRow & {
  id: string;
  run_id: string;
  target_type: "run" | "stage" | "tool_invocation";
  stage_id: string | null;
  tool_invocation_id: string | null;
  owner_subject: string;
  reason: string;
  created_at: Date;
  review_at: Date;
  schema_version: string;
  idempotency_ref: string;
  request_hash: string;
};

export type AgentAuditHoldReleaseRow = QueryResultRow & {
  hold_id: string;
  run_id: string;
  released_by_subject: string;
  release_reason: string;
  released_at: Date;
  schema_version: string;
  idempotency_ref: string;
  request_hash: string;
};

export type AgentAuditErrorCode =
  | "invalid_input"
  | "run_not_found"
  | "stage_not_found"
  | "invocation_not_found"
  | "hold_not_found"
  | "scope_denied"
  | "audit_access_denied"
  | "idempotency_conflict"
  | "invalid_transition"
  | "invalid_actor"
  | "integrity_violation";

export class AgentAuditError extends Error {
  constructor(readonly code: AgentAuditErrorCode, message: string) {
    super(message);
    this.name = "AgentAuditError";
  }
}

export type CreateRunInput = {
  worldId: string;
  investigationId: string;
  initiatedBySubject: string;
  agentId: string;
  workflowVersion: string;
  capabilityProfileRef: string;
  idempotencyKey: string;
};

export type CreateStageInput = {
  runId: string;
  stageSequence: number;
  stageType: string;
  agentId: string;
  configVersion: string;
  input: unknown;
  idempotencyKey: string;
  actor: AuditActor;
};

export type CorrectAuditEventInput = {
  eventId: string;
  reason: string;
  correction: unknown;
  idempotencyKey: string;
  actor: AuditActor;
};

export type TransitionAction = "start" | "complete" | "fail" | "cancel";

export type TransitionRunInput = {
  runId: string;
  action: TransitionAction;
  idempotencyKey: string;
  actor: AuditActor;
  terminationReason?: string;
  safeErrorCode?: string;
};

export type TransitionStageInput = {
  stageId: string;
  action: TransitionAction;
  idempotencyKey: string;
  actor: AuditActor;
  output?: unknown;
  terminationReason?: string;
  safeErrorCode?: string;
};

export type RecordToolAttemptInput = {
  stageId: string;
  toolIdentifier: string;
  toolCatalogVersion: string;
  capabilityRequested: string;
  grantRef?: string | null;
  authorizationOutcome: "allowed" | "denied";
  input: unknown;
  idempotencyKey: string;
  actor: AuditActor;
  denialCode?: string;
};

export type FinishToolInvocationInput = {
  invocationId: string;
  action: "succeed" | "fail" | "cancel";
  idempotencyKey: string;
  actor: AuditActor;
  output?: unknown;
  safeErrorCode?: string;
};

export type PlaceAuditHoldInput = {
  runId: string;
  targetType: "run" | "stage" | "tool_invocation";
  stageId?: string | null;
  toolInvocationId?: string | null;
  ownerSubject: string;
  reason: string;
  reviewAt: Date;
  idempotencyKey: string;
  actor: AuditActor;
};

export type ReleaseAuditHoldInput = {
  holdId: string;
  releasedBySubject: string;
  reason: string;
  idempotencyKey: string;
  actor: AuditActor;
};

export type ExpiryTarget =
  | { type: "run"; id: string }
  | { type: "stage"; id: string }
  | { type: "tool_invocation"; id: string };

export type ExpiryEligibility = {
  target: ExpiryTarget;
  terminal: boolean;
  retentionExpiresAt: Date | null;
  held: boolean;
  eligible: boolean;
};

type EventAggregate = {
  type: AgentAuditEventRow["aggregate_type"];
  id: string;
  runId: string;
  stageId?: string | null;
  invocationId?: string | null;
  holdId?: string | null;
  version: number | null;
};

type SecurityAuditAuthorizer = (
  subject: string,
  worldId: string,
  reason: string
) => Promise<boolean>;
type SecurityOperationsAuthorizer = (
  subject: string,
  action: "place_hold" | "release_hold" | "correct_audit",
  runId: string
) => Promise<boolean>;

const now = async (client: PoolClient): Promise<Date> =>
  (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;

function invalid(message: string): never {
  throw new AgentAuditError("invalid_input", message);
}

function requireText(value: string, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maxLength) {
    invalid(`${label} must contain between 1 and ${maxLength} characters`);
  }
  return value;
}

function requireId(value: string, label: string): string {
  requireText(value, label, 255);
  if (!SAFE_ID.test(value)) invalid(`${label} has an invalid format`);
  return value;
}

function requireSafeCode(value: string | undefined, label: string): string {
  if (typeof value !== "string" || !SAFE_CODE.test(value)) invalid(`${label} must be a safe error code`);
  return value;
}

function requireDate(value: Date, label: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) invalid(`${label} must be a valid date`);
  return value;
}

function requireActor(actor: AuditActor): void {
  requireText(actor.subject, "Actor subject", 255);
  if (actor.kind === "agent") {
    requireId(actor.agentId, "Agent ID");
    if (actor.subject !== actor.agentId) invalid("Agent actor subject must equal its agent ID");
  }
}

function assertHash(expected: string, payload: unknown, label: string): void {
  if (!HASH.test(expected) || hashCanonicalJson(payload) !== expected) {
    throw new AgentAuditError("integrity_violation", `${label} hash verification failed`);
  }
}

function runRequestPayload(run: Pick<AgentRunRow,
  "schema_version" | "world_id" | "investigation_id" | "initiated_by_subject" | "agent_id" |
  "workflow_version" | "capability_profile_ref" | "idempotency_ref">): object {
  return {
    schema_version: run.schema_version,
    world_id: run.world_id,
    investigation_id: run.investigation_id,
    initiated_by_subject: run.initiated_by_subject,
    agent_id: run.agent_id,
    actor_kind: "agent",
    workflow_version: run.workflow_version,
    capability_profile_ref: run.capability_profile_ref,
    idempotency_ref: run.idempotency_ref
  };
}

function stageRequestPayload(stage: Pick<AgentStageRow,
  "schema_version" | "run_id" | "stage_sequence" | "stage_type" | "agent_id" |
  "config_version" | "input_hash" | "idempotency_ref">): object {
  return {
    schema_version: stage.schema_version,
    run_id: stage.run_id,
    stage_sequence: stage.stage_sequence,
    stage_type: stage.stage_type,
    agent_id: stage.agent_id,
    config_version: stage.config_version,
    input_hash: stage.input_hash,
    idempotency_ref: stage.idempotency_ref
  };
}

function holdRequestPayload(hold: Pick<AgentAuditHoldRow,
  "schema_version" | "run_id" | "target_type" | "stage_id" | "tool_invocation_id" |
  "owner_subject" | "reason" | "review_at" | "idempotency_ref">): object {
  return {
    schema_version: hold.schema_version,
    run_id: hold.run_id,
    target_type: hold.target_type,
    stage_id: hold.stage_id,
    tool_invocation_id: hold.tool_invocation_id,
    owner_subject: hold.owner_subject,
    reason: hold.reason,
    review_at: hold.review_at.toISOString(),
    idempotency_ref: hold.idempotency_ref
  };
}

function releaseRequestPayload(release: Pick<AgentAuditHoldReleaseRow,
  "schema_version" | "hold_id" | "run_id" | "released_by_subject" |
  "release_reason" | "idempotency_ref">): object {
  return {
    schema_version: release.schema_version,
    hold_id: release.hold_id,
    run_id: release.run_id,
    released_by_subject: release.released_by_subject,
    release_reason: release.release_reason,
    idempotency_ref: release.idempotency_ref
  };
}

function invocationRequestPayload(invocation: Pick<AgentToolInvocationRow,
  "schema_version" | "run_id" | "stage_id" | "world_id" | "investigation_id" |
  "initiated_by_subject" | "executing_agent_id" | "stage_type" | "tool_identifier" |
  "tool_catalog_version" | "capability_requested" | "grant_ref" | "authorization_outcome" |
  "input_hash" | "idempotency_ref">): object {
  return {
    schema_version: invocation.schema_version,
    run_id: invocation.run_id,
    stage_id: invocation.stage_id,
    world_id: invocation.world_id,
    investigation_id: invocation.investigation_id,
    initiated_by_subject: invocation.initiated_by_subject,
    executing_agent_id: invocation.executing_agent_id,
    stage_type: invocation.stage_type,
    actor_kind: "agent",
    tool_identifier: invocation.tool_identifier,
    tool_catalog_version: invocation.tool_catalog_version,
    capability_requested: invocation.capability_requested,
    grant_ref: invocation.grant_ref,
    authorization_outcome: invocation.authorization_outcome,
    input_hash: invocation.input_hash,
    idempotency_ref: invocation.idempotency_ref
  };
}

function eventPayload(
  eventId: string,
  eventType: string,
  aggregate: EventAggregate,
  actor: AuditActor,
  occurredAt: Date,
  idempotencyRef: string | null,
  operationHash: string | null,
  details: Record<string, unknown>
): object {
  return {
    schema_version: EVENT_SCHEMA,
    event_id: eventId,
    event_type: eventType,
    aggregate_type: aggregate.type,
    aggregate_id: aggregate.id,
    aggregate_version: aggregate.version,
    idempotency_ref: idempotencyRef,
    operation_hash: operationHash,
    run_id: aggregate.runId,
    stage_id: aggregate.stageId ?? null,
    tool_invocation_id: aggregate.invocationId ?? null,
    hold_id: aggregate.holdId ?? null,
    occurred_at: occurredAt.toISOString(),
    actor: {
      kind: actor.kind,
      subject: actor.subject,
      agent_id: actor.kind === "agent" ? actor.agentId : null
    },
    details
  };
}

async function insertEvent(
  client: PoolClient,
  input: {
    aggregate: EventAggregate;
    eventType: string;
    actor: AuditActor;
    occurredAt: Date;
    idempotencyRef?: string | null;
    operationHash?: string | null;
    details: Record<string, unknown>;
  }
): Promise<AgentAuditEventRow> {
  const eventId = crypto.randomUUID();
  const payload = eventPayload(
    eventId,
    input.eventType,
    input.aggregate,
    input.actor,
    input.occurredAt,
    input.idempotencyRef ?? null,
    input.operationHash ?? null,
    input.details
  );
  const payloadHash = hashCanonicalJson(payload);
  const result = await client.query<AgentAuditEventRow>(
    `INSERT INTO agent_audit_events (
       event_id, run_id, aggregate_type, aggregate_id, stage_id, tool_invocation_id, hold_id,
       aggregate_version, event_type, schema_version, occurred_at, actor_kind, actor_subject,
       actor_agent_id, idempotency_ref, operation_hash, event_payload, payload_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING *`,
    [
      eventId, input.aggregate.runId, input.aggregate.type, input.aggregate.id,
      input.aggregate.stageId ?? null, input.aggregate.invocationId ?? null, input.aggregate.holdId ?? null,
      input.aggregate.version, input.eventType, EVENT_SCHEMA, input.occurredAt, input.actor.kind,
      input.actor.subject, input.actor.kind === "agent" ? input.actor.agentId : null,
      input.idempotencyRef ?? null, input.operationHash ?? null, payload, payloadHash
    ]
  );
  return result.rows[0]!;
}

async function existingOperation(
  client: PoolClient,
  type: EventAggregate["type"],
  id: string,
  idempotencyRef: string,
  operationHash: string
): Promise<boolean> {
  const result = await client.query<{ operation_hash: string }>(
    `SELECT operation_hash FROM agent_audit_events
     WHERE aggregate_type = $1 AND aggregate_id = $2 AND idempotency_ref = $3`,
    [type, id, idempotencyRef]
  );
  if (result.rowCount === 0) return false;
  if (result.rows[0]!.operation_hash !== operationHash) {
    throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different operation");
  }
  return true;
}

function stateForLifecycleEvent(type: EventAggregate["type"], eventType: string): string | null {
  const states: Record<string, string> = {
    "run.created": "pending",
    "run.started": "running",
    "run.completed": "completed",
    "run.failed": "failed",
    "run.cancelled": "cancelled",
    "stage.created": "pending",
    "stage.started": "running",
    "stage.completed": "completed",
    "stage.failed": "failed",
    "stage.cancelled": "cancelled",
    "tool.started": "running",
    "tool.denied": "denied",
    "tool.succeeded": "succeeded",
    "tool.failed": "failed",
    "tool.cancelled": "cancelled"
  };
  if (eventType === "audit.accessed" || eventType === "audit.corrected") return null;
  const prefix = type === "tool_invocation" ? "tool." : `${type}.`;
  if (!eventType.startsWith(prefix) || !(eventType in states)) {
    throw new AgentAuditError("integrity_violation", `Unexpected ${type} event type ${eventType}`);
  }
  return states[eventType]!;
}

async function verifyAggregateProjection(
  client: PoolClient,
  type: EventAggregate["type"],
  id: string,
  state: string,
  projectionVersion: number
): Promise<void> {
  const result = await client.query<AgentAuditEventRow>(
    `SELECT * FROM agent_audit_events
      WHERE aggregate_type = $1 AND aggregate_id = $2
      ORDER BY event_sequence`,
    [type, id]
  );
  const lifecycleEvents = result.rows.filter((event) => {
    verifyEvent(event);
    return stateForLifecycleEvent(type, event.event_type) !== null;
  });
  if (lifecycleEvents.length === 0) {
    throw new AgentAuditError("integrity_violation", `${type} ${id} has no lifecycle events`);
  }
  let latestState: string | null = null;
  lifecycleEvents.forEach((event, index) => {
    if (event.aggregate_version !== index + 1) {
      throw new AgentAuditError("integrity_violation", `${type} ${id} has a discontinuous event version`);
    }
    latestState = stateForLifecycleEvent(type, event.event_type);
  });
  const latest = lifecycleEvents[lifecycleEvents.length - 1]!;
  if (latest.aggregate_version !== projectionVersion || latestState !== state) {
    throw new AgentAuditError("integrity_violation", `${type} ${id} projection does not match its event history`);
  }
}

async function requireRun(client: PoolClient, id: string, lock = false): Promise<AgentRunRow> {
  const result = await client.query<AgentRunRow>(
    `SELECT * FROM agent_runs WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [id]
  );
  const run = result.rows[0];
  if (!run) throw new AgentAuditError("run_not_found", "Agent run was not found");
  assertHash(run.request_hash, runRequestPayload(run), "Run request");
  await verifyAggregateProjection(client, "run", run.id, run.state, run.projection_version);
  return run;
}

async function requireStage(client: PoolClient, id: string, lock = false): Promise<AgentStageRow> {
  const result = await client.query<AgentStageRow>(
    `SELECT * FROM agent_stages WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [id]
  );
  const stage = result.rows[0];
  if (!stage) throw new AgentAuditError("stage_not_found", "Agent stage was not found");
  assertHash(stage.request_hash, stageRequestPayload(stage), "Stage request");
  await verifyAggregateProjection(client, "stage", stage.id, stage.state, stage.projection_version);
  return stage;
}

async function requireInvocation(client: PoolClient, id: string, lock = false): Promise<AgentToolInvocationRow> {
  const result = await client.query<AgentToolInvocationRow>(
    `SELECT * FROM agent_tool_invocations WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [id]
  );
  const invocation = result.rows[0];
  if (!invocation) throw new AgentAuditError("invocation_not_found", "Tool invocation was not found");
  assertHash(invocation.request_hash, invocationRequestPayload(invocation), "Tool invocation request");
  await verifyAggregateProjection(client, "tool_invocation", invocation.id, invocation.state, invocation.projection_version);
  return invocation;
}

async function assertInitiatorScope(
  client: PoolClient,
  worldId: string,
  investigationId: string,
  subject: string
): Promise<WorldRole> {
  const result = await client.query<{ role: string }>(
    `SELECT wm.role
       FROM investigations i
       JOIN world_members wm ON wm.world_id = i.world_id
       JOIN users u ON u.id = wm.user_id
      WHERE i.world_id = $1 AND i.id = $2 AND u.subject = $3
      FOR SHARE OF wm`,
    [worldId, investigationId, subject]
  );
  const role = result.rows[0]?.role;
  if (role !== "owner" && role !== "editor" && role !== "experimenter" && role !== "viewer") {
    throw new AgentAuditError("scope_denied", "Initiating human is not authorized for this investigation");
  }
  return role;
}

function assertRunActor(actor: AuditActor, run: AgentRunRow, action: TransitionAction): void {
  requireActor(actor);
  if (actor.kind === "human") {
    if (actor.subject !== run.initiated_by_subject || action !== "cancel") {
      throw new AgentAuditError("invalid_actor", "Only the initiating human may cancel this run");
    }
    return;
  }
  if (actor.kind !== "agent" || actor.agentId !== run.agent_id) {
    throw new AgentAuditError("invalid_actor", "Actor does not match the run's agent");
  }
}

function assertStageActor(actor: AuditActor, run: AgentRunRow, stage: AgentStageRow, action: TransitionAction): void {
  requireActor(actor);
  if (actor.kind === "human") {
    if (actor.subject !== run.initiated_by_subject || action !== "cancel") {
      throw new AgentAuditError("invalid_actor", "Only the initiating human may cancel this stage");
    }
    return;
  }
  if (actor.kind !== "agent" || actor.agentId !== stage.agent_id) {
    throw new AgentAuditError("invalid_actor", "Actor does not match the stage's agent");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function verifyEvent(event: AgentAuditEventRow): void {
  assertHash(event.payload_hash, event.event_payload, `Audit event ${event.event_id}`);
  const payload = event.event_payload;
  if (!isRecord(payload) || !isRecord(payload.actor)) {
    throw new AgentAuditError("integrity_violation", `Audit event ${event.event_id} has an invalid payload`);
  }
  const actor = payload.actor;
  if (
    payload.schema_version !== event.schema_version ||
    payload.event_id !== event.event_id ||
    payload.event_type !== event.event_type ||
    payload.aggregate_type !== event.aggregate_type ||
    payload.aggregate_id !== event.aggregate_id ||
    payload.aggregate_version !== event.aggregate_version ||
    payload.run_id !== event.run_id ||
    payload.stage_id !== event.stage_id ||
    payload.tool_invocation_id !== event.tool_invocation_id ||
    payload.hold_id !== event.hold_id ||
    payload.idempotency_ref !== event.idempotency_ref ||
    payload.operation_hash !== event.operation_hash ||
    payload.occurred_at !== event.occurred_at.toISOString() ||
    actor.kind !== event.actor_kind ||
    actor.subject !== event.actor_subject ||
    actor.agent_id !== event.actor_agent_id
  ) {
    throw new AgentAuditError("integrity_violation", `Audit event ${event.event_id} columns do not match its payload`);
  }
}

async function inTransaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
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
        throw new AggregateError([error, rollbackError], "Agent audit transaction and rollback both failed");
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

function operationPayload(
  schemaVersion: string,
  aggregateId: string,
  action: string,
  idempotencyRef: string,
  actor: AuditActor,
  details: Record<string, unknown>
): object {
  return {
    schema_version: schemaVersion,
    aggregate_id: aggregateId,
    action,
    idempotency_ref: idempotencyRef,
    actor: {
      kind: actor.kind,
      subject: actor.subject,
      agent_id: actor.kind === "agent" ? actor.agentId : null
    },
    details
  };
}

function validateTransition(
  state: RunState,
  action: TransitionAction,
  aggregateLabel: string
): RunState {
  const allowed: Record<RunState, readonly TransitionAction[]> = {
    pending: ["start", "fail", "cancel"],
    running: ["complete", "fail", "cancel"],
    completed: [],
    failed: [],
    cancelled: []
  };
  if (!allowed[state].includes(action)) {
    throw new AgentAuditError("invalid_transition", `Cannot ${action} ${aggregateLabel} from state ${state}`);
  }
  if (action === "start") return "running";
  if (action === "complete") return "completed";
  if (action === "fail") return "failed";
  return "cancelled";
}

export function createAgentAuditService(
  pool: Pool,
  options: {
    authorizeSecurityAuditRead?: SecurityAuditAuthorizer;
    authorizeSecurityOperation?: SecurityOperationsAuthorizer;
  } = {}
) {
  async function createRun(input: CreateRunInput): Promise<AgentRunRow> {
    const worldId = requireId(input.worldId, "World ID");
    const investigationId = requireId(input.investigationId, "Investigation ID");
    const subject = requireText(input.initiatedBySubject, "Initiating subject", 255);
    const agentId = requireId(input.agentId, "Agent ID");
    const workflowVersion = requireText(input.workflowVersion, "Workflow version", 128);
    const capabilityProfileRef = requireText(input.capabilityProfileRef, "Capability profile reference", 255);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    const request = {
      schema_version: RUN_SCHEMA,
      world_id: worldId,
      investigation_id: investigationId,
      initiated_by_subject: subject,
      agent_id: agentId,
      actor_kind: "agent",
      workflow_version: workflowVersion,
      capability_profile_ref: capabilityProfileRef,
      idempotency_ref: idempotencyRef
    };
    const requestHash = hashCanonicalJson(request);
    return inTransaction(pool, async (client) => {
      await assertInitiatorScope(client, worldId, investigationId, subject);
      const existing = await client.query<AgentRunRow>(
        `SELECT * FROM agent_runs
          WHERE world_id = $1 AND initiated_by_subject = $2 AND idempotency_ref = $3
          FOR UPDATE`,
        [worldId, subject, idempotencyRef]
      );
      if (existing.rowCount) {
        const run = existing.rows[0]!;
        assertHash(run.request_hash, runRequestPayload(run), "Run request");
        await verifyAggregateProjection(client, "run", run.id, run.state, run.projection_version);
        if (run.request_hash !== requestHash) {
          throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different run");
        }
        return run;
      }
      const runId = crypto.randomUUID();
      const createdAt = await now(client);
      const result = await client.query<AgentRunRow>(
        `INSERT INTO agent_runs (
           id, world_id, investigation_id, initiated_by_subject, agent_id, actor_kind,
           workflow_version, capability_profile_ref, schema_version, state, created_at,
           idempotency_ref, request_hash
         ) VALUES ($1,$2,$3,$4,$5,'agent',$6,$7,$8,'pending',$9,$10,$11)
         ON CONFLICT (world_id, initiated_by_subject, idempotency_ref) DO NOTHING
         RETURNING *`,
        [runId, worldId, investigationId, subject, agentId, workflowVersion,
          capabilityProfileRef, RUN_SCHEMA, createdAt, idempotencyRef, requestHash]
      );
      if (!result.rowCount) {
        const raced = await client.query<AgentRunRow>(
          `SELECT * FROM agent_runs
            WHERE world_id = $1 AND initiated_by_subject = $2 AND idempotency_ref = $3
            FOR UPDATE`,
          [worldId, subject, idempotencyRef]
        );
        const run = raced.rows[0];
        if (!run) throw new AgentAuditError("idempotency_conflict", "Concurrent run creation did not resolve");
        assertHash(run.request_hash, runRequestPayload(run), "Run request");
        await verifyAggregateProjection(client, "run", run.id, run.state, run.projection_version);
        if (run.request_hash !== requestHash) {
          throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different run");
        }
        return run;
      }
      const run = result.rows[0]!;
      await insertEvent(client, {
        aggregate: { type: "run", id: run.id, runId: run.id, version: 1 },
        eventType: "run.created",
        actor: { kind: "human", subject },
        occurredAt: createdAt,
        idempotencyRef,
        operationHash: requestHash,
        details: { workflow_version: workflowVersion, capability_profile_ref: capabilityProfileRef }
      });
      return run;
    });
  }

  async function transitionRun(input: TransitionRunInput): Promise<AgentRunRow> {
    requireId(input.runId, "Run ID");
    requireActor(input.actor);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    if (input.action === "fail") requireSafeCode(input.safeErrorCode, "Safe error code");
    if (input.action === "cancel" || input.action === "fail") {
      requireSafeCode(input.terminationReason, "Termination reason");
    }
    const details = {
      termination_reason: input.terminationReason ?? null,
      safe_error_code: input.safeErrorCode ?? null
    };
    return inTransaction(pool, async (client) => {
      const run = await requireRun(client, input.runId, true);
      assertRunActor(input.actor, run, input.action);
      const operationHash = hashCanonicalJson(operationPayload(
        RUN_SCHEMA, run.id, input.action, idempotencyRef, input.actor, details
      ));
      if (await existingOperation(client, "run", run.id, idempotencyRef, operationHash)) return run;
      const nextState = validateTransition(run.state, input.action, "run");
      if (input.action === "complete") {
        const active = await client.query(
          "SELECT 1 FROM agent_stages WHERE run_id = $1 AND state IN ('pending','running') LIMIT 1",
          [run.id]
        );
        if (active.rowCount) {
          throw new AgentAuditError("invalid_transition", "Cannot complete a run while stages remain active");
        }
      }
      const occurredAt = await now(client);
      if (input.action === "fail" || input.action === "cancel") {
        await terminateActiveChildren(client, run, input.actor, occurredAt, input.action);
      }
      const result = await client.query<AgentRunRow>(
        `UPDATE agent_runs SET
           state = $2,
           started_at = CASE WHEN $2 = 'running' THEN $3 ELSE started_at END,
           terminal_at = CASE WHEN $2 IN ('completed','failed','cancelled') THEN $3 ELSE NULL END,
           retention_expires_at = CASE WHEN $2 IN ('completed','failed','cancelled')
             THEN $3 + interval '12 months' ELSE NULL END,
           termination_reason = $4,
           safe_error_code = $5,
           projection_version = projection_version + 1
         WHERE id = $1 AND state = $6
         RETURNING *`,
        [
          run.id, nextState, occurredAt,
          input.action === "fail" || input.action === "cancel" ? input.terminationReason : null,
          input.action === "fail" ? input.safeErrorCode : null,
          run.state
        ]
      );
      if (!result.rowCount) throw new AgentAuditError("invalid_transition", "Run state changed concurrently");
      const updated = result.rows[0]!;
      await insertEvent(client, {
        aggregate: { type: "run", id: run.id, runId: run.id, version: updated.projection_version },
        eventType: `run.${input.action === "start" ? "started" : input.action === "complete" ? "completed" : input.action === "fail" ? "failed" : "cancelled"}`,
        actor: input.actor,
        occurredAt,
        idempotencyRef,
        operationHash,
        details
      });
      return updated;
    });
  }

  async function createStage(input: CreateStageInput): Promise<AgentStageRow> {
    requireId(input.runId, "Run ID");
    requireActor(input.actor);
    if (!Number.isSafeInteger(input.stageSequence) || input.stageSequence < 1) {
      invalid("Stage sequence must be a positive safe integer");
    }
    const stageType = requireText(input.stageType, "Stage type", 80);
    const agentId = requireId(input.agentId, "Agent ID");
    const configVersion = requireText(input.configVersion, "Stage configuration version", 128);
    const inputHash = hashCanonicalJson(input.input);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const run = await requireRun(client, input.runId, true);
      if (run.state !== "running") {
        throw new AgentAuditError("invalid_transition", "Stages can only be added to a running run");
      }
      if (input.actor.kind !== "agent" || input.actor.agentId !== agentId) {
        throw new AgentAuditError("invalid_actor", "Stage actor must match its configured agent");
      }
      const requestHash = hashCanonicalJson({
        schema_version: STAGE_SCHEMA,
        run_id: run.id,
        stage_sequence: input.stageSequence,
        stage_type: stageType,
        agent_id: agentId,
        config_version: configVersion,
        input_hash: inputHash,
        idempotency_ref: idempotencyRef
      });
      const existing = await client.query<AgentStageRow>(
        "SELECT * FROM agent_stages WHERE run_id = $1 AND idempotency_ref = $2 FOR UPDATE",
        [run.id, idempotencyRef]
      );
      if (existing.rowCount) {
        const stage = existing.rows[0]!;
        assertHash(stage.request_hash, stageRequestPayload(stage), "Stage request");
        await verifyAggregateProjection(client, "stage", stage.id, stage.state, stage.projection_version);
        if (stage.request_hash !== requestHash) {
          throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different stage");
        }
        return stage;
      }
      const sequenceConflict = await client.query(
        "SELECT 1 FROM agent_stages WHERE run_id = $1 AND stage_sequence = $2",
        [run.id, input.stageSequence]
      );
      if (sequenceConflict.rowCount) {
        throw new AgentAuditError("idempotency_conflict", "Stage sequence is already assigned");
      }
      const stageId = crypto.randomUUID();
      const createdAt = await now(client);
      const result = await client.query<AgentStageRow>(
        `INSERT INTO agent_stages (
           id, run_id, stage_sequence, stage_type, agent_id, config_version, schema_version,
           state, created_at, input_hash, idempotency_ref, request_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11)
         RETURNING *`,
        [stageId, run.id, input.stageSequence, stageType, agentId, configVersion,
          STAGE_SCHEMA, createdAt, inputHash, idempotencyRef, requestHash]
      );
      const stage = result.rows[0]!;
      await insertEvent(client, {
        aggregate: { type: "stage", id: stage.id, runId: run.id, stageId: stage.id, version: 1 },
        eventType: "stage.created",
        actor: input.actor,
        occurredAt: createdAt,
        idempotencyRef,
        operationHash: requestHash,
        details: {
          stage_sequence: stage.stage_sequence,
          stage_type: stage.stage_type,
          config_version: stage.config_version,
          input_hash: stage.input_hash
        }
      });
      return stage;
    });
  }

  async function transitionStage(input: TransitionStageInput): Promise<AgentStageRow> {
    requireId(input.stageId, "Stage ID");
    requireActor(input.actor);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    if (input.action === "fail") requireSafeCode(input.safeErrorCode, "Safe error code");
    if (input.action === "cancel" || input.action === "fail") {
      requireSafeCode(input.terminationReason, "Termination reason");
    }
    const outputHash = input.action === "complete" ? hashCanonicalJson(input.output) : null;
    const details = {
      termination_reason: input.terminationReason ?? null,
      safe_error_code: input.safeErrorCode ?? null,
      output_hash: outputHash
    };
    return inTransaction(pool, async (client) => {
      const initial = await requireStage(client, input.stageId);
      const run = await requireRun(client, initial.run_id, true);
      const stage = await requireStage(client, input.stageId, true);
      assertStageActor(input.actor, run, stage, input.action);
      if (run.state !== "running") {
        throw new AgentAuditError("invalid_transition", "Stages can only transition while their run is running");
      }
      const operationHash = hashCanonicalJson(operationPayload(
        STAGE_SCHEMA, stage.id, input.action, idempotencyRef, input.actor, details
      ));
      if (await existingOperation(client, "stage", stage.id, idempotencyRef, operationHash)) return stage;
      const nextState = validateTransition(stage.state, input.action, "stage");
      if (input.action === "complete") {
        const active = await client.query(
          "SELECT 1 FROM agent_tool_invocations WHERE stage_id = $1 AND state = 'running' LIMIT 1",
          [stage.id]
        );
        if (active.rowCount) {
          throw new AgentAuditError("invalid_transition", "Cannot complete a stage while tool invocations remain active");
        }
      }
      const occurredAt = await now(client);
      if (input.action === "fail" || input.action === "cancel") {
        const activeInvocations = await client.query<AgentToolInvocationRow>(
          "SELECT * FROM agent_tool_invocations WHERE stage_id = $1 AND state = 'running' FOR UPDATE",
          [stage.id]
        );
        for (const invocation of activeInvocations.rows) {
          assertHash(invocation.request_hash, invocationRequestPayload(invocation), "Tool invocation request");
          await verifyAggregateProjection(
            client, "tool_invocation", invocation.id, invocation.state, invocation.projection_version
          );
          const safeErrorCode = input.action === "cancel" ? "stage_cancelled" : "stage_failed";
          const cancelled = await client.query<AgentToolInvocationRow>(
            `UPDATE agent_tool_invocations SET
               state = 'cancelled', terminal_at = $2,
               duration_ms = floor(extract(epoch FROM ($2::timestamptz - started_at)) * 1000)::bigint,
               safe_error_code = $3, projection_version = projection_version + 1
             WHERE id = $1 AND state = 'running' RETURNING *`,
            [invocation.id, occurredAt, safeErrorCode]
          );
          const updatedInvocation = cancelled.rows[0]!;
          await insertEvent(client, {
            aggregate: {
              type: "tool_invocation", id: invocation.id, runId: run.id,
              stageId: stage.id, invocationId: invocation.id,
              version: updatedInvocation.projection_version
            },
            eventType: "tool.cancelled",
            actor: input.actor,
            occurredAt,
            idempotencyRef: hashCanonicalJson({
              stage_id: stage.id, invocation_id: invocation.id, action: input.action
            }),
            operationHash: hashCanonicalJson({
              schema_version: TOOL_SCHEMA,
              invocation_id: invocation.id,
              action: input.action,
              safe_error_code: safeErrorCode
            }),
            details: { safe_error_code: safeErrorCode, reason: "stage_terminated" }
          });
        }
      }
      const result = await client.query<AgentStageRow>(
        `UPDATE agent_stages SET
           state = $2,
           started_at = CASE WHEN $2 = 'running' THEN $3 ELSE started_at END,
           terminal_at = CASE WHEN $2 IN ('completed','failed','cancelled') THEN $3 ELSE NULL END,
           termination_reason = $4,
           safe_error_code = $5,
           output_hash = $6,
           projection_version = projection_version + 1
         WHERE id = $1 AND state = $7
         RETURNING *`,
        [
          stage.id, nextState, occurredAt,
          input.action === "fail" || input.action === "cancel" ? input.terminationReason : null,
          input.action === "fail" ? input.safeErrorCode : null,
          outputHash, stage.state
        ]
      );
      if (!result.rowCount) throw new AgentAuditError("invalid_transition", "Stage state changed concurrently");
      const updated = result.rows[0]!;
      await insertEvent(client, {
        aggregate: {
          type: "stage", id: stage.id, runId: run.id, stageId: stage.id,
          version: updated.projection_version
        },
        eventType: `stage.${input.action === "start" ? "started" : input.action === "complete" ? "completed" : input.action === "fail" ? "failed" : "cancelled"}`,
        actor: input.actor,
        occurredAt,
        idempotencyRef,
        operationHash,
        details
      });
      return updated;
    });
  }

  async function recordToolAttempt(input: RecordToolAttemptInput): Promise<AgentToolInvocationRow> {
    requireId(input.stageId, "Stage ID");
    requireActor(input.actor);
    const toolIdentifier = requireText(input.toolIdentifier, "Tool identifier", 128);
    const toolCatalogVersion = requireText(input.toolCatalogVersion, "Tool catalog version", 128);
    const capabilityRequested = requireText(input.capabilityRequested, "Requested capability", 128);
    const grantRef = input.grantRef === undefined || input.grantRef === null
      ? null
      : requireText(input.grantRef, "Grant reference", 128);
    if (input.authorizationOutcome === "allowed" && grantRef === null) {
      invalid("Allowed tool attempts require a grant reference");
    }
    if (input.authorizationOutcome === "denied") requireSafeCode(input.denialCode, "Denial code");
    const inputHash = hashCanonicalJson(input.input);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const initialStage = await requireStage(client, input.stageId);
      const run = await requireRun(client, initialStage.run_id, true);
      const stage = await requireStage(client, initialStage.id, true);
      if (input.actor.kind !== "agent" || input.actor.agentId !== stage.agent_id) {
        throw new AgentAuditError("invalid_actor", "Tool attempt actor does not match the stage's agent");
      }
      const requestHash = hashCanonicalJson({
        schema_version: TOOL_SCHEMA,
        run_id: run.id,
        stage_id: stage.id,
        world_id: run.world_id,
        investigation_id: run.investigation_id,
        initiated_by_subject: run.initiated_by_subject,
        executing_agent_id: stage.agent_id,
        stage_type: stage.stage_type,
        actor_kind: "agent",
        tool_identifier: toolIdentifier,
        tool_catalog_version: toolCatalogVersion,
        capability_requested: capabilityRequested,
        grant_ref: grantRef,
        authorization_outcome: input.authorizationOutcome,
        input_hash: inputHash,
        idempotency_ref: idempotencyRef
      });
      const existing = await client.query<AgentToolInvocationRow>(
        "SELECT * FROM agent_tool_invocations WHERE run_id = $1 AND idempotency_ref = $2 FOR UPDATE",
        [run.id, idempotencyRef]
      );
      if (existing.rowCount) {
        const invocation = existing.rows[0]!;
        assertHash(invocation.request_hash, invocationRequestPayload(invocation), "Tool invocation request");
        await verifyAggregateProjection(
          client, "tool_invocation", invocation.id, invocation.state, invocation.projection_version
        );
        if (invocation.request_hash !== requestHash) {
          throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different tool attempt");
        }
        return invocation;
      }
      if (run.state !== "running" || stage.state !== "running") {
        throw new AgentAuditError("invalid_transition", "Tool attempts require a running run and stage");
      }
      const occurredAt = await now(client);
      const invocationId = crypto.randomUUID();
      const denied = input.authorizationOutcome === "denied";
      const result = await client.query<AgentToolInvocationRow>(
        `INSERT INTO agent_tool_invocations (
           id, run_id, stage_id, world_id, investigation_id, initiated_by_subject,
           executing_agent_id, stage_type, actor_kind, tool_identifier, tool_catalog_version,
           capability_requested, grant_ref, authorization_outcome, state, schema_version,
           input_hash, idempotency_ref, request_hash, started_at, terminal_at, duration_ms,
           safe_error_code
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,'agent',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
           $20,$21,$22
         ) RETURNING *`,
        [
          invocationId, run.id, stage.id, run.world_id, run.investigation_id,
          run.initiated_by_subject, stage.agent_id, stage.stage_type, toolIdentifier,
          toolCatalogVersion, capabilityRequested, grantRef, input.authorizationOutcome,
          denied ? "denied" : "running", TOOL_SCHEMA, inputHash, idempotencyRef,
          requestHash, occurredAt, denied ? occurredAt : null, denied ? 0 : null,
          denied ? input.denialCode : null
        ]
      );
      const invocation = result.rows[0]!;
      await insertEvent(client, {
        aggregate: {
          type: "tool_invocation", id: invocation.id, runId: run.id, stageId: stage.id,
          invocationId: invocation.id, version: 1
        },
        eventType: denied ? "tool.denied" : "tool.started",
        actor: input.actor,
        occurredAt,
        idempotencyRef,
        operationHash: requestHash,
        details: {
          tool_identifier: toolIdentifier,
          tool_catalog_version: toolCatalogVersion,
          capability_requested: capabilityRequested,
          grant_ref: grantRef,
          authorization_outcome: input.authorizationOutcome,
          input_hash: inputHash,
          safe_error_code: denied ? input.denialCode : null
        }
      });
      return invocation;
    });
  }

  async function finishToolInvocation(input: FinishToolInvocationInput): Promise<AgentToolInvocationRow> {
    requireId(input.invocationId, "Tool invocation ID");
    requireActor(input.actor);
    if (input.action !== "succeed") requireSafeCode(input.safeErrorCode, "Safe error code");
    const outputHash = input.output === undefined
      ? null
      : hashCanonicalJson(input.output);
    if (input.action === "succeed" && outputHash === null) invalid("Successful tool invocations require an output");
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    const details = { output_hash: outputHash, safe_error_code: input.safeErrorCode ?? null };
    return inTransaction(pool, async (client) => {
      const initial = await requireInvocation(client, input.invocationId);
      const run = await requireRun(client, initial.run_id, true);
      const stage = await requireStage(client, initial.stage_id, true);
      const invocation = await requireInvocation(client, initial.id, true);
      if (input.actor.kind !== "agent" || input.actor.agentId !== stage.agent_id) {
        throw new AgentAuditError("invalid_actor", "Tool completion actor does not match the stage's agent");
      }
      const operationHash = hashCanonicalJson(operationPayload(
        TOOL_SCHEMA, invocation.id, input.action, idempotencyRef, input.actor, details
      ));
      if (await existingOperation(client, "tool_invocation", invocation.id, idempotencyRef, operationHash)) {
        return invocation;
      }
      if (invocation.state !== "running" || invocation.authorization_outcome !== "allowed") {
        throw new AgentAuditError("invalid_transition", "Only an allowed running invocation can be completed");
      }
      const nextState: InvocationState =
        input.action === "succeed" ? "succeeded" : input.action === "fail" ? "failed" : "cancelled";
      const occurredAt = await now(client);
      const result = await client.query<AgentToolInvocationRow>(
        `UPDATE agent_tool_invocations SET
           state = $2, output_hash = $3, terminal_at = $4,
           duration_ms = floor(extract(epoch FROM ($4::timestamptz - started_at)) * 1000)::bigint,
           safe_error_code = $5, projection_version = projection_version + 1
         WHERE id = $1 AND state = 'running' RETURNING *`,
        [invocation.id, nextState, outputHash, occurredAt,
          input.action === "succeed" ? null : input.safeErrorCode]
      );
      if (!result.rowCount) throw new AgentAuditError("invalid_transition", "Tool invocation changed concurrently");
      const updated = result.rows[0]!;
      await insertEvent(client, {
        aggregate: {
          type: "tool_invocation", id: invocation.id, runId: run.id, stageId: stage.id,
          invocationId: invocation.id, version: updated.projection_version
        },
        eventType: `tool.${input.action === "succeed" ? "succeeded" : input.action === "fail" ? "failed" : "cancelled"}`,
        actor: input.actor,
        occurredAt,
        idempotencyRef,
        operationHash,
        details
      });
      return updated;
    });
  }

  async function placeAuditHold(input: PlaceAuditHoldInput): Promise<AgentAuditHoldRow> {
    requireId(input.runId, "Run ID");
    requireActor(input.actor);
    if (input.actor.kind !== "security_operator") {
      throw new AgentAuditError("invalid_actor", "Only security operations may place an audit hold");
    }
    const ownerSubject = requireText(input.ownerSubject, "Hold owner", 255);
    const reason = requireText(input.reason, "Hold reason", 500);
    const reviewAt = requireDate(input.reviewAt, "Hold review date");
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const run = await requireRun(client, input.runId, true);
      if (!options.authorizeSecurityOperation ||
          !await options.authorizeSecurityOperation(input.actor.subject, "place_hold", run.id)) {
        throw new AgentAuditError("invalid_actor", "Security operator is not authorized to place this hold");
      }
      let stageId: string | null = null;
      let toolInvocationId: string | null = null;
      if (input.targetType === "stage") {
        if (!input.stageId) invalid("Stage-targeted holds require a stage ID");
        const stage = await requireStage(client, input.stageId);
        if (stage.run_id !== run.id) throw new AgentAuditError("scope_denied", "Stage is outside the requested run");
        stageId = stage.id;
      } else if (input.targetType === "tool_invocation") {
        if (!input.toolInvocationId) invalid("Tool-invocation holds require an invocation ID");
        const invocation = await requireInvocation(client, input.toolInvocationId);
        if (invocation.run_id !== run.id) {
          throw new AgentAuditError("scope_denied", "Tool invocation is outside the requested run");
        }
        toolInvocationId = invocation.id;
      } else if (input.targetType !== "run") {
        invalid("Unknown audit-hold target type");
      }
      if (input.targetType === "run" && (input.stageId || input.toolInvocationId)) {
        invalid("Run-targeted holds cannot include child IDs");
      }
      const createdAt = await now(client);
      if (reviewAt < createdAt) invalid("Hold review date must not be before its creation date");
      const requestHash = hashCanonicalJson({
        schema_version: HOLD_SCHEMA,
        run_id: run.id,
        target_type: input.targetType,
        stage_id: stageId,
        tool_invocation_id: toolInvocationId,
        owner_subject: ownerSubject,
        reason,
        review_at: reviewAt.toISOString(),
        idempotency_ref: idempotencyRef
      });
      const existing = await client.query<AgentAuditHoldRow>(
        "SELECT * FROM agent_audit_holds WHERE run_id = $1 AND idempotency_ref = $2 FOR UPDATE",
        [run.id, idempotencyRef]
      );
      if (existing.rowCount) {
        const hold = existing.rows[0]!;
        assertHash(hold.request_hash, holdRequestPayload(hold), "Audit hold request");
        if (hold.request_hash !== requestHash) {
          throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different hold");
        }
        return hold;
      }
      const holdId = crypto.randomUUID();
      const result = await client.query<AgentAuditHoldRow>(
        `INSERT INTO agent_audit_holds (
           id, run_id, target_type, stage_id, tool_invocation_id, owner_subject, reason,
           created_at, review_at, schema_version, idempotency_ref, request_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [holdId, run.id, input.targetType, stageId, toolInvocationId, ownerSubject,
          reason, createdAt, reviewAt, HOLD_SCHEMA, idempotencyRef, requestHash]
      );
      const hold = result.rows[0]!;
      await insertEvent(client, {
        aggregate: {
          type: "legal_hold", id: hold.id, runId: run.id, holdId: hold.id, version: 1
        },
        eventType: "legal_hold.placed",
        actor: input.actor,
        occurredAt: createdAt,
        idempotencyRef,
        operationHash: requestHash,
        details: {
          target_type: hold.target_type,
          stage_id: stageId,
          tool_invocation_id: toolInvocationId,
          owner_subject: ownerSubject,
          reason,
          review_at: reviewAt.toISOString()
        }
      });
      return hold;
    });
  }

  async function releaseAuditHold(input: ReleaseAuditHoldInput): Promise<AgentAuditHoldReleaseRow> {
    requireId(input.holdId, "Hold ID");
    requireActor(input.actor);
    if (input.actor.kind !== "security_operator") {
      throw new AgentAuditError("invalid_actor", "Only security operations may release an audit hold");
    }
    const releasedBySubject = requireText(input.releasedBySubject, "Releasing subject", 255);
    if (releasedBySubject !== input.actor.subject) {
      throw new AgentAuditError("invalid_actor", "Release actor must match the security operator");
    }
    const reason = requireText(input.reason, "Release reason", 500);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const holdResult = await client.query<AgentAuditHoldRow>(
        "SELECT * FROM agent_audit_holds WHERE id = $1",
        [input.holdId]
      );
      const initialHold = holdResult.rows[0];
      if (!initialHold) throw new AgentAuditError("hold_not_found", "Audit hold was not found");
      const run = await requireRun(client, initialHold.run_id, true);
      if (!options.authorizeSecurityOperation ||
          !await options.authorizeSecurityOperation(input.actor.subject, "release_hold", run.id)) {
        throw new AgentAuditError("invalid_actor", "Security operator is not authorized to release this hold");
      }
      const lockedHoldResult = await client.query<AgentAuditHoldRow>(
        "SELECT * FROM agent_audit_holds WHERE id = $1 FOR UPDATE",
        [input.holdId]
      );
      const hold = lockedHoldResult.rows[0]!;
      assertHash(hold.request_hash, holdRequestPayload(hold), "Audit hold request");
      const requestHash = hashCanonicalJson({
        schema_version: HOLD_RELEASE_SCHEMA,
        hold_id: hold.id,
        run_id: run.id,
        released_by_subject: releasedBySubject,
        release_reason: reason,
        idempotency_ref: idempotencyRef
      });
      const byIdempotency = await client.query<AgentAuditHoldReleaseRow>(
        "SELECT * FROM agent_audit_hold_releases WHERE run_id = $1 AND idempotency_ref = $2 FOR UPDATE",
        [run.id, idempotencyRef]
      );
      if (byIdempotency.rowCount) {
        const release = byIdempotency.rows[0]!;
        assertHash(release.request_hash, releaseRequestPayload(release), "Audit hold release");
        if (release.request_hash !== requestHash) {
          throw new AgentAuditError("idempotency_conflict", "Idempotency key was reused for a different hold release");
        }
        return release;
      }
      const priorRelease = await client.query<AgentAuditHoldReleaseRow>(
        "SELECT * FROM agent_audit_hold_releases WHERE hold_id = $1 FOR UPDATE",
        [hold.id]
      );
      if (priorRelease.rowCount) {
        throw new AgentAuditError("invalid_transition", "Audit hold has already been released");
      }
      const releasedAt = await now(client);
      const result = await client.query<AgentAuditHoldReleaseRow>(
        `INSERT INTO agent_audit_hold_releases (
           hold_id, run_id, released_by_subject, release_reason, released_at,
           schema_version, idempotency_ref, request_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [hold.id, run.id, releasedBySubject, reason, releasedAt,
          HOLD_RELEASE_SCHEMA, idempotencyRef, requestHash]
      );
      const release = result.rows[0]!;
      await insertEvent(client, {
        aggregate: {
          type: "legal_hold", id: hold.id, runId: run.id, holdId: hold.id, version: 2
        },
        eventType: "legal_hold.released",
        actor: input.actor,
        occurredAt: releasedAt,
        idempotencyRef,
        operationHash: requestHash,
        details: { released_by_subject: releasedBySubject, reason }
      });
      return release;
    });
  }

  async function correctAuditEvent(input: CorrectAuditEventInput): Promise<AgentAuditEventRow> {
    requireId(input.eventId, "Event ID");
    requireActor(input.actor);
    const reason = requireText(input.reason, "Correction reason", 500);
    const correctionHash = hashCanonicalJson(input.correction);
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const initialResult = await client.query<AgentAuditEventRow>(
        "SELECT * FROM agent_audit_events WHERE event_id = $1",
        [input.eventId]
      );
      const initial = initialResult.rows[0];
      if (!initial) throw new AgentAuditError("integrity_violation", "Original audit event was not found");
      const run = await requireRun(client, initial.run_id, true);
      const originalResult = await client.query<AgentAuditEventRow>(
        "SELECT * FROM agent_audit_events WHERE event_id = $1",
        [input.eventId]
      );
      const original = originalResult.rows[0]!;
      verifyEvent(original);
      if (input.actor.kind === "human") {
        if (input.actor.subject !== run.initiated_by_subject) {
          throw new AgentAuditError("invalid_actor", "Only the initiating human may correct this audit event");
        }
      } else if (
        input.actor.kind !== "security_operator" ||
        !options.authorizeSecurityOperation ||
        !await options.authorizeSecurityOperation(input.actor.subject, "correct_audit", run.id)
      ) {
        throw new AgentAuditError("invalid_actor", "Security operator is not authorized to correct this audit event");
      }

      if (original.aggregate_type === "run") {
        if (run.terminal_at === null) {
          throw new AgentAuditError("invalid_transition", "Run audit events may only be corrected after the run is terminal");
        }
      } else if (original.aggregate_type === "stage") {
        const stage = await requireStage(client, original.aggregate_id);
        if (stage.terminal_at === null) {
          throw new AgentAuditError("invalid_transition", "Stage audit events may only be corrected after the stage is terminal");
        }
      } else if (original.aggregate_type === "tool_invocation") {
        const invocation = await requireInvocation(client, original.aggregate_id);
        if (invocation.terminal_at === null) {
          throw new AgentAuditError("invalid_transition", "Tool audit events may only be corrected after the invocation is terminal");
        }
      } else {
        const released = await client.query(
          "SELECT 1 FROM agent_audit_hold_releases WHERE hold_id = $1",
          [original.aggregate_id]
        );
        if (!released.rowCount) {
          throw new AgentAuditError("invalid_transition", "Hold audit events may only be corrected after the hold is released");
        }
      }
      const operationHash = hashCanonicalJson(operationPayload(
        EVENT_SCHEMA,
        original.aggregate_id,
        "correct",
        idempotencyRef,
        input.actor,
        { corrects_event_id: original.event_id, reason, correction_hash: correctionHash }
      ));
      if (await existingOperation(
        client, original.aggregate_type, original.aggregate_id, idempotencyRef, operationHash
      )) {
        const existing = await client.query<AgentAuditEventRow>(
          `SELECT * FROM agent_audit_events
            WHERE aggregate_type = $1 AND aggregate_id = $2 AND idempotency_ref = $3`,
          [original.aggregate_type, original.aggregate_id, idempotencyRef]
        );
        const event = existing.rows[0]!;
        verifyEvent(event);
        return event;
      }
      const versionResult = await client.query<{ next_version: number }>(
        `SELECT (COALESCE(MAX(aggregate_version), 0) + 1)::int AS next_version
           FROM agent_audit_events
          WHERE aggregate_type = $1 AND aggregate_id = $2`,
        [original.aggregate_type, original.aggregate_id]
      );
      const aggregate: EventAggregate = {
        type: original.aggregate_type,
        id: original.aggregate_id,
        runId: run.id,
        stageId: original.stage_id,
        invocationId: original.tool_invocation_id,
        holdId: original.hold_id,
        version: versionResult.rows[0]!.next_version
      };
      return insertEvent(client, {
        aggregate,
        eventType: "audit.corrected",
        actor: input.actor,
        occurredAt: await now(client),
        idempotencyRef,
        operationHash,
        details: {
          corrects_event_id: original.event_id,
          reason,
          correction_hash: correctionHash
        }
      });
    });
  }

  async function readRunAudit(input: {
    runId: string;
    readerSubject: string;
    reason?: string;
  }): Promise<{
    run: AgentRunRow;
    stages: AgentStageRow[];
    toolInvocations: AgentToolInvocationRow[];
    holds: AgentAuditHoldRow[];
    holdReleases: AgentAuditHoldReleaseRow[];
    events: AgentAuditEventRow[];
  }> {
    requireId(input.runId, "Run ID");
    const readerSubject = requireText(input.readerSubject, "Reader subject", 255);
    return inTransaction(pool, async (client) => {
      const runResult = await client.query<AgentRunRow>(
        "SELECT * FROM agent_runs WHERE id = $1 FOR SHARE",
        [input.runId]
      );
      const run = runResult.rows[0];
      if (!run) {
        throw new AgentAuditError("audit_access_denied", "Reader is not authorized to access this audit record");
      }
      let accessActor: AuditActor | null = null;
      if (readerSubject === run.initiated_by_subject) {
        accessActor = { kind: "human", subject: readerSubject };
      } else {
        const owner = await client.query<{ role: string }>(
          `SELECT wm.role FROM world_members wm
             JOIN users u ON u.id = wm.user_id
            WHERE wm.world_id = $1 AND u.subject = $2 AND wm.role = 'owner'
            FOR SHARE OF wm`,
          [run.world_id, readerSubject]
        );
        const reason = input.reason === undefined ? "" : requireText(input.reason, "Audit access reason", 500);
        if (owner.rowCount && reason.length > 0) {
          accessActor = { kind: "human", subject: readerSubject };
        } else if (
          reason.length > 0 &&
          options.authorizeSecurityAuditRead &&
          await options.authorizeSecurityAuditRead(readerSubject, run.world_id, reason)
        ) {
          accessActor = { kind: "security_operator", subject: readerSubject };
        }
      }
      if (!accessActor) {
        throw new AgentAuditError("audit_access_denied", "Reader is not authorized to access this audit record");
      }
      assertHash(run.request_hash, runRequestPayload(run), "Run request");
      await verifyAggregateProjection(client, "run", run.id, run.state, run.projection_version);
      const occurredAt = await now(client);
      if (accessActor.kind !== "human" || readerSubject !== run.initiated_by_subject) {
        await insertEvent(client, {
          aggregate: { type: "run", id: run.id, runId: run.id, version: null },
          eventType: "audit.accessed",
          actor: accessActor,
          occurredAt,
          details: {
            scope: accessActor.kind === "security_operator" ? "security_operations" : "world_owner",
            reason: input.reason
          }
        });
      }
      const stagesResult = await client.query<AgentStageRow>(
        "SELECT * FROM agent_stages WHERE run_id = $1 ORDER BY stage_sequence", [run.id]
      );
      const invocationsResult = await client.query<AgentToolInvocationRow>(
        "SELECT * FROM agent_tool_invocations WHERE run_id = $1 ORDER BY started_at, id", [run.id]
      );
      const holdsResult = await client.query<AgentAuditHoldRow>(
        "SELECT * FROM agent_audit_holds WHERE run_id = $1 ORDER BY created_at, id", [run.id]
      );
      const releasesResult = await client.query<AgentAuditHoldReleaseRow>(
        "SELECT * FROM agent_audit_hold_releases WHERE run_id = $1 ORDER BY released_at, hold_id", [run.id]
      );
      const eventsResult = await client.query<AgentAuditEventRow>(
        "SELECT * FROM agent_audit_events WHERE run_id = $1 ORDER BY event_sequence", [run.id]
      );
      const stages = stagesResult.rows;
      const invocations = invocationsResult.rows;
      const holds = holdsResult.rows;
      const releases = releasesResult.rows;
      for (const stage of stages) {
        assertHash(stage.request_hash, stageRequestPayload(stage), "Stage request");
        await verifyAggregateProjection(client, "stage", stage.id, stage.state, stage.projection_version);
      }
      for (const invocation of invocations) {
        assertHash(invocation.request_hash, invocationRequestPayload(invocation), "Tool invocation request");
        await verifyAggregateProjection(
          client, "tool_invocation", invocation.id, invocation.state, invocation.projection_version
        );
      }
      for (const hold of holds) assertHash(hold.request_hash, holdRequestPayload(hold), "Audit hold request");
      for (const release of releases) {
        assertHash(release.request_hash, releaseRequestPayload(release), "Audit hold release");
      }
      for (const event of eventsResult.rows) verifyEvent(event);
      for (const hold of holds) {
        const holdEvents = eventsResult.rows.filter(
          (event) => event.aggregate_type === "legal_hold" && event.aggregate_id === hold.id
        );
        const placements = holdEvents.filter((event) => event.event_type === "legal_hold.placed");
        const holdRelease = releases.find((release) => release.hold_id === hold.id);
        const releaseEvents = holdEvents.filter((event) => event.event_type === "legal_hold.released");
        if (
          placements.length !== 1 ||
          placements[0]!.aggregate_version !== 1 ||
          (holdRelease && (releaseEvents.length !== 1 || releaseEvents[0]!.aggregate_version !== 2)) ||
          (!holdRelease && releaseEvents.length !== 0)
        ) {
          throw new AgentAuditError("integrity_violation", `Audit hold ${hold.id} does not match its event history`);
        }
      }
      return {
        run,
        stages,
        toolInvocations: invocations,
        holds,
        holdReleases: releases,
        events: eventsResult.rows
      };
    });
  }

  async function getExpiryEligibility(target: ExpiryTarget, asOf = new Date()): Promise<ExpiryEligibility> {
    requireId(target.id, "Expiry target ID");
    requireDate(asOf, "Eligibility evaluation date");
    return inTransaction(pool, async (client) => {
      let runId: string;
      let terminal = false;
      if (target.type === "run") {
        const run = await requireRun(client, target.id);
        runId = run.id;
        terminal = run.terminal_at !== null;
      } else if (target.type === "stage") {
        const stage = await requireStage(client, target.id);
        runId = stage.run_id;
        terminal = stage.terminal_at !== null;
      } else {
        const invocation = await requireInvocation(client, target.id);
        runId = invocation.run_id;
        terminal = invocation.terminal_at !== null;
      }
      const run = await requireRun(client, runId);
      const heldQuery = target.type === "run"
        ? await client.query(
          `SELECT 1 FROM agent_audit_holds h
            WHERE h.run_id = $1 AND NOT EXISTS (
              SELECT 1 FROM agent_audit_hold_releases r WHERE r.hold_id = h.id
            ) LIMIT 1`,
          [runId]
        )
        : await client.query(
          `SELECT 1 FROM agent_audit_holds h
            WHERE h.run_id = $1
              AND (h.target_type = 'run' OR (
                h.target_type = $2 AND
                CASE WHEN $2 = 'stage' THEN h.stage_id = $3 ELSE h.tool_invocation_id = $3 END
              ))
              AND NOT EXISTS (
                SELECT 1 FROM agent_audit_hold_releases r WHERE r.hold_id = h.id
              ) LIMIT 1`,
          [runId, target.type, target.id]
        );
      const retentionExpiresAt = run.retention_expires_at;
      const held = heldQuery.rows.length > 0;
      return {
        target,
        terminal,
        retentionExpiresAt,
        held,
        eligible: terminal && retentionExpiresAt !== null && retentionExpiresAt <= asOf && !held
      };
    });
  }

  return {
    createRun,
    transitionRun,
    createStage,
    transitionStage,
    recordToolAttempt,
    finishToolInvocation,
    placeAuditHold,
    releaseAuditHold,
    correctAuditEvent,
    readRunAudit,
    getExpiryEligibility
  };
}

async function terminateActiveChildren(
  client: PoolClient,
  run: AgentRunRow,
  actor: AuditActor,
  occurredAt: Date,
  parentAction: "fail" | "cancel"
): Promise<void> {
  const stages = await client.query<AgentStageRow>(
    "SELECT * FROM agent_stages WHERE run_id = $1 AND state IN ('pending','running') ORDER BY stage_sequence FOR UPDATE",
    [run.id]
  );
  const invocationErrorCode = parentAction === "cancel" ? "run_cancelled" : "run_failed";
  for (const stage of stages.rows) {
    assertHash(stage.request_hash, stageRequestPayload(stage), "Stage request");
    await verifyAggregateProjection(client, "stage", stage.id, stage.state, stage.projection_version);
    const invocations = await client.query<AgentToolInvocationRow>(
      "SELECT * FROM agent_tool_invocations WHERE stage_id = $1 AND state = 'running' FOR UPDATE",
      [stage.id]
    );
    for (const invocation of invocations.rows) {
      assertHash(invocation.request_hash, invocationRequestPayload(invocation), "Tool invocation request");
      await verifyAggregateProjection(
        client, "tool_invocation", invocation.id, invocation.state, invocation.projection_version
      );
      const result = await client.query<AgentToolInvocationRow>(
        `UPDATE agent_tool_invocations SET
           state = 'cancelled', terminal_at = $2,
           duration_ms = floor(extract(epoch FROM ($2::timestamptz - started_at)) * 1000)::bigint,
           safe_error_code = $3, projection_version = projection_version + 1
         WHERE id = $1 AND state = 'running' RETURNING *`,
        [invocation.id, occurredAt, invocationErrorCode]
      );
      const updated = result.rows[0]!;
      await insertEvent(client, {
        aggregate: {
          type: "tool_invocation", id: invocation.id, runId: run.id,
          stageId: stage.id, invocationId: invocation.id, version: updated.projection_version
        },
        eventType: "tool.cancelled",
        actor,
        occurredAt,
        idempotencyRef: hashCanonicalJson({
          run_id: run.id, stage_id: stage.id, invocation_id: invocation.id, action: parentAction
        }),
        operationHash: hashCanonicalJson({
          schema_version: TOOL_SCHEMA,
          run_id: run.id,
          stage_id: stage.id,
          invocation_id: invocation.id,
          action: parentAction,
          safe_error_code: invocationErrorCode
        }),
        details: { safe_error_code: invocationErrorCode, reason: "parent_run_terminated" }
      });
    }
    const stageResult = await client.query<AgentStageRow>(
      `UPDATE agent_stages SET
         state = 'cancelled', terminal_at = $2, termination_reason = 'parent_run_terminated',
         projection_version = projection_version + 1
       WHERE id = $1 AND state IN ('pending','running') RETURNING *`,
      [stage.id, occurredAt]
    );
    const updatedStage = stageResult.rows[0]!;
    await insertEvent(client, {
      aggregate: {
        type: "stage", id: stage.id, runId: run.id, stageId: stage.id,
        version: updatedStage.projection_version
      },
      eventType: "stage.cancelled",
      actor,
      occurredAt,
      idempotencyRef: hashCanonicalJson({
        run_id: run.id, stage_id: stage.id, action: parentAction
      }),
      operationHash: hashCanonicalJson({
        schema_version: STAGE_SCHEMA,
        run_id: run.id,
        stage_id: stage.id,
        action: parentAction,
        termination_reason: "parent_run_terminated"
      }),
      details: { termination_reason: "parent_run_terminated" }
    });
  }
}
