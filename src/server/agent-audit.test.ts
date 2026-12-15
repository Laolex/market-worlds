import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import { canonicalJsonJcs, hashCanonicalJson, hashIdempotencyKey } from "./agent-audit-canonical.ts";
import {
  AgentAuditError,
  createAgentAuditService,
  type AuditActor,
  type CreateRunInput,
  type RecordToolAttemptInput
} from "./agent-audit-service.ts";
import { loadMigrations, runMigrationsOnPool } from "./migration-runner.ts";

test("JCS canonicalization uses UTF-16 key ordering and rejects non-JSON values", () => {
  assert.equal(canonicalJsonJcs({
    numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 1e-27],
    z: "last",
    a: "first"
  }), '{"a":"first","numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"z":"last"}');
  assert.equal(canonicalJsonJcs({ "€": 1, "\u0080": 2, "1": 3, "😀": 4 }), '{"1":3,"":2,"€":1,"😀":4}');
  assert.equal(hashCanonicalJson({ schema_version: "v1", value: -0 }), hashCanonicalJson({ value: 0, schema_version: "v1" }));
  assert.match(hashIdempotencyKey("key"), /^[0-9a-f]{64}$/);
  assert.throws(() => canonicalJsonJcs(Number.NaN), /finite/);
  assert.throws(() => canonicalJsonJcs(new Date()), /plain objects/);
  assert.throws(() => canonicalJsonJcs("\ud800"), /surrogates/);
  assert.throws(() => canonicalJsonJcs([, 1]), /sparse/);
  const withAccessor = Object.defineProperty({}, "value", { enumerable: true, get: () => 1 });
  assert.throws(() => canonicalJsonJcs(withAccessor), /data properties/);
});

const databaseUrl = process.env.MW_TEST_DATABASE_URL;
const skip = databaseUrl ? false : "MW_TEST_DATABASE_URL is not set";
const schema = `mw_audit_${crypto.randomBytes(5).toString("hex")}`;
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
  const migrations = loadMigrations();
  const result = await runMigrationsOnPool(pool, migrations);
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

async function seedWorld(
  worldId: string,
  investigationId: string,
  subject: string,
  role: "owner" | "editor" | "experimenter" | "viewer" | "agent"
): Promise<void> {
  await pool!.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ($1,$1,'solana',$2)", [worldId, subject]);
  await pool!.query("INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)", [subject]);
  await pool!.query("INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)", [worldId, subject, role]);
  await pool!.query(
    "INSERT INTO investigations (id,world_id,pool_address,question) VALUES ($1,$2,'pool','question')",
    [investigationId, worldId]
  );
}

async function addMember(worldId: string, subject: string, role: "owner" | "editor" | "experimenter" | "viewer" | "agent"): Promise<void> {
  await pool!.query("INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)", [subject]);
  await pool!.query("INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)", [worldId, subject, role]);
}

function auditError(code: AgentAuditError["code"]) {
  return (error: unknown) => error instanceof AgentAuditError && error.code === code;
}

test("the forward migration rolls back atomically and can be retried after repair", { skip }, async () => {
  const recoverySchema = `mw_audit_recovery_${crypto.randomBytes(5).toString("hex")}`;
  await admin!.query(`CREATE SCHEMA ${recoverySchema}`);
  const recoveryPool = new pg.Pool({ connectionString: scopedUrl(recoverySchema), max: 2 });
  try {
    const migrations = loadMigrations();
    await runMigrationsOnPool(recoveryPool, migrations.slice(0, 1));
    await recoveryPool.query("CREATE TABLE agent_runs (id text)");
    await assert.rejects(
      runMigrationsOnPool(recoveryPool, migrations),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "migration_failed"
    );
    const [index, stageTable, ledger] = await Promise.all([
      recoveryPool.query<{ present: boolean }>(
        "SELECT to_regclass('investigations_world_id_id_uq') IS NOT NULL AS present"
      ),
      recoveryPool.query<{ present: boolean }>(
        "SELECT to_regclass('agent_stages') IS NOT NULL AS present"
      ),
      recoveryPool.query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version")
    ]);
    assert.equal(index.rows[0]?.present, false, "the index created before the failure is rolled back");
    assert.equal(stageTable.rows[0]?.present, false);
    assert.deepEqual(ledger.rows.map((row) => row.version), [1]);
    await recoveryPool.query("DROP TABLE agent_runs");
    const recovered = await runMigrationsOnPool(recoveryPool, migrations);
    assert.deepEqual(recovered.applied, [
      "0002_agent_audit",
      "0003_agent_research_drafts",
      "0004_experiment_approval"
    ]);
    assert.ok((await recoveryPool.query("SELECT to_regclass('agent_stages') AS name")).rows[0]?.name);
  } finally {
    await recoveryPool.end();
    await admin!.query(`DROP SCHEMA ${recoverySchema} CASCADE`);
  }
});

test("migration stores attributed runs, denied attempts, immutable transitions, and scoped audit reads", { skip }, async () => {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const subject = `human-${crypto.randomUUID()}`;
  const agentOnlySubject = `agent-only-${crypto.randomUUID()}`;
  const secondOwner = `second-owner-${crypto.randomUUID()}`;
  const otherWorldId = crypto.randomUUID();
  const otherInvestigationId = crypto.randomUUID();
  const otherOwner = `other-owner-${crypto.randomUUID()}`;
  await seedWorld(worldId, investigationId, subject, "owner");
  await addMember(worldId, agentOnlySubject, "agent");
  await addMember(worldId, secondOwner, "owner");
  await seedWorld(otherWorldId, otherInvestigationId, otherOwner, "owner");

  const service = createAgentAuditService(pool!, {
    authorizeSecurityAuditRead: async (securitySubject) => securitySubject.startsWith("security-"),
    authorizeSecurityOperation: async () => true
  });
  const agentId = `agent-${crypto.randomUUID()}`;
  const input: CreateRunInput = {
    worldId,
    investigationId,
    initiatedBySubject: subject,
    agentId,
    workflowVersion: "research/v1",
    capabilityProfileRef: "profile/read-only/v1",
    idempotencyKey: "run-create-1"
  };
  const [run, retriedRun] = await Promise.all([service.createRun(input), service.createRun(input)]);
  assert.equal(retriedRun.id, run.id, "concurrent idempotent creates return the same run");
  await assert.rejects(
    service.createRun({ ...input, agentId: `${agentId}-different` }),
    auditError("idempotency_conflict")
  );
  await assert.rejects(
    service.createRun({ ...input, initiatedBySubject: agentOnlySubject, idempotencyKey: "agent-membership-only" }),
    auditError("scope_denied")
  );

  const agent: AuditActor = { kind: "agent", subject: agentId, agentId };
  await service.transitionRun({
    runId: run.id,
    action: "start",
    idempotencyKey: "run-start-1",
    actor: agent
  });
  const stageInput = {
    runId: run.id,
    stageSequence: 1,
    stageType: "market_read",
    agentId,
    configVersion: "market-read/v1",
    input: { query: "safe input" },
    idempotencyKey: "stage-create-1",
    actor: agent
  };
  const [stage, retriedStage] = await Promise.all([
    service.createStage(stageInput),
    service.createStage(stageInput)
  ]);
  assert.equal(retriedStage.id, stage.id);
  await service.transitionStage({
    stageId: stage.id,
    action: "start",
    idempotencyKey: "stage-start-1",
    actor: agent
  });
  const deniedInput: RecordToolAttemptInput = {
    stageId: stage.id,
    toolIdentifier: "read_market",
    toolCatalogVersion: "catalog/v1",
    capabilityRequested: "market.read",
    authorizationOutcome: "denied",
    denialCode: "grant_revoked",
    grantRef: "revoked-grant",
    input: { privateNote: "must-not-be-persisted" },
    idempotencyKey: "tool-denied-1",
    actor: agent
  };
  const [denied, retriedDenied] = await Promise.all([
    service.recordToolAttempt(deniedInput),
    service.recordToolAttempt(deniedInput)
  ]);
  assert.equal(retriedDenied.id, denied.id);
  assert.equal(denied.state, "denied");
  assert.equal(denied.authorization_outcome, "denied");
  assert.match(denied.input_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(denied).includes("must-not-be-persisted"), false);

  const allowed = await service.recordToolAttempt({
    stageId: stage.id,
    toolIdentifier: "read_market",
    toolCatalogVersion: "catalog/v1",
    capabilityRequested: "market.read",
    authorizationOutcome: "allowed",
    grantRef: "grant-1",
    input: { query: "bounded" },
    idempotencyKey: "tool-allowed-1",
    actor: agent
  });
  await service.finishToolInvocation({
    invocationId: allowed.id,
    action: "succeed",
    output: { result: "bounded result" },
    idempotencyKey: "tool-finish-1",
    actor: agent
  });
  const completedStage = await service.transitionStage({
    stageId: stage.id,
    action: "complete",
    output: { summary: "done" },
    idempotencyKey: "stage-complete-1",
    actor: agent
  });
  assert.equal(completedStage.state, "completed");
  const completedRun = await service.transitionRun({
    runId: run.id,
    action: "complete",
    idempotencyKey: "run-complete-1",
    actor: agent
  });
  assert.equal(completedRun.state, "completed");
  const retention = await pool!.query<{ valid: boolean }>(
    "SELECT retention_expires_at = terminal_at + interval '12 months' AS valid FROM agent_runs WHERE id = $1",
    [run.id]
  );
  assert.equal(retention.rows[0]?.valid, true);
  const deniedEvent = await pool!.query<{ event_id: string }>(
    "SELECT event_id FROM agent_audit_events WHERE run_id = $1 AND event_type = 'tool.denied'",
    [run.id]
  );
  const correctedEvent = await service.correctAuditEvent({
    eventId: deniedEvent.rows[0]!.event_id,
    reason: "Clarify the recorded authorization outcome",
    correction: { authorization_outcome: "denied", source: "authorization service" },
    idempotencyKey: "denied-event-correction-1",
    actor: { kind: "human", subject }
  });
  assert.equal(correctedEvent.event_type, "audit.corrected");
  assert.equal((correctedEvent.event_payload as { details: { corrects_event_id: string } }).details.corrects_event_id,
    deniedEvent.rows[0]!.event_id);
  await assert.rejects(
    service.transitionRun({
      runId: run.id,
      action: "cancel",
      terminationReason: "late_cancel",
      idempotencyKey: "run-cancel-after-complete",
      actor: agent
    }),
    auditError("invalid_transition")
  );

  await assert.rejects(
    service.readRunAudit({ runId: run.id, readerSubject: agentOnlySubject, reason: "agent membership" }),
    auditError("audit_access_denied")
  );
  await assert.rejects(
    service.readRunAudit({ runId: crypto.randomUUID(), readerSubject: agentOnlySubject, reason: "unknown run" }),
    auditError("audit_access_denied")
  );
  await assert.rejects(
    service.readRunAudit({ runId: run.id, readerSubject: otherOwner, reason: "other world" }),
    auditError("audit_access_denied")
  );
  const audit = await service.readRunAudit({
    runId: run.id,
    readerSubject: subject
  });
  assert.equal(audit.toolInvocations.length, 2);
  assert.ok(audit.toolInvocations.some((invocation) => invocation.state === "denied"));
  assert.ok(audit.events.some((event) => event.event_type === "tool.denied"));
  assert.ok(audit.events.some((event) => event.event_type === "audit.corrected"));
  const ownerRead = await service.readRunAudit({
    runId: run.id,
    readerSubject: secondOwner,
    reason: "incident review"
  });
  assert.ok(ownerRead.events.some((event) => event.event_type === "audit.accessed"));
  const securityRead = await service.readRunAudit({
    runId: run.id,
    readerSubject: `security-${crypto.randomUUID()}`,
    reason: "authorized investigation"
  });
  assert.ok(securityRead.events.some(
    (event) => event.event_type === "audit.accessed" && event.actor_kind === "security_operator"
  ));
});

test("legal holds gate expiry eligibility and remain attributable until explicitly released", { skip }, async () => {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const subject = `human-${crypto.randomUUID()}`;
  await seedWorld(worldId, investigationId, subject, "owner");
  const service = createAgentAuditService(pool!, {
    authorizeSecurityOperation: async () => true
  });
  const agentId = `agent-${crypto.randomUUID()}`;
  const actor: AuditActor = { kind: "agent", subject: agentId, agentId };
  const run = await service.createRun({
    worldId,
    investigationId,
    initiatedBySubject: subject,
    agentId,
    workflowVersion: "research/v1",
    capabilityProfileRef: "profile/read-only/v1",
    idempotencyKey: "held-run-create"
  });
  const activeEligibility = await service.getExpiryEligibility({ type: "run", id: run.id });
  assert.equal(activeEligibility.terminal, false);
  assert.equal(activeEligibility.eligible, false);
  await service.transitionRun({
    runId: run.id,
    action: "start",
    idempotencyKey: "held-run-start",
    actor
  });
  await service.transitionRun({
    runId: run.id,
    action: "complete",
    idempotencyKey: "held-run-complete",
    actor
  });
  const heldBy = `security-${crypto.randomUUID()}`;
  const securityActor: AuditActor = { kind: "security_operator", subject: heldBy };
  const hold = await service.placeAuditHold({
    runId: run.id,
    targetType: "run",
    ownerSubject: heldBy,
    reason: "identified security investigation",
    reviewAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    idempotencyKey: "hold-create-1",
    actor: securityActor
  });
  const future = new Date(Date.now() + 13 * 31 * 24 * 60 * 60 * 1000);
  const heldEligibility = await service.getExpiryEligibility({ type: "run", id: run.id }, future);
  assert.equal(heldEligibility.terminal, true);
  assert.equal(heldEligibility.held, true);
  assert.equal(heldEligibility.eligible, false);

  const release = await service.releaseAuditHold({
    holdId: hold.id,
    releasedBySubject: heldBy,
    reason: "investigation closed",
    idempotencyKey: "hold-release-1",
    actor: securityActor
  });
  assert.equal(release.hold_id, hold.id);
  const releasedEligibility = await service.getExpiryEligibility({ type: "run", id: run.id }, future);
  assert.equal(releasedEligibility.held, false);
  assert.equal(releasedEligibility.eligible, true);
  const audit = await service.readRunAudit({ runId: run.id, readerSubject: subject });
  assert.equal(audit.holds[0]?.id, hold.id);
  assert.equal(audit.holdReleases[0]?.hold_id, hold.id);
  assert.ok(audit.events.some((event) => event.event_type === "legal_hold.placed"));
  assert.ok(audit.events.some((event) => event.event_type === "legal_hold.released"));
});

test("failing a run closes active stages and tool invocations with auditable transitions", { skip }, async () => {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const subject = `human-${crypto.randomUUID()}`;
  await seedWorld(worldId, investigationId, subject, "owner");
  const service = createAgentAuditService(pool!);
  const agentId = `agent-${crypto.randomUUID()}`;
  const actor: AuditActor = { kind: "agent", subject: agentId, agentId };
  const run = await service.createRun({
    worldId,
    investigationId,
    initiatedBySubject: subject,
    agentId,
    workflowVersion: "research/v1",
    capabilityProfileRef: "profile/read-only/v1",
    idempotencyKey: "failed-run-create"
  });
  await service.transitionRun({
    runId: run.id,
    action: "start",
    idempotencyKey: "failed-run-start",
    actor
  });
  const stage = await service.createStage({
    runId: run.id,
    stageSequence: 1,
    stageType: "market_read",
    agentId,
    configVersion: "market-read/v1",
    input: { query: "bounded" },
    idempotencyKey: "failed-stage-create",
    actor
  });
  await service.transitionStage({
    stageId: stage.id,
    action: "start",
    idempotencyKey: "failed-stage-start",
    actor
  });
  const invocation = await service.recordToolAttempt({
    stageId: stage.id,
    toolIdentifier: "read_market",
    toolCatalogVersion: "catalog/v1",
    capabilityRequested: "market.read",
    authorizationOutcome: "allowed",
    grantRef: "grant-active",
    input: { query: "bounded" },
    idempotencyKey: "active-tool-attempt",
    actor
  });
  const failedRun = await service.transitionRun({
    runId: run.id,
    action: "fail",
    terminationReason: "workflow_failed",
    safeErrorCode: "workflow_error",
    idempotencyKey: "failed-run-transition",
    actor
  });
  assert.equal(failedRun.state, "failed");
  const audit = await service.readRunAudit({ runId: run.id, readerSubject: subject });
  assert.equal(audit.stages[0]?.state, "cancelled");
  assert.equal(audit.toolInvocations.find((row) => row.id === invocation.id)?.state, "cancelled");
  assert.ok(audit.events.some((event) => event.event_type === "stage.cancelled"));
  assert.ok(audit.events.some((event) => event.event_type === "tool.cancelled"));
});
