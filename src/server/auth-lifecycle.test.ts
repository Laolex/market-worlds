import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair, type JWK } from "jose";
import {
  authenticateHeaders,
  resetJwksCacheForTests,
  verifyAccessToken
} from "./auth.ts";

const CLIENT_ID = "market-worlds-test-client";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Pair = Awaited<ReturnType<typeof generateKeyPair>>;
async function newKey(kid: string): Promise<{ kid: string; privateKey: Pair["privateKey"]; jwk: JWK }> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.alg = "RS256";
  jwk.use = "sig";
  return { kid, privateKey, jwk };
}

/** A local stand-in for the Cognito issuer whose key set and availability the test controls. */
async function startIssuer(initial: JWK[]) {
  let keys = initial;
  let down = false;
  let jwksRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      jwksRequests += 1;
      if (down) {
        res.statusCode = 503;
        res.end("down");
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keys }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    setKeys: (next: JWK[]) => { keys = next; },
    setDown: (value: boolean) => { down = value; },
    jwksRequests: () => jwksRequests,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  };
}

type Claims = { token_use?: string; client_id?: string; sub?: string | null; exp?: string | number; nbf?: string | number; iss?: string };
async function mint(key: { kid: string; privateKey: Pair["privateKey"] }, issuer: string, claims: Claims = {}): Promise<string> {
  const { token_use = "access", client_id = CLIENT_ID, sub = "user-1", exp = "5m", nbf, iss = issuer } = claims;
  const jwt = new SignJWT({ token_use, client_id, username: "someone" })
    .setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setIssuer(iss)
    .setExpirationTime(exp);
  if (sub !== null) jwt.setSubject(sub);
  if (nbf !== undefined) jwt.setNotBefore(nbf);
  return jwt.sign(key.privateKey);
}

function useEnv(vars: Record<string, string | undefined>): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(vars)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

// ---------------------------------------------------------------------------
// Acceptance and rejection of tokens
// ---------------------------------------------------------------------------

test("a valid Cognito-shaped access token is accepted", async () => {
  resetJwksCacheForTests();
  const key = await newKey("k1");
  const issuer = await startIssuer([key.jwk]);
  try {
    const principal = await verifyAccessToken(await mint(key, issuer.issuer), issuer.issuer, CLIENT_ID);
    assert.equal(principal.subject, "user-1");
  } finally {
    await issuer.close();
  }
});

test("tokens that fail any required check are rejected", async () => {
  resetJwksCacheForTests();
  const key = await newKey("k1");
  const other = await newKey("k1"); // same kid, different key material: a forgery
  const issuer = await startIssuer([key.jwk]);
  try {
    const verify = (token: string) => verifyAccessToken(token, issuer.issuer, CLIENT_ID);
    await verify(await mint(key, issuer.issuer)); // control: the same setup accepts a good token

    const cases: Array<[string, Promise<string> | string]> = [
      ["expired", mint(key, issuer.issuer, { exp: "-1s" })],
      ["not yet valid", mint(key, issuer.issuer, { nbf: "10m" })],
      ["wrong issuer", mint(key, issuer.issuer, { iss: "https://other.example" })],
      ["id token used as access token", mint(key, issuer.issuer, { token_use: "id" })],
      ["different app client", mint(key, issuer.issuer, { client_id: "someone-elses-client" })],
      ["missing subject", mint(key, issuer.issuer, { sub: null })],
      ["signed with a different key under a known kid", mint(other, issuer.issuer)],
      ["unsecured alg=none", new UnsecuredJWT({ token_use: "access", client_id: CLIENT_ID, sub: "x" })
        .setIssuer(issuer.issuer).setExpirationTime("5m").encode()],
      ["HS256 with a shared secret", new SignJWT({ token_use: "access", client_id: CLIENT_ID })
        .setProtectedHeader({ alg: "HS256", kid: "k1" }).setIssuer(issuer.issuer).setSubject("x")
        .setExpirationTime("5m").sign(new TextEncoder().encode("a-shared-secret-of-sufficient-length-32b"))],
      ["not a JWT", "this-is-not-a-token"],
      ["empty", ""]
    ];
    for (const [name, token] of cases) {
      await assert.rejects(async () => verify(await token), () => true, `should reject: ${name}`);
    }
  } finally {
    await issuer.close();
  }
});

// ---------------------------------------------------------------------------
// JWKS caching and rotation
// ---------------------------------------------------------------------------

test("the key set is fetched once and reused across many verifications", async () => {
  resetJwksCacheForTests();
  const key = await newKey("k1");
  const issuer = await startIssuer([key.jwk]);
  try {
    for (let i = 0; i < 25; i += 1) {
      await verifyAccessToken(await mint(key, issuer.issuer), issuer.issuer, CLIENT_ID);
    }
    assert.equal(issuer.jwksRequests(), 1, "25 verifications must not make 25 outbound requests");
  } finally {
    await issuer.close();
  }
});

test("forged tokens with unknown key ids cannot make the server hammer the issuer", async () => {
  resetJwksCacheForTests(); // default 30s cooldown
  const real = await newKey("real");
  const attacker = await newKey("attacker");
  const issuer = await startIssuer([real.jwk]);
  try {
    // Before any legitimate traffic: a burst of forgeries costs one initial fetch, not one each.
    for (let i = 0; i < 20; i += 1) {
      const forged = await mint({ kid: `forged-${i}`, privateKey: attacker.privateKey }, issuer.issuer);
      await assert.rejects(() => verifyAccessToken(forged, issuer.issuer, CLIENT_ID));
    }
    assert.equal(issuer.jwksRequests(), 1);
    // After legitimate traffic: still no extra fetches within the cooldown.
    await verifyAccessToken(await mint(real, issuer.issuer), issuer.issuer, CLIENT_ID);
    for (let i = 0; i < 20; i += 1) {
      const forged = await mint({ kid: `more-${i}`, privateKey: attacker.privateKey }, issuer.issuer);
      await assert.rejects(() => verifyAccessToken(forged, issuer.issuer, CLIENT_ID));
    }
    assert.equal(issuer.jwksRequests(), 1);
  } finally {
    await issuer.close();
  }
});

test("key rotation: a token signed with a newly published key is accepted once the cooldown has passed", async () => {
  // The step "inside the cooldown" must land within this window even on a loaded machine,
  // so the window is generous (it was 150 ms and failed under CPU load).
  resetJwksCacheForTests({ cooldownDuration: 2_000, cacheMaxAge: 60_000 });
  const oldKey = await newKey("old");
  const newer = await newKey("new");
  const issuer = await startIssuer([oldKey.jwk]);
  try {
    await verifyAccessToken(await mint(oldKey, issuer.issuer), issuer.issuer, CLIENT_ID);
    issuer.setKeys([oldKey.jwk, newer.jwk]); // issuer publishes the next key
    const fresh = await mint(newer, issuer.issuer);
    // Inside the cooldown the unknown kid is refused and does not trigger a refetch.
    await assert.rejects(() => verifyAccessToken(fresh, issuer.issuer, CLIENT_ID));
    assert.equal(issuer.jwksRequests(), 1);
    await sleep(2_300);
    const principal = await verifyAccessToken(fresh, issuer.issuer, CLIENT_ID);
    assert.equal(principal.subject, "user-1");
    assert.equal(issuer.jwksRequests(), 2);
  } finally {
    await issuer.close();
  }
});

test("key rotation: once the old key is withdrawn and keys are refreshed, tokens signed with it stop verifying", async () => {
  resetJwksCacheForTests({ cooldownDuration: 50, cacheMaxAge: 150 });
  const oldKey = await newKey("old");
  const newer = await newKey("new");
  const issuer = await startIssuer([oldKey.jwk, newer.jwk]);
  try {
    const oldToken = await mint(oldKey, issuer.issuer);
    await verifyAccessToken(oldToken, issuer.issuer, CLIENT_ID);
    issuer.setKeys([newer.jwk]); // the old key is revoked
    await sleep(300); // cache expires, next verification refetches
    await assert.rejects(() => verifyAccessToken(oldToken, issuer.issuer, CLIENT_ID));
    await verifyAccessToken(await mint(newer, issuer.issuer), issuer.issuer, CLIENT_ID);
  } finally {
    await issuer.close();
  }
});

// ---------------------------------------------------------------------------
// Issuer failure
// ---------------------------------------------------------------------------

test("issuer outage: verification fails closed when keys cannot be fetched, and recovers when the issuer returns", async () => {
  resetJwksCacheForTests({ cooldownDuration: 50, cacheMaxAge: 100, timeoutDuration: 500 });
  const key = await newKey("k1");
  const issuer = await startIssuer([key.jwk]);
  try {
    const token = await mint(key, issuer.issuer);
    await verifyAccessToken(token, issuer.issuer, CLIENT_ID);
    issuer.setDown(true);
    await sleep(200); // cached keys expire
    await assert.rejects(() => verifyAccessToken(token, issuer.issuer, CLIENT_ID), "must not accept a token while keys are unobtainable");
    issuer.setDown(false);
    await sleep(100);
    const principal = await verifyAccessToken(token, issuer.issuer, CLIENT_ID);
    assert.equal(principal.subject, "user-1");
  } finally {
    await issuer.close();
  }
});

test("an unreachable issuer rejects promptly instead of hanging the request", async () => {
  resetJwksCacheForTests({ timeoutDuration: 400 });
  const key = await newKey("k1");
  const issuer = await startIssuer([key.jwk]);
  const url = issuer.issuer;
  const token = await mint(key, url);
  await issuer.close(); // nothing is listening any more
  const started = Date.now();
  await assert.rejects(() => verifyAccessToken(token, url, CLIENT_ID));
  assert.ok(Date.now() - started < 3_000, "rejection must be bounded by the fetch timeout");
});

// ---------------------------------------------------------------------------
// Header handling: bearer versus development identity
// ---------------------------------------------------------------------------

test("a bearer token that does not verify never falls back to development identity", async () => {
  resetJwksCacheForTests();
  const key = await newKey("k1");
  const issuer = await startIssuer([key.jwk]);
  const restore = useEnv({
    NODE_ENV: "development", MW_ALLOW_DEV_AUTH: "true",
    OIDC_ISSUER: issuer.issuer, OIDC_AUDIENCE: CLIENT_ID
  });
  try {
    // Control: with no bearer, dev identity works in this configuration.
    const dev = await authenticateHeaders({ "x-mw-dev-user": "dev-user" });
    assert.equal(dev.subject, "dev-user");
    // With an invalid bearer the dev header must be ignored, not used as a fallback.
    await assert.rejects(() => authenticateHeaders({
      authorization: "Bearer not-a-valid-token", "x-mw-dev-user": "dev-user"
    }));
    // A valid bearer wins over the dev header.
    const principal = await authenticateHeaders({
      authorization: `Bearer ${await mint(key, issuer.issuer, { sub: "real-user" })}`, "x-mw-dev-user": "dev-user"
    });
    assert.equal(principal.subject, "real-user");
  } finally {
    restore();
    await issuer.close();
  }
});

test("development identity is refused unless development mode and the explicit flag are both set", async () => {
  resetJwksCacheForTests();
  for (const env of [
    { NODE_ENV: "production", MW_ALLOW_DEV_AUTH: "true" },
    { NODE_ENV: "development", MW_ALLOW_DEV_AUTH: "false" },
    { NODE_ENV: "development", MW_ALLOW_DEV_AUTH: undefined },
    { NODE_ENV: "test", MW_ALLOW_DEV_AUTH: "true" }
  ]) {
    const restore = useEnv({ ...env, OIDC_ISSUER: undefined, OIDC_AUDIENCE: undefined });
    try {
      await assert.rejects(() => authenticateHeaders({ "x-mw-dev-user": "dev-user" }), () => true, JSON.stringify(env));
    } finally {
      restore();
    }
  }
});

test("no credentials at all is refused", async () => {
  resetJwksCacheForTests();
  const restore = useEnv({ NODE_ENV: "production", MW_ALLOW_DEV_AUTH: "false", OIDC_ISSUER: "http://127.0.0.1:9", OIDC_AUDIENCE: CLIENT_ID });
  try {
    await assert.rejects(() => authenticateHeaders({}));
    await assert.rejects(() => authenticateHeaders({ authorization: "Basic abc" }));
  } finally {
    restore();
  }
});
