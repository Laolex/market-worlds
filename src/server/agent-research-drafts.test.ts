import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import { createAgentAuditService } from "./agent-audit-service.ts";
import {
  createAgentResearchDraftService,
  ResearchDraftError,
  type ResearchDraftContentInput
} from "./agent-research-drafts.ts";
import { hashCanonicalJson } from "./agent-audit-canonical.ts";
import { loadMigrations, runMigrationsOnPool } from "./migration-runner.ts";

const databaseUrl = process.env.MW_TEST_DATABASE_URL;
const skip = databaseUrl ? false : "MW_TEST_DATABASE_URL is not set";
const schema = `mw_research_${crypto.randomBytes(5).toString("hex")}`;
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

async function seedWorld(
  worldId: string,
  investigationId: string,
  subject: string,
  role: "owner" | "editor" | "experimenter" | "viewer" | "agent" = "owner"
): Promise<void> {
  await pool!.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ($1,$1,'solana',$2)", [worldId, subject]);
  await pool!.query("INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)", [subject]);
  await pool!.query("INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)", [worldId, subject, role]);
  await pool!.query(
    "INSERT INTO investigations (id,world_id,pool_address,question) VALUES ($1,$2,'pool','question')",
    [investigationId, worldId]
  );
}

async function addMember(
  worldId: string,
  subject: string,
  role: "owner" | "editor" | "experimenter" | "viewer" | "agent"
): Promise<void> {
  await pool!.query("INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)", [subject]);
  await pool!.query("INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)", [worldId, subject, role]);
}

async function createRun(worldId: string, investigationId: string, subject: string): Promise<string> {
  const audit = createAgentAuditService(pool!);
  const run = await audit.createRun({
    worldId,
    investigationId,
    initiatedBySubject: subject,
    agentId: `agent-${crypto.randomUUID()}`,
    workflowVersion: "research/v1",
    capabilityProfileRef: "profile/read-only/v1",
    idempotencyKey: `run-${crypto.randomUUID()}`
  });
  return run.id;
}

function draftContent(
  observationId?: string,
  evidenceId?: string,
  snapshotId?: string
): ResearchDraftContentInput {
  return {
    brief: {
      title: "Pool liquidity observations",
      summary: "A private draft describing scoped source records.",
      sections: [{ heading: "Context", text: "Sources are scoped to this investigation." }]
    },
    claims: [
      {
        id: "claim-observation",
        kind: "observation",
        statement: "The recorded pool reserve was observed.",
        material: true,
        status: observationId ? "supported" : "unsupported",
        citations: observationId ? [{
          id: "cite-observation",
          sourceType: "observation",
          sourceId: observationId,
          relationship: "supports",
          snapshotScopeId: snapshotId
        }] : [],
        limitations: ["Provider coverage may be incomplete."],
        falsifiers: ["A corrected source observation."]
      },
      {
        id: "claim-evidence",
        kind: "derived_result",
        statement: "The attached evidence supports the bounded conclusion.",
        material: true,
        status: evidenceId ? "supported" : "unsupported",
        citations: evidenceId ? [{
          id: "cite-evidence",
          sourceType: "evidence",
          sourceId: evidenceId,
          relationship: "supports"
        }] : []
      },
      {
        id: "claim-snapshot",
        kind: "observation",
        statement: "The frozen snapshot records this source state.",
        material: true,
        status: snapshotId ? "supported" : "unsupported",
        citations: snapshotId ? [{
          id: "cite-snapshot",
          sourceType: "snapshot",
          sourceId: snapshotId,
          relationship: "supports"
        }] : []
      },
      {
        id: "claim-unknown",
        kind: "unknown",
        statement: "The cause of the movement is unknown.",
        material: true,
        status: "unknown",
        citations: []
      },
      {
        id: "claim-unsupported",
        kind: "hypothesis",
        statement: "No causal claim is supported by this draft.",
        material: true,
        status: "unsupported",
        citations: []
      }
    ],
    disagreements: [{
      id: "disagreement-cause",
      claimIds: ["claim-observation", "claim-unknown"],
      summary: "The observation is recorded, but its cause remains unresolved."
    }]
  };
}

function draftError(code: ResearchDraftError["code"]) {
  return (error: unknown) => error instanceof ResearchDraftError && error.code === code;
}

test("malformed brief sections are rejected as invalid input", async () => {
  const service = createAgentResearchDraftService(pool!);
  const input = {
    runId: crypto.randomUUID(),
    content: draftContent(),
    provenance: "unknown" as const,
    replayability: "unknown" as const,
    idempotencyKey: "malformed-brief-sections",
    actor: { kind: "human" as const, subject: "section-validator-test" }
  };
  for (const sections of ["not-an-array", 42, null, { heading: "Context" }]) {
    const content = structuredClone(input.content);
    Object.assign(content.brief, { sections });
    await assert.rejects(
      service.createDraft({ ...input, content }),
      draftError("invalid_input")
    );
  }
});

test("the forward migration rolls back atomically and can be retried", { skip }, async () => {
  const recoverySchema = `mw_research_recovery_${crypto.randomBytes(5).toString("hex")}`;
  await admin!.query(`CREATE SCHEMA ${recoverySchema}`);
  const recoveryPool = new pg.Pool({ connectionString: scopedUrl(recoverySchema), max: 2 });
  try {
    const migrations = loadMigrations();
    await runMigrationsOnPool(recoveryPool, migrations.slice(0, 2));
    await recoveryPool.query("CREATE TABLE agent_research_draft_versions (draft_id text)");
    await assert.rejects(
      runMigrationsOnPool(recoveryPool, migrations),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "migration_failed"
    );
    const [draftTable, eventTable, ledger] = await Promise.all([
      recoveryPool.query<{ present: boolean }>(
        "SELECT to_regclass('agent_research_drafts') IS NOT NULL AS present"
      ),
      recoveryPool.query<{ present: boolean }>(
        "SELECT to_regclass('agent_research_draft_events') IS NOT NULL AS present"
      ),
      recoveryPool.query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version")
    ]);
    assert.equal(draftTable.rows[0]?.present, false);
    assert.equal(eventTable.rows[0]?.present, false);
    assert.deepEqual(ledger.rows.map((row) => row.version), [1, 2]);
    await recoveryPool.query("DROP TABLE agent_research_draft_versions");
    const recovered = await runMigrationsOnPool(recoveryPool, migrations);
    assert.deepEqual(recovered.applied, [
      "0003_agent_research_drafts",
      "0004_experiment_approval"
    ]);
    assert.ok((await recoveryPool.query("SELECT to_regclass('agent_research_promotions') AS name")).rows[0]?.name);
  } finally {
    await recoveryPool.end();
    await admin!.query(`DROP SCHEMA ${recoverySchema} CASCADE`);
  }
});

test("draft versions persist scoped source hashes and independent provenance/replayability", { skip }, async () => {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const subject = `human-${crypto.randomUUID()}`;
  const observationId = crypto.randomUUID();
  const evidenceId = crypto.randomUUID();
  const snapshotId = crypto.randomUUID();
  await seedWorld(worldId, investigationId, subject);
  const now = new Date();
  await pool!.query(
    `INSERT INTO observations (
       id,world_id,sequence,pool_address,metric,value,units,source,retrieved_at,payload_hash,completeness
     ) VALUES ($1,$2,1,'pool','reserve',100,'USD','test-provider',$3,$4,'complete')`,
    [observationId, worldId, now, "a".repeat(64)]
  );
  const snapshotManifest = { schema_version: "mw-snapshot-test/v1", observation_id: observationId };
  await pool!.query(
    `INSERT INTO snapshots (id,world_id,sequence,manifest_hash,canonical_manifest)
     VALUES ($1,$2,1,$3,$4)`,
    [snapshotId, worldId, hashCanonicalJson(snapshotManifest), snapshotManifest]
  );
  await pool!.query(
    `INSERT INTO evidence (id,investigation_id,kind,source,observation_refs,summary,quality)
     VALUES ($1,$2,'snapshot','test-source',$3::jsonb,'Scoped test evidence','complete')`,
    [evidenceId, investigationId, JSON.stringify([observationId])]
  );
  const runId = await createRun(worldId, investigationId, subject);
  const service = createAgentResearchDraftService(pool!);
  const input = {
    runId,
    content: draftContent(observationId, evidenceId, snapshotId),
    provenance: "canonical_artifact" as const,
    replayability: "not_replayable" as const,
    idempotencyKey: "create-research-draft",
    actor: { kind: "human" as const, subject }
  };
  const [created, retried] = await Promise.all([service.createDraft(input), service.createDraft(input)]);
  assert.equal(created.draft.id, retried.draft.id);
  assert.equal(created.version.version, 1);
  assert.equal(created.version.provenance_classification, "canonical_artifact");
  assert.equal(created.version.replayability_classification, "not_replayable");
  assert.equal(created.version.payload_hash, hashCanonicalJson(created.version.payload));
  assert.match(created.version.payload_hash, /^[0-9a-f]{64}$/);
  const payload = created.version.payload;
  assert.ok(typeof payload === "object" && payload !== null && "content" in payload);
  const content = payload.content;
  assert.ok(typeof content === "object" && content !== null && "claims" in content);
  assert.ok(Array.isArray(content.claims));
  const observations = content.claims.find(
    (claim): claim is Record<string, unknown> => typeof claim === "object" && claim !== null && "id" in claim && claim.id === "claim-observation"
  )!;
  assert.ok(Array.isArray(observations.citations));
  const observationCitation = observations.citations[0];
  assert.ok(typeof observationCitation === "object" && observationCitation !== null && "source_hash" in observationCitation);
  assert.ok(typeof observationCitation.source_hash === "string");
  assert.match(observationCitation.source_hash, /^[0-9a-f]{64}$/);
  assert.equal(observationCitation.investigation_scope_id, investigationId);
  assert.equal(observationCitation.snapshot_scope_id, snapshotId);
  assert.ok(observationCitation.source_metadata);
  const snapshotClaim = content.claims.find(
    (claim): claim is Record<string, unknown> => typeof claim === "object" && claim !== null && "id" in claim && claim.id === "claim-snapshot"
  )!;
  assert.ok(Array.isArray(snapshotClaim.citations));
  const snapshotCitation = snapshotClaim.citations[0];
  assert.ok(typeof snapshotCitation === "object" && snapshotCitation !== null && "source_hash" in snapshotCitation);
  assert.match(String(snapshotCitation.source_hash), /^[0-9a-f]{64}$/);
  const unknown = content.claims.find(
    (claim): claim is Record<string, unknown> => typeof claim === "object" && claim !== null && "id" in claim && claim.id === "claim-unknown"
  )!;
  assert.equal(unknown.status, "unknown");
  assert.ok(Array.isArray(unknown.citations));
  assert.equal(unknown.citations.length, 0);

  const conflictingInput = {
    ...input,
    content: {
      ...input.content,
      brief: { ...input.content.brief, title: "Conflicting idempotent retry" }
    }
  };
  await assert.rejects(service.createDraft(conflictingInput), draftError("idempotency_conflict"));

  const badContent = draftContent();
  badContent.claims[0]!.status = "supported";
  await assert.rejects(
    service.createDraft({
      ...input,
      content: badContent,
      idempotencyKey: "unsupported-material-claim"
    }),
    draftError("invalid_input")
  );
  const foreignEvidenceWorld = crypto.randomUUID();
  const foreignInvestigation = crypto.randomUUID();
  const foreignOwner = `foreign-${crypto.randomUUID()}`;
  const foreignEvidence = crypto.randomUUID();
  await seedWorld(foreignEvidenceWorld, foreignInvestigation, foreignOwner);
  await pool!.query(
    `INSERT INTO evidence (id,investigation_id,kind,source,summary,quality)
     VALUES ($1,$2,'external','test-source','Foreign evidence','partial')`,
    [foreignEvidence, foreignInvestigation]
  );
  const foreignContent = draftContent(observationId, foreignEvidence, snapshotId);
  await assert.rejects(
    service.createDraft({
      ...input,
      content: foreignContent,
      idempotencyKey: "cross-investigation-evidence"
    }),
    draftError("citation_not_found")
  );
  const outsider = `outsider-${crypto.randomUUID()}`;
  await addMember(worldId, outsider, "owner");
  await assert.rejects(
    service.readDraft({ draftId: created.draft.id, readerSubject: outsider }),
    draftError("draft_access_denied")
  );
});

test("promotion binds to one human-approved version and a later edit invalidates it", { skip }, async () => {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const subject = `human-${crypto.randomUUID()}`;
  const otherOwner = `other-${crypto.randomUUID()}`;
  await seedWorld(worldId, investigationId, subject);
  await addMember(worldId, otherOwner, "owner");
  const runId = await createRun(worldId, investigationId, subject);
  const service = createAgentResearchDraftService(pool!);
  const created = await service.createDraft({
    runId,
    content: draftContent(),
    provenance: "attributed_external",
    replayability: "partially_replayable",
    idempotencyKey: "promotion-draft-create",
    actor: { kind: "human", subject }
  });
  const canonicalBefore = await pool!.query(
    `SELECT i.status, i.conclusion, i.version,
       (SELECT count(*)::int FROM hypotheses WHERE investigation_id = i.id) AS hypotheses,
       (SELECT count(*)::int FROM evidence WHERE investigation_id = i.id) AS evidence
     FROM investigations i WHERE i.id = $1`,
    [investigationId]
  );
  const promoteInput = {
    draftId: created.draft.id,
    expectedVersion: 1,
    idempotencyKey: "promote-version-one",
    actor: { kind: "human" as const, subject }
  };
  const [firstPromotion, promotionRetry] = await Promise.all([
    service.promoteDraft(promoteInput),
    service.promoteDraft(promoteInput)
  ]);
  assert.equal(firstPromotion.promotion.id, promotionRetry.promotion.id);
  assert.equal(firstPromotion.promotion.draft_version, 1);
  assert.equal(firstPromotion.promotion.approved_payload_hash, created.version.payload_hash);
  assert.equal(firstPromotion.promotion.approved_by_subject, subject);
  assert.equal(firstPromotion.active, true);
  await assert.rejects(
    service.readDraft({ draftId: created.draft.id, readerSubject: otherOwner }),
    draftError("draft_access_denied")
  );
  await assert.rejects(
    service.promoteDraft({
      ...promoteInput,
      idempotencyKey: "other-human-promotion",
      actor: { kind: "human", subject: otherOwner }
    }),
    draftError("draft_access_denied")
  );

  const revisedContent = draftContent();
  revisedContent.brief.title = "Revised private draft";
  const revised = await service.reviseDraft({
    draftId: created.draft.id,
    expectedVersion: 1,
    content: revisedContent,
    provenance: "unverified",
    replayability: "unknown",
    idempotencyKey: "revise-after-promotion",
    actor: { kind: "human", subject }
  });
  assert.equal(revised.version.version, 2);
  assert.equal(revised.draft.active_approval_version, null);
  assert.equal(revised.promotions[0]?.active, false);
  assert.ok(revised.events.some((event) => event.event_type === "draft.approval_invalidated"));
  assert.ok(revised.events.some((event) => event.event_type === "draft.revised"));
  await assert.rejects(
    service.promoteDraft({
      ...promoteInput,
      idempotencyKey: "stale-version-promotion"
    }),
    draftError("version_conflict")
  );
  const competingRevisions = await Promise.allSettled([
    service.reviseDraft({
      draftId: created.draft.id,
      expectedVersion: 2,
      content: { ...revisedContent, brief: { ...revisedContent.brief, title: "Concurrent revision A" } },
      provenance: "canonical_artifact",
      replayability: "replayable",
      idempotencyKey: "competing-revision-a",
      actor: { kind: "human", subject }
    }),
    service.reviseDraft({
      draftId: created.draft.id,
      expectedVersion: 2,
      content: { ...revisedContent, brief: { ...revisedContent.brief, title: "Concurrent revision B" } },
      provenance: "canonical_artifact",
      replayability: "replayable",
      idempotencyKey: "competing-revision-b",
      actor: { kind: "human", subject }
    })
  ]);
  assert.equal(competingRevisions.filter((result) => result.status === "fulfilled").length, 1);
  const rejectedRevision = competingRevisions.find((result) => result.status === "rejected");
  assert.ok(rejectedRevision?.status === "rejected");
  assert.ok(draftError("version_conflict")(rejectedRevision.reason));
  const secondPromotion = await service.promoteDraft({
    ...promoteInput,
    expectedVersion: 3,
    idempotencyKey: "promote-version-two"
  });
  assert.equal(secondPromotion.promotion.draft_version, 3);
  assert.equal(secondPromotion.promotion.approved_payload_hash, secondPromotion.view.version.payload_hash);
  assert.equal(secondPromotion.promotion.approved_by_subject, subject);
  assert.equal(secondPromotion.active, true);
  assert.deepEqual(
    (await pool!.query(
      `SELECT i.status, i.conclusion, i.version,
         (SELECT count(*)::int FROM hypotheses WHERE investigation_id = i.id) AS hypotheses,
         (SELECT count(*)::int FROM evidence WHERE investigation_id = i.id) AS evidence
       FROM investigations i WHERE i.id = $1`,
      [investigationId]
    )).rows,
    canonicalBefore.rows
  );
  const versions = await pool!.query<{ version: number; payload_hash: string }>(
    "SELECT version, payload_hash FROM agent_research_draft_versions WHERE draft_id = $1 ORDER BY version",
    [created.draft.id]
  );
  assert.deepEqual(versions.rows.map((row) => row.version), [1, 2, 3]);
  assert.equal(versions.rows[0]?.payload_hash, created.version.payload_hash);
  assert.ok(versions.rows.every((row) => /^[0-9a-f]{64}$/.test(row.payload_hash)));
});

test("membership revocation denies private draft reads, and reads do not extend run retention", { skip }, async () => {
  const worldId = crypto.randomUUID();
  const investigationId = crypto.randomUUID();
  const subject = `human-${crypto.randomUUID()}`;
  await seedWorld(worldId, investigationId, subject);
  const audit = createAgentAuditService(pool!);
  const run = await audit.createRun({
    worldId,
    investigationId,
    initiatedBySubject: subject,
    agentId: `agent-${crypto.randomUUID()}`,
    workflowVersion: "research/v1",
    capabilityProfileRef: "profile/read-only/v1",
    idempotencyKey: "terminal-draft-run"
  });
  await audit.transitionRun({
    runId: run.id,
    action: "start",
    idempotencyKey: "terminal-draft-run-start",
    actor: { kind: "agent", subject: run.agent_id, agentId: run.agent_id }
  });
  await audit.transitionRun({
    runId: run.id,
    action: "complete",
    idempotencyKey: "terminal-draft-run-complete",
    actor: { kind: "agent", subject: run.agent_id, agentId: run.agent_id }
  });
  const service = createAgentResearchDraftService(pool!);
  const input = {
    runId: run.id,
    content: draftContent(),
    provenance: "unknown" as const,
    replayability: "unknown" as const,
    idempotencyKey: "terminal-draft-create",
    actor: { kind: "human" as const, subject }
  };
  const created = await service.createDraft(input);
  const expiryBefore = (await pool!.query<{ retention_expires_at: Date }>(
    "SELECT retention_expires_at FROM agent_runs WHERE id = $1",
    [run.id]
  )).rows[0]!.retention_expires_at;
  await service.readDraft({ draftId: created.draft.id, readerSubject: subject });
  await service.createDraft(input);
  const expiryAfter = (await pool!.query<{ retention_expires_at: Date }>(
    "SELECT retention_expires_at FROM agent_runs WHERE id = $1",
    [run.id]
  )).rows[0]!.retention_expires_at;
  assert.equal(expiryAfter.toISOString(), expiryBefore.toISOString());

  await pool!.query(
    "DELETE FROM world_members WHERE world_id = $1 AND user_id = $2",
    [worldId, subject]
  );
  await assert.rejects(
    service.readDraft({ draftId: created.draft.id, readerSubject: subject }),
    draftError("draft_access_denied")
  );
});
