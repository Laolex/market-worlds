import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  OIDC_KEYS,
  REFRESH_MARGIN_MS,
  claimCallback,
  clearEverything,
  clearLoginAttempt,
  clearSession,
  createLoginRequest,
  displayNameFromIdToken,
  idTokenNonceMatches,
  logoutUrl,
  readCallback,
  sessionStatus,
  sha256Base64Url,
  storeTokens,
  type OidcConfig,
  type SessionStore
} from "./oidc.ts";

const CONFIG: OidcConfig = {
  issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE",
  domain: "https://example.auth.us-east-1.amazoncognito.com",
  clientId: "client-123",
  redirectUri: "http://127.0.0.1:5173/auth/callback",
  logoutUri: "http://127.0.0.1:5173/"
};

function memoryStore(): SessionStore & { dump(): Record<string, string> } {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    dump: () => Object.fromEntries(data)
  };
}

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256" })}.${encode(payload)}.signature`;
}

const NOW = 1_800_000_000_000;

// ---------------------------------------------------------------------------
// PKCE and the authorization request
// ---------------------------------------------------------------------------

test("PKCE: the S256 challenge matches the RFC 7636 appendix B test vector", async () => {
  assert.equal(
    await sha256Base64Url("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  );
});

test("login request: carries code flow, S256 challenge of the stored verifier, state and nonce", async () => {
  const store = memoryStore();
  const url = new URL(await createLoginRequest(store, CONFIG));
  assert.equal(`${url.origin}${url.pathname}`, `${CONFIG.domain}/oauth2/authorize`);
  const p = url.searchParams;
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("client_id"), CONFIG.clientId);
  assert.equal(p.get("redirect_uri"), CONFIG.redirectUri);
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.match(p.get("scope") ?? "", /\bopenid\b/);

  const verifier = store.getItem(OIDC_KEYS.codeVerifier)!;
  assert.equal(p.get("code_challenge"), crypto.createHash("sha256").update(verifier).digest("base64url"));
  assert.equal(p.get("state"), store.getItem(OIDC_KEYS.state));
  assert.equal(p.get("nonce"), store.getItem(OIDC_KEYS.nonce));
  assert.ok(verifier.length >= 43, "RFC 7636 requires a verifier of at least 43 characters");
  assert.doesNotMatch(verifier, /[^A-Za-z0-9_-]/, "verifier must use the unreserved base64url alphabet");
});

test("login request: verifier, state and nonce are distinct and fresh for every attempt", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  const first = { v: store.getItem(OIDC_KEYS.codeVerifier), s: store.getItem(OIDC_KEYS.state), n: store.getItem(OIDC_KEYS.nonce) };
  await createLoginRequest(store, CONFIG);
  const second = { v: store.getItem(OIDC_KEYS.codeVerifier), s: store.getItem(OIDC_KEYS.state), n: store.getItem(OIDC_KEYS.nonce) };
  assert.equal(new Set([first.v, first.s, first.n]).size, 3, "the three secrets must differ from each other");
  assert.notEqual(first.v, second.v);
  assert.notEqual(first.s, second.s);
  assert.notEqual(first.n, second.n);
});

// ---------------------------------------------------------------------------
// Callback state handling
// ---------------------------------------------------------------------------

test("callback: no code means nothing to process", () => {
  assert.deepEqual(readCallback(memoryStore(), ""), { kind: "none" });
  assert.deepEqual(readCallback(memoryStore(), "?foo=bar"), { kind: "none" });
});

test("callback: a code with the stored state is accepted and returns the stored verifier", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  const state = store.getItem(OIDC_KEYS.state)!;
  const result = readCallback(store, `?code=abc&state=${state}`);
  assert.deepEqual(result, { kind: "ready", code: "abc", verifier: store.getItem(OIDC_KEYS.codeVerifier) });
});

test("callback: a wrong, missing or absent-from-storage state is rejected", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  const state = store.getItem(OIDC_KEYS.state)!;
  for (const search of [
    "?code=abc&state=forged",
    "?code=abc",
    "?code=abc&state=",
    `?code=abc&state=${state}x`,
    `?code=abc&state=${state.slice(1)}`
  ]) {
    const result = readCallback(store, search);
    assert.equal(result.kind, "error", search);
    assert.match((result as { reason: string }).reason, /state/i);
  }
  // Nothing stored at all (another tab or cleared storage): any state is refused.
  assert.equal(readCallback(memoryStore(), "?code=abc&state=anything").kind, "error");
  // Stored state but the verifier is gone.
  const noVerifier = memoryStore();
  noVerifier.setItem(OIDC_KEYS.state, "s1");
  assert.equal(readCallback(noVerifier, "?code=abc&state=s1").kind, "error");
});

test("callback: an authorization-server error response is surfaced, not ignored", () => {
  const result = readCallback(memoryStore(), "?error=access_denied&error_description=nope");
  assert.equal(result.kind, "error");
  assert.match((result as { reason: string }).reason, /access_denied/);
});

test("callback: once the attempt is cleared the same response cannot be replayed", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  const state = store.getItem(OIDC_KEYS.state)!;
  assert.equal(readCallback(store, `?code=abc&state=${state}`).kind, "ready");
  clearLoginAttempt(store);
  assert.equal(readCallback(store, `?code=abc&state=${state}`).kind, "error");
});

// ---------------------------------------------------------------------------
// Nonce
// ---------------------------------------------------------------------------

test("nonce: only an ID token carrying this session's nonce is accepted", () => {
  const store = memoryStore();
  store.setItem(OIDC_KEYS.nonce, "n-123");
  assert.equal(idTokenNonceMatches(store, jwt({ nonce: "n-123", sub: "u" })), true);
  assert.equal(idTokenNonceMatches(store, jwt({ nonce: "other" })), false);
  assert.equal(idTokenNonceMatches(store, jwt({ sub: "u" })), false, "an ID token without a nonce is refused");
  assert.equal(idTokenNonceMatches(store, undefined), false, "a missing ID token is refused, not skipped");
  assert.equal(idTokenNonceMatches(store, ""), false);
  assert.equal(idTokenNonceMatches(store, "not.a-jwt"), false);
  assert.equal(idTokenNonceMatches(store, "a.%%%.c"), false);
  assert.equal(idTokenNonceMatches(store, `x.${Buffer.from("[1]").toString("base64url")}.z`), false);
  assert.equal(idTokenNonceMatches(store, 12345), false);
  assert.equal(idTokenNonceMatches(memoryStore(), jwt({ nonce: "n-123" })), false, "no stored nonce means nothing can match");
});

test("nonce: a non-ASCII claim elsewhere in the token does not break decoding", () => {
  const store = memoryStore();
  store.setItem(OIDC_KEYS.nonce, "n-1");
  assert.equal(idTokenNonceMatches(store, jwt({ nonce: "n-1", name: "Zoë Ångström 研究" })), true);
});

// ---------------------------------------------------------------------------
// Token storage and expiry
// ---------------------------------------------------------------------------

test("tokens: stored with an absolute expiry computed from expires_in", () => {
  const store = memoryStore();
  assert.equal(storeTokens(store, { access_token: "a", id_token: "i", refresh_token: "r", expires_in: 3600 }, NOW), true);
  assert.deepEqual(store.dump(), {
    [OIDC_KEYS.accessToken]: "a", [OIDC_KEYS.idToken]: "i", [OIDC_KEYS.refreshToken]: "r",
    [OIDC_KEYS.expiresAt]: String(NOW + 3_600_000)
  });
  const stringExpiry = memoryStore();
  assert.equal(storeTokens(stringExpiry, { access_token: "a", expires_in: "300" }, NOW), true);
  assert.equal(stringExpiry.getItem(OIDC_KEYS.expiresAt), String(NOW + 300_000));
});

test("tokens: a refresh response without a refresh token keeps the existing one", () => {
  const store = memoryStore();
  storeTokens(store, { access_token: "a1", refresh_token: "r1", expires_in: 3600 }, NOW);
  storeTokens(store, { access_token: "a2", expires_in: 3600 }, NOW + 1000);
  assert.equal(store.getItem(OIDC_KEYS.accessToken), "a2");
  assert.equal(store.getItem(OIDC_KEYS.refreshToken), "r1");
});

test("tokens: a response with no access token or an unusable expiry is refused and stores nothing", () => {
  for (const payload of [
    {},
    { access_token: "" },
    { access_token: 5, expires_in: 3600 },
    { access_token: "a" },
    { access_token: "a", expires_in: "soon" },
    { access_token: "a", expires_in: Number.NaN },
    { access_token: "a", expires_in: 0 },
    { access_token: "a", expires_in: -10 },
    { access_token: "a", expires_in: "" },
    { access_token: "a", expires_in: null },
    { access_token: "a", expires_in: Infinity }
  ]) {
    const store = memoryStore();
    assert.equal(storeTokens(store, payload as Record<string, unknown>, NOW), false, JSON.stringify(payload));
    assert.deepEqual(store.dump(), {}, `nothing may be stored for ${JSON.stringify(payload)}`);
  }
});

test("session status: valid, due for refresh, or signed out", () => {
  const withSession = (expiresAt: string | null, refresh = true, access = true) => {
    const store = memoryStore();
    if (access) store.setItem(OIDC_KEYS.accessToken, "a");
    if (refresh) store.setItem(OIDC_KEYS.refreshToken, "r");
    if (expiresAt !== null) store.setItem(OIDC_KEYS.expiresAt, expiresAt);
    return store;
  };
  assert.equal(sessionStatus(withSession(String(NOW + 3_600_000)), NOW), "valid");
  // Inside the refresh margin, and exactly at its edge, counts as due.
  assert.equal(sessionStatus(withSession(String(NOW + REFRESH_MARGIN_MS - 1)), NOW), "needs_refresh");
  assert.equal(sessionStatus(withSession(String(NOW + REFRESH_MARGIN_MS)), NOW), "needs_refresh");
  assert.equal(sessionStatus(withSession(String(NOW + REFRESH_MARGIN_MS + 1)), NOW), "valid");
  // Already expired.
  assert.equal(sessionStatus(withSession(String(NOW - 1)), NOW), "needs_refresh");
  assert.equal(sessionStatus(withSession(String(NOW - 1), false), NOW), "signed_out", "expired with no refresh token is over");
  // An unreadable or missing expiry is expired, never valid forever.
  for (const bad of ["NaN", "", "soon", null]) {
    assert.equal(sessionStatus(withSession(bad), NOW), "needs_refresh", String(bad));
    assert.equal(sessionStatus(withSession(bad, false), NOW), "signed_out", String(bad));
  }
  // No access token but a refresh token can recover; nothing at all cannot.
  assert.equal(sessionStatus(withSession(String(NOW + 3_600_000), true, false), NOW), "needs_refresh");
  assert.equal(sessionStatus(memoryStore(), NOW), "signed_out");
});

// ---------------------------------------------------------------------------
// Sign-out and cleanup
// ---------------------------------------------------------------------------

const TOKEN_KEYS = [OIDC_KEYS.accessToken, OIDC_KEYS.expiresAt, OIDC_KEYS.idToken, OIDC_KEYS.refreshToken].sort();
const ATTEMPT_KEYS = [OIDC_KEYS.codeVerifier, OIDC_KEYS.nonce, OIDC_KEYS.state].sort();

test("clearSession drops tokens but leaves an in-flight login attempt for its owner", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  storeTokens(store, { access_token: "a", id_token: "i", refresh_token: "r", expires_in: 3600 }, NOW);
  clearSession(store);
  assert.deepEqual(Object.keys(store.dump()).sort(), ATTEMPT_KEYS);
  assert.equal(sessionStatus(store, NOW), "signed_out");
});

test("regression: a second start-up run that clears the session does not break the first run's nonce check", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  const nonce = store.getItem(OIDC_KEYS.nonce)!;
  // Run 2 (StrictMode) finds no session, its refresh is rejected, it clears the session ...
  clearSession(store);
  // ... while run 1 is finishing the code exchange and checks the ID token's nonce.
  assert.equal(idTokenNonceMatches(store, jwt({ nonce })), true);
});

test("clearLoginAttempt drops only the attempt; clearEverything drops all of it", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  storeTokens(store, { access_token: "a", id_token: "i", refresh_token: "r", expires_in: 3600 }, NOW);
  assert.equal(Object.keys(store.dump()).length, 7);
  clearLoginAttempt(store);
  assert.deepEqual(Object.keys(store.dump()).sort(), TOKEN_KEYS);

  await createLoginRequest(store, CONFIG);
  clearEverything(store);
  assert.deepEqual(store.dump(), {});
});

test("sign-out (clearEverything) covers every key this module writes", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  storeTokens(store, { access_token: "a", id_token: "i", refresh_token: "r", expires_in: 3600 }, NOW);
  assert.deepEqual(Object.keys(store.dump()).sort(), Object.values(OIDC_KEYS).sort());
  clearEverything(store);
  assert.deepEqual(store.dump(), {});
});

test("logout URL names the app client and the registered return address", () => {
  const url = new URL(logoutUrl(CONFIG));
  assert.equal(`${url.origin}${url.pathname}`, `${CONFIG.domain}/logout`);
  assert.equal(url.searchParams.get("client_id"), CONFIG.clientId);
  assert.equal(url.searchParams.get("logout_uri"), CONFIG.logoutUri);
});

test("claimCallback: only the first of two start-up runs gets the authorization response", async () => {
  const store = memoryStore();
  await createLoginRequest(store, CONFIG);
  const state = store.getItem(OIDC_KEYS.state)!;
  // A shared, mutable location, as the browser has: replacing the URL changes what the next run reads.
  const location = { search: `?code=abc&state=${state}` };
  const replaced: string[] = [];
  const replaceUrl = (path: string) => { replaced.push(path); location.search = ""; };

  const first = claimCallback(store, location, replaceUrl);
  const second = claimCallback(store, location, replaceUrl); // StrictMode's second effect run
  assert.equal(first.kind, "ready");
  assert.deepEqual(second, { kind: "none" }, "the second run must not process the same code");
  assert.deepEqual(replaced, ["/"], "the address bar is cleaned exactly once");
  // The stored attempt is untouched by claiming, so the first run can still finish its nonce check.
  assert.ok(store.getItem(OIDC_KEYS.nonce));
});

test("claimCallback: an error response is also removed from the address bar", () => {
  const location = { search: "?error=access_denied" };
  const replaced: string[] = [];
  const result = claimCallback(memoryStore(), location, (path) => { replaced.push(path); location.search = ""; });
  assert.equal(result.kind, "error");
  assert.deepEqual(replaced, ["/"]);
});

test("claimCallback: a normal page load leaves the address bar alone", () => {
  const replaced: string[] = [];
  assert.deepEqual(claimCallback(memoryStore(), { search: "?pool=abc" }, (path) => { replaced.push(path); }), { kind: "none" });
  assert.deepEqual(replaced, []);
});

test("display name: email first, then name, then username; nothing usable gives null", () => {
  assert.equal(displayNameFromIdToken(jwt({ email: "laolex55@gmail.com", name: "Lao" })), "laolex55@gmail.com");
  assert.equal(displayNameFromIdToken(jwt({ name: "Zoë Ångström" })), "Zoë Ångström");
  assert.equal(displayNameFromIdToken(jwt({ preferred_username: "lao" })), "lao");
  assert.equal(displayNameFromIdToken(jwt({ email: "   ", name: "Lao" })), "Lao", "a blank email is skipped");
  for (const bad of [null, undefined, "", "not-a-jwt", jwt({ sub: "only-a-subject" }), jwt({ email: 5 }), jwt({ email: "x".repeat(300) })]) {
    assert.equal(displayNameFromIdToken(bad), null, String(bad).slice(0, 30));
  }
});
