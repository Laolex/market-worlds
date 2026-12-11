/**
 * End-to-end research workflow through the HTTP API, with real provider data.
 *
 * Mirrors what the browser client sends, using the development identity
 * against a server backed by a DISPOSABLE database:
 *   MW_DISPOSABLE_DATABASE_URL=postgres://... npx tsx scripts/research-workflow-check.ts http://127.0.0.1:3401
 *
 * The server must run with NODE_ENV=development, MW_ALLOW_DEV_AUTH=true and a
 * CoinGecko key; the database must be migrated with development auth so that
 * `dev-user` owns the world. It writes only synthetic research records (marked
 * SYNTHETIC) and makes a handful of provider requests. Publication rules beyond
 * the happy path are owned by the A1.0 work and are not asserted here.
 *
 * Lines starting "PROBE ok"/"PROBE FAIL" are assertions.
 *
 * Step 11 reads one public Devnet transaction (read-only, no wallet, nothing is
 * submitted): the finalized memo recorded on 2026-12-07 for a synthetic package.
 */
const KNOWN_DEVNET_MEMO_TX = "SWnGtxhqYyagFSRQrYjiT4xBaS67MjyVtm64EptMeN47cT5huGdLx3LCBLq1T2JLFBUU8Ue72GaDySokCrHY63j";
import pg from "pg";
import { canonicalJson, sha256Hex } from "../src/server/attestation.ts";

const base = process.argv[2] ?? "http://127.0.0.1:3001";
const databaseUrl = process.env.MW_DISPOSABLE_DATABASE_URL;
const failures: string[] = [];
const line = (label: string, value: unknown) =>
  console.log(`PROBE ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
function check(condition: boolean, message: string): void {
  console.log(`PROBE ${condition ? "ok  " : "FAIL"}: ${message}`);
  if (!condition) failures.push(message);
}

type Json = Record<string, any>;
async function call(method: string, path: string, body?: unknown, user = "dev-user"): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-mw-dev-user": user },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text) as Json; } catch { parsed = { unreadable: text.slice(0, 200) }; }
  return { status: response.status, body: parsed };
}
async function must(method: string, path: string, body?: unknown): Promise<Json> {
  const result = await call(method, path, body);
  if (result.status !== 200) throw new Error(`${method} ${path} -> ${result.status} ${JSON.stringify(result.body).slice(0, 300)}`);
  return result.body;
}

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error("Set MW_DISPOSABLE_DATABASE_URL to the disposable database the API uses.");
  if (/55434/.test(databaseUrl)) throw new Error("Refusing to run against the shared development database port.");
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    // 1. Public market data and pool choice.
    const pools = await must("GET", "/api/market/pools");
    const usable = (pools.data ?? []).find((p: Json) =>
      Number(p.attributes?.reserve_in_usd) > 0 && Number(p.attributes?.volume_usd?.h24) > 0);
    check(Boolean(usable), "the provider returned at least one pool with reserve and 24h volume");
    if (!usable) return;
    const poolAddress: string = usable.attributes.address;
    line("pool", { name: usable.attributes.name, address: poolAddress });

    // 2. Investigation.
    const created = await must("POST", "/api/worlds/solana-main/investigations",
      { poolAddress, question: "SYNTHETIC: does reserve depth cover a 25% haircut?" });
    const investigationId: string = created.id;
    check(created.status === "draft", "a new investigation starts as a draft");

    // 3. Observation and snapshot.
    const sync = await must("POST", "/api/worlds/solana-main/observations/sync", { poolAddress });
    check(Number.isInteger(sync.sequence) && sync.sequence > 0, "sync records a world sequence");
    const snapshot = await must("POST", "/api/worlds/solana-main/snapshots", { poolAddress });
    const manifest = snapshot.manifest as Json;
    check(sha256Hex(canonicalJson(manifest)) === snapshot.manifestHash, "the snapshot manifest hash recomputes");
    check(Array.isArray(manifest.observationIds) && manifest.observationIds.length > 0, "the snapshot cites source observations");
    check(Number(manifest.marketInputs?.reserveUsd) > 0 && Number(manifest.marketInputs?.volume24hUsd) > 0,
      "the snapshot froze reserve and 24h volume");
    const stored = await db.query("SELECT manifest_hash, canonical_manifest FROM snapshots WHERE id=$1", [snapshot.id]);
    check(stored.rows[0]?.manifest_hash === snapshot.manifestHash &&
      sha256Hex(canonicalJson(stored.rows[0]?.canonical_manifest)) === snapshot.manifestHash,
      "the stored snapshot recomputes to the same hash");

    // 4. Branch and experiment run.
    const noAssumption = await call("POST", `/api/snapshots/${snapshot.id}/branches`, { name: "no stated haircut" });
    check(noAssumption.status === 400 && noAssumption.body.error === "invalid_assumptions",
      "a branch without a stated reserve haircut is refused");
    const branch = await must("POST", `/api/snapshots/${snapshot.id}/branches`,
      { name: "25 percent reserve stress", assumptions: { reserveHaircutPercent: 25 } });
    const branchId: string = branch.branch.id;
    const run1 = await must("POST", `/api/branches/${branchId}/runs`, { reserveHaircutPercent: 25 });
    check(sha256Hex(canonicalJson(run1.inputs)) === run1.inputsHash, "the run's input hash recomputes from its inputs");
    check(run1.inputs.snapshotId === snapshot.id && run1.inputs.snapshotHash === snapshot.manifestHash,
      "the run names the snapshot and its hash");
    const reserve = Number(manifest.marketInputs.reserveUsd);
    check(Math.abs(run1.outputs.adjustedReserveUsd - reserve * 0.75) <= 1e-9 * reserve,
      "a 25% haircut leaves 75% of the frozen reserve");

    // 5. Frozen inputs: new observations after the snapshot must not change a run.
    await must("POST", "/api/worlds/solana-main/observations/sync", { poolAddress });
    const run2 = await must("POST", `/api/branches/${branchId}/runs`, { reserveHaircutPercent: 25 });
    check(canonicalJson(run2.inputs) === canonicalJson(run1.inputs) && run2.inputsHash === run1.inputsHash,
      "a later sync does not change the inputs of a run on the frozen snapshot");

    // 6. A run cannot contradict its branch's stated assumption.
    const divergent = await call("POST", `/api/branches/${branchId}/runs`, { reserveHaircutPercent: 50 });
    check(divergent.status === 409 && divergent.body.error === "assumption_mismatch" &&
      divergent.body.branchReserveHaircutPercent === 25 && divergent.body.requestedReserveHaircutPercent === 50,
      "a 50% run on a branch stating 25% is refused as assumption_mismatch");
    const omitted = await must("POST", `/api/branches/${branchId}/runs`, {});
    check(omitted.inputs.reserveHaircutPercent === 25 && omitted.inputsHash === run1.inputsHash,
      "a run that omits the haircut uses the branch's and reproduces the same input hash");
    const compare = await must("GET", `/api/branches/${branchId}/compare`);
    check(Array.isArray(compare.data) && compare.data.length === 3, "the branch lists exactly its three runs, none at 50%");
    check(compare.data.every((r: Json) => r.inputs?.reserveHaircutPercent === 25), "every recorded run on the branch used the stated haircut");

    // 6b. Run history across branches for the pool (what the comparison view reads).
    const snapshot2 = await must("POST", "/api/worlds/solana-main/snapshots", { poolAddress });
    const branch2 = await must("POST", `/api/snapshots/${snapshot2.id}/branches`,
      { name: "second snapshot", assumptions: { reserveHaircutPercent: 25 } });
    const run4 = await must("POST", `/api/branches/${branch2.branch.id}/runs`, {});
    const history = await must("GET", `/api/worlds/solana-main/runs?poolAddress=${poolAddress}`);
    check(Array.isArray(history.data) && history.data.length === 4, "the pool's run history lists all four runs across both branches");
    check(history.data[0]?.id === run4.id, "the newest run is listed first");
    check(new Set(history.data.map((r: Json) => r.branchId)).size === 2, "runs from both branches are included");
    check(history.data[0]?.inputs?.snapshotHash === snapshot2.manifestHash &&
      history.data[1]?.inputs?.snapshotHash === snapshot.manifestHash, "each run carries the snapshot it was frozen on");
    const otherPool = await must("GET", "/api/worlds/solana-main/runs?poolAddress=So11111111111111111111111111111111111111112");
    check(Array.isArray(otherPool.data) && otherPool.data.every((r: Json) => r.inputs?.market?.poolAddress !== poolAddress),
      "another pool's history does not include these runs");
    check((await call("GET", "/api/worlds/solana-main/runs?poolAddress=bad!")).status === 400, "an invalid pool address is refused");
    check((await call("GET", `/api/worlds/solana-main/runs?poolAddress=${poolAddress}`, undefined, "not-a-member")).status === 403,
      "a non-member cannot read run history");

    // 7. Evidence and hypothesis, as the client attaches them.
    await must("POST", `/api/investigations/${investigationId}/evidence`, {
      kind: "market_snapshot", source: "CoinGecko Onchain API", observationRefs: manifest.observationIds,
      summary: `SYNTHETIC snapshot ${snapshot.id} manifest ${snapshot.manifestHash}`, quality: "provider_reported"
    });
    await must("POST", `/api/investigations/${investigationId}/evidence`, {
      kind: "experiment_run", source: `Market Worlds ${run1.modelVersion} run ${run1.id}`, observationRefs: manifest.observationIds,
      summary: `SYNTHETIC run ${run1.id} input SHA-256 ${run1.inputsHash}`, quality: "modeled"
    });
    await must("POST", `/api/investigations/${investigationId}/hypotheses`,
      { statement: "SYNTHETIC: reserve stays above daily volume after a 25% haircut", confidenceBasis: "one frozen snapshot; descriptive only" });

    // 8. Publish (happy path only), then reload.
    const published = await must("POST", `/api/investigations/${investigationId}/publish`,
      { conclusion: "SYNTHETIC conclusion for workflow verification" });
    check(published.investigation?.status === "published", "publish marks the investigation published");
    const list = await must("GET", "/api/worlds/solana-main/investigations");
    const saved = (list.data ?? []).find((item: Json) => item.id === investigationId);
    check(Boolean(saved), "the investigation is listed after reload");
    check(saved?.status === "published" && saved?.conclusion === "SYNTHETIC conclusion for workflow verification",
      "status and conclusion persisted");
    check(saved?.hypotheses?.length === 1 && saved?.evidence?.length === 2, "one hypothesis and two evidence items persisted");
    const kinds = (saved?.evidence ?? []).map((item: Json) => item.kind).sort();
    check(JSON.stringify(kinds) === JSON.stringify(["experiment_run", "market_snapshot"]), "both evidence kinds persisted");
    const single = await must("GET", `/api/investigations/${investigationId}`);
    check(single.hypotheses?.length === 1 && single.evidence?.length === 2, "the single-investigation read agrees");

    // 9. Viewer can read the record but not change it.
    await db.query(`INSERT INTO users (id, subject, display_name) VALUES ('wf-viewer','wf-viewer','SYNTHETIC viewer') ON CONFLICT DO NOTHING`);
    await db.query(`INSERT INTO world_members (world_id, user_id, role) VALUES ('solana-main','wf-viewer','viewer') ON CONFLICT DO NOTHING`);
    check((await call("GET", "/api/worlds/solana-main/investigations", undefined, "wf-viewer")).status === 200, "a viewer can read the investigations");
    check((await call("GET", `/api/worlds/solana-main/runs?poolAddress=${poolAddress}`, undefined, "wf-viewer")).status === 200,
      "a viewer can read run history");
    check((await call("POST", `/api/investigations/${investigationId}/hypotheses`,
      { statement: "viewer write", confidenceBasis: "should be refused" }, "wf-viewer")).status === 403, "a viewer cannot add a hypothesis");

    // 10. Attestation package for the record.
    const attestation = await must("POST", "/api/worlds/solana-main/attestations", { investigationId });
    check(attestation.memo === `MW1:${attestation.manifestHash}`, "the attestation memo commits to the package hash");
    check(typeof attestation.manifest?.investigation?.created_at === "string", "the package carries real timestamps");
    check(attestation.manifest?.evidence?.length === 2 && attestation.manifest?.hypotheses?.length === 1,
      "the package contains the investigation's evidence and hypothesis");
    const verify = await call("GET", `/api/verify/${attestation.id}`);
    check(verify.body.result === "not_submitted", "an unsubmitted package verifies as not_submitted, never verified");

    // 11. Recording confirmation: only a matching finalized memo may record "verified".
    const early = await call("POST", `/api/attestations/${attestation.id}/confirm`);
    check(early.status === 409 && early.body.error === "attestation_not_submitted", "confirm before registration is refused");
    check((await call("POST", `/api/attestations/${attestation.id}/confirm`, undefined, "wf-viewer")).status === 403,
      "a viewer cannot confirm an attestation");
    // Register a real finalized Devnet transaction that commits to a DIFFERENT package.
    const realSigner = "G4eDrAvtk2x8mczWYf5Z9veQdGRh8FjHGj9ybbiMod62";
    await must("POST", `/api/attestations/${attestation.id}/register`, { signer: realSigner, signature: KNOWN_DEVNET_MEMO_TX });
    const mismatch = await call("POST", `/api/attestations/${attestation.id}/confirm`);
    check(mismatch.status === 200 && mismatch.body.result === "memo_mismatch" && mismatch.body.recorded === false,
      "a finalized transaction for another package is reported as memo_mismatch and not recorded");
    const afterMismatch = await db.query("SELECT status, confirmed_at FROM attestations WHERE id=$1", [attestation.id]);
    check(afterMismatch.rows[0]?.status === "submitted" && afterMismatch.rows[0]?.confirmed_at === null,
      "the stored status stays submitted with no confirmation time");
    // The verified path, staged in the disposable database: the stored row is marked verified,
    // and registration must then refuse to replace it.
    await db.query("UPDATE attestations SET status='verified', confirmed_at=now() WHERE id=$1", [attestation.id]);
    const replace = await call("POST", `/api/attestations/${attestation.id}/register`, { signer: realSigner, signature: KNOWN_DEVNET_MEMO_TX });
    check(replace.status === 409 && replace.body.error === "attestation_already_verified", "a verified attestation cannot be re-registered");
  } finally {
    await db.end();
  }
  if (failures.length) {
    console.log(`PROBE RESULT: FAIL (${failures.length})`);
    process.exit(1);
  }
  console.log("PROBE RESULT: PASS");
}

main().catch((error) => {
  console.error("PROBE ERROR", error instanceof Error ? error.message : error);
  process.exit(1);
});
