/**
 * Live Devnet attestation check with a THROWAWAY wallet.
 *
 * What it does, in order:
 *   1. Creates a synthetic investigation on the API under test and prepares an
 *      attestation package for it (needs the dev-auth identity "dev-user").
 *   2. Uses a throwaway keypair (see below; funded out of band) and submits
 *      memos signed by that keypair.
 *   3. Waits for FINALIZED commitment, registers the signature with the API,
 *      and asks the API's public verifier to check it.
 *   4. Runs negative controls against the same verifier.
 *
 * The Devnet RPC faucet is closed, so the wallet cannot be funded by this
 * script. The first run creates a throwaway key file (mode 0600, outside the
 * repository), prints its address, and exits; fund that address with Devnet
 * test SOL at https://faucet.solana.com and run again. Delete the file when
 * finished. Set MW_THROWAWAY_KEYPAIR to use a different path.
 *
 * Run only against a server backed by a DISPOSABLE database:
 *   MW_DISPOSABLE_DATABASE_URL=postgres://... npx tsx scripts/devnet-attestation-check.ts http://127.0.0.1:3197
 *
 * PUBLIC EFFECT: each memo is a permanent, public Solana Devnet transaction.
 * This script submits exactly three, from the throwaway wallet:
 *   A. "MW1:<sha256 of the synthetic package>"        (the real attestation)
 *   B. "MW1:<random 64 hex>"                          (digest with no manifest)
 *   C. "mw-devnet-check: not an attestation"          (memo that is not ours)
 * It never uses your wallet or any funds other than Devnet test SOL. Package
 * integrity is the only thing this proves; it says nothing about market truth.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import {
  Connection,
  Keypair,
  Transaction,
  clusterApiUrl,
  sendAndConfirmRawTransaction
} from "@solana/web3.js";
import { createMemoInstruction } from "@solana/spl-memo";

const MIN_LAMPORTS = 100_000; // three memos cost about 15,000 lamports in fees
const keypairPath = process.env.MW_THROWAWAY_KEYPAIR
  ?? path.join(os.homedir(), ".cache", "market-worlds-devnet", "throwaway-keypair.json");

function loadOrCreateWallet(): { wallet: Keypair; created: boolean } {
  if (fs.existsSync(keypairPath)) {
    const secret = Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, "utf8")) as number[]);
    return { wallet: Keypair.fromSecretKey(secret), created: false };
  }
  fs.mkdirSync(path.dirname(keypairPath), { recursive: true, mode: 0o700 });
  const wallet = Keypair.generate();
  fs.writeFileSync(keypairPath, JSON.stringify(Array.from(wallet.secretKey)), { mode: 0o600, flag: "wx" });
  return { wallet, created: true };
}

const base = process.argv[2] ?? "http://127.0.0.1:3001";
const databaseUrl = process.env.MW_DISPOSABLE_DATABASE_URL;
const failures: string[] = [];
const line = (label: string, value: unknown) =>
  console.log(`PROBE ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
function expect(condition: boolean, message: string): void {
  if (!condition) {
    failures.push(message);
    console.log(`PROBE FAIL: ${message}`);
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-mw-dev-user": "dev-user" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(payload)}`);
  return payload as T;
}

async function verify(reference: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/api/verify/${reference}`);
  return (await response.json()) as Record<string, unknown>;
}

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error("Set MW_DISPOSABLE_DATABASE_URL to the disposable database the API uses.");
  if (/55434/.test(databaseUrl)) throw new Error("Refusing to run against the shared development database port.");
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();

  // 1. Synthetic package.
  const pool = "So11111111111111111111111111111111111111112";
  const investigation = await api<{ id: string }>("POST", "/api/worlds/solana-main/investigations",
    { poolAddress: pool, question: "SYNTHETIC devnet attestation check" });
  await api("POST", `/api/investigations/${investigation.id}/hypotheses`,
    { statement: "SYNTHETIC hypothesis", confidenceBasis: "synthetic basis" });
  await api("POST", `/api/investigations/${investigation.id}/evidence`,
    { summary: "SYNTHETIC evidence", source: "synthetic-source" });
  const prepared = await api<{ id: string; memo: string; manifestHash: string }>(
    "POST", "/api/worlds/solana-main/attestations", { investigationId: investigation.id });
  line("attestation id", prepared.id);
  line("memo", prepared.memo);

  // 2. Throwaway wallet (funded out of band; the RPC faucet is closed).
  const { wallet, created } = loadOrCreateWallet();
  const connection = new Connection(clusterApiUrl("devnet"), "finalized");
  line("throwaway wallet", wallet.publicKey.toBase58());
  line("key file (delete when done)", keypairPath);
  const balance = await connection.getBalance(wallet.publicKey, "finalized");
  line("balance lamports", balance);
  if (balance < MIN_LAMPORTS) {
    console.log(
      `PROBE NEEDS FUNDING: send Devnet test SOL to ${wallet.publicKey.toBase58()} at https://faucet.solana.com ` +
      `${created ? "(key file created now) " : ""}then run this again. Nothing was submitted.`
    );
    await db.end();
    process.exit(2);
  }

  async function submitMemo(text: string): Promise<string> {
    const transaction = new Transaction();
    transaction.feePayer = wallet.publicKey;
    transaction.recentBlockhash = (await connection.getLatestBlockhash("finalized")).blockhash;
    transaction.add(createMemoInstruction(text, [wallet.publicKey]));
    transaction.sign(wallet);
    return sendAndConfirmRawTransaction(connection, transaction.serialize(), { commitment: "finalized" });
  }

  // 3. Real attestation: submit, register, verify.
  const signatureA = await submitMemo(prepared.memo);
  line("A signature (finalized)", signatureA);
  await api("POST", `/api/attestations/${prepared.id}/register`,
    { signer: wallet.publicKey.toBase58(), signature: signatureA });
  const verifiedA = await verify(signatureA);
  line("A verify by signature", { result: verifiedA.result, signer: verifiedA.signer,
    signerMatchesRegistration: verifiedA.signerMatchesRegistration, confirmationStatus: verifiedA.confirmationStatus });
  expect(verifiedA.result === "verified", "finalized matching memo must verify");
  expect(verifiedA.signer === wallet.publicKey.toBase58(), "reported signer must be the fee payer");
  expect(verifiedA.signerMatchesRegistration === true, "registered signer must match the fee payer");
  expect(verifiedA.memoDigest === prepared.manifestHash, "memo digest must equal the manifest hash");
  expect(/not proven/i.test(String(verifiedA.clearLimitations)), "the integrity-only limitation must be stated");

  const byId = await verify(prepared.id);
  line("A verify by id", byId.result as string);
  expect(byId.result === "pending_finalization", "an id lookup must not claim chain verification");

  // 4. Negative controls.
  await db.query(
    "UPDATE attestations SET canonical_manifest = jsonb_set(canonical_manifest,'{worldId}','\"tampered\"') WHERE id=$1",
    [prepared.id]);
  const tampered = await verify(signatureA);
  line("A verify after tampering with the stored manifest", tampered.result as string);
  expect(tampered.result === "hash_mismatch", "a tampered manifest must be hash_mismatch");
  await db.query(
    "UPDATE attestations SET canonical_manifest = jsonb_set(canonical_manifest,'{worldId}','\"solana-main\"') WHERE id=$1",
    [prepared.id]);
  expect((await verify(signatureA)).result === "verified", "restoring the manifest must verify again");

  const randomDigest = crypto.randomBytes(32).toString("hex");
  const signatureB = await submitMemo(`MW1:${randomDigest}`);
  const unregistered = await verify(signatureB);
  line("B verify (digest with no registered manifest)", unregistered.result as string);
  expect(unregistered.result === "manifest_unavailable", "an unregistered digest must be manifest_unavailable");

  const signatureC = await submitMemo("mw-devnet-check: not an attestation");
  const foreign = await verify(signatureC);
  line("C verify (memo that is not ours)", foreign.result as string);
  expect(foreign.result === "invalid_transaction", "a foreign memo must be invalid_transaction");

  await db.end();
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
