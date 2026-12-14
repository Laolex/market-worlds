import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import pg from "pg";
import { canonicalJson } from "./attestation.ts";

const databaseUrl = process.env.MW_TEST_DATABASE_URL;
const skip = databaseUrl ? false : "MW_TEST_DATABASE_URL is not set";
const schema = `mw_char_${crypto.randomBytes(5).toString("hex")}`;
const WORLD = "solana-main";
const OWNER = "characterization-owner";
const VIEWER = "characterization-viewer";

let database: pg.Pool | undefined;
let admin: pg.Client | undefined;
let serverProcess: ChildProcess | undefined;
let baseUrl = "";
let processOutput = "";
let schemaCreated = false;

function scopedUrl(): string {
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

async function unusedPort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => error ? reject(error) : resolve())
  );
  return port;
}

async function waitForApi(port: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (serverProcess && serverProcess.exitCode !== null) {
      throw new Error(`API process exited with ${serverProcess.exitCode}: ${processOutput}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // The child has not started listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`API process did not become ready: ${processOutput}`);
}

async function api(
  method: "GET" | "POST",
  path: string,
  subject: string | null = null,
  body?: Record<string, unknown>
): Promise<{ status: number; contentType: string; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(subject ? { "x-mw-dev-user": subject } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const contentType = response.headers.get("content-type") ?? "";
  const responseBody = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  return { status: response.status, contentType, body: responseBody };
}

async function seedObservation(
  poolAddress: string,
  options: {
    marketState?: { reserveUsd: number; volume24hUsd: number; currency: string } | null;
    completeness?: string;
    providerObservedAt?: string | null;
  } = {}
): Promise<{ id: string; sequence: number }> {
  const sequenceResult = await database!.query(
    "SELECT head_sequence FROM worlds WHERE id=$1",
    [WORLD]
  );
  const sequence = Number(sequenceResult.rows[0].head_sequence) + 1;
  const id = crypto.randomUUID();
  const retrievedAt = new Date(Date.UTC(2026, 11, 14, 12, 0, sequence)).toISOString();
  const marketState = options.marketState === undefined
    ? { reserveUsd: 100_000, volume24hUsd: 25_000, currency: "USD" }
    : options.marketState;
  const completeness = options.completeness ?? (marketState ? "complete" : "incomplete");
  const payloadHash = crypto.createHash("sha256")
    .update(`${id}:${poolAddress}:${sequence}`).digest("hex");
  await database!.query(
    `INSERT INTO observations
     (id,world_id,sequence,pool_address,metric,value,units,source,source_observed_at,
      retrieved_at,payload_hash,endpoint,provider_observed_at,market_state,completeness)
     VALUES ($1,$2,$3,$4,'market_state',$5,'USD','test-provider',NULL,$6,$7,
      '/test/pools',$8,$9::jsonb,$10)`,
    [
      id, WORLD, sequence, poolAddress,
      marketState?.reserveUsd ?? null, retrievedAt, payloadHash,
      options.providerObservedAt ?? null,
      marketState ? JSON.stringify(marketState) : null,
      completeness
    ]
  );
  await database!.query("UPDATE worlds SET head_sequence=$1 WHERE id=$2", [sequence, WORLD]);
  return { id, sequence };
}

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  execFileSync(process.execPath, ["--import", "tsx", "src/server/migrate.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: scopedUrl(),
      NODE_ENV: "test",
      MW_ALLOW_DEV_AUTH: "false"
    },
    stdio: "pipe"
  });
  database = new pg.Pool({ connectionString: scopedUrl() });
  for (const [subject, role] of [[OWNER, "owner"], [VIEWER, "viewer"]] as const) {
    await database!.query(
      "INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1) ON CONFLICT DO NOTHING",
      [subject]
    );
    await database!.query(
      "INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)",
      [WORLD, subject, role]
    );
  }

  const port = await unusedPort();
  const preload = new URL("./fixtures/gecko-mock.mjs", import.meta.url).pathname;
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(" ");
  serverProcess = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: scopedUrl(),
      NODE_ENV: "development",
      MW_ALLOW_DEV_AUTH: "true",
      COINGECKO_API_KEY: "characterization-test-key",
      PORT: String(port),
      NODE_OPTIONS: nodeOptions
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  serverProcess.stdout?.on("data", (chunk: Buffer) => { processOutput += chunk.toString(); });
  serverProcess.stderr?.on("data", (chunk: Buffer) => { processOutput += chunk.toString(); });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitForApi(port);
});

after(async () => {
  if (skip) return;
  const child = serverProcess;
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    });
  }
  await database?.end();
  if (schemaCreated) await admin?.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin?.end();
});

async function characterizeSignalApi() {
  const signal = await api("POST", `/api/worlds/${WORLD}/signals/volume`, null, {
    poolAddress: "A".repeat(40)
  });
  assert.equal(signal.status, 200);
  assert.equal(signal.body.status, "signal");
  assert.equal(signal.body.worldId, WORLD);
  assert.equal(signal.body.poolAddress, "A".repeat(40));
  assert.equal(signal.body.source, "coingecko-geckoterminal");
  assert.equal(signal.body.hourlyVolumes.length, 25);
  assert.equal(signal.body.targetVolumeUsd, 40);
  assert.equal(signal.body.thresholdVolumeUsd, 30);
  assert.match(signal.body.retrievedAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(Object.keys(signal.body).sort(), [
    "baselineBucketStarts", "baselineExpectedBuckets", "baselineValidObservations",
    "hourlyVolumes", "inputBucketTimestamps", "medianVolumeUsd", "missingBaselineBuckets",
    "poolAddress", "quoteCurrency", "retrievedAt", "requiredValidBaselineObservations",
    "ruleVersion", "source", "sourceEndpoint", "status", "targetBucketStart",
    "targetVolumeUsd", "thresholdVolumeUsd", "worldId"
  ].sort());

  assert.deepEqual(
    await api("POST", `/api/worlds/${WORLD}/signals/volume`, null, { poolAddress: "bad" })
      .then(({ status, body }) => ({ status, body })),
    { status: 400, body: { error: "invalid_pool_address" } }
  );
  assert.deepEqual(
    await api("POST", `/api/worlds/${WORLD}/signals/volume`, null, {
      poolAddress: "B".repeat(40)
    }).then(({ status, body }) => ({ status, body })),
    { status: 502, body: { error: "provider_error", providerStatus: 429 } }
  );
  const incomplete = await api("POST", `/api/worlds/${WORLD}/signals/volume`, null, {
    poolAddress: "D".repeat(40)
  });
  assert.equal(incomplete.status, 200);
  assert.equal(incomplete.body.status, "insufficient_data");

  const networkFailure = await api("POST", `/api/worlds/${WORLD}/signals/volume`, null, {
    poolAddress: "C".repeat(40)
  });
  assert.equal(networkFailure.status, 500);
  assert.match(networkFailure.contentType, /text\/html/);
}

async function characterizeSnapshotApi() {
  const poolAddress = "E".repeat(40);
  const { id: observationId, sequence } = await seedObservation(poolAddress);

  const unauthenticated = await api("POST", `/api/worlds/${WORLD}/snapshots`, null, { poolAddress });
  assert.deepEqual(
    { status: unauthenticated.status, body: unauthenticated.body },
    { status: 401, body: { error: "authentication_required" } }
  );
  const viewer = await api("POST", `/api/worlds/${WORLD}/snapshots`, VIEWER, { poolAddress });
  assert.deepEqual(
    { status: viewer.status, body: viewer.body },
    { status: 403, body: { error: "world_write_permission_required" } }
  );
  const nonMember = await api("POST", `/api/worlds/${WORLD}/snapshots`, "characterization-stranger", {
    poolAddress
  });
  assert.deepEqual(
    { status: nonMember.status, body: nonMember.body },
    { status: 403, body: { error: "world_membership_required" } }
  );

  const invalidPool = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, {
    poolAddress: "invalid"
  });
  assert.deepEqual(
    { status: invalidPool.status, body: invalidPool.body },
    { status: 400, body: { error: "invalid_pool_address" } }
  );

  const emptyPool = "F".repeat(40);
  const insufficient = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, {
    poolAddress: emptyPool
  });
  assert.deepEqual(
    { status: insufficient.status, body: insufficient.body },
    {
      status: 422,
      body: {
        error: "insufficient_snapshot_data",
        required: ["reserveUsd", "volume24hUsd"]
      }
    }
  );

  const stalePool = "I".repeat(40);
  await seedObservation(stalePool);
  await seedObservation(stalePool, { marketState: null, completeness: "incomplete" });
  const latestIncomplete = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, {
    poolAddress: stalePool
  });
  assert.equal(latestIncomplete.status, 422);
  assert.deepEqual(latestIncomplete.body, {
    error: "insufficient_snapshot_data",
    required: ["reserveUsd", "volume24hUsd"]
  });

  const first = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, { poolAddress });
  const second = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, { poolAddress });
  const head = await database!.query("SELECT head_sequence FROM worlds WHERE id=$1", [WORLD]);
  const snapshotSequence = Number(head.rows[0].head_sequence);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(), ["id", "manifest", "manifestHash"].sort());
  assert.deepEqual(Object.keys(first.body.manifest).sort(), [
    "dataQuality", "ingestionWatermarks", "marketInputs", "observationIds",
    "observations", "poolAddress", "relationshipVersions", "schemaVersion", "sequence", "worldId"
  ].sort());
  assert.deepEqual(Object.keys(first.body.manifest.marketInputs).sort(), [
    "currency", "observationId", "observationSequence", "poolAddress",
    "providerObservedAt", "reserveUsd", "retrievedAt", "source", "volume24hUsd"
  ].sort());
  assert.deepEqual(Object.keys(first.body.manifest.observations[0]).sort(), [
    "completeness", "endpoint", "id", "metric", "payloadHash", "poolAddress",
    "retrievedAt", "sequence", "source", "sourceObservedAt", "units", "value"
  ].sort());
  assert.notEqual(first.body.id, second.body.id);
  assert.deepEqual(first.body.manifest, second.body.manifest);
  assert.equal(first.body.manifestHash, second.body.manifestHash);
  assert.equal(
    first.body.manifestHash,
    crypto.createHash("sha256").update(canonicalJson(first.body.manifest)).digest("hex")
  );
  assert.equal(first.body.manifest.schemaVersion, "mw-snapshot-2");
  assert.equal(first.body.manifest.sequence, snapshotSequence);
  assert.deepEqual(first.body.manifest.observationIds, [observationId]);
  assert.equal(first.body.manifest.observations[0].sequence, sequence);
  assert.equal(first.body.manifest.marketInputs.reserveUsd, 100_000);
  assert.equal(first.body.manifest.marketInputs.volume24hUsd, 25_000);

  const persisted = await database!.query(
    "SELECT manifest_hash,canonical_manifest FROM snapshots WHERE id=$1",
    [first.body.id]
  );
  assert.equal(persisted.rowCount, 1);
  assert.equal(persisted.rows[0].manifest_hash, first.body.manifestHash);
  assert.deepEqual(persisted.rows[0].canonical_manifest, first.body.manifest);
  const snapshotsForPool = await database!.query(
    "SELECT count(*)::int AS count FROM snapshots WHERE world_id=$1 AND sequence=$2 AND canonical_manifest->>'poolAddress'=$3",
    [WORLD, snapshotSequence, poolAddress]
  );
  assert.equal(snapshotsForPool.rows[0].count, 2, "rejected requests do not persist snapshots");
}

async function characterizeSnapshotFailure() {
  const poolAddress = "G".repeat(40);
  await seedObservation(poolAddress, { providerObservedAt: "infinity" });
  const result = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, { poolAddress });
  assert.deepEqual(
    { status: result.status, body: result.body },
    { status: 500, body: { error: "snapshot_failed" } }
  );
  const persisted = await database!.query(
    "SELECT count(*)::int AS count FROM snapshots WHERE world_id=$1 AND canonical_manifest->>'poolAddress'=$2",
    [WORLD, poolAddress]
  );
  assert.equal(persisted.rows[0].count, 0);
}

async function characterizeExperimentApi() {
  const poolAddress = "H".repeat(40);
  const { id: observationId } = await seedObservation(poolAddress);
  const snapshot = await api("POST", `/api/worlds/${WORLD}/snapshots`, OWNER, { poolAddress });
  assert.equal(snapshot.status, 200);

  const noAuth = await api("POST", `/api/snapshots/${snapshot.body.id}/branches`);
  assert.deepEqual(
    { status: noAuth.status, body: noAuth.body },
    { status: 401, body: { error: "authentication_required" } }
  );
  const viewerBranch = await api("POST", `/api/snapshots/${snapshot.body.id}/branches`, VIEWER, {});
  assert.deepEqual(
    { status: viewerBranch.status, body: viewerBranch.body },
    { status: 403, body: { error: "world_write_permission_required" } }
  );

  const created = await api("POST", `/api/snapshots/${snapshot.body.id}/branches`, OWNER, {
    name: "Characterized branch",
    assumptions: { reserveHaircutPercent: 5, note: "stored but not enforced" }
  });
  assert.equal(created.status, 200);
  assert.deepEqual(Object.keys(created.body), ["branch"]);
  assert.deepEqual(Object.keys(created.body.branch).sort(), [
    "assumptions", "id", "name", "snapshot_id", "world_id"
  ].sort());
  assert.deepEqual(created.body.branch.assumptions, {
    reserveHaircutPercent: 5,
    note: "stored but not enforced"
  });
  const branchId = created.body.branch.id as string;
  const invalidRun = await api("POST", `/api/branches/${branchId}/runs`, OWNER, {
    reserveHaircutPercent: 91
  });
  assert.deepEqual(
    { status: invalidRun.status, body: invalidRun.body },
    { status: 400, body: { error: "invalid_reserve_haircut", min: 0, max: 90 } }
  );

  const viewerRun = await api("POST", `/api/branches/${branchId}/runs`, VIEWER, {
    reserveHaircutPercent: 25
  });
  assert.deepEqual(
    { status: viewerRun.status, body: viewerRun.body },
    { status: 403, body: { error: "world_write_permission_required" } }
  );

  const incompleteSnapshotId = crypto.randomUUID();
  await database!.query(
    `INSERT INTO snapshots (id,world_id,sequence,manifest_hash,canonical_manifest)
     VALUES ($1,$2,0,$3,$4::jsonb)`,
    [incompleteSnapshotId, WORLD, "0".repeat(64), JSON.stringify({ schemaVersion: "mw-snapshot-2" })]
  );
  const incompleteBranch = await api(
    "POST",
    `/api/snapshots/${incompleteSnapshotId}/branches`,
    OWNER,
    {}
  );
  assert.equal(incompleteBranch.status, 200);
  const runsBeforeIncomplete = await database!.query(
    "SELECT count(*)::int AS count FROM experiment_runs"
  );
  const incompleteRun = await api(
    "POST",
    `/api/branches/${incompleteBranch.body.branch.id}/runs`,
    OWNER,
    { reserveHaircutPercent: 25 }
  );
  assert.deepEqual(
    { status: incompleteRun.status, body: incompleteRun.body },
    { status: 422, body: { error: "insufficient_snapshot_data" } }
  );
  const runsAfterIncomplete = await database!.query(
    "SELECT count(*)::int AS count FROM experiment_runs"
  );
  assert.equal(runsAfterIncomplete.rows[0].count, runsBeforeIncomplete.rows[0].count);

  const body = { reserveHaircutPercent: 25 };
  const first = await api("POST", `/api/branches/${branchId}/runs`, OWNER, body);
  const second = await api("POST", `/api/branches/${branchId}/runs`, OWNER, body);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(), [
    "id", "inputs", "inputsHash", "modelVersion", "outputs"
  ].sort());
  assert.deepEqual(Object.keys(first.body.inputs).sort(), [
    "market", "modelVersion", "reserveHaircutPercent", "snapshotHash", "snapshotId",
    "snapshotSequence"
  ].sort());
  assert.deepEqual(Object.keys(first.body.inputs.market).sort(), [
    "currency", "observationId", "observationSequence", "poolAddress",
    "providerObservedAt", "reserveUsd", "retrievedAt", "source", "volume24hUsd"
  ].sort());
  assert.deepEqual(Object.keys(first.body.outputs).sort(), [
    "adjustedReserveUsd", "baselineReserveTo24hVolumeRatio", "baselineReserveUsd",
    "percentageChangeFromBaseline", "stressedReserveTo24hVolumeRatio", "warning"
  ].sort());
  assert.notEqual(first.body.id, second.body.id);
  assert.equal(first.body.modelVersion, "liquidity-stress-2");
  assert.equal(first.body.inputs.reserveHaircutPercent, 25);
  assert.equal(first.body.inputs.market.observationId, observationId);
  assert.equal(first.body.inputs.snapshotHash, snapshot.body.manifestHash);
  assert.equal(first.body.inputsHash, second.body.inputsHash);
  assert.equal(
    first.body.inputsHash,
    crypto.createHash("sha256").update(canonicalJson(first.body.inputs)).digest("hex")
  );
  assert.deepEqual(first.body.inputs, second.body.inputs);
  assert.deepEqual(first.body.outputs, {
    baselineReserveUsd: 100_000,
    adjustedReserveUsd: 75_000,
    baselineReserveTo24hVolumeRatio: 4,
    stressedReserveTo24hVolumeRatio: 3,
    percentageChangeFromBaseline: -25,
    warning: "Descriptive liquidity stress only; not slippage or price impact"
  });
  assert.deepEqual(first.body.outputs, second.body.outputs);

  const runs = await database!.query(
    `SELECT model_version,input_hash,inputs,outputs,status FROM experiment_runs
     WHERE branch_id=$1 ORDER BY created_at,id`,
    [branchId]
  );
  assert.equal(runs.rowCount, 2);
  assert.equal(runs.rows[0].model_version, first.body.modelVersion);
  assert.equal(runs.rows[0].status, "completed");
  assert.equal(runs.rows[0].input_hash, first.body.inputsHash);
  assert.deepEqual(runs.rows[0].inputs, first.body.inputs);
  assert.deepEqual(runs.rows[0].outputs, first.body.outputs);

  const inconsistentPool = "J".repeat(40);
  await seedObservation(inconsistentPool, {
    marketState: { reserveUsd: 0, volume24hUsd: 25_000, currency: "USD" }
  });
  const inconsistentSnapshot = await api(
    "POST",
    `/api/worlds/${WORLD}/snapshots`,
    OWNER,
    { poolAddress: inconsistentPool }
  );
  assert.equal(inconsistentSnapshot.status, 200);
  assert.equal(inconsistentSnapshot.body.manifest.marketInputs.reserveUsd, 0);
  const inconsistentBranch = await api(
    "POST",
    `/api/snapshots/${inconsistentSnapshot.body.id}/branches`,
    OWNER,
    {}
  );
  assert.equal(inconsistentBranch.status, 200);
  const inconsistentRun = await api(
    "POST",
    `/api/branches/${inconsistentBranch.body.branch.id}/runs`,
    OWNER,
    { reserveHaircutPercent: 25 }
  );
  assert.deepEqual(
    { status: inconsistentRun.status, body: inconsistentRun.body },
    { status: 422, body: { error: "insufficient_snapshot_data" } }
  );
  const inconsistentRuns = await database!.query(
    "SELECT count(*)::int AS count FROM experiment_runs WHERE branch_id=$1",
    [inconsistentBranch.body.branch.id]
  );
  assert.equal(inconsistentRuns.rows[0].count, 0);
}

test("live signal, snapshot, and experiment API characterization", { skip }, async (t) => {
  await t.test("signal response and provider errors", characterizeSignalApi);
  await t.test("snapshot auth, completeness, determinism, and persistence", characterizeSnapshotApi);
  await t.test("snapshot rollback on malformed persisted timestamps", characterizeSnapshotFailure);
  await t.test("experiment runs, request bounds, and branch assumptions", characterizeExperimentApi);
});
