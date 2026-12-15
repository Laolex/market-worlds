// Port of the branch, experiment-run and attestation routes from src/server/index.ts
// (/api/snapshots/:snapshotId/branches, /api/branches/:branchId/runs,
// /api/worlds/:worldId/attestations, /api/attestations/:id/register).
import crypto from 'node:crypto';
import { ApiError, sql, type BlocksContext } from 'aws-cdk-blocks';
import { db } from '../resources.js';
import { requireWorldAccess } from '../world-access.js';
import { runLiquidityStress, type MarketInputs } from '../../src/server/market-state.ts';
import {
  canonicalJson,
  looksLikeTransactionSignature,
  looksLikeWalletAddress,
  memoFor,
  sha256Hex,
} from '../../src/server/attestation.ts';

type Row = Record<string, any>;

export function experimentMethods(context: BlocksContext) {
  return {
    /** POST /api/snapshots/:snapshotId/branches */
    async createBranch(snapshotId: string, name?: string, assumptions?: unknown) {
      snapshotId = String(snapshotId);
      const snapshot = await db.queryOne<{ world_id: string }>(
        sql`SELECT world_id FROM snapshots WHERE id=${snapshotId}`,
      );
      if (!snapshot) throw new ApiError('snapshot_not_found', 404);
      await requireWorldAccess(context, snapshot.world_id, 'write');
      const branchId = crypto.randomUUID();
      const row = await db.queryOne<Row>(
        sql`INSERT INTO branches (id,world_id,snapshot_id,name,assumptions)
            SELECT ${branchId},world_id,id,${String(name ?? 'Liquidity stress')},
              ${JSON.stringify(assumptions ?? {})}::jsonb
            FROM snapshots WHERE id=${snapshotId}
            RETURNING id,world_id,snapshot_id,name,assumptions`,
      );
      if (!row) throw new ApiError('snapshot_not_found', 404);
      return { branch: row };
    },

    /** POST /api/branches/:branchId/runs */
    async runExperiment(branchId: string, reserveHaircutPercent: number) {
      branchId = String(branchId);
      const branchWorld = await db.queryOne<{ world_id: string }>(
        sql`SELECT world_id FROM branches WHERE id=${branchId}`,
      );
      if (!branchWorld) throw new ApiError('branch_not_found', 404);
      await requireWorldAccess(context, branchWorld.world_id, 'write');
      const haircutPercent = Number(reserveHaircutPercent);
      if (!Number.isFinite(haircutPercent) || haircutPercent < 0 || haircutPercent > 90) {
        throw new ApiError('invalid_reserve_haircut', 400);
      }
      const branch = await db.queryOne<Row>(
        sql`SELECT b.*,s.canonical_manifest,s.manifest_hash,s.sequence
            FROM branches b JOIN snapshots s ON s.id=b.snapshot_id
            WHERE b.id=${branchId}`,
      );
      if (!branch) throw new ApiError('branch_not_found', 404);
      const manifest = branch.canonical_manifest;
      const marketInputs = manifest?.marketInputs;
      if (
        !marketInputs ||
        !Number.isFinite(Number(marketInputs.reserveUsd)) ||
        Number(marketInputs.reserveUsd) <= 0 ||
        !Number.isFinite(Number(marketInputs.volume24hUsd)) ||
        Number(marketInputs.volume24hUsd) <= 0
      ) {
        throw new ApiError('insufficient_snapshot_data', 422);
      }
      const frozenInputs: MarketInputs = {
        ...marketInputs,
        reserveUsd: Number(marketInputs.reserveUsd),
        volume24hUsd: Number(marketInputs.volume24hUsd),
      };
      const inputs = {
        reserveHaircutPercent: haircutPercent,
        snapshotId: branch.snapshot_id,
        snapshotSequence: Number(branch.sequence),
        snapshotHash: branch.manifest_hash,
        market: frozenInputs,
        modelVersion: 'liquidity-stress-2',
      };
      const outputs = runLiquidityStress(frozenInputs, haircutPercent);
      const inputsHash = crypto.createHash('sha256').update(canonicalJson(inputs)).digest('hex');
      const runId = crypto.randomUUID();
      await db.execute(
        sql`INSERT INTO experiment_runs
            (id,branch_id,model_version,input_hash,inputs,outputs,status)
            VALUES (${runId},${branchId},${'liquidity-stress-2'},${inputsHash},
              ${canonicalJson(inputs)}::jsonb,${canonicalJson(outputs)}::jsonb,'completed')`,
      );
      return { id: runId, modelVersion: 'liquidity-stress-2' as const, inputsHash, inputs, outputs };
    },

    /** POST /api/worlds/:worldId/attestations */
    async prepareAttestation(worldId: string, investigationId?: string | null) {
      worldId = String(worldId);
      await requireWorldAccess(context, worldId, 'write');
      const invId = typeof investigationId === 'string' ? investigationId : null;
      let investigation: Record<string, unknown> | null = null;
      let hypotheses: unknown[] = [];
      let evidence: unknown[] = [];
      if (invId) {
        const inv = await db.queryOne<Row>(sql`SELECT * FROM investigations WHERE id=${invId}`);
        if (!inv) throw new ApiError('investigation_not_found', 404);
        investigation = inv;
        hypotheses = await db.query<Row>(sql`SELECT * FROM hypotheses WHERE investigation_id=${invId}`);
        evidence = await db.query<Row>(sql`SELECT * FROM evidence WHERE investigation_id=${invId}`);
      }
      const manifest = {
        schemaVersion: 'mw-attestation-1',
        worldId,
        investigationId: invId,
        investigation,
        hypotheses,
        evidence,
        createdAt: new Date().toISOString(),
      };
      const manifestHash = sha256Hex(canonicalJson(manifest));
      const id = crypto.randomUUID();
      await db.execute(
        sql`INSERT INTO attestations
            (id,world_id,investigation_id,manifest_hash,canonical_manifest)
            VALUES (${id},${worldId},${invId},${manifestHash},${canonicalJson(manifest)}::jsonb)`,
      );
      return { id, network: 'devnet' as const, manifestHash, memo: memoFor(manifestHash), manifest };
    },

    /** POST /api/attestations/:id/register */
    async registerAttestation(id: string, signer?: string, signature?: string) {
      id = String(id);
      const attestation = await db.queryOne<{ world_id: string }>(
        sql`SELECT world_id FROM attestations WHERE id=${id}`,
      );
      if (!attestation) throw new ApiError('attestation_not_found', 404);
      await requireWorldAccess(context, attestation.world_id, 'write');
      const trimmedSigner = String(signer ?? '').trim();
      const trimmedSignature = String(signature ?? '').trim();
      if (!looksLikeWalletAddress(trimmedSigner) || !looksLikeTransactionSignature(trimmedSignature)) {
        throw new ApiError('invalid_attestation_registration', 400);
      }
      const row = await db.queryOne<Row>(
        sql`UPDATE attestations
            SET signer=${trimmedSigner},transaction_signature=${trimmedSignature},status='submitted'
            WHERE id=${id} RETURNING *`,
      );
      if (!row) throw new ApiError('attestation_not_found', 404);
      return { attestation: row };
    },
  };
}
