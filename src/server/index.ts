import "dotenv/config";
import crypto from "node:crypto";
import http from "node:http";
import pg from "pg";
import express from "express";
import cors from "cors";
import { WebSocketServer, WebSocket } from "ws";
import * as Y from "yjs";
import { Connection, clusterApiUrl } from "@solana/web3.js";
import { buildMarketInputs, runLiquidityStress } from "./market-state.ts";
import { evaluateHourlyVolumeSignal } from "./signals.ts";
import {
  authenticateHeaders,
  requireAuthenticated,
  validateAuthConfiguration,
  type AuthenticatedRequest
} from "./auth.ts";
import {
  consumeWebSocketTicketMessage,
  createDocumentUpdateQueue,
  createSlidingWindowRateLimiter,
  isValidYjsUpdate,
  isYjsUpdateWithinLimit,
  persistApplyBroadcast,
  replayYjsUpdates,
  roleCanReadDraft,
  roleCanWriteDraft,
  WebSocketTicketStore,
  type WorldRole
} from "./collaboration-security.ts";
import { createWorldAccessGuards } from "./world-access.ts";
import { fetchProviderJson } from "./provider.ts";
import { resolveRunHaircut, validateBranchAssumptions } from "./experiment-inputs.ts";
import {
  InstanceLockUnavailableError,
  acquireInstanceLock,
  mayBootstrapOwner,
  parseBootstrapOwner
} from "./startup-guards.ts";
import {
  canonicalJson,
  confirmationFor,
  extractMemoDigest,
  looksLikeTransactionSignature,
  looksLikeWalletAddress,
  memoFor,
  sha256Hex,
  verifyByAttestationRow,
  verifyByTransaction,
  type ChainLookup,
  type StoredAttestation
} from "./attestation.ts";
import {
  clientKeyFor,
  createConnectionGate,
  parseTrustedProxyHops
} from "./connection-limits.ts";

const app = express();
// Number of trusted reverse proxies in front of this process (0 = none). Needed
// so per-client limits identify the real client instead of the proxy.
const trustedProxyHops = parseTrustedProxyHops(process.env.MW_TRUSTED_PROXY_HOPS);
if (trustedProxyHops > 0) app.set("trust proxy", trustedProxyHops);
app.use(cors());
app.use(express.json({ limit: "64kb" }));

// The only subject that may become owner of a world with no members (see startup-guards.ts).
const bootstrapOwner = parseBootstrapOwner(process.env.MW_BOOTSTRAP_OWNER_SUB);
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL
});

const rooms = new Map<string, Y.Doc>();
const roomLoads = new Map<string, Promise<Y.Doc>>();
const roomClients = new Map<string, Set<WebSocket>>();
const ticketStore = new WebSocketTicketStore();
const enqueueDocumentUpdate = createDocumentUpdateQueue();
const allowYjsUpdate = createSlidingWindowRateLimiter(20, 1_000);
// The volume-signal route is public and spends the provider API quota. These
// limits are provisional (not yet derived from the provider's quota or a load
// measurement): 20 requests a minute per client address, 120 a minute overall.
const allowSignalByClient = createSlidingWindowRateLimiter(20, 60_000);
const allowSignalOverall = createSlidingWindowRateLimiter(120, 60_000);
// The public verifier calls the shared Devnet RPC for signature lookups.
// Provisional limits, not derived from the RPC provider's published quota.
const allowVerifyByClient = createSlidingWindowRateLimiter(30, 60_000);
const allowVerifyOverall = createSlidingWindowRateLimiter(300, 60_000);
// Collaboration connection limits. Provisional: chosen to be far above normal
// browser use (one socket per page, authenticated within a second) and not yet
// derived from a capacity measurement. Pending = connected but not yet
// authenticated; each holds a socket and a 5 second timer.
const pendingConnections = createConnectionGate({ perClient: 10, total: 200 });
const allowUpgradeAttempt = createSlidingWindowRateLimiter(60, 60_000);
const allowTicketBySubject = createSlidingWindowRateLimiter(10, 60_000);

// Agent-specific rate limits (AGENT_V1_SPEC.md §6).
// Provisional limits, per-process (single-instance deployment only).
const allowAgentObservationSync = createSlidingWindowRateLimiter(10, 60_000);
const allowAgentExperimentRun = createSlidingWindowRateLimiter(5, 60_000);
const allowAgentHypothesis = createSlidingWindowRateLimiter(20, 60_000);
const allowAgentAttestation = createSlidingWindowRateLimiter(3, 60_000);

function poolAddressValid(value: string): boolean {
  return /^([A-Za-z0-9]{32,64})$/.test(value);
}

function documentId(worldId: string): string {
  return `world/${worldId}/draft/shared`;
}

async function worldRoleForPrincipal(
  principal: { subject: string; displayName: string },
  worldId: string
): Promise<WorldRole | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO users (id, subject, display_name)
       VALUES ($1,$2,$3)
       ON CONFLICT (id) DO UPDATE SET subject=EXCLUDED.subject, display_name=EXCLUDED.display_name`,
      [principal.subject, principal.subject, principal.displayName]
    );
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`world-bootstrap:${worldId}`]);
    const existing = await client.query(
      "SELECT 1 FROM world_members WHERE world_id=$1 LIMIT 1",
      [worldId]
    );
    if (mayBootstrapOwner({
      worldHasMembers: (existing.rowCount ?? 0) > 0,
      subject: principal.subject,
      configuredOwner: bootstrapOwner
    })) {
      console.log(`Bootstrapping configured owner for empty world ${worldId}`);
      await client.query(
        `INSERT INTO world_members (world_id, user_id, role)
         VALUES ($1,$2,'owner')
         ON CONFLICT (world_id, user_id) DO NOTHING`,
        [worldId, principal.subject]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return worldRoleForSubject(principal.subject, worldId);
}

async function worldRoleForSubject(subject: string, worldId: string): Promise<WorldRole | null> {
  const membership = await pool.query(
    "SELECT role FROM world_members WHERE world_id=$1 AND user_id=$2",
    [worldId, subject]
  );
  const role = membership.rows[0]?.role;
  const knownRoles: WorldRole[] = ["owner", "editor", "experimenter", "viewer", "agent"];
  return knownRoles.find((knownRole) => knownRole === role) ?? null;
}

const { ensureWorldReadAccess, ensureWorldWriteAccess } =
  createWorldAccessGuards(worldRoleForPrincipal);
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", service: "market-worlds" });
});

app.get("/api/auth/session", requireAuthenticated, (req, res) => {
  res.json({ principal: (req as AuthenticatedRequest).principal });
});

app.get("/api/worlds", async (_req, res) => {
  try {
    const result = await pool.query(
      "SELECT id, name, scope, owner_id, head_sequence, created_at FROM worlds ORDER BY created_at"
    );
    res.json({ data: result.rows });
  } catch {
    res.status(503).json({
      error: "database_unavailable",
      message: "Start PostgreSQL and run npm run migrate."
    });
  }
});

app.get("/api/market/pools", async (_req, res) => {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    res.status(503).json({ error: "provider_key_unavailable" });
    return;
  }
  const provider = await fetchProviderJson(
    "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools?page=1&sort=h24_volume_usd_desc",
    { "x-cg-pro-api-key": key, Accept: "application/json" }
  );
  if (!provider.ok) {
    res.status(provider.httpStatus).json(provider.body);
    return;
  }
  res.json(provider.payload);
});

app.post("/api/worlds/:worldId/observations/sync", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agent-specific rate limit: 10 observation syncs per agent per minute.
  const actorRole = await worldRoleForPrincipal(actor, worldId);
  if (actorRole === "agent" && !allowAgentObservationSync(actor.subject)) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  const poolAddress = String(req.body.poolAddress ?? "");
  if (!poolAddressValid(poolAddress)) {
    res.status(400).json({ error: "invalid_pool_address" });
    return;
  }
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    res.status(503).json({ error: "provider_key_unavailable" });
    return;
  }
  const provider = await fetchProviderJson(
    `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}`,
    { "x-cg-pro-api-key": key, Accept: "application/json" }
  );
  if (!provider.ok) {
    res.status(provider.httpStatus).json(provider.body);
    return;
  }
  const payload = provider.payload as Record<string, any>;
  const retrievedAt = new Date().toISOString();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      "SELECT head_sequence FROM worlds WHERE id = $1 FOR UPDATE",
      [worldId]
    );
    if (locked.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "world_not_found" });
      return;
    }
    const nextSequence = Number(locked.rows[0].head_sequence) + 1;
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
      source: "coingecko-geckoterminal",
      retrievedAt,
      providerObservedAt: providerObservedAt ? String(providerObservedAt) : null
    });
    await client.query(
      `INSERT INTO observations
       (id, world_id, sequence, pool_address, metric, value, units, source,
        source_observed_at, retrieved_at, payload_hash, endpoint,
        provider_observed_at, market_state, completeness)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15)`,
      [
        observationId, worldId, nextSequence, poolAddress,
        "market_state", marketState?.reserveUsd ?? null,
        "USD", "coingecko-geckoterminal", providerObservedAt,
        retrievedAt, payloadHash,
        `/onchain/networks/solana/pools/${poolAddress}`,
        providerObservedAt,
        marketState ? JSON.stringify({
          reserveUsd: marketState.reserveUsd,
          volume24hUsd: marketState.volume24hUsd,
          currency: marketState.currency
        }) : null,
        marketState ? "complete" : "incomplete"
      ]
    );
    await client.query(
      `INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [worldId, nextSequence, "ObservationRecorded", "local-user",
        JSON.stringify({ poolAddress, payloadHash })]
    );
    await client.query("UPDATE worlds SET head_sequence = $1 WHERE id = $2",
      [nextSequence, worldId]);
    await client.query("COMMIT");
    res.json({ sequence: nextSequence, retrievedAt, payloadHash, pool: payload.data });
  } catch (error) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "observation_sync_failed" });
  } finally {
    client.release();
  }
});

app.post("/api/worlds/:worldId/signals/volume", async (req, res) => {
  const poolAddress = String(req.body.poolAddress ?? "");
  if (!poolAddressValid(poolAddress)) {
    res.status(400).json({ error: "invalid_pool_address" });
    return;
  }
  if (!allowSignalByClient(req.ip ?? "unknown") || !allowSignalOverall("all")) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    res.status(503).json({ error: "provider_key_unavailable" });
    return;
  }
  const endpoint = `/onchain/networks/solana/pools/${poolAddress}/ohlcv/hour?aggregate=1&limit=168&currency=usd`;
  const provider = await fetchProviderJson(
    `https://pro-api.coingecko.com/api/v3${endpoint}`,
    { "x-cg-pro-api-key": key, Accept: "application/json" }
  );
  if (!provider.ok) {
    res.status(provider.httpStatus).json(provider.body);
    return;
  }
  const payload = provider.payload as Record<string, any>;
  const candles = (payload.data?.attributes?.ohlcv_list ?? [])
    .filter((row: unknown) => Array.isArray(row) && row.length >= 6)
    .map((row: number[]) => ({ timestamp: Number(row[0]), volume: Number(row[5]) }))
    .map((row: { timestamp: number; volume: number }) => ({
      ...row,
      unit: "USD"
    }));
  const result = evaluateHourlyVolumeSignal(candles, Date.now());
  const hourlyVolumes = candles
    .filter((candle: { timestamp: number; volume: number }) =>
      Number.isFinite(candle.timestamp) && Number.isFinite(candle.volume) && candle.volume >= 0
    )
    .sort((left: { timestamp: number }, right: { timestamp: number }) =>
      left.timestamp - right.timestamp
    )
    .slice(-48)
    .map(({ timestamp, volume }: { timestamp: number; volume: number }) => ({ timestamp, volume }));
  res.json({
    ...result,
    hourlyVolumes,
    worldId: req.params.worldId,
    poolAddress,
    source: "coingecko-geckoterminal",
    sourceEndpoint: endpoint,
    retrievedAt: new Date().toISOString()
  });
});

app.post("/api/worlds/:worldId/snapshots", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  const poolAddress = String(req.body.poolAddress ?? "");
  if (!poolAddressValid(poolAddress)) {
    res.status(400).json({ error: "invalid_pool_address" });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      "SELECT head_sequence FROM worlds WHERE id = $1 FOR UPDATE",
      [worldId]
    );
    if (locked.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "world_not_found" });
      return;
    }
    const sequence = Number(locked.rows[0].head_sequence);
    const observations = await client.query(
      `SELECT id, sequence, pool_address, metric, value, units, source,
              source_observed_at, retrieved_at, payload_hash, endpoint,
              provider_observed_at, market_state, completeness
       FROM observations WHERE world_id = $1 AND sequence <= $2
         AND pool_address = $3
       ORDER BY sequence ASC`,
      [worldId, sequence, poolAddress]
    );
    const latest = observations.rows.at(-1);
    if (!latest?.market_state || latest.completeness !== "complete") {
      await client.query("ROLLBACK");
      res.status(422).json({
        error: "insufficient_snapshot_data",
        required: ["reserveUsd", "volume24hUsd"]
      });
      return;
    }
    const marketInputs = {
      poolAddress,
      reserveUsd: Number(latest.market_state.reserveUsd),
      volume24hUsd: Number(latest.market_state.volume24hUsd),
      currency: "USD",
      observationId: latest.id,
      observationSequence: Number(latest.sequence),
      source: latest.source,
      retrievedAt: new Date(latest.retrieved_at).toISOString(),
      providerObservedAt: latest.provider_observed_at
        ? new Date(latest.provider_observed_at).toISOString()
        : null
    };
    const manifest = {
      schemaVersion: "mw-snapshot-2",
      worldId,
      sequence,
      poolAddress,
      observationIds: observations.rows.map((row: { id: string }) => row.id),
      observations: observations.rows.map((row: Record<string, unknown>) => ({
        id: row.id,
        sequence: Number(row.sequence),
        poolAddress: row.pool_address,
        metric: row.metric,
        value: row.value,
        units: row.units,
        source: row.source,
        sourceObservedAt: row.source_observed_at
          ? new Date(row.source_observed_at as string).toISOString()
          : null,
        retrievedAt: new Date(row.retrieved_at as string).toISOString(),
        payloadHash: row.payload_hash,
        endpoint: row.endpoint,
        completeness: row.completeness
      })),
      marketInputs,
      relationshipVersions: [],
      ingestionWatermarks: [{
        source: latest.source,
        throughSequence: Number(latest.sequence)
      }],
      dataQuality: observations.rows.map((row: Record<string, unknown>) => ({
        source: row.source,
        sourceObservedAt: row.provider_observed_at
          ? new Date(row.provider_observed_at as string).toISOString()
          : null,
        retrievedAt: new Date(row.retrieved_at as string).toISOString(),
        completeness: row.completeness
      }))
    };
    const manifestHash = crypto.createHash("sha256")
      .update(canonicalJson(manifest)).digest("hex");
    const snapshotId = crypto.randomUUID();
    await client.query(
      `INSERT INTO snapshots (id,world_id,sequence,manifest_hash,canonical_manifest,created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
      [snapshotId, worldId, sequence, manifestHash, canonicalJson(manifest), actor.subject]
    );
    await client.query("COMMIT");
    res.json({ id: snapshotId, manifestHash, manifest, createdBy: actor.subject });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "snapshot_failed" });
  } finally {
    client.release();
  }
});

app.post("/api/snapshots/:snapshotId/branches", requireAuthenticated, async (req, res) => {
  const snapshot = await pool.query(
    "SELECT world_id FROM snapshots WHERE id=$1",
    [req.params.snapshotId]
  );
  if (snapshot.rowCount !== 1) {
    res.status(404).json({ error: "snapshot_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, snapshot.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  const assumptionCheck = validateBranchAssumptions(req.body.assumptions);
  if (!assumptionCheck.ok) {
    res.status(400).json(assumptionCheck.body);
    return;
  }
  const branchId = crypto.randomUUID();
  const result = await pool.query(
    `INSERT INTO branches (id,world_id,snapshot_id,name,assumptions,created_by)
     SELECT $1,world_id,id,$2,$3::jsonb,$4 FROM snapshots WHERE id=$5
     RETURNING id,world_id,snapshot_id,name,assumptions,created_by`,
    [branchId, String(req.body.name ?? "Liquidity stress"),
      JSON.stringify(assumptionCheck.assumptions), actor.subject, req.params.snapshotId]
  );
  if (result.rowCount !== 1) {
    res.status(404).json({ error: "snapshot_not_found" });
    return;
  }
  res.json({ branch: result.rows[0] });
});

app.post("/api/branches/:branchId/runs", requireAuthenticated, async (req, res) => {
  const branchWorld = await pool.query(
    "SELECT world_id FROM branches WHERE id=$1",
    [req.params.branchId]
  );
  if (branchWorld.rowCount !== 1) {
    res.status(404).json({ error: "branch_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, branchWorld.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agent-specific rate limit: 5 experiment runs per agent per minute.
  const actorRole = await worldRoleForPrincipal(actor, branchWorld.rows[0].world_id);
  if (actorRole === "agent" && !allowAgentExperimentRun(actor.subject)) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  const branch = await pool.query(
    `SELECT b.*,s.canonical_manifest,s.manifest_hash,s.sequence
     FROM branches b JOIN snapshots s ON s.id=b.snapshot_id
     WHERE b.id=$1`,
    [req.params.branchId]
  );
  if (branch.rowCount !== 1) {
    res.status(404).json({ error: "branch_not_found" });
    return;
  }
  // The haircut is the branch's stated assumption; a request may only repeat it.
  const resolved = resolveRunHaircut(branch.rows[0].assumptions, req.body.reserveHaircutPercent);
  if (!resolved.ok) {
    res.status(resolved.status).json(resolved.body);
    return;
  }
  const haircutPercent = resolved.haircutPercent;
  const manifest = branch.rows[0].canonical_manifest;
  const marketInputs = manifest?.marketInputs;
  if (!marketInputs ||
      !Number.isFinite(Number(marketInputs.reserveUsd)) ||
      Number(marketInputs.reserveUsd) <= 0 ||
      !Number.isFinite(Number(marketInputs.volume24hUsd)) ||
      Number(marketInputs.volume24hUsd) <= 0) {
    res.status(422).json({ error: "insufficient_snapshot_data" });
    return;
  }
  const frozenInputs = {
    ...marketInputs,
    reserveUsd: Number(marketInputs.reserveUsd),
    volume24hUsd: Number(marketInputs.volume24hUsd)
  };
  const inputs = {
    reserveHaircutPercent: haircutPercent,
    snapshotId: branch.rows[0].snapshot_id,
    snapshotSequence: Number(branch.rows[0].sequence),
    snapshotHash: branch.rows[0].manifest_hash,
    market: frozenInputs,
    modelVersion: "liquidity-stress-2"
  };
  const outputs = runLiquidityStress(frozenInputs, haircutPercent);
  const inputsHash = crypto.createHash("sha256")
    .update(canonicalJson(inputs)).digest("hex");
  const runId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO experiment_runs
     (id,branch_id,model_version,input_hash,inputs,outputs,status,created_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,'completed',$7)`,
    [runId, req.params.branchId, "liquidity-stress-2", inputsHash,
      canonicalJson(inputs), canonicalJson(outputs), actor.subject]
  );
  res.json({ id: runId, modelVersion: "liquidity-stress-2",
    inputsHash, inputs, outputs, createdBy: actor.subject });
});

app.get("/api/branches/:branchId/compare", requireAuthenticated, async (req, res) => {
  const branchWorld = await pool.query(
    "SELECT world_id FROM branches WHERE id=$1",
    [req.params.branchId]
  );
  if (branchWorld.rowCount !== 1) {
    res.status(404).json({ error: "branch_not_found" });
    return;
  }
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, branchWorld.rows[0].world_id))) return;
  const result = await pool.query(
    `SELECT er.*,b.snapshot_id FROM experiment_runs er
     JOIN branches b ON b.id=er.branch_id
     WHERE er.branch_id=$1 ORDER BY er.created_at DESC LIMIT 20`,
    [req.params.branchId]
  );
  res.json({ data: result.rows });
});

/**
 * Recent experiment runs for one pool across all of its branches, newest first,
 * so runs taken at different times can be compared. Read-only; viewers may use it.
 */
app.get("/api/worlds/:worldId/runs", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, worldId))) return;
  const poolAddress = String(req.query.poolAddress ?? "");
  if (!poolAddressValid(poolAddress)) {
    res.status(400).json({ error: "invalid_pool_address" });
    return;
  }
  const result = await pool.query(
    `SELECT er.id, er.model_version AS "modelVersion", er.input_hash AS "inputsHash",
            er.inputs, er.outputs, er.status, er.created_at AS "createdAt",
            b.id AS "branchId", b.name AS "branchName", b.assumptions
     FROM experiment_runs er
     JOIN branches b ON b.id = er.branch_id
     JOIN snapshots s ON s.id = b.snapshot_id
     WHERE b.world_id = $1 AND s.canonical_manifest->>'poolAddress' = $2
     ORDER BY er.created_at DESC
     LIMIT 20`,
    [worldId, poolAddress]
  );
  res.json({ data: result.rows });
});
app.post("/api/worlds/:worldId/investigations", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  const poolAddress = String(req.body.poolAddress ?? "");
  const question = String(req.body.question ?? "").trim();
  if (!poolAddressValid(poolAddress) || question.length < 3) {
    res.status(400).json({ error: "invalid_investigation" });
    return;
  }
  const id = crypto.randomUUID();
  await pool.query(
    "INSERT INTO investigations (id,world_id,pool_address,question,created_by) VALUES ($1,$2,$3,$4,$5)",
    [id, worldId, poolAddress, question, actor.subject]
  );
  res.json({ id, worldId, poolAddress, question, status: "draft", createdBy: actor.subject });
});

app.get("/api/worlds/:worldId/investigations", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, worldId))) return;
  const result = await pool.query(
    `SELECT i.id, i.world_id AS "worldId", i.pool_address AS "poolAddress",
            i.question, i.status, i.conclusion, i.version,
            i.published_at AS "publishedAt", i.created_at AS "createdAt", i.created_by AS "createdBy",
       COALESCE((
         SELECT json_agg(json_build_object(
           'id',h.id,'statement',h.statement,'confidenceBasis',h.confidence_basis,
           'status',h.status,'createdAt',h.created_at, 'createdBy', h.created_by
         ) ORDER BY h.created_at DESC)
         FROM hypotheses h WHERE h.investigation_id=i.id
       ), '[]'::json) AS hypotheses,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id',e.id,'kind',e.kind,'source',e.source,
           'observationRefs',e.observation_refs,'summary',e.summary,
           'quality',e.quality,'createdAt',e.created_at, 'createdBy', e.created_by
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
     ORDER BY i.created_at DESC
     LIMIT 200`,
    [worldId]
  );
  res.json({ data: result.rows });
});

/** List all members of a world. Read access. */
app.get("/api/worlds/:worldId/members", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, worldId))) return;
  const result = await pool.query(
    `SELECT u.id AS "userId", u.subject, u.display_name AS "displayName",
            wm.role, wm.created_at AS "createdAt"
     FROM world_members wm
     JOIN users u ON u.id = wm.user_id
     WHERE wm.world_id = $1
     ORDER BY wm.created_at ASC`,
    [worldId]
  );
  res.json({ data: result.rows });
});

/** Add a member to a world. Write access (owner or editor). */
app.post("/api/worlds/:worldId/members", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
  const role = String(req.body.role ?? "").trim();
  if (!subject || !role) {
    res.status(400).json({ error: "invalid_member" });
    return;
  }
  const knownRoles: WorldRole[] = ["owner", "editor", "experimenter", "viewer", "agent"];
  if (!knownRoles.includes(role as WorldRole)) {
    res.status(400).json({ error: "invalid_member" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let user = await client.query("SELECT id FROM users WHERE subject = $1", [subject]);
    let userId: string;
    if (user.rowCount === 1) {
      userId = user.rows[0].id;
    } else {
      const created = await client.query(
        "INSERT INTO users (id, subject, display_name) VALUES ($1, $2, $3) RETURNING id",
        [crypto.randomUUID(), subject, subject]
      );
      userId = created.rows[0].id;
    }
    const existing = await client.query(
      "SELECT 1 FROM world_members WHERE world_id = $1 AND user_id = $2",
      [worldId, userId]
    );
    if ((existing.rowCount ?? 0) > 0) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: "already_a_member" });
      return;
    }
    await client.query(
      "INSERT INTO world_members (world_id, user_id, role) VALUES ($1, $2, $3)",
      [worldId, userId, role]
    );
    await client.query(
      `INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
       VALUES ($1, $2, 'MemberAdded', $3, $4::jsonb)`,
      [worldId, 0, actor.subject, JSON.stringify({ userId, subject, role })]
    );
    await client.query("COMMIT");
    res.status(201).json({ userId, subject, role });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "member_add_failed" });
  } finally {
    client.release();
  }
});

/** Change a member's role. Write access (owner only). */
app.patch("/api/worlds/:worldId/members/:userId", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  const targetUserId = String(req.params.userId);
  const actor = (req as AuthenticatedRequest).principal!;
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const newRole = String(req.body.role ?? "").trim();
  const knownRoles: WorldRole[] = ["owner", "editor", "experimenter", "viewer", "agent"];
  if (!knownRoles.includes(newRole as WorldRole)) {
    res.status(400).json({ error: "invalid_role" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const target = await client.query(
      "SELECT wm.role, u.subject AS target_subject FROM world_members wm JOIN users u ON u.id = wm.user_id WHERE wm.world_id = $1 AND wm.user_id = $2",
      [worldId, targetUserId]
    );
    if (target.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "member_not_found" });
      return;
    }
    const currentRole = target.rows[0].role as WorldRole;
    if (currentRole === newRole) {
      await client.query("ROLLBACK");
      res.status(400).json({ error: "role_unchanged" });
      return;
    }
    if (actor.subject === target.rows[0].target_subject) {
      await client.query("ROLLBACK");
      res.status(403).json({ error: "cannot_change_own_role" });
      return;
    }
    if (currentRole === "owner" && newRole !== "owner") {
      const ownerCount = await client.query(
        "SELECT count(*) AS n FROM world_members WHERE world_id = $1 AND role = 'owner'",
        [worldId]
      );
      if (Number(ownerCount.rows[0].n) <= 1) {
        await client.query("ROLLBACK");
        res.status(403).json({ error: "cannot_demote_last_owner" });
        return;
      }
    }
    await client.query(
      "UPDATE world_members SET role = $1 WHERE world_id = $2 AND user_id = $3",
      [newRole, worldId, targetUserId]
    );
    await client.query(
      `INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
       VALUES ($1, $2, 'RoleChanged', $3, $4::jsonb)`,
      [worldId, 0, actor.subject, JSON.stringify({ userId: targetUserId, from: currentRole, to: newRole })]
    );
    await client.query("COMMIT");
    res.json({ userId: targetUserId, role: newRole });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "role_change_failed" });
  } finally {
    client.release();
  }
});

/** Remove a member from a world. Write access (owner only). */
app.delete("/api/worlds/:worldId/members/:userId", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  const targetUserId = String(req.params.userId);
  const actor = (req as AuthenticatedRequest).principal!;
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const target = await client.query(
      "SELECT u.subject AS target_subject FROM world_members wm JOIN users u ON u.id = wm.user_id WHERE wm.world_id = $1 AND wm.user_id = $2",
      [worldId, targetUserId]
    );
    if (target.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "member_not_found" });
      return;
    }
    if (actor.subject === target.rows[0].target_subject) {
      await client.query("ROLLBACK");
      res.status(403).json({ error: "cannot_remove_own_membership" });
      return;
    }
    const targetRole = await client.query(
      "SELECT role FROM world_members WHERE world_id = $1 AND user_id = $2",
      [worldId, targetUserId]
    );
    if (targetRole.rows[0]?.role === "owner") {
      const ownerCount = await client.query(
        "SELECT count(*) AS n FROM world_members WHERE world_id = $1 AND role = 'owner'",
        [worldId]
      );
      if (Number(ownerCount.rows[0].n) <= 1) {
        await client.query("ROLLBACK");
        res.status(403).json({ error: "cannot_remove_last_owner" });
        return;
      }
    }
    await client.query(
      "DELETE FROM world_members WHERE world_id = $1 AND user_id = $2",
      [worldId, targetUserId]
    );
    await client.query(
      `INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
       VALUES ($1, $2, 'MemberRemoved', $3, $4::jsonb)`,
      [worldId, 0, actor.subject, JSON.stringify({ userId: targetUserId, subject: target.rows[0].target_subject })]
    );
    await client.query("COMMIT");
    res.json({ userId: targetUserId, removed: true });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "member_remove_failed" });
  } finally {
    client.release();
  }
});

/** Create a single-use invite token for a world. Write access (owner or editor). */
app.post("/api/worlds/:worldId/invites", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  const role = String(req.body.role ?? "").trim();
  const expiresInMs = Number(req.body.expiresInMs ?? 7 * 24 * 60 * 60 * 1000);
  const knownRoles: WorldRole[] = ["owner", "editor", "experimenter", "viewer", "agent"];
  if (!knownRoles.includes(role as WorldRole)) {
    res.status(400).json({ error: "invalid_role" });
    return;
  }
  if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) {
    res.status(400).json({ error: "invalid_invite_ttl" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let inviter = await client.query("SELECT id FROM users WHERE subject = $1", [actor.subject]);
    let inviterId: string;
    if (inviter.rowCount === 1) {
      inviterId = inviter.rows[0].id;
    } else {
      await client.query("ROLLBACK");
      res.status(403).json({ error: "inviter_not_a_member" });
      return;
    }
    const token = crypto.randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
    const inviteId = crypto.randomUUID();
    await client.query(
      `INSERT INTO membership_invites (id, world_id, role, invited_by, token, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [inviteId, worldId, role, inviterId, token, expiresAt]
    );
    await client.query(
      `INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
       VALUES ($1, $2, 'InviteCreated', $3, $4::jsonb)`,
      [worldId, 0, actor.subject, JSON.stringify({ inviteId, role, expiresAt })]
    );
    await client.query("COMMIT");
    res.status(201).json({ token, expiresAt, role });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "invite_create_failed" });
  } finally {
    client.release();
  }
});

/** Accept an invite and join a world. Public — no authentication required. */
app.post("/api/invites/:token/accept", async (req, res) => {
  const token = String(req.params.token);
  const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
  const displayName = typeof req.body.displayName === "string" ? req.body.displayName.trim() : subject;
  if (!token || !subject) {
    res.status(400).json({ error: "invalid_accept" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const invite = await client.query(
      "SELECT * FROM membership_invites WHERE token = $1 AND accepted_at IS NULL",
      [token]
    );
    if (invite.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "invite_not_found" });
      return;
    }
    const row = invite.rows[0];
    if (new Date(row.expires_at) < new Date()) {
      await client.query("ROLLBACK");
      res.status(410).json({ error: "invite_expired" });
      return;
    }
    const worldId = row.world_id;
    const role = row.role as WorldRole;

    let user = await client.query("SELECT id FROM users WHERE subject = $1", [subject]);
    let userId: string;
    if (user.rowCount === 1) {
      userId = user.rows[0].id;
      await client.query(
        "UPDATE users SET display_name = $1 WHERE id = $2",
        [displayName, userId]
      );
    } else {
      const created = await client.query(
        "INSERT INTO users (id, subject, display_name) VALUES ($1, $2, $3) RETURNING id",
        [crypto.randomUUID(), subject, displayName]
      );
      userId = created.rows[0].id;
    }
    const existing = await client.query(
      "SELECT 1 FROM world_members WHERE world_id = $1 AND user_id = $2",
      [worldId, userId]
    );
    if ((existing.rowCount ?? 0) > 0) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: "already_a_member" });
      return;
    }
    await client.query(
      "INSERT INTO world_members (world_id, user_id, role) VALUES ($1, $2, $3)",
      [worldId, userId, role]
    );
    await client.query(
      "UPDATE membership_invites SET accepted_at = now() WHERE id = $1",
      [row.id]
    );
    await client.query(
      `INSERT INTO world_events (world_id, sequence, type, actor_id, payload)
       VALUES ($1, $2, 'InviteAccepted', $3, $4::jsonb)`,
      [worldId, 0, subject, JSON.stringify({ userId, subject, role })]
    );
    await client.query("COMMIT");
    res.json({ worldId, userId, subject, displayName, role });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "invite_accept_failed" });
  } finally {
    client.release();
  }
});

app.post("/api/investigations/:id/hypotheses", requireAuthenticated, async (req, res) => {
  const investigation = await pool.query(
    "SELECT world_id FROM investigations WHERE id=$1",
    [String(req.params.id)]
  );
  if (investigation.rowCount !== 1) {
    res.status(404).json({ error: "investigation_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, investigation.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agent-specific rate limit: 20 hypotheses per agent per minute.
  const actorRole = await worldRoleForPrincipal(actor, investigation.rows[0].world_id);
  if (actorRole === "agent" && !allowAgentHypothesis(actor.subject)) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  const statement = String(req.body.statement ?? "").trim();
  const confidenceBasis = String(req.body.confidenceBasis ?? "").trim();
  if (statement.length < 3 || confidenceBasis.length < 3) {
    res.status(400).json({ error: "invalid_hypothesis" });
    return;
  }
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO hypotheses
     (id,investigation_id,statement,evidence_for,evidence_against,confidence_basis,created_by)
     VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7)`,
    [id, req.params.id, statement,
      JSON.stringify(req.body.evidenceFor ?? []),
      JSON.stringify(req.body.evidenceAgainst ?? []), confidenceBasis, actor.subject]
  );
  res.json({ id, statement, confidenceBasis, status: "proposed", createdBy: actor.subject });
});

app.post("/api/investigations/:id/evidence", requireAuthenticated, async (req, res) => {
  const investigation = await pool.query(
    "SELECT world_id FROM investigations WHERE id=$1",
    [String(req.params.id)]
  );
  if (investigation.rowCount !== 1) {
    res.status(404).json({ error: "investigation_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, investigation.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  const summary = String(req.body.summary ?? "").trim();
  const source = String(req.body.source ?? "").trim();
  if (summary.length < 3 || source.length < 3) {
    res.status(400).json({ error: "invalid_evidence" });
    return;
  }
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO evidence
     (id,investigation_id,kind,source,observation_refs,summary,quality,created_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,
    [id, req.params.id, String(req.body.kind ?? "observation"), source,
      JSON.stringify(req.body.observationRefs ?? []), summary,
      String(req.body.quality ?? "partial"), actor.subject]
  );
  res.json({ id, summary, source, createdBy: actor.subject });
});

app.post("/api/investigations/:id/publish", requireAuthenticated, async (req, res) => {
  const investigation = await pool.query(
    "SELECT world_id FROM investigations WHERE id=$1",
    [String(req.params.id)]
  );
  if (investigation.rowCount !== 1) {
    res.status(404).json({ error: "investigation_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, investigation.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agents cannot publish conclusions — human approval required.
  if (actor.roleHint === "agent" || (await worldRoleForPrincipal(actor, investigation.rows[0].world_id)) === "agent") {
    res.status(403).json({ error: "agent_cannot_publish" });
    return;
  }
  const conclusion = String(req.body.conclusion ?? "").trim();
  if (conclusion.length < 3) {
    res.status(400).json({ error: "invalid_conclusion" });
    return;
  }
  const result = await pool.query(
    `UPDATE investigations SET status='published',conclusion=$1,published_at=now(),
     version=version+1 WHERE id=$2 RETURNING *`,
    [conclusion, req.params.id]
  );
  if (result.rowCount !== 1) {
    res.status(404).json({ error: "investigation_not_found" });
    return;
  }
  res.json({ investigation: result.rows[0] });
});

app.get("/api/investigations/:id", requireAuthenticated, async (req, res) => {
  const investigation = await pool.query(
    "SELECT * FROM investigations WHERE id=$1", [req.params.id]);
  if (investigation.rowCount !== 1) {
    res.status(404).json({ error: "investigation_not_found" });
    return;
  }
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, investigation.rows[0].world_id))) return;
  const [hypotheses, evidence] = await Promise.all([
    pool.query("SELECT * FROM hypotheses WHERE investigation_id=$1", [req.params.id]),
    pool.query("SELECT * FROM evidence WHERE investigation_id=$1", [req.params.id])
  ]);
  res.json({ investigation: investigation.rows[0],
    hypotheses: hypotheses.rows, evidence: evidence.rows });
});

app.post("/api/worlds/:worldId/attestations", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agent-specific rate limit: 3 attestation preparations per agent per minute.
  const actorRole = await worldRoleForPrincipal(actor, worldId);
  if (actorRole === "agent" && !allowAgentAttestation(actor.subject)) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  const investigationId = typeof req.body.investigationId === "string"
    ? req.body.investigationId : null;
  let investigation: Record<string, unknown> | null = null;
  let hypotheses: unknown[] = [];
  let evidence: unknown[] = [];
  if (investigationId) {
    const inv = await pool.query("SELECT * FROM investigations WHERE id=$1",
      [investigationId]);
    if (inv.rowCount !== 1) {
      res.status(404).json({ error: "investigation_not_found" });
      return;
    }
    investigation = inv.rows[0];
    hypotheses = (await pool.query(
      "SELECT * FROM hypotheses WHERE investigation_id=$1", [investigationId])).rows;
    evidence = (await pool.query(
      "SELECT * FROM evidence WHERE investigation_id=$1", [investigationId])).rows;
  }
  const manifest = {
    schemaVersion: "mw-attestation-1",
    worldId,
    investigationId,
    investigation,
    hypotheses,
    evidence,
    createdAt: new Date().toISOString()
  };
  const manifestHash = sha256Hex(canonicalJson(manifest));
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO attestations
     (id,world_id,investigation_id,manifest_hash,canonical_manifest)
     VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [id, worldId, investigationId, manifestHash, canonicalJson(manifest)]
  );
  res.json({ id, network: "devnet", manifestHash,
    memo: memoFor(manifestHash), manifest });
});

app.post("/api/attestations/:id/register", requireAuthenticated, async (req, res) => {
  const attestation = await pool.query(
    "SELECT world_id FROM attestations WHERE id=$1",
    [String(req.params.id)]
  );
  if (attestation.rowCount !== 1) {
    res.status(404).json({ error: "attestation_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, attestation.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agents cannot register attestations — human wallet sign required.
  if ((await worldRoleForPrincipal(actor, attestation.rows[0].world_id)) === "agent") {
    res.status(403).json({ error: "agent_cannot_register" });
    return;
  }
  const signer = String(req.body.signer ?? "").trim();
  const signature = String(req.body.signature ?? "").trim();
  if (!looksLikeWalletAddress(signer) || !looksLikeTransactionSignature(signature)) {
    res.status(400).json({ error: "invalid_attestation_registration" });
    return;
  }
  const result = await pool.query(
    `UPDATE attestations
     SET signer=$1,transaction_signature=$2,status='submitted'
     WHERE id=$3 AND status <> 'verified' RETURNING *`,
    [signer, signature, req.params.id]
  );
  if (result.rowCount !== 1) {
    // The row exists (checked above), so a verified record is not replaced.
    res.status(409).json({ error: "attestation_already_verified" });
    return;
  }
  res.json({ attestation: result.rows[0] });
});

app.get("/api/verify/:reference", async (req, res) => {
  const reference = String(req.params.reference);
  if (!allowVerifyByClient(clientKeyFor(req.socket.remoteAddress, req.headers["x-forwarded-for"], trustedProxyHops)) ||
      !allowVerifyOverall("all")) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  if (!looksLikeTransactionSignature(reference)) {
    const found = await pool.query("SELECT * FROM attestations WHERE id=$1", [reference]);
    res.json(verifyByAttestationRow((found.rows[0] as StoredAttestation | undefined) ?? null, reference));
    return;
  }
  let chain: ChainLookup;
  try {
    chain = await lookupDevnetTransaction(reference);
  } catch {
    res.json({ result: "invalid_transaction", network: "devnet",
      transactionSignature: reference,
      clearLimitations: "Solana RPC could not retrieve or validate the transaction." });
    return;
  }
  // Look up registered manifests for the digest the transaction's own Memo instruction carries.
  const digest = chain.transaction ? extractMemoDigest(chain.transaction).digest : null;
  const digestRows = digest
    ? await pool.query("SELECT * FROM attestations WHERE manifest_hash=$1", [digest])
    : { rows: [] };
  res.json(verifyByTransaction(reference, chain, digestRows.rows as StoredAttestation[]));
});
/** Reads a transaction and its status from Devnet at finalized commitment. Throws if the RPC fails. */
async function lookupDevnetTransaction(signature: string): Promise<ChainLookup> {
  const connection = new Connection(clusterApiUrl("devnet"), "finalized");
  const status = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
  const transaction = await connection.getTransaction(signature, {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0
  });
  return {
    status: status?.value
      ? { confirmationStatus: status.value.confirmationStatus ?? null, failed: Boolean(status.value.err) }
      : null,
    transaction
  };
}
/**
 * Records a registered attestation as verified, once Devnet shows a finalized
 * transaction whose memo commits to this attestation's manifest and whose fee
 * payer is the registered wallet. Authenticated and write-gated, so the public
 * verifier stays read-only. Repeating it is harmless: confirmed_at keeps the
 * first time it was recorded.
 */
app.post("/api/attestations/:id/confirm", requireAuthenticated, async (req, res) => {
  const found = await pool.query("SELECT * FROM attestations WHERE id=$1", [String(req.params.id)]);
  if (found.rowCount !== 1) {
    res.status(404).json({ error: "attestation_not_found" });
    return;
  }
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, found.rows[0].world_id))) return;
  const actor = (req as AuthenticatedRequest).principal!;
  // Agents cannot confirm attestations — human verification required.
  if ((await worldRoleForPrincipal(actor, found.rows[0].world_id)) === "agent") {
    res.status(403).json({ error: "agent_cannot_confirm" });
    return;
  }
  const row = found.rows[0] as StoredAttestation & { status: string };
  if (!row.transaction_signature) {
    res.status(409).json({ error: "attestation_not_submitted" });
    return;
  }
  if (!allowVerifyOverall("all")) {
    res.set("Retry-After", "60");
    res.status(429).json({ error: "rate_limited" });
    return;
  }
  let chain: ChainLookup;
  try {
    chain = await lookupDevnetTransaction(row.transaction_signature);
  } catch {
    res.status(502).json({ error: "rpc_unavailable" });
    return;
  }
  const { result, record } = confirmationFor(row, chain);
  if (!record) {
    res.json({ ...result, recorded: false, status: row.status });
    return;
  }
  const updated = await pool.query(
    `UPDATE attestations SET status='verified', confirmed_at=COALESCE(confirmed_at, now())
     WHERE id=$1 AND transaction_signature=$2 RETURNING status, confirmed_at`,
    [row.id, row.transaction_signature]
  );
  if (updated.rowCount !== 1) {
    res.status(409).json({ error: "attestation_changed" });
    return;
  }
  res.json({ ...result, recorded: true, status: updated.rows[0].status, confirmedAt: updated.rows[0].confirmed_at });
});
async function loadRoomDoc(worldId: string): Promise<Y.Doc> {
  const cached = rooms.get(worldId);
  if (cached) return cached;
  const loading = roomLoads.get(worldId);
  if (loading) return loading;

  const pending = (async () => {
    const doc = new Y.Doc();
    try {
      const persisted = await pool.query(
        `SELECT update_base64 FROM y_updates
         WHERE world_id=$1 AND document_id=$2
         ORDER BY id ASC`,
        [worldId, documentId(worldId)]
      );
      replayYjsUpdates(
        doc,
        persisted.rows.map((row: { update_base64: string }) =>
          new Uint8Array(Buffer.from(row.update_base64, "base64"))
        )
      );
      rooms.set(worldId, doc);
      return doc;
    } catch (error) {
      doc.destroy();
      throw error;
    }
  })();
  roomLoads.set(worldId, pending);
  try {
    return await pending;
  } finally {
    if (roomLoads.get(worldId) === pending) roomLoads.delete(worldId);
  }
}

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 65_536 });

app.post(
  "/api/collaboration/:worldId/ticket",
  requireAuthenticated,
  async (req, res) => {
    const worldId = String(req.params.worldId);
    const principal = (req as AuthenticatedRequest).principal;
    if (!principal) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    if (!allowTicketBySubject(principal.subject)) {
      res.set("Retry-After", "60");
      res.status(429).json({ error: "rate_limited" });
      return;
    }
    const role = await worldRoleForPrincipal(principal, worldId);
    if (!role || !roleCanReadDraft(role)) {
      res.status(403).json({ error: "world_membership_required" });
      return;
    }
    res.set("Cache-Control", "no-store");
    const issued = ticketStore.issue(
      principal,
      worldId,
      documentId(worldId),
      30_000
    );
    res.json({
      ticket: issued.ticket,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      worldId,
      documentId: documentId(worldId)
    });
  }
);

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
  const segments = url.pathname.split("/").filter(Boolean);
  if (
    segments.length !== 2 ||
    segments[0] !== "collaboration" ||
    url.search ||
    url.hash
  ) {
    socket.destroy();
    return;
  }
  let worldId: string;
  try {
    worldId = decodeURIComponent(segments[1]);
  } catch {
    socket.destroy();
    return;
  }
  const clientKey = clientKeyFor(
    request.socket.remoteAddress,
    request.headers["x-forwarded-for"],
    trustedProxyHops
  );
  const refuse = () => {
    socket.on("error", () => undefined);
    socket.end(
      "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 5\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
  };
  if (!allowUpgradeAttempt(clientKey)) {
    refuse();
    return;
  }
  const release = pendingConnections.tryAcquire(clientKey);
  if (!release) {
    refuse();
    return;
  }
  // Release on the raw socket so a connection that dies before the upgrade
  // completes cannot leak its slot.
  socket.once("close", release);
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request, worldId, release);
  });
});

wss.on("connection", (
  socket: WebSocket,
  _request: http.IncomingMessage,
  worldId: string,
  releasePending: () => void
) => {
  let phase: "authenticating" | "loading" | "ready" = "authenticating";
  let principal: { subject: string; displayName: string } | null = null;
  let doc: Y.Doc | null = null;
  let clients: Set<WebSocket> | null = null;
  const authTimeout = setTimeout(() => {
    if (phase === "authenticating") socket.close(1008, "Authentication required");
  }, 5_000);
  let membershipTimer: NodeJS.Timeout | undefined;

  const removeClient = () => {
    releasePending();
    clearTimeout(authTimeout);
    if (membershipTimer) clearInterval(membershipTimer);
    clients?.delete(socket);
  };
  socket.on("error", (error) => {
    console.error("Collaboration WebSocket error", error.message);
  });
  socket.on("close", removeClient);

  socket.on("message", (message, isBinary) => {
    const bytes = Array.isArray(message)
      ? Buffer.concat(message)
      : Buffer.isBuffer(message)
        ? message
        : Buffer.from(message as ArrayBuffer);

    if (phase !== "ready") {
      if (phase !== "authenticating" || isBinary) {
        socket.close(1008, "Authentication must be the first message");
        return;
      }
      phase = "loading";
      const consumed = consumeWebSocketTicketMessage(
        bytes.toString("utf8"),
        ticketStore,
        worldId,
        documentId(worldId)
      );
      if (!consumed) {
        socket.close(1008, "Invalid or expired ticket");
        return;
      }
      const authenticatedPrincipal = {
        subject: consumed.subject,
        displayName: consumed.subject
      };
      void (async () => {
        const role = await worldRoleForPrincipal(authenticatedPrincipal, worldId);
        if (!role || !roleCanReadDraft(role)) {
          socket.close(1008, "World membership required");
          return;
        }
        const room = await loadRoomDoc(worldId);
        if (socket.readyState !== WebSocket.OPEN) return;
        principal = authenticatedPrincipal;
        doc = room;
        clients = roomClients.get(worldId) ?? new Set<WebSocket>();
        roomClients.set(worldId, clients);
        clients.add(socket);
        phase = "ready";
        releasePending();
        clearTimeout(authTimeout);
        socket.send(Y.encodeStateAsUpdate(room));
        membershipTimer = setInterval(() => {
          void worldRoleForSubject(authenticatedPrincipal.subject, worldId)
            .then((activeRole) => {
              if (!activeRole || !roleCanReadDraft(activeRole)) {
                socket.close(1008, "World membership revoked");
              }
            })
            .catch((error) => {
              console.error("Failed to revalidate collaboration membership", error);
              socket.close(1011, "Membership check failed");
            });
        }, 5_000);
      })().catch((error) => {
        console.error("Failed to authenticate collaboration connection", error);
        socket.close(1011, "Collaboration unavailable");
      });
      return;
    }

    if (!isBinary || !principal || !doc || !clients) {
      socket.close(1008, "Binary Yjs updates required");
      return;
    }
    if (!isYjsUpdateWithinLimit(bytes)) {
      socket.close(1009, "Update too large");
      return;
    }
    const windowKey = `${worldId}:${principal.subject}`;
    if (!allowYjsUpdate(windowKey)) {
      socket.close(1013, "Update rate limit exceeded");
      return;
    }

    const actor = principal;
    const activeDoc = doc;
    const activeClients = clients;
    const updateDocumentId = documentId(worldId);
    void enqueueDocumentUpdate(updateDocumentId, async () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const activeRole = await worldRoleForSubject(actor.subject, worldId);
      if (!activeRole || !roleCanReadDraft(activeRole)) {
        socket.close(1008, "World membership revoked");
        return;
      }
      if (!roleCanWriteDraft(activeRole)) {
        socket.close(1008, "World write permission required");
        return;
      }
      if (!isValidYjsUpdate(activeDoc, new Uint8Array(bytes))) {
        socket.close(1007, "Malformed Yjs update");
        return;
      }
      await persistApplyBroadcast(
        bytes,
        async (update) => {
          await pool.query(
            `INSERT INTO y_updates (world_id,document_id,actor_id,update_base64)
             VALUES ($1,$2,$3,$4)`,
            [worldId, updateDocumentId, actor.subject, update.toString("base64")]
          );
        },
        (update) => Y.applyUpdate(activeDoc, new Uint8Array(update)),
        (update) => {
          for (const client of activeClients) {
            if (client.readyState === WebSocket.OPEN) client.send(update);
          }
        }
      );
    }).catch((error) => {
      console.error("Failed to persist Yjs update", error);
      socket.close(1011, "Update persistence failed");
    });
  });
});

const port = Number(process.env.PORT ?? 3001);
async function start(): Promise<void> {
  validateAuthConfiguration();
  // A dedicated connection, not a pooled one: the pool may close idle clients,
  // and closing this one would release the lock.
  await acquireInstanceLock(
    new pg.Client({ connectionString: process.env.DATABASE_URL, keepAlive: true }),
    (reason) => {
      console.error(`Stopping: ${reason}. The single-instance guarantee no longer holds.`);
      process.exit(1);
    }
  );
  server.listen(port, "127.0.0.1", () => {
    console.log(`Market Worlds API listening on http://127.0.0.1:${port}`);
  });
}
start().catch((error) => {
  if (error instanceof InstanceLockUnavailableError) console.error(error.message);
  else console.error("Market Worlds API failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
