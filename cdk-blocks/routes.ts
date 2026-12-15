// Plain HTTP routes no frontend calls. External callers may depend on their
// URLs, statuses and bodies, so they keep the original Express paths and
// JSON bodies (ports of src/server/index.ts).
import { ApiError, RawRoute, getDeploymentType, sql, type BlocksContext } from 'aws-cdk-blocks';
import { Connection, clusterApiUrl } from '@solana/web3.js';
import { auth, db, scope } from './resources.js';
import { requireWorldAccess } from './world-access.js';
import { createSlidingWindowRateLimiter } from '../src/server/collaboration-security.ts';
import { clientKeyFor } from '../src/server/connection-limits.ts';
import {
  extractMemoDigest,
  looksLikeTransactionSignature,
  verifyByAttestationRow,
  verifyByTransaction,
  type StoredAttestation,
} from '../src/server/attestation.ts';

type RouteContext = Parameters<ConstructorParameters<typeof RawRoute>[2]['handler']>[0];

// The public verifier calls the shared Devnet RPC for signature lookups.
// Provisional limits (per instance), not derived from the RPC provider's quota.
const allowVerifyByClient = createSlidingWindowRateLimiter(30, 60_000);
const allowVerifyOverall = createSlidingWindowRateLimiter(300, 60_000);

/** Trusted proxies in front of the handler: none locally; CloudFront + API Gateway when deployed. */
function trustedProxyHops(): number {
  return getDeploymentType() === 'local' ? 0 : 2;
}

function sendError(ctx: RouteContext, status: number, error: string): void {
  ctx.response.status = status;
  ctx.response.send({ error });
}

/** Signed-in check with the old 401 body; returns false after answering. */
async function ensureSignedIn(ctx: RouteContext): Promise<boolean> {
  try {
    await auth.requireAuth(ctx as unknown as BlocksContext);
    return true;
  } catch {
    sendError(ctx, 401, 'authentication_required');
    return false;
  }
}

/** World read access with the old 401/403 bodies; returns false after answering. */
async function ensureWorldRead(ctx: RouteContext, worldId: string): Promise<boolean> {
  try {
    await requireWorldAccess(ctx as unknown as BlocksContext, worldId, 'read');
    return true;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      sendError(ctx, error.status, error.status === 401 ? 'authentication_required' : error.message);
      return false;
    }
    throw error;
  }
}

new RawRoute(scope, 'health', {
  method: 'GET',
  path: '/api/health',
  handler: async (ctx) => {
    ctx.response.send({ status: 'ok', service: 'market-worlds' });
  },
});

new RawRoute(scope, 'verify', {
  method: 'GET',
  path: '/api/verify/{reference}',
  handler: async (ctx) => {
    const reference = String(ctx.request.params.reference);
    const forwardedFor = ctx.request.headers.get('x-forwarded-for') ?? undefined;
    if (
      !allowVerifyByClient(clientKeyFor(undefined, forwardedFor, trustedProxyHops())) ||
      !allowVerifyOverall('all')
    ) {
      ctx.response.headers.set('Retry-After', '60');
      sendError(ctx, 429, 'rate_limited');
      return;
    }
    if (!looksLikeTransactionSignature(reference)) {
      const found = await db.queryOne<StoredAttestation>(sql`SELECT * FROM attestations WHERE id = ${reference}`);
      ctx.response.send(verifyByAttestationRow(found ?? null, reference));
      return;
    }
    const connection = new Connection(clusterApiUrl('devnet'), 'finalized');
    let chain;
    try {
      const status = await connection.getSignatureStatus(reference, { searchTransactionHistory: true });
      const transaction = await connection.getTransaction(reference, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 0,
      });
      chain = {
        status: status?.value
          ? { confirmationStatus: status.value.confirmationStatus ?? null, failed: Boolean(status.value.err) }
          : null,
        transaction,
      };
    } catch {
      ctx.response.send({
        result: 'invalid_transaction',
        network: 'devnet',
        transactionSignature: reference,
        clearLimitations: 'Solana RPC could not retrieve or validate the transaction.',
      });
      return;
    }
    // Look up registered manifests for the digest the transaction's own Memo instruction carries.
    const digest = chain.transaction ? extractMemoDigest(chain.transaction).digest : null;
    const digestRows = digest
      ? await db.query<StoredAttestation>(sql`SELECT * FROM attestations WHERE manifest_hash = ${digest}`)
      : [];
    ctx.response.send(verifyByTransaction(reference, chain, digestRows));
  },
});

new RawRoute(scope, 'branch-compare', {
  method: 'GET',
  path: '/api/branches/{branchId}/compare',
  handler: async (ctx) => {
    if (!(await ensureSignedIn(ctx))) return;
    const branchId = String(ctx.request.params.branchId);
    const branch = await db.queryOne<{ world_id: string }>(
      sql`SELECT world_id FROM branches WHERE id = ${branchId}`,
    );
    if (!branch) {
      sendError(ctx, 404, 'branch_not_found');
      return;
    }
    if (!(await ensureWorldRead(ctx, branch.world_id))) return;
    const rows = await db.query(
      sql`SELECT er.*, b.snapshot_id FROM experiment_runs er
          JOIN branches b ON b.id = er.branch_id
          WHERE er.branch_id = ${branchId} ORDER BY er.created_at DESC LIMIT 20`,
    );
    ctx.response.send({ data: rows });
  },
});

new RawRoute(scope, 'investigation-detail', {
  method: 'GET',
  path: '/api/investigations/{id}',
  handler: async (ctx) => {
    if (!(await ensureSignedIn(ctx))) return;
    const id = String(ctx.request.params.id);
    const investigation = await db.queryOne<{ world_id: string }>(
      sql`SELECT * FROM investigations WHERE id = ${id}`,
    );
    if (!investigation) {
      sendError(ctx, 404, 'investigation_not_found');
      return;
    }
    if (!(await ensureWorldRead(ctx, investigation.world_id))) return;
    const [hypotheses, evidence] = await Promise.all([
      db.query(sql`SELECT * FROM hypotheses WHERE investigation_id = ${id}`),
      db.query(sql`SELECT * FROM evidence WHERE investigation_id = ${id}`),
    ]);
    ctx.response.send({ investigation, hypotheses, evidence });
  },
});
