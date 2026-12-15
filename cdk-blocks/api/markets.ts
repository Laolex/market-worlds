// Port of the session, worlds, market, signal, observation and snapshot
// routes from src/server/index.ts.
import crypto from 'node:crypto';
import { ApiError, getDeploymentType, sql, type BlocksContext } from 'aws-cdk-blocks';
import { auth, db } from '../resources.js';
import { principalOf, requireWorldAccess } from '../world-access.js';
import { coingeckoFetch, coingeckoKey } from '../providers.js';
import { buildMarketInputs } from '../../src/server/market-state.ts';
import { evaluateHourlyVolumeSignal } from '../../src/server/signals.ts';
import { createSlidingWindowRateLimiter } from '../../src/server/collaboration-security.ts';
import { clientKeyFor } from '../../src/server/connection-limits.ts';
import { canonicalJson, sha256Hex } from '../../src/server/attestation.ts';

// The volume-signal route is public and spends the provider API quota.
// Provisional limits: 20 requests a minute per client address, 120 a minute
// overall. These are now per Lambda instance (process-local state).
const allowSignalByClient = createSlidingWindowRateLimiter(20, 60_000);
const allowSignalOverall = createSlidingWindowRateLimiter(120, 60_000);

function poolAddressValid(value: string): boolean {
  return /^([A-Za-z0-9]{32,64})$/.test(value);
}

/** CloudFront then API Gateway each append to X-Forwarded-For when deployed. */
function trustedProxyHops(): number {
  return getDeploymentType() === 'local' ? 0 : 2;
}

async function requireProviderKey(): Promise<string> {
  const key = await coingeckoKey();
  if (!key) throw new ApiError('provider_key_unavailable', 503);
  return key;
}

type ObservationRow = {
  id: string;
  sequence: number;
  pool_address: string;
  metric: string;
  value: string | null;
  units: string;
  source: string;
  source_observed_at: Date | string | null;
  retrieved_at: Date | string;
  payload_hash: string;
  endpoint: string;
  provider_observed_at: Date | string | null;
  market_state: { reserveUsd?: unknown; volume24hUsd?: unknown } | null;
  completeness: string;
};

export function marketMethods(context: BlocksContext) {
  return {
    /** GET /api/auth/session */
    async getSession() {
      const user = await auth.requireAuth(context);
      return { principal: principalOf(user) };
    },

    /** GET /api/worlds (public) */
    async listWorlds() {
      try {
        const rows = await db.query(
          sql`SELECT id, name, scope, owner_id, head_sequence::text AS head_sequence, created_at
              FROM worlds ORDER BY created_at`,
        );
        return { data: rows };
      } catch {
        throw new ApiError('database_unavailable', 503);
      }
    },

    /** GET /api/market/pools (public) */
    async getMarketPools() {
      const key = await requireProviderKey();
      const response = await coingeckoFetch(
        '/onchain/networks/solana/pools?page=1&sort=h24_volume_usd_desc',
        key,
      );
      if (!response.ok) throw new ApiError('provider_error', 502);
      return await response.json();
    },

    /** POST /api/worlds/:worldId/observations/sync */
    async syncObservation(worldId: string, poolAddress: string) {
      worldId = String(worldId);
      await requireWorldAccess(context, worldId, 'write');
      poolAddress = String(poolAddress ?? '');
      if (!poolAddressValid(poolAddress)) throw new ApiError('invalid_pool_address', 400);
      const key = await requireProviderKey();
      const response = await coingeckoFetch(
        `/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}`,
        key,
      );
      if (!response.ok) throw new ApiError('provider_error', 502);
      const payload = await response.json();
      const retrievedAt = new Date().toISOString();
      const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      try {
        return await db.transaction(async (tx) => {
          const locked = await tx.queryOne<{ head_sequence: number | string }>(
            sql`SELECT head_sequence FROM worlds WHERE id = ${worldId} FOR UPDATE`,
          );
          if (!locked) throw new ApiError('world_not_found', 404);
          const nextSequence = Number(locked.head_sequence) + 1;
          const observationId = crypto.randomUUID();
          const attributes = payload.data?.attributes ?? {};
          const reserve = attributes.reserve_in_usd;
          const volume24h = attributes.volume_usd?.h24;
          const providerObservedAt = attributes.last_trade_timestamp ?? null;
          const marketState = buildMarketInputs({
            poolAddress,
            reserve,
            volume24h,
            observationId,
            observationSequence: nextSequence,
            source: 'coingecko-geckoterminal',
            retrievedAt,
            providerObservedAt: providerObservedAt ? String(providerObservedAt) : null,
          });
          const marketStateJson = marketState
            ? JSON.stringify({
                reserveUsd: marketState.reserveUsd,
                volume24hUsd: marketState.volume24hUsd,
                currency: marketState.currency,
              })
            : null;
          const endpoint = `/onchain/networks/solana/pools/${poolAddress}`;
          const completeness = marketState ? 'complete' : 'incomplete';
          await tx.execute(
            sql`INSERT INTO observations
                (id, world_id, sequence, pool_address, metric, value, units, source,
                 source_observed_at, retrieved_at, payload_hash, endpoint,
                 provider_observed_at, market_state, completeness)
                VALUES (${observationId}, ${worldId}, ${nextSequence}, ${poolAddress},
                        ${'market_state'}, ${marketState?.reserveUsd ?? null},
                        ${'USD'}, ${'coingecko-geckoterminal'}, ${providerObservedAt},
                        ${retrievedAt}, ${payloadHash}, ${endpoint},
                        ${providerObservedAt}, ${marketStateJson}::jsonb, ${completeness})`,
          );
          await tx.execute(
            sql`INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
                VALUES (${worldId}, ${nextSequence}, ${'ObservationRecorded'}, ${'local-user'},
                        ${JSON.stringify({ poolAddress, payloadHash })}::jsonb)`,
          );
          await tx.execute(
            sql`UPDATE worlds SET head_sequence = ${nextSequence} WHERE id = ${worldId}`,
          );
          return { sequence: nextSequence, retrievedAt, payloadHash, pool: payload.data };
        });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        console.error('Observation sync failed', error);
        throw new ApiError('observation_sync_failed', 500);
      }
    },

    /** POST /api/worlds/:worldId/signals/volume (public) */
    async getVolumeSignal(worldId: string, poolAddress: string) {
      poolAddress = String(poolAddress ?? '');
      if (!poolAddressValid(poolAddress)) throw new ApiError('invalid_pool_address', 400);
      const clientKey = clientKeyFor(
        undefined,
        context.request.headers.get('x-forwarded-for') ?? undefined,
        trustedProxyHops(),
      );
      if (!allowSignalByClient(clientKey) || !allowSignalOverall('all')) {
        context.response.headers.set('Retry-After', '60');
        throw new ApiError('rate_limited', 429);
      }
      const key = await requireProviderKey();
      const endpoint = `/onchain/networks/solana/pools/${poolAddress}/ohlcv/hour?aggregate=1&limit=168&currency=usd`;
      const provider = await coingeckoFetch(endpoint, key);
      if (!provider.ok) throw new ApiError('provider_error', 502);
      const payload = await provider.json();
      const candles = (payload.data?.attributes?.ohlcv_list ?? [])
        .filter((row: unknown) => Array.isArray(row) && row.length >= 6)
        .map((row: number[]) => ({ timestamp: Number(row[0]), volume: Number(row[5]) }))
        .map((row: { timestamp: number; volume: number }) => ({
          ...row,
          unit: 'USD',
        }));
      const result = evaluateHourlyVolumeSignal(candles, Date.now());
      const hourlyVolumes = candles
        .filter((candle: { timestamp: number; volume: number }) =>
          Number.isFinite(candle.timestamp) && Number.isFinite(candle.volume) && candle.volume >= 0,
        )
        .sort((left: { timestamp: number }, right: { timestamp: number }) =>
          left.timestamp - right.timestamp,
        )
        .slice(-48)
        .map(({ timestamp, volume }: { timestamp: number; volume: number }) => ({ timestamp, volume }));
      return {
        ...result,
        hourlyVolumes,
        worldId,
        poolAddress,
        source: 'coingecko-geckoterminal',
        sourceEndpoint: endpoint,
        retrievedAt: new Date().toISOString(),
      };
    },

    /** POST /api/worlds/:worldId/snapshots */
    async createSnapshot(worldId: string, poolAddress: string) {
      worldId = String(worldId);
      await requireWorldAccess(context, worldId, 'write');
      poolAddress = String(poolAddress ?? '');
      if (!poolAddressValid(poolAddress)) throw new ApiError('invalid_pool_address', 400);
      try {
        return await db.transaction(async (tx) => {
          const locked = await tx.queryOne<{ head_sequence: number | string }>(
            sql`SELECT head_sequence FROM worlds WHERE id = ${worldId} FOR UPDATE`,
          );
          if (!locked) throw new ApiError('world_not_found', 404);
          const sequence = Number(locked.head_sequence);
          const observations = await tx.query<ObservationRow>(
            sql`SELECT id, sequence, pool_address, metric, value, units, source,
                       source_observed_at, retrieved_at, payload_hash, endpoint,
                       provider_observed_at, market_state, completeness
                FROM observations WHERE world_id = ${worldId} AND sequence <= ${sequence}
                  AND pool_address = ${poolAddress}
                ORDER BY sequence ASC`,
          );
          const latest = observations.at(-1);
          if (!latest?.market_state || latest.completeness !== 'complete') {
            throw new ApiError('insufficient_snapshot_data', 422);
          }
          const marketInputs = {
            poolAddress,
            reserveUsd: Number(latest.market_state.reserveUsd),
            volume24hUsd: Number(latest.market_state.volume24hUsd),
            currency: 'USD',
            observationId: latest.id,
            observationSequence: Number(latest.sequence),
            source: latest.source,
            retrievedAt: new Date(latest.retrieved_at).toISOString(),
            providerObservedAt: latest.provider_observed_at
              ? new Date(latest.provider_observed_at).toISOString()
              : null,
          };
          const manifest = {
            schemaVersion: 'mw-snapshot-2',
            worldId,
            sequence,
            poolAddress,
            observationIds: observations.map((row) => row.id),
            observations: observations.map((row) => ({
              id: row.id,
              sequence: Number(row.sequence),
              poolAddress: row.pool_address,
              metric: row.metric,
              value: row.value,
              units: row.units,
              source: row.source,
              sourceObservedAt: row.source_observed_at
                ? new Date(row.source_observed_at).toISOString()
                : null,
              retrievedAt: new Date(row.retrieved_at).toISOString(),
              payloadHash: row.payload_hash,
              endpoint: row.endpoint,
              completeness: row.completeness,
            })),
            marketInputs,
            relationshipVersions: [],
            ingestionWatermarks: [{
              source: latest.source,
              throughSequence: Number(latest.sequence),
            }],
            dataQuality: observations.map((row) => ({
              source: row.source,
              sourceObservedAt: row.provider_observed_at
                ? new Date(row.provider_observed_at).toISOString()
                : null,
              retrievedAt: new Date(row.retrieved_at).toISOString(),
              completeness: row.completeness,
            })),
          };
          const canonical = canonicalJson(manifest);
          const manifestHash = sha256Hex(canonical);
          const snapshotId = crypto.randomUUID();
          await tx.execute(
            sql`INSERT INTO snapshots (id, world_id, sequence, manifest_hash, canonical_manifest)
                VALUES (${snapshotId}, ${worldId}, ${sequence}, ${manifestHash}, ${canonical}::jsonb)`,
          );
          return { id: snapshotId, manifestHash, manifest };
        });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        console.error('Snapshot failed', error);
        throw new ApiError('snapshot_failed', 500);
      }
    },
  };
}
