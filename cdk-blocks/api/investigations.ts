// Port of the investigation routes from src/server/index.ts
// (/api/worlds/:worldId/investigations and /api/investigations/*).
import crypto from 'node:crypto';
import { ApiError, sql, type BlocksContext } from 'aws-cdk-blocks';
import { db } from '../resources.js';
import { requireWorldAccess } from '../world-access.js';

function poolAddressValid(value: string): boolean {
  return /^([A-Za-z0-9]{32,64})$/.test(value);
}

async function investigationWorld(id: string): Promise<string> {
  const row = await db.queryOne<{ world_id: string }>(
    sql`SELECT world_id FROM investigations WHERE id=${String(id)}`,
  );
  if (!row) throw new ApiError('investigation_not_found', 404);
  return row.world_id;
}

export function investigationMethods(context: BlocksContext) {
  return {
    /** POST /api/worlds/:worldId/investigations */
    async createInvestigation(worldId: string, poolAddress?: string, question?: string) {
      worldId = String(worldId);
      await requireWorldAccess(context, worldId, 'write');
      const address = String(poolAddress ?? '');
      const trimmedQuestion = String(question ?? '').trim();
      if (!poolAddressValid(address) || trimmedQuestion.length < 3) {
        throw new ApiError('invalid_investigation', 400);
      }
      const id = crypto.randomUUID();
      await db.execute(
        sql`INSERT INTO investigations (id,world_id,pool_address,question)
            VALUES (${id},${worldId},${address},${trimmedQuestion})`,
      );
      return { id, worldId, poolAddress: address, question: trimmedQuestion, status: 'draft' as const };
    },

    /** GET /api/worlds/:worldId/investigations */
    async listInvestigations(worldId: string) {
      worldId = String(worldId);
      await requireWorldAccess(context, worldId, 'read');
      const rows = await db.query(
        sql`SELECT i.id, i.world_id AS "worldId", i.pool_address AS "poolAddress",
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
         WHERE i.world_id=${worldId}
         ORDER BY i.created_at DESC
         LIMIT 200`,
      );
      return { data: rows };
    },

    /** POST /api/investigations/:id/hypotheses */
    async addHypothesis(
      id: string,
      input: { statement?: string; confidenceBasis?: string; evidenceFor?: unknown; evidenceAgainst?: unknown },
    ) {
      id = String(id);
      const worldId = await investigationWorld(id);
      await requireWorldAccess(context, worldId, 'write');
      const body = input ?? {};
      const statement = String(body.statement ?? '').trim();
      const confidenceBasis = String(body.confidenceBasis ?? '').trim();
      if (statement.length < 3 || confidenceBasis.length < 3) {
        throw new ApiError('invalid_hypothesis', 400);
      }
      const hypothesisId = crypto.randomUUID();
      await db.execute(
        sql`INSERT INTO hypotheses
            (id,investigation_id,statement,evidence_for,evidence_against,confidence_basis)
            VALUES (${hypothesisId},${id},${statement},
              ${JSON.stringify(body.evidenceFor ?? [])}::jsonb,
              ${JSON.stringify(body.evidenceAgainst ?? [])}::jsonb,${confidenceBasis})`,
      );
      return { id: hypothesisId, statement, confidenceBasis, status: 'proposed' as const };
    },

    /** POST /api/investigations/:id/evidence */
    async addEvidence(
      id: string,
      input: { kind?: string; source?: string; observationRefs?: unknown; summary?: string; quality?: string },
    ) {
      id = String(id);
      const worldId = await investigationWorld(id);
      await requireWorldAccess(context, worldId, 'write');
      const body = input ?? {};
      const summary = String(body.summary ?? '').trim();
      const source = String(body.source ?? '').trim();
      if (summary.length < 3 || source.length < 3) {
        throw new ApiError('invalid_evidence', 400);
      }
      const evidenceId = crypto.randomUUID();
      await db.execute(
        sql`INSERT INTO evidence
            (id,investigation_id,kind,source,observation_refs,summary,quality)
            VALUES (${evidenceId},${id},${String(body.kind ?? 'observation')},${source},
              ${JSON.stringify(body.observationRefs ?? [])}::jsonb,${summary},
              ${String(body.quality ?? 'partial')})`,
      );
      return { id: evidenceId, summary, source };
    },

    /** POST /api/investigations/:id/publish */
    async publishInvestigation(id: string, conclusion?: string) {
      id = String(id);
      const worldId = await investigationWorld(id);
      await requireWorldAccess(context, worldId, 'write');
      const trimmed = String(conclusion ?? '').trim();
      if (trimmed.length < 3) {
        throw new ApiError('invalid_conclusion', 400);
      }
      const row = await db.queryOne(
        sql`UPDATE investigations SET status='published',conclusion=${trimmed},published_at=now(),
            version=version+1 WHERE id=${id} RETURNING *`,
      );
      if (!row) throw new ApiError('investigation_not_found', 404);
      return { investigation: row };
    },
  };
}
