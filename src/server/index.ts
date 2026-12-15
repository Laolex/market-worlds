import "dotenv/config";
import crypto from "node:crypto";
import http from "node:http";
import pg from "pg";
import express, { type Response } from "express";
import cors from "cors";
import { WebSocketServer, WebSocket } from "ws";
import * as Y from "yjs";
import { Connection, clusterApiUrl } from "@solana/web3.js";
import { buildMarketInputs } from "./market-state.ts";
import {
  evaluateHourlyVolumeSignal,
  SignalCalculationError,
  type HourlyCandle,
  type HourlyVolumeSignal
} from "./signals.ts";
import {
  InvalidProviderResponseError,
  parseGeckoTerminalHourlyCandles
} from "./signal-provider.ts";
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
import { poolAddressValid, registerInvestigationRoutes } from "./investigation-routes.ts";
import { createResearchReadRepository } from "./research-read-service.ts";
import {
  AgentExperimentError,
  createAgentExperimentAuthorizationService
} from "./agent-experiment-authorization.ts";
import {
  canonicalJson,
  extractMemoDigest,
  looksLikeTransactionSignature,
  looksLikeWalletAddress,
  memoFor,
  sha256Hex,
  verifyByAttestationRow,
  verifyByTransaction,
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

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL
});
const researchReads = createResearchReadRepository(pool);
const experimentAuthorizations = createAgentExperimentAuthorizationService(pool);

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
    if (existing.rowCount === 0) {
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

const {
  ensureWorldReadAccess,
  ensureWorldWriteAccess,
  ensureHumanWorldWriteAccess
} =
  createWorldAccessGuards(worldRoleForPrincipal);
registerInvestigationRoutes(app, { pool, requireAuthenticated, ensureWorldWriteAccess });

function experimentErrorStatus(code: AgentExperimentError["code"]): number {
  switch (code) {
    case "invalid_input": return 400;
    case "world_membership_required":
    case "world_write_permission_required":
    case "human_actor_required":
    case "grant_scope_denied":
    case "approval_actor_mismatch": return 403;
    case "run_not_found":
    case "grant_not_found":
    case "investigation_not_found":
    case "snapshot_not_found":
    case "request_not_found": return 404;
    case "insufficient_snapshot_data": return 422;
    case "request_expired": return 410;
    case "run_not_active":
    case "grant_expired":
    case "grant_revoked":
    case "approval_required":
    case "approval_already_recorded":
    case "request_hash_mismatch":
    case "idempotency_conflict": return 409;
    case "snapshot_integrity_violation":
    case "integrity_violation": return 500;
  }
}

function sendExperimentError(error: unknown, res: Response): boolean {
  if (!(error instanceof AgentExperimentError)) return false;
  res.status(experimentErrorStatus(error.code)).json({ error: error.code });
  return true;
}

function hasExactBodyKeys(value: unknown, keys: readonly string[]): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length &&
    actual.every((key, index) => key === expected[index]);
}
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
  const response = await fetch(
    "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools?page=1&sort=h24_volume_usd_desc",
    { headers: { "x-cg-pro-api-key": key, Accept: "application/json" } }
  );
  if (!response.ok) {
    res.status(502).json({ error: "provider_error", providerStatus: response.status });
    return;
  }
  res.json(await response.json());
});

app.post("/api/worlds/:worldId/observations/sync", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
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
  const response = await fetch(
    `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}`,
    { headers: { "x-cg-pro-api-key": key, Accept: "application/json" } }
  );
  if (!response.ok) {
    res.status(502).json({ error: "provider_error", providerStatus: response.status });
    return;
  }
  const payload = await response.json();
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
  const rawPoolAddress = req.body?.poolAddress;
  const poolAddress = typeof rawPoolAddress === "string" ? rawPoolAddress : "";
  if (!poolAddressValid(poolAddress)) {
    sendSignalError(res, 400, "validation_error", false);
    return;
  }
  if (!allowSignalByClient(req.ip ?? "unknown") || !allowSignalOverall("all")) {
    res.set("Retry-After", "60");
    sendSignalError(res, 429, "rate_limited", true);
    return;
  }
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    sendSignalError(res, 503, "provider_unavailable", false);
    return;
  }
  const endpoint = `/onchain/networks/solana/pools/${poolAddress}/ohlcv/hour?aggregate=1&limit=168&currency=usd`;
  let provider: globalThis.Response;
  try {
    provider = await fetch(
      `https://pro-api.coingecko.com/api/v3${endpoint}`,
      {
        headers: { "x-cg-pro-api-key": key, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000)
      }
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      sendSignalError(res, 504, "provider_timeout", true);
      return;
    }
    if (error instanceof TypeError) {
      sendSignalError(res, 502, "provider_transport_error", true);
      return;
    }
    throw error;
  }
  if (!provider.ok) {
    if (provider.status === 429) {
      sendSignalError(res, 503, "provider_rate_limited", true);
      return;
    }
    sendSignalError(res, 502, "provider_error");
    return;
  }
  let payload: unknown;
  try {
    payload = await provider.json();
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      sendSignalError(res, 504, "provider_timeout", true);
      return;
    }
    if (error instanceof SyntaxError) {
      sendSignalError(res, 502, "provider_invalid_response");
      return;
    }
    if (error instanceof TypeError) {
      sendSignalError(res, 502, "provider_transport_error", true);
      return;
    }
    throw error;
  }
  let candles: HourlyCandle[];
  try {
    candles = parseGeckoTerminalHourlyCandles(payload);
  } catch (error) {
    if (error instanceof InvalidProviderResponseError) {
      sendSignalError(res, 502, "provider_invalid_response");
      return;
    }
    throw error;
  }
  let result: HourlyVolumeSignal;
  try {
    result = evaluateHourlyVolumeSignal(candles, Date.now());
  } catch (error) {
    if (error instanceof SignalCalculationError) {
      sendSignalError(res, 422, "calculation_failed", false);
      return;
    }
    throw error;
  }
  const hourlyVolumes = candles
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
    retrievedAt: new Date().toISOString(),
    freshness: "unknown"
  });
});

function sendSignalError(
  res: Response,
  status: number,
  code: string,
  retryable?: boolean
): void {
  res.status(status).json({
    error: {
      code,
      ...(retryable === undefined ? {} : { retryable })
    }
  });
}

app.post("/api/worlds/:worldId/snapshots", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureHumanWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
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
      `INSERT INTO snapshots (id,world_id,sequence,manifest_hash,canonical_manifest)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [snapshotId, worldId, sequence, manifestHash, canonicalJson(manifest)]
    );
    await client.query("COMMIT");
    res.json({ id: snapshotId, manifestHash, manifest });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "snapshot_failed" });
  } finally {
    client.release();
  }
});

app.post("/api/snapshots/:snapshotId/branches", requireAuthenticated, async (req, res) => {
  res.status(409).json({ error: "human_approval_required" });
});

app.post("/api/branches/:branchId/runs", requireAuthenticated, async (req, res) => {
  res.status(409).json({ error: "human_approval_required" });
});

app.get(
  "/api/worlds/:worldId/investigations/:investigationId/experiment-runs",
  requireAuthenticated,
  async (req, res) => {
    const principal = (req as AuthenticatedRequest).principal;
    if (!principal) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    if (!(await ensureWorldReadAccess(
      req as AuthenticatedRequest,
      res,
      String(req.params.worldId)
    ))) return;
    try {
      const runs = await experimentAuthorizations.listEligibleRuns({
        worldId: String(req.params.worldId),
        investigationId: String(req.params.investigationId),
        subject: principal.subject
      });
      res.json({ runs });
    } catch (error) {
      if (!sendExperimentError(error, res)) throw error;
    }
  }
);

app.post(
  "/api/worlds/:worldId/investigations/:investigationId/experiment-approvals",
  requireAuthenticated,
  async (req, res) => {
    const principal = (req as AuthenticatedRequest).principal;
    if (!principal) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    if (!hasExactBodyKeys(req.body, ["agentRunId", "snapshotId", "parameters"])) {
      res.status(400).json({ error: "invalid_input" });
      return;
    }
    if (!(await ensureHumanWorldWriteAccess(
      req as AuthenticatedRequest,
      res,
      String(req.params.worldId)
    ))) return;
    const idempotencyKey = req.get("Idempotency-Key");
    if (!idempotencyKey) {
      res.status(400).json({ error: "invalid_input" });
      return;
    }
    try {
      const approval = await experimentAuthorizations.createApprovalRequest({
        worldId: String(req.params.worldId),
        investigationId: String(req.params.investigationId),
        snapshotId: req.body.snapshotId,
        agentRunId: req.body.agentRunId,
        parameters: req.body.parameters,
        requestingHumanSubject: principal.subject,
        idempotencyKey
      });
      res.status(201).json(approval);
    } catch (error) {
      if (!sendExperimentError(error, res)) throw error;
    }
  }
);

app.post(
  "/api/experiment-approvals/:authorizationId/approve",
  requireAuthenticated,
  async (req, res) => {
    const principal = (req as AuthenticatedRequest).principal;
    if (!principal) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    if (req.body && Object.keys(req.body).length !== 0) {
      res.status(400).json({ error: "invalid_input" });
      return;
    }
    try {
      const approval = await experimentAuthorizations.approve({
        authorizationId: String(req.params.authorizationId),
        approvedBySubject: principal.subject
      });
      res.json(approval);
    } catch (error) {
      if (!sendExperimentError(error, res)) throw error;
    }
  }
);

app.post(
  "/api/experiment-approvals/:authorizationId/execute",
  requireAuthenticated,
  async (req, res) => {
    const principal = (req as AuthenticatedRequest).principal;
    if (!principal) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    if (!hasExactBodyKeys(req.body, ["requestHash"])) {
      res.status(400).json({ error: "invalid_input" });
      return;
    }
    try {
      const execution = await experimentAuthorizations.execute({
        authorizationId: String(req.params.authorizationId),
        requestHash: req.body.requestHash,
        executingHumanSubject: principal.subject
      });
      res.json(execution);
    } catch (error) {
      if (!sendExperimentError(error, res)) throw error;
    }
  }
);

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

app.get("/api/worlds/:worldId/investigations", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, worldId))) return;
  const investigations = await researchReads.listWorldInvestigations(worldId);
  res.json({ data: investigations });
});

app.get("/api/investigations/:id", requireAuthenticated, async (req, res) => {
  const investigationId = String(req.params.id);
  const investigation = await researchReads.findInvestigationById(investigationId);
  if (!investigation) {
    res.status(404).json({ error: "investigation_not_found" });
    return;
  }
  if (!(await ensureWorldReadAccess(req as AuthenticatedRequest, res, investigation.world_id))) return;
  const [hypotheses, evidence] = await Promise.all([
    researchReads.listHypotheses(investigationId),
    researchReads.listEvidence(investigationId)
  ]);
  res.json({ investigation, hypotheses, evidence });
});

app.post("/api/worlds/:worldId/attestations", requireAuthenticated, async (req, res) => {
  const worldId = String(req.params.worldId);
  if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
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
  const signer = String(req.body.signer ?? "").trim();
  const signature = String(req.body.signature ?? "").trim();
  if (!looksLikeWalletAddress(signer) || !looksLikeTransactionSignature(signature)) {
    res.status(400).json({ error: "invalid_attestation_registration" });
    return;
  }
  const result = await pool.query(
    `UPDATE attestations
     SET signer=$1,transaction_signature=$2,status='submitted'
     WHERE id=$3 RETURNING *`,
    [signer, signature, req.params.id]
  );
  if (result.rowCount !== 1) {
    res.status(404).json({ error: "attestation_not_found" });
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
  const connection = new Connection(clusterApiUrl("devnet"), "finalized");
  let chain;
  try {
    const status = await connection.getSignatureStatus(reference, { searchTransactionHistory: true });
    const transaction = await connection.getTransaction(reference, {
      commitment: "finalized",
      maxSupportedTransactionVersion: 0
    });
    chain = {
      status: status?.value
        ? { confirmationStatus: status.value.confirmationStatus ?? null, failed: Boolean(status.value.err) }
        : null,
      transaction
    };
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
validateAuthConfiguration();
server.listen(port, "127.0.0.1", () => {
  console.log(`Market Worlds API listening on http://127.0.0.1:${port}`);
});
