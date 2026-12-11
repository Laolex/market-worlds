import test from "node:test";
import assert from "node:assert/strict";
import {
  confirmationAction,
  describeRequestFailure,
  describeVerification,
  verifierReference
} from "./verification.ts";

const SIG = "SWnGtxhqYyagFSRQrYjiT4xBaS67MjyVtm64EptMeN47cT5huGdLx3LCBLq1T2JLFBUU8Ue72GaDySokCrHY63j";
const UUID = "53528988-67ca-4d8f-a3d2-6dd194274654";

test("verifier path: /verify alone shows the form; a signature or uuid is looked up; other paths are not the verifier", () => {
  assert.deepEqual(verifierReference("/verify"), { reference: null });
  assert.deepEqual(verifierReference("/verify/"), { reference: null });
  assert.deepEqual(verifierReference(`/verify/${SIG}`), { reference: SIG });
  assert.deepEqual(verifierReference(`/verify/${UUID}`), { reference: UUID });
  for (const path of ["/", "/auth/callback", "/verifyx", "/verify/a/b", "/other/verify/x", "/verify/../api"]) {
    assert.equal(verifierReference(path), null, path);
  }
  // Odd characters are never sent to the API.
  for (const bad of ["%2e%2e%2fapi", "short", "a%20b%20c%20d%20e%20f", "%3Cscript%3Ex%3C%2Fscript%3E", "%E0%A4%A", "%"]) {
    assert.deepEqual(verifierReference(`/verify/${bad}`), { reference: null }, bad);
  }
});

test("every known outcome has a distinct reading, and only a matching verified result reads as verified", () => {
  const outcomes = ["verified", "pending_finalization", "not_submitted", "hash_mismatch", "memo_mismatch",
    "manifest_unavailable", "invalid_transaction"];
  const titles = new Set<string>();
  for (const result of outcomes) {
    const view = describeVerification({ result });
    titles.add(view.title);
    assert.equal(view.tone === "verified", result === "verified", `${result} -> ${view.tone}`);
  }
  assert.equal(titles.size, outcomes.length, "each outcome needs its own message");
});

test("problems read as problems; pending states as pending", () => {
  for (const result of ["hash_mismatch", "memo_mismatch", "manifest_unavailable", "invalid_transaction"]) {
    assert.equal(describeVerification({ result }).tone, "problem", result);
  }
  for (const result of ["pending_finalization", "not_submitted"]) {
    assert.equal(describeVerification({ result }).tone, "pending", result);
  }
});

test("verified integrity from a different wallet is a warning, not a plain success", () => {
  const view = describeVerification({ result: "verified", signerMatchesRegistration: false });
  assert.equal(view.tone, "warning");
  assert.match(view.detail, /other than the one registered/);
  assert.equal(describeVerification({ result: "verified", signerMatchesRegistration: true }).tone, "verified");
  assert.equal(describeVerification({ result: "verified", signerMatchesRegistration: null }).tone, "verified");
});

test("an unknown or missing result code is never shown as success", () => {
  for (const payload of [{}, { result: "verifiedish" }, { result: 42 }, { result: "" }]) {
    const view = describeVerification(payload as Record<string, unknown>);
    assert.equal(view.tone, "problem", JSON.stringify(payload));
    assert.match(view.title, /not recognized/);
  }
});

test("the integrity-only limitation is always shown; the server's remark is kept beside it, never instead of it", () => {
  // Regression: "not_submitted" used to show only the server's remark, which does not state the limitation.
  const notSubmitted = describeVerification({ result: "not_submitted",
    clearLimitations: "The manifest hash recomputes, but no Devnet transaction has been registered for it. Nothing on-chain has been checked." });
  assert.match(notSubmitted.limitation, /does not prove/);
  assert.match(notSubmitted.note ?? "", /Nothing on-chain has been checked/);
  for (const result of ["verified", "pending_finalization", "not_submitted", "hash_mismatch", "memo_mismatch",
    "manifest_unavailable", "invalid_transaction", "nonsense"]) {
    assert.match(describeVerification({ result, clearLimitations: "server remark" }).limitation, /does not prove/, result);
  }
  assert.equal(describeVerification({ result: "verified" }).note, null);
  assert.match(describeRequestFailure(null).limitation, /does not prove/);
});

test("facts list what the server returned and shorten long identifiers", () => {
  const view = describeVerification({ result: "verified", network: "devnet", transactionSignature: SIG,
    confirmationStatus: "finalized", signer: "G4eDrAvtk2x8mczWYf5Z9veQdGRh8FjHGj9ybbiMod62" });
  const facts = Object.fromEntries(view.facts);
  assert.equal(facts["Network"], "devnet");
  assert.equal(facts["Confirmation"], "finalized");
  assert.equal(facts["Transaction"], `${SIG.slice(0, 12)}…${SIG.slice(-8)}`);
  assert.equal(facts["Memo digest"], undefined, "absent fields are not shown as empty rows");
});

test("request failures: rate limiting reads as wait, other failures as unavailable", () => {
  assert.equal(describeRequestFailure(429).tone, "pending");
  assert.match(describeRequestFailure(503).detail, /HTTP 503/);
  assert.match(describeRequestFailure(null).detail, /could not be reached/);
});

test("confirmation action: none before submission, check after, done once verified", () => {
  assert.deepEqual(confirmationAction(null), { kind: "none" });
  assert.deepEqual(confirmationAction({ status: "prepared", transactionSignature: null }), { kind: "none" });
  assert.deepEqual(confirmationAction({ status: "submitted", transactionSignature: SIG }), { kind: "check" });
  assert.deepEqual(confirmationAction({ status: "verified", transactionSignature: SIG }), { kind: "verified" });
});
