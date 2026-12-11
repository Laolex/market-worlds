import crypto from "node:crypto";
import { MEMO_PROGRAM_ID } from "@solana/spl-memo";
import { PublicKey, type VersionedTransactionResponse } from "@solana/web3.js";

/**
 * Canonical JSON used for every hash in the product.
 *
 * Object keys are sorted with `localeCompare`; that ordering is part of the
 * hashes already stored, so it must not change without a new schema version.
 * Values are first reduced to their JSON form (so a Date becomes its ISO
 * string, as `JSON.stringify` would write it). Previously a Date was walked as
 * an object with no own keys and hashed as `{}`, which dropped every database
 * timestamp from attestation packages. Stored manifests contain `{}` where a
 * date was, and `{}` still canonicalizes to `{}`, so existing records keep
 * their recomputed hash.
 */
export function canonicalJson(value: unknown): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === "object") {
      const withJson = input as { toJSON?: () => unknown };
      if (typeof withJson.toJSON === "function") return sort(withJson.toJSON());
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

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export const MEMO_PREFIX = "MW1:";
const MEMO_PATTERN = /^MW1:([a-f0-9]{64})$/;
const BASE58_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

export function memoFor(manifestHash: string): string {
  return `${MEMO_PREFIX}${manifestHash}`;
}

export function looksLikeTransactionSignature(value: string): boolean {
  return BASE58_SIGNATURE.test(value);
}

export function looksLikeWalletAddress(value: string): boolean {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

/**
 * Reads the Market Worlds memo from the transaction's own instructions.
 *
 * Only an instruction executed by the SPL Memo program whose entire data is
 * exactly `MW1:<64 hex>` counts. Scanning program logs instead would accept
 * the string from any program's log line, or inside a longer memo.
 */
export function extractMemoDigest(
  transaction: Pick<VersionedTransactionResponse, "transaction" | "meta">
): { digest: string | null; memoCount: number; feePayer: string | null } {
  const message = transaction.transaction.message;
  const keys = message.getAccountKeys({
    accountKeysFromLookups: transaction.meta?.loadedAddresses
  });
  const feePayer = keys.get(0)?.toBase58() ?? null;
  let digest: string | null = null;
  let memoCount = 0;
  for (const instruction of message.compiledInstructions) {
    const program = keys.get(instruction.programIdIndex);
    if (!program || !program.equals(MEMO_PROGRAM_ID)) continue;
    memoCount += 1;
    const text = Buffer.from(instruction.data).toString("utf8");
    const match = MEMO_PATTERN.exec(text);
    if (match && digest === null) digest = match[1]!;
  }
  return { digest, memoCount, feePayer };
}

export type StoredAttestation = {
  id: string;
  manifest_hash: string;
  canonical_manifest: unknown;
  signer: string | null;
  transaction_signature: string | null;
};

export type ChainLookup = {
  status: { confirmationStatus: string | null; failed: boolean } | null;
  transaction: Pick<VersionedTransactionResponse, "transaction" | "meta"> | null;
};

export type VerificationResult = Record<string, unknown> & { result: string };

const INTEGRITY_ONLY = "Package integrity only; market truth and conclusions not proven.";

/** Does the stored manifest still hash to the value the memo commits to? */
export function recomputeManifestHash(row: Pick<StoredAttestation, "canonical_manifest">): string {
  return sha256Hex(canonicalJson(row.canonical_manifest));
}

/** Verification of a stored attestation by its id (no chain access). */
export function verifyByAttestationRow(row: StoredAttestation | null, reference: string): VerificationResult {
  if (!row) {
    return { result: "manifest_unavailable", network: "devnet", reference,
      clearLimitations: "No registered manifest." };
  }
  const recomputedHash = recomputeManifestHash(row);
  if (recomputedHash !== row.manifest_hash) {
    return { result: "hash_mismatch", network: "devnet", memoDigest: row.manifest_hash,
      recomputedHash, manifestStatus: "available",
      clearLimitations: "The stored manifest no longer matches its recorded hash." };
  }
  if (!row.transaction_signature) {
    return { result: "not_submitted", network: "devnet", memoDigest: row.manifest_hash,
      recomputedHash, manifestStatus: "available",
      clearLimitations: "The manifest hash recomputes, but no Devnet transaction has been registered for it. " +
        "Nothing on-chain has been checked." };
  }
  return { result: "pending_finalization", network: "devnet", memoDigest: row.manifest_hash,
    recomputedHash, manifestStatus: "available",
    registeredSigner: row.signer, transactionSignature: row.transaction_signature,
    clearLimitations: "A transaction is registered but was not checked here. Verify it by its signature." };
}

/**
 * Verification of a Devnet transaction signature. `lookupAttestation` finds the
 * stored attestation for a memo digest; `chain` is what the RPC returned.
 */
export function verifyByTransaction(
  signature: string,
  chain: ChainLookup,
  attestationsForDigest: StoredAttestation[]
): VerificationResult {
  const base = { network: "devnet", transactionSignature: signature };
  if (!chain.status || !chain.transaction) {
    return { result: "pending_finalization", ...base,
      clearLimitations: "Transaction not found at finalized commitment; it may be unconfirmed or unknown." };
  }
  const confirmationStatus = chain.status.confirmationStatus;
  if (confirmationStatus !== "finalized" || chain.status.failed || chain.transaction.meta?.err) {
    return { result: "invalid_transaction", ...base, confirmationStatus,
      clearLimitations: "Transaction is not finalized or has failed." };
  }
  const { digest, memoCount, feePayer } = extractMemoDigest(chain.transaction);
  if (!digest) {
    return { result: "invalid_transaction", ...base, confirmationStatus,
      clearLimitations: memoCount > 0
        ? "A Memo instruction is present but its content is not exactly a Market Worlds memo."
        : "No Memo instruction was found in this transaction." };
  }
  if (attestationsForDigest.length !== 1) {
    return { result: "manifest_unavailable", ...base, memoDigest: digest, confirmationStatus,
      signer: feePayer,
      clearLimitations: attestationsForDigest.length === 0
        ? "Memo digest is well-formed but no manifest is registered for it."
        : "More than one registered manifest has this digest; refusing to choose." };
  }
  const row = attestationsForDigest[0]!;
  const recomputedHash = recomputeManifestHash(row);
  const signerMatchesRegistration = row.signer ? row.signer === feePayer : null;
  return {
    result: recomputedHash === digest ? "verified" : "hash_mismatch",
    ...base, signer: feePayer, memoDigest: digest, confirmationStatus,
    manifestStatus: "available", recomputedHash,
    registeredSigner: row.signer, signerMatchesRegistration,
    clearLimitations: signerMatchesRegistration === false
      ? "Package integrity matches the memo, but the on-chain fee payer is not the wallet registered for this attestation. " + INTEGRITY_ONLY
      : INTEGRITY_ONLY
  };
}

/**
 * Whether a registered attestation may be recorded as verified.
 *
 * Only the transaction registered for this attestation is checked, and its
 * memo must commit to this attestation's own manifest hash (not merely to some
 * registered manifest). It is recorded only when the transaction is finalized,
 * the stored manifest still hashes to the memo, and the on-chain fee payer is
 * the wallet registered for it. Anything else is reported and not recorded.
 */
export function confirmationFor(
  row: StoredAttestation,
  chain: ChainLookup
): { result: VerificationResult; record: boolean } {
  if (!row.transaction_signature) {
    return { record: false, result: { result: "not_submitted", network: "devnet",
      clearLimitations: "No Devnet transaction has been registered for this attestation." } };
  }
  const digest = chain.transaction ? extractMemoDigest(chain.transaction).digest : null;
  if (digest !== null && digest !== row.manifest_hash) {
    return { record: false, result: { result: "memo_mismatch", network: "devnet",
      transactionSignature: row.transaction_signature, memoDigest: digest, expectedDigest: row.manifest_hash,
      clearLimitations: "The registered transaction commits to a different package than this attestation." } };
  }
  const result = verifyByTransaction(row.transaction_signature, chain, [row]);
  return { result, record: result.result === "verified" && result.signerMatchesRegistration === true };
}
