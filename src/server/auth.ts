import type { NextFunction, Request, Response } from "express";
import type { IncomingHttpHeaders } from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export type AuthenticatedPrincipal = {
  subject: string;
  displayName: string;
  roleHint?: string;
};

export type AuthenticatedRequest = Request & {
  principal?: AuthenticatedPrincipal;
};

export function validateAuthConfiguration(): void {
  const production = process.env.NODE_ENV === "production";
  if (!production) return;
  if (process.env.MW_ALLOW_DEV_AUTH === "true") {
    throw new Error("MW_ALLOW_DEV_AUTH is prohibited in production");
  }
  if (!process.env.OIDC_ISSUER || !process.env.OIDC_AUDIENCE) {
    throw new Error("OIDC_ISSUER and OIDC_AUDIENCE are required in production");
  }
}

export function requireAuthenticated(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  void authenticate(req)
    .then((principal) => {
      req.principal = principal;
      next();
    })
    .catch(() => {
      res.status(401).json({ error: "authentication_required" });
    });
}

// One key set per issuer for the life of the process. jose caches fetched keys
// inside the function it returns, so building a new one per request (as this
// file used to) sent an HTTPS request to the issuer on every authenticated call,
// and let any request carrying an unknown `kid` trigger another.
type JwksOptions = { cooldownDuration?: number; cacheMaxAge?: number; timeoutDuration?: number };
const DEFAULT_JWKS_OPTIONS: Required<JwksOptions> = {
  // After a fetch, an unknown kid does not trigger another fetch for this long.
  // It bounds outbound requests from forged tokens, and means a newly rotated
  // key can be rejected for up to this long if a fetch happened just before.
  cooldownDuration: 30_000,
  cacheMaxAge: 10 * 60_000,
  timeoutDuration: 5_000
};
let jwksOptions = { ...DEFAULT_JWKS_OPTIONS };
const jwksByIssuer = new Map<string, JWTVerifyGetKey>();

function jwksFor(issuer: string): JWTVerifyGetKey {
  const key = issuer.replace(/\/$/, "");
  let jwks = jwksByIssuer.get(key);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${key}/.well-known/jwks.json`), jwksOptions);
    jwksByIssuer.set(key, jwks);
  }
  return jwks;
}

/** Test hook: drop cached key sets and optionally change cache timing. */
export function resetJwksCacheForTests(options: JwksOptions = {}): void {
  jwksByIssuer.clear();
  jwksOptions = { ...DEFAULT_JWKS_OPTIONS, ...options };
}

/**
 * Validates a Cognito access token: signature against the issuer's JWKS (RS256
 * only), issuer, expiry, `token_use=access`, and the app client id. Cognito
 * access tokens carry `client_id`, not `aud`, so the client id is the audience.
 */
export async function verifyAccessToken(
  token: string,
  issuer: string,
  audience: string
): Promise<AuthenticatedPrincipal> {
  const verified = await jwtVerify(token, jwksFor(issuer), { issuer, algorithms: ["RS256"] });
  const payload = verified.payload;
  const subject = typeof payload.sub === "string" ? payload.sub : "";
  if (!subject) throw new Error("missing_subject");
  if (payload.token_use !== "access") throw new Error("invalid_token_type");
  if (payload.client_id !== audience) throw new Error("invalid_client");
  const displayName =
    typeof payload.name === "string"
      ? payload.name
      : typeof payload.preferred_username === "string"
        ? payload.preferred_username
        : subject;
  return { subject, displayName };
}

type HeaderLookup = (name: string) => string | undefined;

async function authenticateWith(
  authorization: string | undefined,
  header: HeaderLookup
): Promise<AuthenticatedPrincipal> {
  const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : null;
  const issuer = process.env.OIDC_ISSUER;
  const audience = process.env.OIDC_AUDIENCE;
  // A presented bearer token is verified or refused; it never falls through to
  // development identity.
  if (bearer && issuer && audience) return verifyAccessToken(bearer, issuer, audience);
  if (process.env.NODE_ENV === "development" && process.env.MW_ALLOW_DEV_AUTH === "true") {
    const subject = header("x-mw-dev-user")?.trim();
    if (!subject) throw new Error("missing_dev_identity");
    return { subject, displayName: header("x-mw-dev-name")?.trim() || subject };
  }
  throw new Error("authentication_not_configured");
}

export async function authenticateHeaders(
  headers: IncomingHttpHeaders
): Promise<AuthenticatedPrincipal> {
  const pick = (name: string): string | undefined => {
    const value = headers[name];
    return typeof value === "string" ? value : undefined;
  };
  return authenticateWith(headers.authorization, pick);
}

async function authenticate(req: AuthenticatedRequest): Promise<AuthenticatedPrincipal> {
  return authenticateWith(req.header("authorization"), (name) => req.header(name));
}
