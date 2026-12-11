import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import { createMemoInstruction } from "@solana/spl-memo";
import fs from "node:fs";
import {
  canonicalJson,
  confirmationFor,
  extractMemoDigest,
  looksLikeTransactionSignature,
  looksLikeWalletAddress,
  memoFor,
  recomputeManifestHash,
  sha256Hex,
  verifyByAttestationRow,
  verifyByTransaction,
  type ChainLookup,
  type StoredAttestation
} from "./attestation.ts";

// ---------------------------------------------------------------------------
// Helpers: real transaction messages built in memory (no network).
// ---------------------------------------------------------------------------

const payer = Keypair.generate();
const otherWallet = Keypair.generate();
const blockhash = Keypair.generate().publicKey.toBase58();

function onChain(
  instructions: TransactionInstruction[],
  options: { feePayer?: Keypair; err?: unknown } = {}
): NonNullable<ChainLookup["transaction"]> {
  const message = new TransactionMessage({
    payerKey: (options.feePayer ?? payer).publicKey,
    recentBlockhash: blockhash,
    instructions
  }).compileToV0Message();
  return {
    transaction: { message, signatures: [] },
    meta: { err: options.err ?? null }
  } as unknown as NonNullable<ChainLookup["transaction"]>;
}

function finalized(transaction: ChainLookup["transaction"], over: Partial<NonNullable<ChainLookup["status"]>> = {}): ChainLookup {
  return { status: { confirmationStatus: "finalized", failed: false, ...over }, transaction };
}

const MANIFEST = {
  schemaVersion: "mw-attestation-1",
  worldId: "solana-main",
  investigation: { id: "inv-1", version: 3, created_at: "2026-12-05T10:00:00.000Z" },
  hypotheses: [{ id: "h1", statement: "s" }],
  evidence: [{ id: "e1", kind: "market_snapshot" }]
};
const HASH = sha256Hex(canonicalJson(MANIFEST));

function row(over: Partial<StoredAttestation> = {}): StoredAttestation {
  return {
    id: "att-1",
    manifest_hash: HASH,
    canonical_manifest: JSON.parse(canonicalJson(MANIFEST)),
    signer: payer.publicKey.toBase58(),
    transaction_signature: "5".repeat(88),
    ...over
  };
}
const memoTx = (hash = HASH, options: { feePayer?: Keypair } = {}) =>
  onChain([createMemoInstruction(memoFor(hash), [(options.feePayer ?? payer).publicKey])], options);

// ---------------------------------------------------------------------------
// canonicalJson
// ---------------------------------------------------------------------------

// The previous implementation, kept only to prove compatibility with stored data.
function legacyCanonicalJson(value: unknown): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, val]) => [key, sort(val)])
      );
    }
    return input;
  };
  return JSON.stringify(sort(value));
}

test("canonicalJson: a Date contributes its ISO timestamp to the hash", () => {
  const a = canonicalJson({ created_at: new Date("2026-12-05T10:00:00.000Z") });
  assert.equal(a, '{"created_at":"2026-12-05T10:00:00.000Z"}');
  // The defect this fixes: changing a timestamp used to leave the hash unchanged.
  const b = canonicalJson({ created_at: new Date("2026-12-06T10:00:00.000Z") });
  assert.notEqual(sha256Hex(a), sha256Hex(b));
  assert.equal(legacyCanonicalJson({ created_at: new Date("2026-12-05T10:00:00Z") }), '{"created_at":{}}',
    "negative control: the legacy form really did drop the date");
});

test("canonicalJson: unchanged for data without Dates, so stored hashes still recompute", () => {
  const samples: unknown[] = [
    MANIFEST,
    { b: 1, B: 2, a: [3, { z: 1, y: null }], _k: "x", nested: { c: "d", C: "D" } },
    { created_at: {}, published_at: {}, version: 2 }, // how old records stored their dates
    [1, "two", { three: 3 }],
    "plain", 7, null
  ];
  for (const sample of samples) {
    assert.equal(canonicalJson(sample), legacyCanonicalJson(sample));
  }
});

test("canonicalJson: key order is independent of insertion order and nested dates are handled", () => {
  const one = canonicalJson({ b: new Date("2026-01-01T00:00:00Z"), a: [{ y: 1, x: 2 }] });
  const two = canonicalJson({ a: [{ x: 2, y: 1 }], b: new Date("2026-01-01T00:00:00Z") });
  assert.equal(one, two);
});

// ---------------------------------------------------------------------------
// Input validators
// ---------------------------------------------------------------------------

test("validators: signatures, wallets and ids are told apart", () => {
  assert.equal(looksLikeTransactionSignature("5".repeat(88)), true);
  assert.equal(looksLikeTransactionSignature("5".repeat(87)), true);
  assert.equal(looksLikeTransactionSignature("5".repeat(40)), false, "a short base58 string is not a signature");
  assert.equal(looksLikeTransactionSignature("0".repeat(88)), false, "0 is not in the base58 alphabet");
  assert.equal(looksLikeTransactionSignature("123e4567-e89b-12d3-a456-426614174000"), false, "a UUID is an attestation id");
  assert.equal(looksLikeWalletAddress(payer.publicKey.toBase58()), true);
  assert.equal(looksLikeWalletAddress(""), false);
  assert.equal(looksLikeWalletAddress("not a wallet"), false);
  assert.equal(looksLikeWalletAddress("0".repeat(44)), false);
  assert.equal(looksLikeWalletAddress("1".repeat(44)), false, "decodes to a different canonical string");
});

// ---------------------------------------------------------------------------
// Memo extraction from instructions
// ---------------------------------------------------------------------------

test("memo: an exact Memo instruction yields the digest and the fee payer", () => {
  const found = extractMemoDigest(memoTx());
  assert.deepEqual(found, { digest: HASH, memoCount: 1, feePayer: payer.publicKey.toBase58() });
});

test("memo: anything other than exactly MW1:<64 lowercase hex> is rejected", () => {
  const bad = [
    `x${memoFor(HASH)}`, `${memoFor(HASH)} `, `${memoFor(HASH)}extra`, `MW1:${HASH.toUpperCase()}`,
    `MW1:${HASH.slice(1)}`, `MW2:${HASH}`, `mw1:${HASH}`, "", HASH
  ];
  for (const text of bad) {
    const found = extractMemoDigest(onChain([createMemoInstruction(text, [payer.publicKey])]));
    assert.equal(found.digest, null, `should reject ${JSON.stringify(text)}`);
    assert.equal(found.memoCount, 1);
  }
});

test("memo: the same text sent to a different program does not count", () => {
  const impostor = new TransactionInstruction({
    programId: Keypair.generate().publicKey,
    keys: [],
    data: Buffer.from(memoFor(HASH), "utf8")
  });
  const found = extractMemoDigest(onChain([impostor]));
  assert.equal(found.digest, null);
  assert.equal(found.memoCount, 0);
});

test("memo: a Memo instruction among other instructions is found; with no Memo there is none", () => {
  const other = new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.from([1]) });
  assert.equal(extractMemoDigest(onChain([other, createMemoInstruction(memoFor(HASH), [payer.publicKey])])).digest, HASH);
  assert.deepEqual(extractMemoDigest(onChain([other])).memoCount, 0);
});

test("memo: with two Memo instructions the first well-formed digest is used and both are counted", () => {
  const found = extractMemoDigest(onChain([
    createMemoInstruction("not ours", [payer.publicKey]),
    createMemoInstruction(memoFor(HASH), [payer.publicKey])
  ]));
  assert.equal(found.digest, HASH);
  assert.equal(found.memoCount, 2);
});

// ---------------------------------------------------------------------------
// Transaction verification outcomes
// ---------------------------------------------------------------------------

test("verify tx: finalized, matching memo and manifest is verified, with the integrity-only limitation", () => {
  const result = verifyByTransaction("sig", finalized(memoTx()), [row()]);
  assert.equal(result.result, "verified");
  assert.equal(result.signer, payer.publicKey.toBase58());
  assert.equal(result.signerMatchesRegistration, true);
  assert.equal(result.memoDigest, HASH);
  assert.match(String(result.clearLimitations), /integrity.*not proven|not proven/i);
});

test("verify tx: a stored manifest that no longer hashes to the memo is hash_mismatch, never verified", () => {
  const tampered = row({ canonical_manifest: { ...JSON.parse(canonicalJson(MANIFEST)), worldId: "other-world" } });
  const result = verifyByTransaction("sig", finalized(memoTx()), [tampered]);
  assert.equal(result.result, "hash_mismatch");
  assert.notEqual(result.recomputedHash, result.memoDigest);
});

test("verify tx: an unregistered or ambiguous digest is manifest_unavailable", () => {
  assert.equal(verifyByTransaction("sig", finalized(memoTx()), []).result, "manifest_unavailable");
  const twice = verifyByTransaction("sig", finalized(memoTx()), [row(), row({ id: "att-2" })]);
  assert.equal(twice.result, "manifest_unavailable");
  assert.match(String(twice.clearLimitations), /more than one/i);
});

test("verify tx: not finalized, failed, or not found are never verified", () => {
  assert.equal(verifyByTransaction("sig", finalized(memoTx(), { confirmationStatus: "confirmed" }), [row()]).result, "invalid_transaction");
  assert.equal(verifyByTransaction("sig", finalized(memoTx(), { confirmationStatus: "processed" }), [row()]).result, "invalid_transaction");
  assert.equal(verifyByTransaction("sig", finalized(memoTx(), { confirmationStatus: null }), [row()]).result, "invalid_transaction");
  assert.equal(verifyByTransaction("sig", finalized(memoTx(), { failed: true }), [row()]).result, "invalid_transaction");
  const withMetaError = onChain([createMemoInstruction(memoFor(HASH), [payer.publicKey])], { err: { InstructionError: [0, "Custom"] } });
  assert.equal(verifyByTransaction("sig", finalized(withMetaError), [row()]).result, "invalid_transaction");
  assert.equal(verifyByTransaction("sig", { status: null, transaction: null }, [row()]).result, "pending_finalization");
  assert.equal(verifyByTransaction("sig", { status: { confirmationStatus: "finalized", failed: false }, transaction: null }, [row()]).result, "pending_finalization");
});

test("verify tx: a transaction without a valid Market Worlds memo is invalid", () => {
  const noMemo = onChain([new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.from([0]) })]);
  const none = verifyByTransaction("sig", finalized(noMemo), [row()]);
  assert.equal(none.result, "invalid_transaction");
  assert.match(String(none.clearLimitations), /No Memo instruction/);
  const wrongText = verifyByTransaction("sig", finalized(onChain([createMemoInstruction("hello", [payer.publicKey])])), [row()]);
  assert.equal(wrongText.result, "invalid_transaction");
  assert.match(String(wrongText.clearLimitations), /not exactly a Market Worlds memo/);
});

test("verify tx: a memo posted by a different wallet than the registered signer is flagged", () => {
  const result = verifyByTransaction("sig", finalized(memoTx(HASH, { feePayer: otherWallet })), [row()]);
  assert.equal(result.result, "verified", "integrity still matches");
  assert.equal(result.signer, otherWallet.publicKey.toBase58());
  assert.equal(result.signerMatchesRegistration, false);
  assert.match(String(result.clearLimitations), /not the wallet registered/);
});

test("verify tx: an attestation with no registered signer reports the match as unknown, not true", () => {
  const result = verifyByTransaction("sig", finalized(memoTx()), [row({ signer: null })]);
  assert.equal(result.signerMatchesRegistration, null);
});

// ---------------------------------------------------------------------------
// Verification by attestation id (no chain access)
// ---------------------------------------------------------------------------

test("verify id: unknown id, tampered manifest, unsubmitted and registered cases are labelled honestly", () => {
  assert.equal(verifyByAttestationRow(null, "x").result, "manifest_unavailable");

  const tampered = verifyByAttestationRow(row({ canonical_manifest: { changed: true } }), "att-1");
  assert.equal(tampered.result, "hash_mismatch");

  const unsubmitted = verifyByAttestationRow(row({ transaction_signature: null, signer: null }), "att-1");
  assert.equal(unsubmitted.result, "not_submitted");
  assert.match(String(unsubmitted.clearLimitations), /Nothing on-chain has been checked/);

  const registered = verifyByAttestationRow(row(), "att-1");
  assert.equal(registered.result, "pending_finalization");
  assert.notEqual(registered.result, "verified", "an id lookup must never claim chain verification");
  assert.equal(registered.transactionSignature, "5".repeat(88));
});

test("recomputeManifestHash matches the hash the server stores at prepare time", () => {
  assert.equal(recomputeManifestHash(row()), HASH);
});

// ---------------------------------------------------------------------------
// Recording a confirmation (POST /api/attestations/:id/confirm)
// ---------------------------------------------------------------------------

test("confirm: a finalized memo for this package from the registered wallet is recorded", () => {
  const { result, record } = confirmationFor(row(), finalized(memoTx()));
  assert.equal(result.result, "verified");
  assert.equal(record, true);
});

test("confirm: a memo for a different package is reported as memo_mismatch and never recorded", () => {
  const otherHash = sha256Hex("some other package");
  // Even when that other package is registered too, it is not this attestation's.
  const { result, record } = confirmationFor(row(), finalized(memoTx(otherHash)));
  assert.equal(result.result, "memo_mismatch");
  assert.equal(result.expectedDigest, HASH);
  assert.equal(record, false);
});

test("confirm: verified integrity from a different wallet is not recorded", () => {
  const { result, record } = confirmationFor(row(), finalized(memoTx(HASH, { feePayer: otherWallet })));
  assert.equal(result.result, "verified");
  assert.equal(result.signerMatchesRegistration, false);
  assert.equal(record, false);
});

test("confirm: unsubmitted, unfinalized, failed, tampered or unregistered-signer cases are not recorded", () => {
  const cases: Array<[string, StoredAttestation, ChainLookup]> = [
    ["no transaction", row({ transaction_signature: null, signer: null }), finalized(memoTx())],
    ["not found yet", row(), { status: null, transaction: null }],
    ["confirmed only", row(), finalized(memoTx(), { confirmationStatus: "confirmed" })],
    ["failed", row(), finalized(memoTx(), { failed: true })],
    ["tampered manifest", row({ canonical_manifest: { changed: true } }), finalized(memoTx())],
    ["no registered signer", row({ signer: null }), finalized(memoTx())],
    ["no memo", row(), finalized(onChain([new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.from([0]) })]))]
  ];
  for (const [name, attestation, chain] of cases) {
    const { result, record } = confirmationFor(attestation, chain);
    assert.equal(record, false, name);
    assert.notEqual(result.result === "verified" && record, true, name);
  }
});

test("index.ts: confirm is write-gated and the only writer of verified; register cannot replace a verified record", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const confirm = source.slice(source.indexOf('app.post("/api/attestations/:id/confirm"'));
  const confirmBody = confirm.slice(0, confirm.indexOf("\nasync function loadRoomDoc"));
  assert.match(confirmBody, /requireAuthenticated/);
  assert.match(confirmBody, /ensureWorldWriteAccess\(/);
  assert.match(confirmBody, /confirmationFor\(row, chain\)/);
  const recordAt = confirmBody.indexOf("status='verified'");
  assert.ok(recordAt > confirmBody.indexOf("if (!record)"), "the write must come after the record decision");
  assert.equal((source.match(/status='verified'/g) ?? []).length, 1, "no other code path may record verified");
  const verify = source.slice(source.indexOf('app.get("/api/verify/:reference"'));
  const verifyBody = verify.slice(0, verify.indexOf("\napp."));
  assert.doesNotMatch(verifyBody, /UPDATE|INSERT/, "the public verifier stays read-only");
  const register = source.slice(source.indexOf('app.post("/api/attestations/:id/register"'));
  assert.match(register.slice(0, register.indexOf("\napp.")), /status <> 'verified'/);
});
