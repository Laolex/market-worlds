import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import { createAgentAuditService } from "./agent-audit-service.ts";
import {
  AgentExperimentError,
  createAgentExperimentAuthorizationService,
  EXPERIMENT_APPROVAL_LIFETIME_MS
} from "./agent-experiment-authorization.ts";
import { canonicalJson, sha256Hex } from "./attestation.ts";
import { canonicalJsonJcs } from "./agent-audit-canonical.ts";
import { loadMigrations, runMigrationsOnPool } from "./migration-runner.ts";

const databaseUrl = process.env.MW_TEST_DATABASE_URL;
const skip = databaseUrl ? false : "MW_TEST_DATABASE_URL is not set";
const schema = `mw_experiment_${crypto.randomBytes(5).toString("hex")}`;
let pool: pg.Pool | undefined;
let admin: pg.Client | undefined;

function scopedUrl(targetSchema = schema): string {
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${targetSchema} -c statement_timeout=15000`);
  return url.toString();
}

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: scopedUrl(), max: 8 });
  const result = await runMigrationsOnPool(pool, loadMigrations());
  assert.deepEqual(result.applied, [
    "0001_baseline",
    "0002_agent_audit",
    "0003_agent_research_drafts",
    "0004_experiment_approval"
  ]);
});

after(async () => {
  await pool?.end();
  if (admin) {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

function experimentError(code: AgentExperimentError["code"]) {
  return (error: unknown) => error instanceof AgentExperimentError && error.code === code;
}

async function seedWorld(
  subject: string,
  role: "owner" | "editor" | "experimenter" | "viewer" | "agent" = "owner"
): Promise<{ worldId: string; investigationId: string; poolAddress: string }> {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const poolAddress = "A".repeat(40);
  await pool!.query(
    "INSERT INTO worlds (id,name,scope,owner_id) VALUES ($1,$1,'solana',$2)",
    [worldId, subject]
  );
  await pool!.query(
    "INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)",
    [subject]
  );
  await pool!.query(
    "INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)",
    [worldId, subject, role]
  );
  await pool!.query(
    `INSERT INTO investigations (id,world_id,pool_address,question)
     VALUES ($1,$2,$3,'Liquidity conditions')`,
    [investigationId, worldId, poolAddress]
  );
  return { worldId, investigationId, poolAddress };
}

async function addMember(
  worldId: string,
  subject: string,
  role: "owner" | "editor" | "experimenter" | "viewer" | "agent"
): Promise<void> {
  await pool!.query(
    "INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)",
    [subject]
  );
  await pool!.query(
    "INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)",
    [worldId, subject, role]
  );
}

async function createRunningAgentRun(
  worldId: string,
  investigationId: string,
  subject: string
): Promise<{ id: string; agentId: string }> {
  const audit = createAgentAuditService(pool!);
  const agentId = `agent-${crypto.randomUUID()}`;
  const run = await audit.createRun({
    worldId,
    investigationId,
    initiatedBySubject: subject,
    agentId,
    workflowVersion: "research/v1",
    capabilityProfileRef: "profile/experiment/liquidity-stress-2/v1",
    idempotencyKey: `run-${crypto.randomUUID()}`
  });
  await audit.transitionRun({
    runId: run.id,
    action: "start",
    idempotencyKey: `start-${crypto.randomUUID()}`,
    actor: { kind: "agent", subject: agentId, agentId }
  });
  return { id: run.id, agentId };
}

async function createSnapshot(
  worldId: string,
  poolAddress: string
): Promise<{ id: string; manifestHash: string }> {
  const id = crypto.randomUUID();
  const manifest = {
    schemaVersion: "mw-snapshot-2",
    worldId,
    sequence: 1,
    poolAddress,
    observationIds: ["observation-1"],
    observations: [],
    marketInputs: {
      poolAddress,
      reserveUsd: 100_000,
      volume24hUsd: 25_000,
      currency: "USD",
      observationId: "observation-1",
      observationSequence: 1,
      source: "test-provider",
      retrievedAt: "2026-12-15T12:00:00.000Z",
      providerObservedAt: null
    },
    relationshipVersions: [],
    ingestionWatermarks: [],
    dataQuality: []
  };
  const manifestHash = sha256Hex(canonicalJson(manifest));
  await pool!.query(
    `INSERT INTO snapshots (id,world_id,sequence,manifest_hash,canonical_manifest)
     VALUES ($1,$2,1,$3,$4::jsonb)`,
    [id, worldId, manifestHash, canonicalJson(manifest)]
  );
  return { id, manifestHash };
}

async function createGrantedRun(input: {
  worldId: string;
  investigationId: string;
  subject: string;
  now?: () => number;
}) {
  const run = await createRunningAgentRun(
    input.worldId,
    input.investigationId,
    input.subject
  );
  const service = createAgentExperimentAuthorizationService(pool!, { now: input.now });
  const grant = await service.grantRun({
    runId: run.id,
    createdBySubject: input.subject,
    expiresAtEpochMs: (input.now?.() ?? Date.now()) + 2 * EXPERIMENT_APPROVAL_LIFETIME_MS,
    idempotencyKey: `grant-${crypto.randomUUID()}`
  });
  return { ...run, grant, service };
}

async function createRequest(
  service: ReturnType<typeof createAgentExperimentAuthorizationService>,
  input: {
    worldId: string;
    investigationId: string;
    snapshotId: string;
    agentRunId: string;
    subject: string;
    idempotencyKey?: string;
  }
) {
  return service.createApprovalRequest({
    worldId: input.worldId,
    investigationId: input.investigationId,
    snapshotId: input.snapshotId,
    agentRunId: input.agentRunId,
    parameters: { reserveHaircutPercent: 25 },
    requestingHumanSubject: input.subject,
    idempotencyKey: input.idempotencyKey ?? `approval-${crypto.randomUUID()}`
  });
}

test("JCS approval binds exact fields, and execution is atomic and idempotent", { skip }, async () => {
  const subject = `owner-${crypto.randomUUID()}`;
  const { worldId, investigationId, poolAddress } = await seedWorld(subject);
  const approvalClock = Date.now();
  const { id: runId, agentId, grant, service } = await createGrantedRun({
    worldId,
    investigationId,
    subject,
    now: () => approvalClock
  });
  const snapshot = await createSnapshot(worldId, poolAddress);
  const eligible = await service.listEligibleRuns({ worldId, investigationId, subject });
  assert.deepEqual(eligible.map((run) => run.id), [runId]);
  assert.equal(grant.runId, runId);

  const input = {
    worldId,
    investigationId,
    snapshotId: snapshot.id,
    agentRunId: runId,
    subject,
    idempotencyKey: "approval-create-1"
  };
  const [preview, retried] = await Promise.all([
    createRequest(service, input),
    createRequest(service, input)
  ]);
  assert.equal(retried.request.authorization_id, preview.request.authorization_id);
  assert.equal(retried.requestHash, preview.requestHash);
  assert.equal(
    preview.request.expires_at_epoch_ms,
    approvalClock + EXPERIMENT_APPROVAL_LIFETIME_MS
  );
  assert.deepEqual(Object.keys(preview.request).sort(), [
    "agent_run_id", "authorization_id", "expires_at_epoch_ms", "investigation_id",
    "model_id", "model_version", "parameters", "requesting_human_subject",
    "schema_version", "snapshot_hash", "snapshot_id", "world_id"
  ].sort());
  assert.equal(
    preview.requestHash,
    sha256Hex(`market-worlds:experiment-approval-request:v1\0${canonicalJsonJcs(preview.request)}`)
  );
  assert.equal(preview.request.snapshot_hash, snapshot.manifestHash);
  assert.equal(preview.request.model_version, "liquidity-stress-2");
  assert.equal(preview.request.parameters.reserveHaircutPercent, 25);
  const zeroHaircut = await service.createApprovalRequest({
    worldId,
    investigationId,
    snapshotId: snapshot.id,
    agentRunId: runId,
    parameters: { reserveHaircutPercent: 0 },
    requestingHumanSubject: subject,
    idempotencyKey: "approval-zero-haircut"
  });
  assert.equal(zeroHaircut.request.parameters.reserveHaircutPercent, 0);
  const maximumHaircut = await service.createApprovalRequest({
    worldId,
    investigationId,
    snapshotId: snapshot.id,
    agentRunId: runId,
    parameters: { reserveHaircutPercent: 90 },
    requestingHumanSubject: subject,
    idempotencyKey: "approval-maximum-haircut"
  });
  assert.equal(maximumHaircut.request.parameters.reserveHaircutPercent, 90);
  await assert.rejects(
    service.createApprovalRequest({
      worldId,
      investigationId,
      snapshotId: snapshot.id,
      agentRunId: runId,
      parameters: { reserveHaircutPercent: "25" },
      requestingHumanSubject: subject,
      idempotencyKey: "approval-invalid-type"
    }),
    experimentError("invalid_input")
  );
  await assert.rejects(
    service.createApprovalRequest({
      worldId,
      investigationId,
      snapshotId: snapshot.id,
      agentRunId: runId,
      parameters: { reserveHaircutPercent: 90.01 },
      requestingHumanSubject: subject,
      idempotencyKey: "approval-out-of-range-haircut"
    }),
    experimentError("invalid_input")
  );
  await assert.rejects(
    createRequest(service, { ...input, idempotencyKey: "approval-create-1" })
      .then(() => createRequest(service, {
        ...input,
        idempotencyKey: "approval-create-1",
        snapshotId: crypto.randomUUID()
      })),
    experimentError("idempotency_conflict")
  );

  const approved = await service.approve({
    authorizationId: preview.request.authorization_id,
    approvedBySubject: subject
  });
  assert.equal(
    approved.approvalHash,
    sha256Hex(`market-worlds:experiment-approval-envelope:v1\0${canonicalJsonJcs(approved.envelope)}`)
  );
  assert.equal(approved.envelope.request_hash, preview.requestHash);

  const executeInput = {
    authorizationId: preview.request.authorization_id,
    requestHash: preview.requestHash,
    executingHumanSubject: subject
  };
  const [first, second] = await Promise.all([
    service.execute(executeInput),
    service.execute(executeInput)
  ]);
  assert.equal(first.branch.id, second.branch.id);
  assert.equal(first.result.id, second.result.id);
  assert.equal(first.result.authorizationRequestHash, preview.requestHash);
  assert.equal(first.result.inputs.assumptionSchemaVersion, "liquidity-stress-assumptions-1");
  assert.equal(first.result.inputsHash, second.result.inputsHash);

  const persisted = await pool!.query(
    `SELECT a.consumed_at,a.projection_version,r.authorization_id,
            r.authorization_request_hash,r.input_hash,r.inputs,b.assumption_schema_version,
            b.assumptions
       FROM agent_experiment_approvals a
       JOIN experiment_runs r ON r.authorization_id=a.authorization_id
       JOIN branches b ON b.id=r.branch_id
      WHERE a.authorization_id=$1`,
    [preview.request.authorization_id]
  );
  assert.equal(persisted.rowCount, 1);
  assert.ok(persisted.rows[0].consumed_at);
  assert.equal(persisted.rows[0].projection_version, 3);
  assert.equal(persisted.rows[0].authorization_id, preview.request.authorization_id);
  assert.equal(persisted.rows[0].authorization_request_hash, preview.requestHash);
  assert.equal(persisted.rows[0].assumption_schema_version, "liquidity-stress-assumptions-1");
  assert.deepEqual(persisted.rows[0].assumptions, { reserveHaircutPercent: 25 });
  const [branchCount, runCount, eventCount] = await Promise.all([
    pool!.query("SELECT count(*)::int AS count FROM branches WHERE snapshot_id=$1", [snapshot.id]),
    pool!.query("SELECT count(*)::int AS count FROM experiment_runs WHERE authorization_id=$1", [
      preview.request.authorization_id
    ]),
    pool!.query(
      `SELECT count(*)::int AS count FROM agent_experiment_events
        WHERE authorization_id=$1`,
      [preview.request.authorization_id]
    )
  ]);
  assert.equal(branchCount.rows[0].count, 1);
  assert.equal(runCount.rows[0].count, 1);
  assert.equal(eventCount.rows[0].count, 3);

  const audit = createAgentAuditService(pool!);
  await audit.transitionRun({
    runId,
    action: "complete",
    idempotencyKey: "complete-after-experiment",
    actor: { kind: "agent", subject: agentId, agentId }
  });
  const retryAfterRunCompletion = await service.execute(executeInput);
  assert.equal(retryAfterRunCompletion.result.id, first.result.id);
  await assert.rejects(
    service.execute({ ...executeInput, requestHash: "0".repeat(64) }),
    experimentError("request_hash_mismatch")
  );
});

test("human authority, revocation, expiry, and request integrity fail closed", { skip }, async () => {
  let currentTime = Date.now();
  const now = () => currentTime;
  const subject = `owner-${crypto.randomUUID()}`;
  const agentSubject = `agent-member-${crypto.randomUUID()}`;
  const { worldId, investigationId, poolAddress } = await seedWorld(subject);
  await addMember(worldId, agentSubject, "agent");
  const { id: runId, grant, service } = await createGrantedRun({
    worldId,
    investigationId,
    subject,
    now
  });
  const snapshot = await createSnapshot(worldId, poolAddress);
  const request = await createRequest(service, {
    worldId, investigationId, snapshotId: snapshot.id, agentRunId: runId, subject
  });

  await assert.rejects(
    service.approve({
      authorizationId: request.request.authorization_id,
      approvedBySubject: agentSubject
    }),
    experimentError("human_actor_required")
  );
  await service.revokeRunGrant({
    grantId: grant.id,
    revokedBySubject: subject,
    idempotencyKey: "revoke-before-approve"
  });
  await assert.rejects(
    service.approve({
      authorizationId: request.request.authorization_id,
      approvedBySubject: subject
    }),
    experimentError("grant_revoked")
  );

  const other = await createGrantedRun({ worldId, investigationId, subject, now });
  const otherRequest = await createRequest(service, {
    worldId,
    investigationId,
    snapshotId: snapshot.id,
    agentRunId: other.id,
    subject
  });
  const approval = await service.approve({
    authorizationId: otherRequest.request.authorization_id,
    approvedBySubject: subject
  });
  currentTime = otherRequest.request.expires_at_epoch_ms;
  await assert.rejects(
    service.execute({
      authorizationId: otherRequest.request.authorization_id,
      requestHash: otherRequest.requestHash,
      executingHumanSubject: subject
    }),
    experimentError("request_expired")
  );
  assert.ok(approval.approvalHash);

  const tampered = await createGrantedRun({ worldId, investigationId, subject, now });
  const tamperedRequest = await createRequest(service, {
    worldId,
    investigationId,
    snapshotId: snapshot.id,
    agentRunId: tampered.id,
    subject
  });
  await service.approve({
    authorizationId: tamperedRequest.request.authorization_id,
    approvedBySubject: subject
  });
  await pool!.query(
    `UPDATE agent_experiment_approvals
        SET request=jsonb_set(request,'{parameters,reserveHaircutPercent}','30'::jsonb)
      WHERE authorization_id=$1`,
    [tamperedRequest.request.authorization_id]
  );
  await assert.rejects(
    service.execute({
      authorizationId: tamperedRequest.request.authorization_id,
      requestHash: tamperedRequest.requestHash,
      executingHumanSubject: subject
    }),
    experimentError("integrity_violation")
  );
});

test("snapshot mismatch and incomplete snapshot data cannot consume approval", { skip }, async () => {
  const subject = `owner-${crypto.randomUUID()}`;
  const { worldId, investigationId, poolAddress } = await seedWorld(subject);
  const { id: runId, service } = await createGrantedRun({ worldId, investigationId, subject });
  const snapshot = await createSnapshot(worldId, poolAddress);
  const request = await createRequest(service, {
    worldId, investigationId, snapshotId: snapshot.id, agentRunId: runId, subject
  });
  await service.approve({
    authorizationId: request.request.authorization_id,
    approvedBySubject: subject
  });
  await pool!.query(
    "UPDATE snapshots SET manifest_hash=$2 WHERE id=$1",
    [snapshot.id, "0".repeat(64)]
  );
  await assert.rejects(
    service.execute({
      authorizationId: request.request.authorization_id,
      requestHash: request.requestHash,
      executingHumanSubject: subject
    }),
    experimentError("snapshot_integrity_violation")
  );
  const state = await pool!.query(
    `SELECT consumed_at FROM agent_experiment_approvals WHERE authorization_id=$1`,
    [request.request.authorization_id]
  );
  assert.equal(state.rows[0].consumed_at, null);
});

test("concurrent grant revocation and execution leave one linearized outcome", { skip }, async () => {
  const subject = `owner-${crypto.randomUUID()}`;
  const { worldId, investigationId, poolAddress } = await seedWorld(subject);
  const { id: runId, grant, service } = await createGrantedRun({ worldId, investigationId, subject });
  const snapshot = await createSnapshot(worldId, poolAddress);
  const request = await createRequest(service, {
    worldId, investigationId, snapshotId: snapshot.id, agentRunId: runId, subject
  });
  await service.approve({
    authorizationId: request.request.authorization_id,
    approvedBySubject: subject
  });
  const outcomes = await Promise.allSettled([
    service.execute({
      authorizationId: request.request.authorization_id,
      requestHash: request.requestHash,
      executingHumanSubject: subject
    }),
    service.revokeRunGrant({
      grantId: grant.id,
      revokedBySubject: subject,
      idempotencyKey: "concurrent-revoke"
    })
  ]);
  assert.equal(outcomes[1]?.status, "fulfilled");
  if (outcomes[0]?.status === "rejected") {
    assert.ok(experimentError("grant_revoked")(outcomes[0].reason));
  }
  const state = await pool!.query(
    `SELECT a.consumed_at,g.revoked_at
       FROM agent_experiment_approvals a
       JOIN agent_run_grants g ON g.run_id=a.run_id
      WHERE a.authorization_id=$1`,
    [request.request.authorization_id]
  );
  assert.ok(state.rows[0].revoked_at);
  assert.equal(
    Boolean(state.rows[0].consumed_at),
    outcomes[0]?.status === "fulfilled"
  );
});
