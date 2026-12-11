import React, { useCallback, useEffect, useState } from "react";
import {
  describeRequestFailure,
  describeVerification,
  verifierReference,
  type VerificationView
} from "./verification.ts";

/**
 * Public verifier page: /verify/<transaction signature or attestation id>.
 * Read-only and unauthenticated; it only calls GET /api/verify/:reference.
 */
export function VerificationPanel({ view }: { view: VerificationView }) {
  return (
    <div className={`verification verification-${view.tone}`} role="status" aria-live="polite">
      <strong className="verification-title">{view.title}</strong>
      <p>{view.detail}</p>
      {view.facts.length > 0 && (
        <dl className="verification-facts">
          {view.facts.map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd className="mono">{value}</dd></div>
          ))}
        </dl>
      )}
      {view.note && view.note !== view.limitation && <p className="verification-note">{view.note}</p>}
      <p className="verification-limitation">{view.limitation}</p>
    </div>
  );
}

export function VerifierPage() {
  const initial = verifierReference(location.pathname)?.reference ?? null;
  const [reference, setReference] = useState<string | null>(initial);
  const [input, setInput] = useState(initial ?? "");
  const [view, setView] = useState<VerificationView | null>(null);
  const [loading, setLoading] = useState(false);
  const [inputError, setInputError] = useState("");

  const check = useCallback(async (value: string) => {
    setLoading(true);
    setView(null);
    try {
      const response = await fetch(`/api/verify/${encodeURIComponent(value)}`);
      if (!response.ok) {
        setView(describeRequestFailure(response.status));
        return;
      }
      setView(describeVerification(await response.json() as Record<string, unknown>));
    } catch {
      setView(describeRequestFailure(null));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (reference) void check(reference);
  }, [reference, check]);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const candidate = verifierReference(`/verify/${encodeURIComponent(input.trim())}`)?.reference ?? null;
    if (!candidate) {
      setInputError("Enter a Devnet transaction signature or an attestation id.");
      return;
    }
    setInputError("");
    history.pushState({}, "", `/verify/${encodeURIComponent(candidate)}`);
    if (candidate === reference) void check(candidate);
    else setReference(candidate);
  }

  return (
    <main className="verifier-page">
      <article className="panel verifier-card">
        <span className="eyebrow">PUBLIC VERIFIER</span>
        <h1>Check an evidence package</h1>
        <p className="verifier-intro">
          Paste a Solana Devnet transaction signature or a Market Worlds attestation id. The check reads Devnet
          and the stored package; it needs no sign-in.
        </p>
        <form className="verifier-form" onSubmit={submit}>
          <label htmlFor="verify-reference">Signature or attestation id</label>
          <div>
            <input
              id="verify-reference"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={inputError ? true : undefined}
              aria-describedby={inputError ? "verify-reference-error" : undefined}
            />
            <button type="submit" disabled={loading}>{loading ? "Checking..." : "Verify"}</button>
          </div>
          {inputError && <small id="verify-reference-error" className="verifier-input-error">{inputError}</small>}
        </form>
        {loading && <p className="verifier-loading" role="status">Checking Devnet…</p>}
        {view && <VerificationPanel view={view} />}
        <a className="verifier-back" href="/">Back to the dashboard</a>
      </article>
    </main>
  );
}
