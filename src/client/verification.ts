/**
 * Plain-language presentation of verifier and confirmation results.
 *
 * The API answers with a `result` code; this turns each code into what a
 * reader should conclude, and keeps the limitation visible on every outcome:
 * a match proves package integrity, never the truth of market data or of a
 * conclusion (product.md 6.10). Unknown codes are shown as unknown, not as
 * success.
 */
export type VerificationTone = "verified" | "warning" | "pending" | "problem";

export type VerificationView = {
  tone: VerificationTone;
  title: string;
  detail: string;
  /** The server's own remark about this result, if it sent one. */
  note: string | null;
  /** Always the integrity-only statement; it is never replaced by the note. */
  limitation: string;
  facts: Array<[label: string, value: string]>;
};

const INTEGRITY_ONLY =
  "A match proves the evidence package is unchanged since it was committed on Devnet. " +
  "It does not prove the market data, the research, or the conclusion are correct.";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Reads `/verify` or `/verify/<reference>`. Returns null for any other path. */
export function verifierReference(pathname: string): { reference: string | null } | null {
  const match = /^\/verify(?:\/([^/]*))?\/?$/.exec(pathname);
  if (!match) return null;
  let raw = "";
  try {
    raw = match[1] ? decodeURIComponent(match[1]) : "";
  } catch {
    return { reference: null }; // a malformed escape is not a reference, and must not crash the page
  }
  // Signatures are base58 and attestation ids are UUIDs; anything else is not looked up.
  return { reference: /^[A-Za-z0-9-]{8,100}$/.test(raw) ? raw : null };
}

export function describeVerification(payload: Record<string, unknown>): VerificationView {
  const result = text(payload.result) ?? "unknown";
  const note = text(payload.clearLimitations);
  const limitation = INTEGRITY_ONLY;
  const facts: Array<[string, string]> = [];
  const add = (label: string, value: unknown, shorten = false) => {
    const v = text(value);
    if (v) facts.push([label, shorten && v.length > 24 ? `${v.slice(0, 12)}…${v.slice(-8)}` : v]);
  };
  add("Network", payload.network);
  add("Transaction", payload.transactionSignature, true);
  add("Confirmation", payload.confirmationStatus);
  add("Signer (fee payer)", payload.signer, true);
  add("Registered signer", payload.registeredSigner, true);
  add("Memo digest", payload.memoDigest, true);
  add("Recomputed hash", payload.recomputedHash, true);
  add("Expected digest", payload.expectedDigest, true);

  switch (result) {
    case "verified":
      if (payload.signerMatchesRegistration === false) {
        return { tone: "warning", title: "Integrity matches, but from a different wallet",
          detail: "The finalized Devnet memo matches this package, but it was paid for by a wallet other than the one registered for it.",
          note, limitation, facts };
      }
      return { tone: "verified", title: "Package integrity verified on Devnet",
        detail: "A finalized Devnet transaction commits to this package, and the stored package still hashes to the same value.",
        note, limitation, facts };
    case "pending_finalization":
      return { tone: "pending", title: "Not finalized yet",
        detail: "The transaction is not visible at finalized commitment yet, or this lookup did not check the chain. Check again in a minute.",
        note, limitation, facts };
    case "not_submitted":
      return { tone: "pending", title: "Not submitted to Devnet",
        detail: "The package exists, but no Devnet transaction has been registered for it. Nothing on-chain has been checked.",
        note, limitation, facts };
    case "hash_mismatch":
      return { tone: "problem", title: "Package does not match its record",
        detail: "The stored package no longer hashes to the value committed on Devnet. Treat it as altered.",
        note, limitation, facts };
    case "memo_mismatch":
      return { tone: "problem", title: "Transaction is for a different package",
        detail: "The registered Devnet transaction commits to another package than this one.",
        note, limitation, facts };
    case "manifest_unavailable":
      return { tone: "problem", title: "No package registered for this memo",
        detail: "The memo is well formed, but no stored package has that hash, so there is nothing to compare it with.",
        note, limitation, facts };
    case "invalid_transaction":
      return { tone: "problem", title: "Not a valid Market Worlds attestation",
        detail: "The transaction failed, is not finalized, or does not carry exactly one Market Worlds memo.",
        note, limitation, facts };
    default:
      return { tone: "problem", title: "Result not recognized",
        detail: `The verifier answered "${result}", which this page does not know how to interpret.`,
        note, limitation, facts };
  }
}

/** Message for a request that did not produce a verifier answer at all. */
export function describeRequestFailure(status: number | null): VerificationView {
  if (status === 429) {
    return { tone: "pending", title: "Too many checks", detail: "The verifier is rate-limited. Wait a minute and try again.",
      note: null, limitation: INTEGRITY_ONLY, facts: [] };
  }
  return { tone: "problem", title: "Verifier unavailable",
    detail: status === null
      ? "The verifier could not be reached. Check the connection and try again."
      : `The verifier answered with HTTP ${status}. Try again later.`,
    note: null, limitation: INTEGRITY_ONLY, facts: [] };
}

/** What the attestation panel offers for a submitted package. */
export function confirmationAction(attestation: { status: string; transactionSignature: string | null } | null):
  | { kind: "none" }
  | { kind: "verified" }
  | { kind: "check" } {
  if (!attestation?.transactionSignature) return { kind: "none" };
  return attestation.status === "verified" ? { kind: "verified" } : { kind: "check" };
}
