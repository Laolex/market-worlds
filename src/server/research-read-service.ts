import type { Pool, QueryResultRow } from "pg";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ObservationRecord = QueryResultRow & {
  id: string;
  world_id: string;
  sequence: string;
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
  market_state: JsonValue | null;
  completeness: string;
};

export type SnapshotSummaryRecord = QueryResultRow & {
  id: string;
  world_id: string;
  sequence: string;
  manifest_hash: string;
  created_at: Date;
};

export type SnapshotRecord = SnapshotSummaryRecord & {
  canonical_manifest: JsonValue;
};

type HypothesisSummary = {
  id: string;
  statement: string;
  confidenceBasis: string;
  status: string;
  createdAt: string;
};

type EvidenceSummary = {
  id: string;
  kind: string;
  source: string;
  observationRefs: JsonValue;
  summary: string;
  quality: string;
  createdAt: string;
};

type AttestationSummary = {
  id: string;
  network: string;
  manifestHash: string;
  memo: string | null;
  signer: string | null;
  transactionSignature: string | null;
  status: string;
  createdAt: string;
  manifest: JsonValue;
};

export type WorldInvestigationRecord = QueryResultRow & {
  id: string;
  worldId: string;
  poolAddress: string;
  question: string;
  status: string;
  conclusion: string | null;
  version: number;
  publishedAt: Date | null;
  createdAt: Date;
  hypotheses: HypothesisSummary[];
  evidence: EvidenceSummary[];
  attestation: AttestationSummary | null;
};

export type InvestigationRecord = QueryResultRow & {
  id: string;
  world_id: string;
  pool_address: string;
  question: string;
  status: string;
  conclusion: string | null;
  version: number;
  published_at: Date | null;
  created_at: Date;
};

export type HypothesisRecord = QueryResultRow & {
  id: string;
  investigation_id: string;
  statement: string;
  evidence_for: JsonValue;
  evidence_against: JsonValue;
  confidence_basis: string;
  status: string;
  created_at: Date;
};

export type EvidenceRecord = QueryResultRow & {
  id: string;
  investigation_id: string;
  kind: string;
  source: string;
  observation_refs: JsonValue;
  summary: string;
  quality: string;
  created_at: Date;
};

export type ObservationQuery = {
  worldId: string;
  poolAddress: string | null;
  limit: number;
};

export interface ResearchReadRepository {
  listWorldObservations(input: ObservationQuery): Promise<ObservationRecord[]>;
  listWorldSnapshots(worldId: string, limit: number): Promise<SnapshotSummaryRecord[]>;
  getSnapshot(worldId: string, snapshotId: string): Promise<SnapshotRecord | null>;
  listWorldInvestigations(
    worldId: string,
    investigationIds?: readonly string[]
  ): Promise<WorldInvestigationRecord[]>;
  findInvestigationById(
    investigationId: string,
    worldId?: string
  ): Promise<InvestigationRecord | null>;
  listHypotheses(investigationId: string): Promise<HypothesisRecord[]>;
  listEvidence(investigationId: string): Promise<EvidenceRecord[]>;
}

export function createResearchReadRepository(pool: Pool): ResearchReadRepository {
  return {
    async listWorldObservations({ worldId, poolAddress, limit }) {
      const result = await pool.query<ObservationRecord>(
        `SELECT id,world_id,sequence,pool_address,metric,value,units,source,
                source_observed_at,retrieved_at,payload_hash,endpoint,
                provider_observed_at,market_state,completeness
         FROM observations
         WHERE world_id=$1 AND ($2::text IS NULL OR pool_address=$2)
         ORDER BY sequence DESC
         LIMIT $3`,
        [worldId, poolAddress, limit]
      );
      return result.rows;
    },

    async listWorldSnapshots(worldId, limit) {
      const result = await pool.query<SnapshotSummaryRecord>(
        `SELECT id,world_id,sequence,manifest_hash,created_at
         FROM snapshots
         WHERE world_id=$1
         ORDER BY sequence DESC
         LIMIT $2`,
        [worldId, limit]
      );
      return result.rows;
    },

    async getSnapshot(worldId, snapshotId) {
      const result = await pool.query<SnapshotRecord>(
        `SELECT id,world_id,sequence,manifest_hash,canonical_manifest,created_at
         FROM snapshots
         WHERE world_id=$1 AND id=$2`,
        [worldId, snapshotId]
      );
      return result.rows[0] ?? null;
    },

    async listWorldInvestigations(worldId, investigationIds) {
      const result = await pool.query<WorldInvestigationRecord>(
        `SELECT i.id, i.world_id AS "worldId", i.pool_address AS "poolAddress",
                i.question, i.status, i.conclusion, i.version,
                i.published_at AS "publishedAt", i.created_at AS "createdAt",
           COALESCE((
             SELECT json_agg(json_build_object(
               'id',h.id,'statement',h.statement,'confidenceBasis',h.confidence_basis,
               'status',h.status,'createdAt',h.created_at
             ) ORDER BY h.created_at DESC)
             FROM hypotheses h WHERE h.investigation_id=i.id
           ), '[]'::json) AS hypotheses,
           COALESCE((
             SELECT json_agg(json_build_object(
               'id',e.id,'kind',e.kind,'source',e.source,
               'observationRefs',e.observation_refs,'summary',e.summary,
               'quality',e.quality,'createdAt',e.created_at
             ) ORDER BY e.created_at DESC)
             FROM evidence e WHERE e.investigation_id=i.id
           ), '[]'::json) AS evidence,
           (
             SELECT json_build_object(
               'id',a.id,'network',a.network,'manifestHash',a.manifest_hash,
               'memo',a.memo,'signer',a.signer,
               'transactionSignature',a.transaction_signature,'status',a.status,
               'createdAt',a.created_at,'manifest',a.canonical_manifest
             )
             FROM attestations a
             WHERE a.investigation_id=i.id
             ORDER BY a.created_at DESC
             LIMIT 1
           ) AS attestation
         FROM investigations i
         WHERE i.world_id=$1
           AND ($2::text[] IS NULL OR i.id=ANY($2::text[]))
         ORDER BY i.created_at DESC
         LIMIT 200`,
        [worldId, investigationIds === undefined ? null : [...investigationIds]]
      );
      return result.rows;
    },

    async findInvestigationById(investigationId, worldId) {
      const result = worldId === undefined
        ? await pool.query<InvestigationRecord>(
          "SELECT * FROM investigations WHERE id=$1",
          [investigationId]
        )
        : await pool.query<InvestigationRecord>(
          "SELECT * FROM investigations WHERE id=$1 AND world_id=$2",
          [investigationId, worldId]
        );
      return result.rows[0] ?? null;
    },

    async listHypotheses(investigationId) {
      const result = await pool.query<HypothesisRecord>(
        "SELECT * FROM hypotheses WHERE investigation_id=$1",
        [investigationId]
      );
      return result.rows;
    },

    async listEvidence(investigationId) {
      const result = await pool.query<EvidenceRecord>(
        "SELECT * FROM evidence WHERE investigation_id=$1",
        [investigationId]
      );
      return result.rows;
    }
  };
}
