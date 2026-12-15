import crypto from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { canonicalJsonJcs, hashCanonicalJson, hashIdempotencyKey } from "./agent-audit-canonical.ts";

const DRAFT_SCHEMA = "mw-agent-research-draft/v1";
const VERSION_SCHEMA = "mw-agent-research-draft-version/v1";
const CONTENT_SCHEMA = "mw-agent-research-content/v1";
const PROMOTION_SCHEMA = "mw-agent-research-promotion/v1";
const EVENT_SCHEMA = "mw-agent-research-event/v1";
const SOURCE_SCHEMA = "mw-agent-research-source/v1";
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,254}$/;
const HASH = /^[0-9a-f]{64}$/;

export type ProvenanceClassification =
  | "canonical_artifact"
  | "attributed_external"
  | "unverified"
  | "unknown";
export type ReplayabilityClassification =
  | "replayable"
  | "partially_replayable"
  | "not_replayable"
  | "unknown";
export type ResearchClaimKind =
  | "observation"
  | "derived_result"
  | "hypothesis"
  | "model_interpretation"
  | "unknown";
export type ResearchClaimStatus = "supported" | "unsupported" | "unknown";
export type CitationSourceType = "observation" | "evidence" | "snapshot";
export type CitationRelationship = "supports" | "contradicts" | "limits" | "falsifies";

export type ResearchCitationInput = {
  id: string;
  sourceType: CitationSourceType;
  sourceId: string;
  relationship: CitationRelationship;
  snapshotScopeId?: string | null;
};

export type ResearchClaimInput = {
  id: string;
  kind: ResearchClaimKind;
  statement: string;
  material: boolean;
  status: ResearchClaimStatus;
  citations: ResearchCitationInput[];
  limitations?: string[];
  falsifiers?: string[];
};

export type ResearchDraftContentInput = {
  brief: {
    title: string;
    summary: string;
    sections?: Array<{ heading: string; text: string }>;
  };
  claims: ResearchClaimInput[];
  disagreements: Array<{ id: string; claimIds: string[]; summary: string }>;
};

export type DraftActor = { kind: "human"; subject: string };

export type CreateResearchDraftInput = {
  runId: string;
  content: ResearchDraftContentInput;
  provenance: ProvenanceClassification;
  replayability: ReplayabilityClassification;
  idempotencyKey: string;
  actor: DraftActor;
};

export type ReviseResearchDraftInput = {
  draftId: string;
  expectedVersion: number;
  content: ResearchDraftContentInput;
  provenance: ProvenanceClassification;
  replayability: ReplayabilityClassification;
  idempotencyKey: string;
  actor: DraftActor;
};

export type PromoteResearchDraftInput = {
  draftId: string;
  expectedVersion: number;
  idempotencyKey: string;
  actor: DraftActor;
};

export type ReadResearchDraftInput = {
  draftId: string;
  readerSubject: string;
};

export type ResearchDraftErrorCode =
  | "invalid_input"
  | "run_not_found"
  | "draft_not_found"
  | "draft_access_denied"
  | "citation_not_found"
  | "idempotency_conflict"
  | "version_conflict"
  | "invalid_transition"
  | "integrity_violation";

export class ResearchDraftError extends Error {
  constructor(readonly code: ResearchDraftErrorCode, message: string) {
    super(message);
    this.name = "ResearchDraftError";
  }
}

type JsonRecord = { [key: string]: unknown };

type RunScope = QueryResultRow & {
  id: string;
  world_id: string;
  investigation_id: string;
  initiated_by_subject: string;
};

type DraftRow = QueryResultRow & {
  id: string;
  run_id: string;
  world_id: string;
  investigation_id: string;
  initiated_by_subject: string;
  schema_version: string;
  current_version: number;
  projection_version: number;
  active_approval_version: number | null;
  idempotency_ref: string;
  initial_input_hash: string;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
};

type DraftVersionRow = QueryResultRow & {
  draft_id: string;
  run_id: string;
  version: number;
  schema_version: string;
  created_by_subject: string;
  created_at: Date;
  provenance_classification: ProvenanceClassification;
  replayability_classification: ReplayabilityClassification;
  payload: unknown;
  payload_hash: string;
  input_hash: string;
  idempotency_ref: string;
  request_hash: string;
};

type PromotionRow = QueryResultRow & {
  id: string;
  draft_id: string;
  run_id: string;
  draft_version: number;
  approved_payload_hash: string;
  approved_by_subject: string;
  schema_version: string;
  promoted_at: Date;
  idempotency_ref: string;
  request_hash: string;
};

type DraftEventRow = QueryResultRow & {
  event_sequence: string;
  event_id: string;
  draft_id: string;
  run_id: string;
  aggregate_version: number;
  artifact_version: number;
  event_type: "draft.created" | "draft.revised" | "draft.promoted" | "draft.approval_invalidated";
  schema_version: string;
  occurred_at: Date;
  actor_kind: "human";
  actor_subject: string;
  idempotency_ref: string | null;
  operation_hash: string | null;
  event_payload: unknown;
  payload_hash: string;
};

type NormalizedCitationInput = {
  id: string;
  source_type: CitationSourceType;
  source_id: string;
  relationship: CitationRelationship;
  snapshot_scope_id: string | null;
};

type NormalizedClaimInput = {
  id: string;
  kind: ResearchClaimKind;
  statement: string;
  material: boolean;
  status: ResearchClaimStatus;
  citations: NormalizedCitationInput[];
  limitations: string[];
  falsifiers: string[];
};

type NormalizedContentInput = {
  brief: {
    title: string;
    summary: string;
    sections: Array<{ heading: string; text: string }>;
  };
  claims: NormalizedClaimInput[];
  disagreements: Array<{ id: string; claim_ids: string[]; summary: string }>;
};

type StoredCitation = {
  id: string;
  source_type: CitationSourceType;
  source_id: string;
  source_hash: string;
  source_metadata: JsonRecord;
  relationship: CitationRelationship;
  investigation_scope_id: string;
  snapshot_scope_id: string | null;
};

type StoredContent = {
  brief: NormalizedContentInput["brief"];
  claims: Array<Omit<NormalizedClaimInput, "citations"> & { citations: StoredCitation[] }>;
  disagreements: NormalizedContentInput["disagreements"];
};

export type ResearchDraftView = {
  draft: DraftRow;
  version: DraftVersionRow;
  promotions: Array<PromotionRow & { active: boolean }>;
  events: DraftEventRow[];
};

function invalid(message: string): never {
  throw new ResearchDraftError("invalid_input", message);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.some((candidate) => candidate === value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStoredCitation(value: unknown): value is StoredCitation {
  return isRecord(value) &&
    typeof value.id === "string" &&
    isOneOf(value.source_type, ["observation", "evidence", "snapshot"] as const) &&
    typeof value.source_id === "string" &&
    typeof value.source_hash === "string" &&
    HASH.test(value.source_hash) &&
    isRecord(value.source_metadata) &&
    isOneOf(value.relationship, ["supports", "contradicts", "limits", "falsifies"] as const) &&
    typeof value.investigation_scope_id === "string" &&
    (value.snapshot_scope_id === null || typeof value.snapshot_scope_id === "string");
}

function isStoredContent(value: unknown): value is StoredContent {
  if (!isRecord(value) || !isRecord(value.brief) ||
      typeof value.brief.title !== "string" || typeof value.brief.summary !== "string" ||
      !Array.isArray(value.brief.sections) ||
      !value.brief.sections.every((section) =>
        isRecord(section) && typeof section.heading === "string" && typeof section.text === "string") ||
      !Array.isArray(value.claims) || !Array.isArray(value.disagreements)) {
    return false;
  }
  const claimsValid = value.claims.every((claim) =>
    isRecord(claim) &&
    typeof claim.id === "string" &&
    isOneOf(claim.kind, ["observation", "derived_result", "hypothesis", "model_interpretation", "unknown"] as const) &&
    typeof claim.statement === "string" &&
    typeof claim.material === "boolean" &&
    isOneOf(claim.status, ["supported", "unsupported", "unknown"] as const) &&
    Array.isArray(claim.citations) && claim.citations.every(isStoredCitation) &&
    isStringArray(claim.limitations) &&
    isStringArray(claim.falsifiers));
  const disagreementsValid = value.disagreements.every((disagreement) =>
    isRecord(disagreement) &&
    typeof disagreement.id === "string" &&
    isStringArray(disagreement.claim_ids) &&
    typeof disagreement.summary === "string");
  return claimsValid && disagreementsValid;
}

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0 || value.length > maximum) {
    invalid(`${label} must contain between 1 and ${maximum} characters`);
  }
  return value;
}

function allowKeys(value: JsonRecord, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) invalid(`${label} contains unsupported fields: ${unexpected.join(", ")}`);
}

function requireId(value: unknown, label: string): string {
  const result = requireText(value, label, 255);
  if (!SAFE_ID.test(result)) invalid(`${label} has an invalid format`);
  return result;
}

function requireActor(actor: DraftActor): void {
  if (!actor || actor.kind !== "human") {
    throw new ResearchDraftError("draft_access_denied", "Only an authenticated human may use private draft operations");
  }
  requireText(actor.subject, "Actor subject", 255);
}

function requireClassification(
  value: unknown,
  allowed: readonly string[],
  label: string
): string {
  if (typeof value !== "string" || !allowed.includes(value)) {
    invalid(`${label} has an unsupported classification`);
  }
  return value;
}

function normalizeTextList(value: unknown, label: string, maximumItems: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximumItems) invalid(`${label} must be an array of at most ${maximumItems} items`);
  return value.map((item, index) => requireText(item, `${label}[${index}]`, 2000));
}

function normalizeContent(input: ResearchDraftContentInput): NormalizedContentInput {
  if (!isRecord(input) || !isRecord(input.brief)) invalid("Draft content and brief must be objects");
  allowKeys(input, ["brief", "claims", "disagreements"], "Draft content");
  allowKeys(input.brief, ["title", "summary", "sections"], "Brief");
  const sections = input.brief.sections;
  if (sections !== undefined && (!Array.isArray(sections) || sections.length > 50)) {
    invalid("Brief sections must be an array of at most 50 items");
  }
  for (const [index, section] of (sections ?? []).entries()) {
    if (!isRecord(section)) invalid(`Brief section ${index} must be an object`);
    allowKeys(section, ["heading", "text"], `Brief section ${index}`);
  }
  const brief = {
    title: requireText(input.brief.title, "Brief title", 200),
    summary: requireText(input.brief.summary, "Brief summary", 10_000),
    sections: sections === undefined
      ? []
      : sections.map((section, index) => {
        if (!isRecord(section)) invalid(`Brief section ${index} must be an object`);
        return {
          heading: requireText(section.heading, `Brief section ${index} heading`, 200),
          text: requireText(section.text, `Brief section ${index} text`, 10_000)
        };
      })
  };

  if (!Array.isArray(input.claims) || input.claims.length > 500) {
    invalid("Draft claims must be an array of at most 500 items");
  }
  const claimIds = new Set<string>();
  const citationIds = new Set<string>();
  const claims = input.claims.map((claim, index): NormalizedClaimInput => {
    if (!isRecord(claim)) invalid(`Claim ${index} must be an object`);
    allowKeys(claim, ["id", "kind", "statement", "material", "status", "citations", "limitations", "falsifiers"], `Claim ${index}`);
    const id = requireId(claim.id, `Claim ${index} ID`);
    if (claimIds.has(id)) invalid(`Duplicate claim ID ${id}`);
    claimIds.add(id);
    const kind = requireClassification(
      claim.kind,
      ["observation", "derived_result", "hypothesis", "model_interpretation", "unknown"],
      `Claim ${id} kind`
    ) as ResearchClaimKind;
    const status = requireClassification(
      claim.status,
      ["supported", "unsupported", "unknown"],
      `Claim ${id} status`
    ) as ResearchClaimStatus;
    if (kind === "unknown" && status !== "unknown") {
      invalid(`Unknown claim ${id} must have unknown support status`);
    }
    if (typeof claim.material !== "boolean") invalid(`Claim ${id} material flag must be boolean`);
    if (!Array.isArray(claim.citations) || claim.citations.length > 100) {
      invalid(`Claim ${id} citations must be an array of at most 100 items`);
    }
    const citations = claim.citations.map((citation, citationIndex): NormalizedCitationInput => {
      if (!isRecord(citation)) invalid(`Citation ${citationIndex} on claim ${id} must be an object`);
      allowKeys(citation, ["id", "sourceType", "sourceId", "relationship", "snapshotScopeId"], `Citation ${citationIndex}`);
      const citationId = requireId(citation.id, `Citation ${citationIndex} ID`);
      if (citationIds.has(citationId)) invalid(`Duplicate citation ID ${citationId}`);
      citationIds.add(citationId);
      const sourceType = requireClassification(
        citation.sourceType,
        ["observation", "evidence", "snapshot"],
        `Citation ${citationId} source type`
      ) as CitationSourceType;
      const relationship = requireClassification(
        citation.relationship,
        ["supports", "contradicts", "limits", "falsifies"],
        `Citation ${citationId} relationship`
      ) as CitationRelationship;
      const snapshotScopeId = citation.snapshotScopeId === undefined || citation.snapshotScopeId === null
        ? sourceType === "snapshot" ? requireId(citation.sourceId, `Citation ${citationId} source ID`) : null
        : requireId(citation.snapshotScopeId, `Citation ${citationId} snapshot scope ID`);
      if (sourceType === "snapshot" && snapshotScopeId !== citation.sourceId) {
        invalid(`Snapshot citation ${citationId} must use its source as its snapshot scope`);
      }
      return {
        id: citationId,
        source_type: sourceType,
        source_id: requireId(citation.sourceId, `Citation ${citationId} source ID`),
        relationship,
        snapshot_scope_id: snapshotScopeId
      };
    });
    if (claim.material && status === "supported" && !citations.some((citation) => citation.relationship === "supports")) {
      invalid(`Material claim ${id} needs supporting evidence or an unsupported/unknown status`);
    }
    return {
      id,
      kind,
      statement: requireText(claim.statement, `Claim ${id} statement`, 10_000),
      material: claim.material,
      status,
      citations,
      limitations: normalizeTextList(claim.limitations, `Claim ${id} limitations`, 100),
      falsifiers: normalizeTextList(claim.falsifiers, `Claim ${id} falsifiers`, 100)
    };
  });

  if (!Array.isArray(input.disagreements) || input.disagreements.length > 200) {
    invalid("Draft disagreements must be an array of at most 200 items");
  }
  const disagreementIds = new Set<string>();
  const disagreements = input.disagreements.map((disagreement, index) => {
    if (!isRecord(disagreement)) invalid(`Disagreement ${index} must be an object`);
    allowKeys(disagreement, ["id", "claimIds", "summary"], `Disagreement ${index}`);
    const id = requireId(disagreement.id, `Disagreement ${index} ID`);
    if (disagreementIds.has(id)) invalid(`Duplicate disagreement ID ${id}`);
    disagreementIds.add(id);
    if (!Array.isArray(disagreement.claimIds) || disagreement.claimIds.length < 2) {
      invalid(`Disagreement ${id} must reference at least two claims`);
    }
    const referenced = disagreement.claimIds.map((claimId) => requireId(claimId, `Disagreement ${id} claim ID`));
    if (new Set(referenced).size !== referenced.length || referenced.some((claimId) => !claimIds.has(claimId))) {
      invalid(`Disagreement ${id} must reference distinct claims in this draft version`);
    }
    return {
      id,
      claim_ids: referenced,
      summary: requireText(disagreement.summary, `Disagreement ${id} summary`, 5000)
    };
  });

  return { brief, claims, disagreements };
}

function inputPayloadHash(
  content: NormalizedContentInput,
  provenance: ProvenanceClassification,
  replayability: ReplayabilityClassification
): string {
  return hashCanonicalJson({
    schema_version: CONTENT_SCHEMA,
    provenance_classification: provenance,
    replayability_classification: replayability,
    content
  });
}

function requireHash(expected: string, payload: unknown, label: string): void {
  if (!HASH.test(expected) || hashCanonicalJson(payload) !== expected) {
    throw new ResearchDraftError("integrity_violation", `${label} hash verification failed`);
  }
}

function dateValue(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

async function databaseNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  return result.rows[0]!.now;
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
        throw new AggregateError([error, rollbackError], "Research draft transaction and rollback both failed");
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function requireRun(client: PoolClient, id: string, lock = false): Promise<RunScope> {
  const result = await client.query<RunScope>(
    `SELECT id, world_id, investigation_id, initiated_by_subject
       FROM agent_runs WHERE id = $1${lock ? " FOR UPDATE" : " FOR SHARE"}`,
    [id]
  );
  const run = result.rows[0];
  if (!run) throw new ResearchDraftError("run_not_found", "Agent run was not found");
  return run;
}

async function authorizeInitiator(client: PoolClient, run: RunScope, actor: DraftActor): Promise<void> {
  requireActor(actor);
  if (actor.subject !== run.initiated_by_subject) {
    throw new ResearchDraftError("draft_access_denied", "Private drafts are available only to the initiating human");
  }
  const membership = await client.query<{ role: string }>(
    `SELECT wm.role
       FROM world_members wm
       JOIN users u ON u.id = wm.user_id
      WHERE wm.world_id = $1 AND u.subject = $2
      FOR SHARE OF wm`,
    [run.world_id, actor.subject]
  );
  const role = membership.rows[0]?.role;
  if (role !== "owner" && role !== "editor" && role !== "experimenter" && role !== "viewer") {
    throw new ResearchDraftError("draft_access_denied", "Initiating human no longer has authorized world membership");
  }
}

async function resolveCitation(
  client: PoolClient,
  run: RunScope,
  input: NormalizedCitationInput
): Promise<StoredCitation> {
  let metadata: JsonRecord;
  if (input.source_type === "observation") {
    const result = await client.query<{
      id: string;
      world_id: string;
      pool_address: string;
      metric: string;
      value: string | null;
      units: string;
      source: string;
      source_observed_at: Date | null;
      retrieved_at: Date;
      payload_hash: string;
      endpoint: string | null;
      provider_observed_at: Date | null;
      market_state: unknown;
      completeness: string;
    }>(
      `SELECT id, world_id, pool_address, metric, value, units, source,
              source_observed_at, retrieved_at, payload_hash, endpoint,
              provider_observed_at, market_state, completeness
         FROM observations WHERE id = $1 AND world_id = $2 FOR SHARE`,
      [input.source_id, run.world_id]
    );
    const observation = result.rows[0];
    if (!observation) {
      throw new ResearchDraftError("citation_not_found", `Observation ${input.source_id} was not found in this world`);
    }
    metadata = {
      id: observation.id,
      world_id: observation.world_id,
      pool_address: observation.pool_address,
      metric: observation.metric,
      value: observation.value,
      units: observation.units,
      source: observation.source,
      source_observed_at: dateValue(observation.source_observed_at),
      retrieved_at: observation.retrieved_at.toISOString(),
      payload_hash: observation.payload_hash,
      endpoint: observation.endpoint,
      provider_observed_at: dateValue(observation.provider_observed_at),
      market_state: observation.market_state,
      completeness: observation.completeness
    };
  } else if (input.source_type === "evidence") {
    const result = await client.query<{
      id: string;
      investigation_id: string;
      kind: string;
      source: string;
      observation_refs: unknown;
      summary: string;
      quality: string;
      created_at: Date;
    }>(
      `SELECT id, investigation_id, kind, source, observation_refs, summary, quality, created_at
         FROM evidence WHERE id = $1 AND investigation_id = $2 FOR SHARE`,
      [input.source_id, run.investigation_id]
    );
    const evidence = result.rows[0];
    if (!evidence) {
      throw new ResearchDraftError("citation_not_found", "Evidence citation could not be resolved in this investigation");
    }
    metadata = {
      id: evidence.id,
      investigation_id: evidence.investigation_id,
      kind: evidence.kind,
      source: evidence.source,
      observation_refs: evidence.observation_refs,
      summary: evidence.summary,
      quality: evidence.quality,
      created_at: evidence.created_at.toISOString()
    };
  } else {
    const result = await client.query<{
      id: string;
      world_id: string;
      sequence: string;
      manifest_hash: string;
      created_at: Date;
    }>(
      `SELECT id, world_id, sequence, manifest_hash, created_at
         FROM snapshots WHERE id = $1 AND world_id = $2 FOR SHARE`,
      [input.source_id, run.world_id]
    );
    const snapshot = result.rows[0];
    if (!snapshot) {
      throw new ResearchDraftError("citation_not_found", "Snapshot citation could not be resolved in this world");
    }
    metadata = {
      id: snapshot.id,
      world_id: snapshot.world_id,
      sequence: snapshot.sequence,
      manifest_hash: snapshot.manifest_hash,
      created_at: snapshot.created_at.toISOString()
    };
  }

  let snapshotScopeId = input.snapshot_scope_id;
  if (snapshotScopeId !== null) {
    const snapshot = await client.query(
      "SELECT 1 FROM snapshots WHERE id = $1 AND world_id = $2 FOR SHARE",
      [snapshotScopeId, run.world_id]
    );
    if (!snapshot.rowCount) {
      throw new ResearchDraftError("citation_not_found", "Snapshot scope could not be resolved in this world");
    }
  }

  const sourceHash = hashCanonicalJson({
    schema_version: SOURCE_SCHEMA,
    source_type: input.source_type,
    source_id: input.source_id,
    world_id: run.world_id,
    investigation_scope_id: run.investigation_id,
    snapshot_scope_id: snapshotScopeId,
    source_metadata: metadata
  });
  return {
    id: input.id,
    source_type: input.source_type,
    source_id: input.source_id,
    source_hash: sourceHash,
    source_metadata: metadata,
    relationship: input.relationship,
    investigation_scope_id: run.investigation_id,
    snapshot_scope_id: snapshotScopeId
  };
}

async function resolveContent(
  client: PoolClient,
  run: RunScope,
  content: NormalizedContentInput
): Promise<StoredContent> {
  const claims: StoredContent["claims"] = [];
  for (const claim of content.claims) {
    const citations: StoredCitation[] = [];
    for (const citation of claim.citations) {
      citations.push(await resolveCitation(client, run, citation));
    }
    claims.push({
      id: claim.id,
      kind: claim.kind,
      statement: claim.statement,
      material: claim.material,
      status: claim.status,
      citations,
      limitations: claim.limitations,
      falsifiers: claim.falsifiers
    });
  }
  return { brief: content.brief, claims, disagreements: content.disagreements };
}

function versionPayload(
  draft: Pick<DraftRow, "id" | "run_id" | "world_id" | "investigation_id" | "initiated_by_subject">,
  version: number,
  provenance: ProvenanceClassification,
  replayability: ReplayabilityClassification,
  content: StoredContent
): JsonRecord {
  return {
    schema_version: VERSION_SCHEMA,
    content_schema_version: CONTENT_SCHEMA,
    draft_id: draft.id,
    run_id: draft.run_id,
    world_id: draft.world_id,
    investigation_id: draft.investigation_id,
    initiated_by_subject: draft.initiated_by_subject,
    artifact_version: version,
    provenance_classification: provenance,
    replayability_classification: replayability,
    content
  };
}

function verifyVersion(version: DraftVersionRow, draft: DraftRow): void {
  requireHash(version.payload_hash, version.payload, `Draft ${draft.id} version ${version.version}`);
  if (!isRecord(version.payload) ||
      version.schema_version !== VERSION_SCHEMA ||
      version.payload.schema_version !== version.schema_version ||
      version.payload.content_schema_version !== CONTENT_SCHEMA ||
      version.payload.draft_id !== draft.id ||
      version.payload.run_id !== draft.run_id ||
      version.payload.world_id !== draft.world_id ||
      version.payload.investigation_id !== draft.investigation_id ||
      version.payload.initiated_by_subject !== draft.initiated_by_subject ||
      version.created_by_subject !== draft.initiated_by_subject ||
      version.payload.artifact_version !== version.version ||
      version.payload.provenance_classification !== version.provenance_classification ||
      version.payload.replayability_classification !== version.replayability_classification ||
      !isStoredContent(version.payload.content)) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} version ${version.version} columns do not match its payload`);
  }
  if (!HASH.test(version.input_hash)) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} version ${version.version} has an invalid input hash`);
  }
  const action = version.version === 1 ? "create" : "revise";
  requireHash(version.request_hash, {
    schema_version: VERSION_SCHEMA,
    action,
    draft_id: draft.id,
    artifact_version: version.version,
    input_hash: version.input_hash,
    idempotency_ref: version.idempotency_ref
  }, `Draft ${draft.id} version ${version.version} request`);
}

function verifyDraft(draft: DraftRow): void {
  if (draft.schema_version !== DRAFT_SCHEMA || !HASH.test(draft.initial_input_hash)) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has an unsupported schema version`);
  }
  requireHash(draft.request_hash, {
    schema_version: DRAFT_SCHEMA,
    action: "create",
    run_id: draft.run_id,
    initiated_by_subject: draft.initiated_by_subject,
    input_hash: draft.initial_input_hash,
    idempotency_ref: draft.idempotency_ref
  }, `Draft ${draft.id} creation request`);
}

function eventPayload(
  eventId: string,
  draft: DraftRow,
  aggregateVersion: number,
  artifactVersion: number,
  eventType: DraftEventRow["event_type"],
  actor: DraftActor,
  occurredAt: Date,
  idempotencyRef: string | null,
  operationHash: string | null,
  details: JsonRecord
): JsonRecord {
  return {
    schema_version: EVENT_SCHEMA,
    event_id: eventId,
    draft_id: draft.id,
    run_id: draft.run_id,
    aggregate_version: aggregateVersion,
    artifact_version: artifactVersion,
    event_type: eventType,
    occurred_at: occurredAt.toISOString(),
    actor: { kind: actor.kind, subject: actor.subject },
    idempotency_ref: idempotencyRef,
    operation_hash: operationHash,
    details
  };
}

function eventOperationHash(input: {
  draft: Pick<DraftRow, "id">;
  aggregateVersion: number;
  artifactVersion: number;
  eventType: DraftEventRow["event_type"];
  actor: DraftActor;
  idempotencyRef: string;
  details: JsonRecord;
}): string {
  return hashCanonicalJson({
    schema_version: EVENT_SCHEMA,
    draft_id: input.draft.id,
    aggregate_version: input.aggregateVersion,
    artifact_version: input.artifactVersion,
    event_type: input.eventType,
    actor_subject: input.actor.subject,
    idempotency_ref: input.idempotencyRef,
    details: input.details
  });
}

async function insertEvent(
  client: PoolClient,
  input: {
    draft: DraftRow;
    aggregateVersion: number;
    artifactVersion: number;
    eventType: DraftEventRow["event_type"];
    actor: DraftActor;
    occurredAt: Date;
    idempotencyRef?: string | null;
    details: JsonRecord;
  }
): Promise<DraftEventRow> {
  const eventId = crypto.randomUUID();
  const idempotencyRef = input.idempotencyRef ?? null;
  const operationHash = idempotencyRef === null
    ? null
    : eventOperationHash({
      draft: input.draft,
      aggregateVersion: input.aggregateVersion,
      artifactVersion: input.artifactVersion,
      eventType: input.eventType,
      actor: input.actor,
      idempotencyRef,
      details: input.details
    });
  const payload = eventPayload(
    eventId,
    input.draft,
    input.aggregateVersion,
    input.artifactVersion,
    input.eventType,
    input.actor,
    input.occurredAt,
    idempotencyRef,
    operationHash,
    input.details
  );
  const result = await client.query<DraftEventRow>(
    `INSERT INTO agent_research_draft_events (
       event_id, draft_id, run_id, aggregate_version, artifact_version, event_type,
       schema_version, occurred_at, actor_kind, actor_subject, idempotency_ref,
       operation_hash, event_payload, payload_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'human',$9,$10,$11,$12,$13)
     RETURNING *`,
    [
      eventId, input.draft.id, input.draft.run_id, input.aggregateVersion,
      input.artifactVersion, input.eventType, EVENT_SCHEMA, input.occurredAt,
      input.actor.subject, idempotencyRef, operationHash, payload, hashCanonicalJson(payload)
    ]
  );
  return result.rows[0]!;
}

function verifyEvent(event: DraftEventRow): void {
  requireHash(event.payload_hash, event.event_payload, `Draft event ${event.event_id}`);
  const payload = event.event_payload;
  if (!isRecord(payload) ||
      payload.schema_version !== event.schema_version ||
      payload.schema_version !== EVENT_SCHEMA ||
      payload.event_id !== event.event_id ||
      payload.draft_id !== event.draft_id ||
      payload.run_id !== event.run_id ||
      payload.aggregate_version !== event.aggregate_version ||
      payload.artifact_version !== event.artifact_version ||
      payload.event_type !== event.event_type ||
      payload.occurred_at !== event.occurred_at.toISOString() ||
      payload.idempotency_ref !== event.idempotency_ref ||
      payload.operation_hash !== event.operation_hash ||
      !isRecord(payload.actor) ||
      payload.actor.kind !== event.actor_kind ||
      payload.actor.subject !== event.actor_subject ||
      !isRecord(payload.details)) {
    throw new ResearchDraftError("integrity_violation", `Draft event ${event.event_id} columns do not match its payload`);
  }
  if (event.event_type === "draft.approval_invalidated") {
    if (event.idempotency_ref !== null || event.operation_hash !== null) {
      throw new ResearchDraftError("integrity_violation", `Draft event ${event.event_id} has invalid operation metadata`);
    }
  } else if (
    event.idempotency_ref === null ||
    event.operation_hash !== eventOperationHash({
      draft: { id: event.draft_id },
      aggregateVersion: event.aggregate_version,
      artifactVersion: event.artifact_version,
      eventType: event.event_type,
      actor: { kind: "human", subject: event.actor_subject },
      idempotencyRef: event.idempotency_ref,
      details: payload.details
    })
  ) {
    throw new ResearchDraftError("integrity_violation", `Draft event ${event.event_id} operation hash verification failed`);
  }
}

function promotionRequestPayload(promotion: PromotionRow): JsonRecord {
  return {
    schema_version: promotion.schema_version,
    draft_id: promotion.draft_id,
    run_id: promotion.run_id,
    draft_version: promotion.draft_version,
    approved_payload_hash: promotion.approved_payload_hash,
    approved_by_subject: promotion.approved_by_subject,
    idempotency_ref: promotion.idempotency_ref
  };
}

function verifyPromotion(promotion: PromotionRow, draft: DraftRow): void {
  requireHash(promotion.request_hash, promotionRequestPayload(promotion), `Promotion ${promotion.id}`);
  if (promotion.schema_version !== PROMOTION_SCHEMA ||
      promotion.draft_id !== draft.id ||
      promotion.run_id !== draft.run_id ||
      promotion.approved_by_subject !== draft.initiated_by_subject) {
    throw new ResearchDraftError("integrity_violation", `Promotion ${promotion.id} does not match its draft`);
  }
}

function eventDetails(event: DraftEventRow): JsonRecord {
  const payload = event.event_payload;
  if (!isRecord(payload) || !isRecord(payload.details)) {
    throw new ResearchDraftError("integrity_violation", `Draft event ${event.event_id} has invalid details`);
  }
  return payload.details;
}

function verifyHistory(
  draft: DraftRow,
  events: DraftEventRow[],
  promotions: PromotionRow[],
  versions: DraftVersionRow[]
): void {
  if (events.length === 0) throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has no events`);
  let artifactVersion = 0;
  let activeApprovalVersion: number | null = null;
  let pendingInvalidationVersion: number | null = null;
  const promotedIds = new Set<string>();
  for (const [index, event] of events.entries()) {
    verifyEvent(event);
    if (event.actor_subject !== draft.initiated_by_subject) {
      throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} event has an unexpected actor`);
    }
    if (event.aggregate_version !== index + 1) {
      throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} event versions are discontinuous`);
    }
    if (event.event_type === "draft.created") {
      const details = eventDetails(event);
      if (index !== 0 || event.artifact_version !== 1 ||
          details.payload_hash !== versions[0]?.payload_hash) {
        throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has an invalid creation event`);
      }
      artifactVersion = 1;
    } else if (event.event_type === "draft.revised") {
      const details = eventDetails(event);
      if (activeApprovalVersion !== null ||
          (pendingInvalidationVersion !== null && event.artifact_version !== pendingInvalidationVersion) ||
          event.artifact_version !== artifactVersion + 1 ||
          details.payload_hash !== versions[event.artifact_version - 1]?.payload_hash) {
        throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has an invalid revision sequence`);
      }
      artifactVersion = event.artifact_version;
      pendingInvalidationVersion = null;
    } else if (event.event_type === "draft.promoted") {
      const details = eventDetails(event);
      const promotion = promotions.find((candidate) => candidate.id === details.promotion_id);
      if (event.artifact_version !== artifactVersion || activeApprovalVersion !== null ||
          !promotion ||
          promotedIds.has(promotion.id) ||
          promotion.draft_version !== event.artifact_version ||
          details.approved_payload_hash !== promotion.approved_payload_hash) {
        throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has an invalid promotion event`);
      }
      activeApprovalVersion = event.artifact_version;
      promotedIds.add(promotion.id);
    } else {
      const details = eventDetails(event);
      const promotion = promotions.find((candidate) => candidate.id === details.promotion_id);
      if (activeApprovalVersion !== event.artifact_version ||
          !promotion ||
          promotion.draft_version !== event.artifact_version ||
          details.invalidated_version !== event.artifact_version ||
          details.superseded_by_version !== event.artifact_version + 1 ||
          details.approved_payload_hash !== promotion.approved_payload_hash) {
        throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has an invalid approval invalidation event`);
      }
      activeApprovalVersion = null;
      pendingInvalidationVersion = event.artifact_version + 1;
    }
  }
  if (pendingInvalidationVersion !== null) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} has an unpaired approval invalidation`);
  }
  if (artifactVersion !== draft.current_version ||
      activeApprovalVersion !== draft.active_approval_version ||
      events[events.length - 1]!.aggregate_version !== draft.projection_version) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} projection does not match its event history`);
  }
  if (activeApprovalVersion !== null &&
      promotions.filter((promotion) => promotion.draft_version === activeApprovalVersion).length !== 1) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} active approval is missing`);
  }
  if (promotedIds.size !== promotions.length || promotions.some((promotion) => !promotedIds.has(promotion.id))) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} promotions do not match their event history`);
  }
}

async function verifyCitationSources(
  client: PoolClient,
  draft: DraftRow,
  content: StoredContent
): Promise<void> {
  const run: RunScope = {
    id: draft.run_id,
    world_id: draft.world_id,
    investigation_id: draft.investigation_id,
    initiated_by_subject: draft.initiated_by_subject
  };
  for (const claim of content.claims) {
    for (const citation of claim.citations) {
      const resolved = await resolveCitation(client, run, {
        id: citation.id,
        source_type: citation.source_type,
        source_id: citation.source_id,
        relationship: citation.relationship,
        snapshot_scope_id: citation.snapshot_scope_id
      });
      if (resolved.source_hash !== citation.source_hash ||
          canonicalJsonJcs(resolved.source_metadata) !== canonicalJsonJcs(citation.source_metadata) ||
          citation.investigation_scope_id !== draft.investigation_id) {
        throw new ResearchDraftError("integrity_violation", `Citation ${citation.id} no longer matches its source`);
      }
    }
  }
}

async function readView(
  client: PoolClient,
  draft: DraftRow,
  includeSources = true
): Promise<ResearchDraftView> {
  verifyDraft(draft);
  const versionResult = await client.query<DraftVersionRow>(
    "SELECT * FROM agent_research_draft_versions WHERE draft_id = $1 ORDER BY version",
    [draft.id]
  );
  const promotionResult = await client.query<PromotionRow>(
    "SELECT * FROM agent_research_promotions WHERE draft_id = $1 ORDER BY draft_version",
    [draft.id]
  );
  const eventResult = await client.query<DraftEventRow>(
    "SELECT * FROM agent_research_draft_events WHERE draft_id = $1 ORDER BY aggregate_version",
    [draft.id]
  );
  if (versionResult.rows.length !== draft.current_version) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} version history is incomplete`);
  }
  for (const [index, historicalVersion] of versionResult.rows.entries()) {
    if (historicalVersion.version !== index + 1) {
      throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} version history is discontinuous`);
    }
    verifyVersion(historicalVersion, draft);
  }
  const version = versionResult.rows[draft.current_version - 1];
  if (!version || versionResult.rows[0]!.input_hash !== draft.initial_input_hash) {
    throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} initial or current version is missing`);
  }
  for (const promotion of promotionResult.rows) {
    verifyPromotion(promotion, draft);
    if (versionResult.rows[promotion.draft_version - 1]?.payload_hash !== promotion.approved_payload_hash) {
      throw new ResearchDraftError("integrity_violation", `Promotion ${promotion.id} references a different draft payload`);
    }
  }
  verifyHistory(draft, eventResult.rows, promotionResult.rows, versionResult.rows);
  if (includeSources) {
    const payload = version.payload;
    if (!isRecord(payload) || !isStoredContent(payload.content)) {
      throw new ResearchDraftError("integrity_violation", `Draft ${draft.id} content is malformed`);
    }
    await verifyCitationSources(client, draft, payload.content);
  }
  return {
    draft,
    version,
    promotions: promotionResult.rows.map((promotion) => ({
      ...promotion,
      active: promotion.draft_version === draft.active_approval_version
    })),
    events: eventResult.rows
  };
}

async function insertVersion(
  client: PoolClient,
  input: {
    draft: DraftRow;
    version: number;
    actor: DraftActor;
    provenance: ProvenanceClassification;
    replayability: ReplayabilityClassification;
    content: StoredContent;
    inputHash: string;
    idempotencyRef: string;
    requestHash: string;
    createdAt: Date;
  }
): Promise<DraftVersionRow> {
  const payload = versionPayload(
    input.draft, input.version, input.provenance, input.replayability, input.content
  );
  const result = await client.query<DraftVersionRow>(
    `INSERT INTO agent_research_draft_versions (
       draft_id, run_id, version, schema_version, created_by_subject, created_at,
       provenance_classification, replayability_classification, payload, payload_hash,
       input_hash, idempotency_ref, request_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING *`,
    [
      input.draft.id, input.draft.run_id, input.version, VERSION_SCHEMA,
      input.actor.subject, input.createdAt, input.provenance, input.replayability,
      payload, hashCanonicalJson(payload), input.inputHash, input.idempotencyRef, input.requestHash
    ]
  );
  return result.rows[0]!;
}

export function createAgentResearchDraftService(pool: Pool) {
  async function createDraft(input: CreateResearchDraftInput): Promise<ResearchDraftView> {
    requireId(input.runId, "Run ID");
    requireActor(input.actor);
    const normalized = normalizeContent(input.content);
    const provenance = requireClassification(
      input.provenance, ["canonical_artifact", "attributed_external", "unverified", "unknown"], "Provenance"
    ) as ProvenanceClassification;
    const replayability = requireClassification(
      input.replayability, ["replayable", "partially_replayable", "not_replayable", "unknown"], "Replayability"
    ) as ReplayabilityClassification;
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    const inputHash = inputPayloadHash(normalized, provenance, replayability);
    return inTransaction(pool, async (client) => {
      const run = await requireRun(client, input.runId, true);
      await authorizeInitiator(client, run, input.actor);
      const requestHash = hashCanonicalJson({
        schema_version: DRAFT_SCHEMA,
        action: "create",
        run_id: run.id,
        initiated_by_subject: run.initiated_by_subject,
        input_hash: inputHash,
        idempotency_ref: idempotencyRef
      });
      const existing = await client.query<DraftRow>(
        `SELECT * FROM agent_research_drafts
          WHERE run_id = $1 AND initiated_by_subject = $2 AND idempotency_ref = $3
          FOR UPDATE`,
        [run.id, run.initiated_by_subject, idempotencyRef]
      );
      if (existing.rowCount) {
        const draft = existing.rows[0]!;
        verifyDraft(draft);
        if (draft.initial_input_hash !== inputHash || draft.request_hash !== requestHash) {
          throw new ResearchDraftError("idempotency_conflict", "Idempotency key was reused for a different draft");
        }
        return readView(client, draft);
      }
      const draftId = crypto.randomUUID();
      const createdAt = await databaseNow(client);
      const draftInsert = await client.query<DraftRow>(
        `INSERT INTO agent_research_drafts (
           id, run_id, world_id, investigation_id, initiated_by_subject, schema_version,
           current_version, projection_version, active_approval_version, idempotency_ref,
           initial_input_hash, request_hash, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,1,1,NULL,$7,$8,$9,$10,$10)
         RETURNING *`,
        [
          draftId, run.id, run.world_id, run.investigation_id,
          run.initiated_by_subject, DRAFT_SCHEMA, idempotencyRef, inputHash, requestHash, createdAt
        ]
      );
      const draft = draftInsert.rows[0]!;
      const content = await resolveContent(client, run, normalized);
      const versionRequestHash = hashCanonicalJson({
        schema_version: VERSION_SCHEMA,
        action: "create",
        draft_id: draft.id,
        artifact_version: 1,
        input_hash: inputHash,
        idempotency_ref: idempotencyRef
      });
      const version = await insertVersion(client, {
        draft,
        version: 1,
        actor: input.actor,
        provenance,
        replayability,
        content,
        inputHash,
        idempotencyRef,
        requestHash: versionRequestHash,
        createdAt
      });
      verifyVersion(version, draft);
      await insertEvent(client, {
        draft,
        aggregateVersion: 1,
        artifactVersion: 1,
        eventType: "draft.created",
        actor: input.actor,
        occurredAt: createdAt,
        idempotencyRef,
        details: { payload_hash: version.payload_hash }
      });
      return readView(client, draft);
    });
  }

  async function reviseDraft(input: ReviseResearchDraftInput): Promise<ResearchDraftView> {
    requireId(input.draftId, "Draft ID");
    requireActor(input.actor);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      invalid("Expected draft version must be a positive safe integer");
    }
    const normalized = normalizeContent(input.content);
    const provenance = requireClassification(
      input.provenance, ["canonical_artifact", "attributed_external", "unverified", "unknown"], "Provenance"
    ) as ProvenanceClassification;
    const replayability = requireClassification(
      input.replayability, ["replayable", "partially_replayable", "not_replayable", "unknown"], "Replayability"
    ) as ReplayabilityClassification;
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    const inputHash = inputPayloadHash(normalized, provenance, replayability);
    return inTransaction(pool, async (client) => {
      const initialResult = await client.query<DraftRow>(
        "SELECT * FROM agent_research_drafts WHERE id = $1",
        [input.draftId]
      );
      const initial = initialResult.rows[0];
      if (!initial) throw new ResearchDraftError("draft_not_found", "Research draft was not found");
      const run = await requireRun(client, initial.run_id, true);
      await authorizeInitiator(client, run, input.actor);
      const draftResult = await client.query<DraftRow>(
        "SELECT * FROM agent_research_drafts WHERE id = $1 FOR UPDATE",
        [input.draftId]
      );
      const draft = draftResult.rows[0];
      if (!draft || draft.run_id !== run.id || draft.initiated_by_subject !== run.initiated_by_subject) {
        throw new ResearchDraftError("draft_not_found", "Research draft was not found");
      }
      const requestHash = hashCanonicalJson({
        schema_version: VERSION_SCHEMA,
        action: "revise",
        draft_id: draft.id,
        artifact_version: input.expectedVersion + 1,
        input_hash: inputHash,
        idempotency_ref: idempotencyRef
      });
      const existing = await client.query<DraftVersionRow>(
        "SELECT * FROM agent_research_draft_versions WHERE draft_id = $1 AND idempotency_ref = $2",
        [draft.id, idempotencyRef]
      );
      if (existing.rowCount) {
        const version = existing.rows[0]!;
        if (version.request_hash !== requestHash) {
          throw new ResearchDraftError("idempotency_conflict", "Idempotency key was reused for a different revision");
        }
        return readView(client, draft);
      }
      if (draft.current_version !== input.expectedVersion) {
        throw new ResearchDraftError("version_conflict", "Draft changed since the supplied version");
      }
      const content = await resolveContent(client, run, normalized);
      const nextVersion = draft.current_version + 1;
      const occurredAt = await databaseNow(client);
      const version = await insertVersion(client, {
        draft,
        version: nextVersion,
        actor: input.actor,
        provenance,
        replayability,
        content,
        inputHash,
        idempotencyRef,
        requestHash,
        createdAt: occurredAt
      });
      verifyVersion(version, { ...draft, current_version: nextVersion });

      let nextProjectionVersion = draft.projection_version;
      if (draft.active_approval_version !== null) {
        const approvalResult = await client.query<PromotionRow>(
          "SELECT * FROM agent_research_promotions WHERE draft_id = $1 AND draft_version = $2",
          [draft.id, draft.active_approval_version]
        );
        const approval = approvalResult.rows[0];
        if (!approval) throw new ResearchDraftError("integrity_violation", "Active draft approval is missing");
        verifyPromotion(approval, draft);
        nextProjectionVersion += 1;
        await insertEvent(client, {
          draft,
          aggregateVersion: nextProjectionVersion,
          artifactVersion: approval.draft_version,
          eventType: "draft.approval_invalidated",
          actor: input.actor,
          occurredAt,
          details: {
            promotion_id: approval.id,
            invalidated_version: approval.draft_version,
            superseded_by_version: nextVersion,
            approved_payload_hash: approval.approved_payload_hash
          }
        });
      }
      nextProjectionVersion += 1;
      await client.query(
        `UPDATE agent_research_drafts
            SET current_version = $2, projection_version = $3,
                active_approval_version = NULL, updated_at = $4
          WHERE id = $1`,
        [draft.id, nextVersion, nextProjectionVersion, occurredAt]
      );
      const revisedDraft = { ...draft, current_version: nextVersion };
      await insertEvent(client, {
        draft: revisedDraft,
        aggregateVersion: nextProjectionVersion,
        artifactVersion: nextVersion,
        eventType: "draft.revised",
        actor: input.actor,
        occurredAt,
        idempotencyRef,
        details: { payload_hash: version.payload_hash }
      });
      return readView(client, { ...revisedDraft, projection_version: nextProjectionVersion, active_approval_version: null });
    });
  }

  async function promoteDraft(input: PromoteResearchDraftInput): Promise<{
    promotion: PromotionRow;
    active: boolean;
    view: ResearchDraftView;
  }> {
    requireId(input.draftId, "Draft ID");
    requireActor(input.actor);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      invalid("Expected draft version must be a positive safe integer");
    }
    const idempotencyRef = hashIdempotencyKey(input.idempotencyKey);
    return inTransaction(pool, async (client) => {
      const initialResult = await client.query<DraftRow>(
        "SELECT * FROM agent_research_drafts WHERE id = $1",
        [input.draftId]
      );
      const initial = initialResult.rows[0];
      if (!initial) throw new ResearchDraftError("draft_not_found", "Research draft was not found");
      const run = await requireRun(client, initial.run_id, true);
      await authorizeInitiator(client, run, input.actor);
      const draftResult = await client.query<DraftRow>(
        "SELECT * FROM agent_research_drafts WHERE id = $1 FOR UPDATE",
        [input.draftId]
      );
      const draft = draftResult.rows[0];
      if (!draft || draft.run_id !== run.id || draft.initiated_by_subject !== run.initiated_by_subject) {
        throw new ResearchDraftError("draft_not_found", "Research draft was not found");
      }
      const versionResult = await client.query<DraftVersionRow>(
        "SELECT * FROM agent_research_draft_versions WHERE draft_id = $1 AND version = $2",
        [draft.id, input.expectedVersion]
      );
      const version = versionResult.rows[0];
      if (!version) throw new ResearchDraftError("version_conflict", "Requested draft version does not exist");
      verifyVersion(version, draft);
      const requestHash = hashCanonicalJson({
        schema_version: PROMOTION_SCHEMA,
        draft_id: draft.id,
        run_id: draft.run_id,
        draft_version: input.expectedVersion,
        approved_payload_hash: version.payload_hash,
        approved_by_subject: input.actor.subject,
        idempotency_ref: idempotencyRef
      });
      const existing = await client.query<PromotionRow>(
        "SELECT * FROM agent_research_promotions WHERE draft_id = $1 AND idempotency_ref = $2",
        [draft.id, idempotencyRef]
      );
      if (existing.rowCount) {
        const promotion = existing.rows[0]!;
        verifyPromotion(promotion, draft);
        if (promotion.request_hash !== requestHash) {
          throw new ResearchDraftError("idempotency_conflict", "Idempotency key was reused for a different promotion");
        }
        const view = await readView(client, draft);
        return {
          promotion,
          active: promotion.draft_version === view.draft.active_approval_version,
          view
        };
      }
      if (draft.current_version !== input.expectedVersion) {
        throw new ResearchDraftError("version_conflict", "Only the exact current draft version may be promoted");
      }
      if (draft.active_approval_version !== null) {
        throw new ResearchDraftError("invalid_transition", "The current draft version is already promoted");
      }
      const payload = version.payload;
      if (!isRecord(payload) || !isStoredContent(payload.content)) {
        throw new ResearchDraftError("integrity_violation", "Current draft content is malformed");
      }
      await verifyCitationSources(client, draft, payload.content);

      const promotionId = crypto.randomUUID();
      const promotedAt = await databaseNow(client);
      const promotionPayload = {
        schema_version: PROMOTION_SCHEMA,
        draft_id: draft.id,
        run_id: draft.run_id,
        draft_version: draft.current_version,
        approved_payload_hash: version.payload_hash,
        approved_by_subject: input.actor.subject,
        idempotency_ref: idempotencyRef
      };
      const promotion = (await client.query<PromotionRow>(
        `INSERT INTO agent_research_promotions (
           id, draft_id, run_id, draft_version, approved_payload_hash, approved_by_subject,
           schema_version, promoted_at, idempotency_ref, request_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING *`,
        [
          promotionId, draft.id, draft.run_id, draft.current_version, version.payload_hash,
          input.actor.subject, PROMOTION_SCHEMA, promotedAt, idempotencyRef,
          hashCanonicalJson(promotionPayload)
        ]
      )).rows[0]!;
      const projectionVersion = draft.projection_version + 1;
      await client.query(
        `UPDATE agent_research_drafts
            SET active_approval_version = $2, projection_version = $3, updated_at = $4
          WHERE id = $1`,
        [draft.id, draft.current_version, projectionVersion, promotedAt]
      );
      const promotedDraft = {
        ...draft,
        projection_version: projectionVersion,
        active_approval_version: draft.current_version
      };
      await insertEvent(client, {
        draft: promotedDraft,
        aggregateVersion: projectionVersion,
        artifactVersion: draft.current_version,
        eventType: "draft.promoted",
        actor: input.actor,
        occurredAt: promotedAt,
        idempotencyRef,
        details: {
          promotion_id: promotion.id,
          approved_payload_hash: promotion.approved_payload_hash
        }
      });
      const view = await readView(client, promotedDraft);
      return { promotion, active: true, view };
    });
  }

  async function readDraft(input: ReadResearchDraftInput): Promise<ResearchDraftView> {
    requireId(input.draftId, "Draft ID");
    const readerSubject = requireText(input.readerSubject, "Reader subject", 255);
    return inTransaction(pool, async (client) => {
      const initialResult = await client.query<DraftRow>(
        "SELECT * FROM agent_research_drafts WHERE id = $1",
        [input.draftId]
      );
      const initial = initialResult.rows[0];
      if (!initial) throw new ResearchDraftError("draft_access_denied", "Reader is not authorized to access this private draft");
      const run = await requireRun(client, initial.run_id);
      await authorizeInitiator(client, run, { kind: "human", subject: readerSubject });
      const lockedResult = await client.query<DraftRow>(
        "SELECT * FROM agent_research_drafts WHERE id = $1 FOR SHARE",
        [input.draftId]
      );
      const draft = lockedResult.rows[0];
      if (!draft || draft.run_id !== run.id || draft.initiated_by_subject !== readerSubject) {
        throw new ResearchDraftError("draft_access_denied", "Reader is not authorized to access this private draft");
      }
      return readView(client, draft);
    });
  }

  return { createDraft, reviseDraft, promoteDraft, readDraft };
}
