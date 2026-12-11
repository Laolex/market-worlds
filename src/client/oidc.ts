/**
 * Browser-side OIDC (Cognito managed login, authorization code + PKCE) logic.
 *
 * Everything here is deterministic given its inputs: storage, randomness and
 * hashing are passed in, so the callback checks, token bookkeeping and expiry
 * decisions can be tested without a browser. Network calls stay in main.tsx.
 */
export type OidcConfig = {
  issuer: string;
  domain: string;
  clientId: string;
  redirectUri: string;
  logoutUri: string;
};

export type SessionStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const OIDC_KEYS = {
  accessToken: "mw_oidc_access_token",
  idToken: "mw_oidc_id_token",
  refreshToken: "mw_oidc_refresh_token",
  expiresAt: "mw_oidc_expires_at",
  codeVerifier: "mw_oidc_code_verifier",
  state: "mw_oidc_state",
  nonce: "mw_oidc_nonce"
} as const;

/** Refresh this long before the access token expires. */
export const REFRESH_MARGIN_MS = 30_000;

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomBase64Url(length = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(length)));
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64Url(new Uint8Array(digest));
}

export type LoginDeps = {
  random: () => string;
  sha256Base64Url: (value: string) => Promise<string>;
};
const DEFAULT_DEPS: LoginDeps = { random: () => randomBase64Url(), sha256Base64Url };

/**
 * Starts a login attempt: stores a fresh verifier, state and nonce (replacing
 * any earlier attempt) and returns the authorization URL to navigate to.
 */
export async function createLoginRequest(
  store: SessionStore,
  config: OidcConfig,
  deps: LoginDeps = DEFAULT_DEPS
): Promise<string> {
  const verifier = deps.random();
  const challenge = await deps.sha256Base64Url(verifier);
  const state = deps.random();
  const nonce = deps.random();
  store.setItem(OIDC_KEYS.codeVerifier, verifier);
  store.setItem(OIDC_KEYS.state, state);
  store.setItem(OIDC_KEYS.nonce, nonce);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256"
  });
  return `${config.domain}/oauth2/authorize?${params}`;
}

export type CallbackCheck =
  | { kind: "none" }
  | { kind: "error"; reason: string }
  | { kind: "ready"; code: string; verifier: string };

/**
 * Interprets the current URL's query string as a possible authorization
 * response. A response is accepted only if it carries a code and a `state`
 * equal to the one stored for this browser session, and a stored verifier
 * exists. An authorization-server error response is surfaced, never ignored.
 */
export function readCallback(store: SessionStore, search: string): CallbackCheck {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  const authError = params.get("error");
  if (authError) return { kind: "error", reason: `Cognito returned an error (${authError})` };
  if (!code) return { kind: "none" };
  const returned = params.get("state");
  const expected = store.getItem(OIDC_KEYS.state);
  const verifier = store.getItem(OIDC_KEYS.codeVerifier);
  if (!returned || !expected || returned !== expected || !verifier) {
    return { kind: "error", reason: "Invalid Cognito callback state" };
  }
  return { kind: "ready", code, verifier };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const segment = token.split(".")[1];
  if (!segment) return null;
  try {
    const binary = atob(segment.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * A name to show for the signed-in user: email, then name, then username from
 * the ID token. Display only; the API identifies users by the access token's
 * subject, and this value is never sent to it or used for any decision.
 */
export function displayNameFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== "string") return null;
  const payload = decodeJwtPayload(idToken);
  if (!payload) return null;
  for (const claim of ["email", "name", "preferred_username"]) {
    const value = payload[claim];
    if (typeof value === "string" && value.trim() !== "" && value.length <= 254) return value.trim();
  }
  return null;
}

/**
 * The ID token must be present and carry the nonce this browser session sent.
 * (The token arrives straight from the token endpoint over TLS, so its
 * signature is not re-checked here; the API validates the access token.)
 */
export function idTokenNonceMatches(store: SessionStore, idToken: unknown): boolean {
  const expected = store.getItem(OIDC_KEYS.nonce);
  if (!expected || typeof idToken !== "string") return false;
  const payload = decodeJwtPayload(idToken);
  return payload !== null && payload.nonce === expected;
}

/**
 * Saves tokens from a token-endpoint response. Returns false, and stores
 * nothing, when there is no access token or `expires_in` is not a positive
 * number (an unreadable expiry would otherwise stop refresh from ever running).
 */
export function storeTokens(store: SessionStore, payload: Record<string, unknown>, nowMs: number): boolean {
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  if (!accessToken) return false;
  const expiresIn = typeof payload.expires_in === "number"
    ? payload.expires_in
    : typeof payload.expires_in === "string" && payload.expires_in.trim() !== ""
      ? Number(payload.expires_in)
      : Number.NaN;
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) return false;
  if (typeof payload.id_token === "string") store.setItem(OIDC_KEYS.idToken, payload.id_token);
  // Cognito does not return a new refresh token on refresh; keep the existing one.
  if (typeof payload.refresh_token === "string") store.setItem(OIDC_KEYS.refreshToken, payload.refresh_token);
  store.setItem(OIDC_KEYS.accessToken, accessToken);
  store.setItem(OIDC_KEYS.expiresAt, String(nowMs + expiresIn * 1000));
  return true;
}

/**
 * Takes the authorization response out of the current location exactly once.
 *
 * React StrictMode (and a user double-clicking back) can run the page's start-up
 * effect twice. Both runs would otherwise see the same `?code=` and race: the
 * first exchanges the code and clears the stored nonce while the second, still
 * holding the same URL, fails its exchange or its nonce check and signs the user
 * out. Reading the response and removing it from the address bar in one
 * synchronous step, before any await, means only the first caller gets it.
 */
export function claimCallback(
  store: SessionStore,
  location: { search: string },
  replaceUrl: (path: string) => void
): CallbackCheck {
  const result = readCallback(store, location.search);
  if (result.kind !== "none") replaceUrl(cleanCallbackPath());
  return result;
}

/** Forget a login attempt (verifier, state, nonce), successful or not. */
export function clearLoginAttempt(store: SessionStore): void {
  store.removeItem(OIDC_KEYS.codeVerifier);
  store.removeItem(OIDC_KEYS.state);
  store.removeItem(OIDC_KEYS.nonce);
}

/**
 * Forget the signed-in session's tokens.
 *
 * It deliberately leaves a login attempt (verifier, state, nonce) alone: those
 * belong to whichever run is completing the callback. A second start-up run
 * that finds no session and clears it must not delete the nonce out from under
 * a code exchange that is still in flight. Sign-out clears both explicitly.
 */
export function clearSession(store: SessionStore): void {
  store.removeItem(OIDC_KEYS.accessToken);
  store.removeItem(OIDC_KEYS.idToken);
  store.removeItem(OIDC_KEYS.refreshToken);
  store.removeItem(OIDC_KEYS.expiresAt);
}

/** Sign-out: forget the tokens and any login attempt. */
export function clearEverything(store: SessionStore): void {
  clearSession(store);
  clearLoginAttempt(store);
}

export type SessionStatus = "valid" | "needs_refresh" | "signed_out";

/**
 * Whether the stored session can be used now, must be refreshed first, or is
 * gone. An unreadable expiry counts as expired, never as valid forever.
 */
export function sessionStatus(store: SessionStore, nowMs: number): SessionStatus {
  const access = store.getItem(OIDC_KEYS.accessToken);
  const refresh = store.getItem(OIDC_KEYS.refreshToken);
  const expiresAt = Number(store.getItem(OIDC_KEYS.expiresAt));
  const fresh = Boolean(access) && Number.isFinite(expiresAt) && expiresAt > nowMs + REFRESH_MARGIN_MS;
  if (fresh) return "valid";
  return refresh ? "needs_refresh" : "signed_out";
}

export function logoutUrl(config: OidcConfig): string {
  const params = new URLSearchParams({ client_id: config.clientId, logout_uri: config.logoutUri });
  return `${config.domain}/logout?${params}`;
}

/** The location to show after a callback has been handled, with no code or state left in it. */
export function cleanCallbackPath(): string {
  return "/";
}
