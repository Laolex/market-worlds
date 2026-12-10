import test from "node:test";
import assert from "node:assert/strict";
import {
  consumeWebSocketTicketMessage,
  createDocumentUpdateQueue,
  createSlidingWindowRateLimiter,
  isValidYjsUpdate,
  isYjsUpdateWithinLimit,
  persistApplyBroadcast,
  replayYjsUpdates,
  roleCanReadDraft,
  roleCanWriteDraft,
  WebSocketTicketStore,
} from "./collaboration-security.ts";
import {
  authenticateHeaders,
  validateAuthConfiguration
} from "./auth.ts";
import * as Y from "yjs";
import http from "node:http";
import {
  generateKeyPair,
  exportJWK,
  SignJWT
} from "jose";

function restoreEnvironment(original: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("WebSocket tickets are bound, expire and are single-use", () => {
  const store = new WebSocketTicketStore();
  const issued = store.issue(
    { subject: "user-1", displayName: "User One" },
    "world-a",
    "world/world-a/draft/shared",
    100,
    1_000
  );
  assert.equal(store.consume(issued.ticket, "world-b", "world/world-a/draft/shared", 1_050), null);
  assert.equal(store.consume(issued.ticket, "world-a", "world/world-a/draft/shared", 1_050)?.subject, "user-1");
  assert.equal(store.consume(issued.ticket, "world-a", "world/world-a/draft/shared", 1_060), null);
});

test("expired tickets cannot be consumed", () => {
  const store = new WebSocketTicketStore();
  const issued = store.issue(
    { subject: "user-1", displayName: "User One" },
    "world-a",
    "world/world-a/draft/shared",
    10,
    1_000
  );
  assert.equal(store.consume(issued.ticket, "world-a", "world/world-a/draft/shared", 1_010), null);
});

test("the first WebSocket message consumes a scoped ticket exactly once", () => {
  const store = new WebSocketTicketStore();
  const issued = store.issue(
    { subject: "user-1", displayName: "User One" },
    "world-a",
    "world/world-a/draft/shared",
    100,
    1_000
  );
  const message = JSON.stringify({ type: "authenticate", ticket: issued.ticket });
  assert.equal(
    consumeWebSocketTicketMessage(message, store, "world-b", "world/world-b/draft/shared", 1_050),
    null
  );
  assert.equal(
    consumeWebSocketTicketMessage(message, store, "world-a", "world/world-a/draft/shared", 1_050)?.subject,
    "user-1"
  );
  assert.equal(
    consumeWebSocketTicketMessage(message, store, "world-a", "world/world-a/draft/shared", 1_050),
    null
  );
  assert.equal(consumeWebSocketTicketMessage("not json", store, "world-a", "world/world-a/draft/shared"), null);
});

test("shared draft access inherits world membership roles", () => {
  for (const role of ["owner", "editor", "experimenter", "agent"] as const) {
    assert.equal(roleCanReadDraft(role), true);
    assert.equal(roleCanWriteDraft(role), true);
  }
  assert.equal(roleCanReadDraft("viewer"), true);
  assert.equal(roleCanWriteDraft("viewer"), false);
  assert.equal(roleCanReadDraft(null), false);
  assert.equal(roleCanWriteDraft(null), false);
});

test("runtime document queue serializes updates across connections", async () => {
  const enqueue = createDocumentUpdateQueue();
  const completed: number[] = [];
  const process = (value: number) => enqueue("world/world-a/draft/shared", async () => {
    await new Promise((resolve) => setTimeout(resolve, value === 1 ? 20 : 1));
    completed.push(value);
  });
  await Promise.all([process(1), process(2)]);
  assert.deepEqual(completed, [1, 2]);

  const otherDocument: number[] = [];
  await Promise.all([
    enqueue("world/world-b/draft/shared", async () => { otherDocument.push(1); }),
    enqueue("world/world-b/draft/shared", async () => { otherDocument.push(2); })
  ]);
  assert.deepEqual(otherDocument, [1, 2]);
});

test("failed persistence neither applies nor broadcasts a Yjs update", async () => {
  const sideEffects: string[] = [];
  await assert.rejects(
    persistApplyBroadcast(
      new Uint8Array([1]),
      async () => { throw new Error("database unavailable"); },
      () => sideEffects.push("apply"),
      () => sideEffects.push("broadcast")
    ),
    /database unavailable/
  );
  assert.deepEqual(sideEffects, []);
});

test("persisted Yjs updates replay into a fresh document", () => {
  const original = new Y.Doc();
  original.getMap("draft").set("hypothesis", "liquidity is improving");
  const update = Y.encodeStateAsUpdate(original);
  const restarted = new Y.Doc();
  replayYjsUpdates(restarted, [update]);
  assert.equal(restarted.getMap("draft").get("hypothesis"), "liquidity is improving");
  original.destroy();
  restarted.destroy();
});

test("queue continues after one update fails", async () => {
  const enqueue = createDocumentUpdateQueue();
  const completed: string[] = [];
  await assert.rejects(enqueue("doc", async () => { throw new Error("failed"); }));
  await enqueue("doc", async () => { completed.push("second"); });
  assert.deepEqual(completed, ["second"]);
});

test("Yjs rate limit enforces a sliding window per identity and document", () => {
  const allow = createSlidingWindowRateLimiter(2, 1_000);
  assert.equal(allow("world-a:user-1", 1_000), true);
  assert.equal(allow("world-a:user-1", 1_100), true);
  assert.equal(allow("world-a:user-1", 1_200), false);
  assert.equal(allow("world-b:user-1", 1_200), true);
  assert.equal(allow("world-a:user-1", 2_100), true);
});

test("read-only viewer and revoked membership cannot write", () => {
  assert.equal(roleCanWriteDraft("viewer"), false);
  assert.equal(roleCanWriteDraft("editor"), true);
});

test("invalid first-message type is rejected", () => {
  const store = new WebSocketTicketStore();
  const issued = store.issue(
    { subject: "user-1", displayName: "User One" },
    "world-a",
    "world/world-a/draft/shared"
  );
  assert.equal(
    consumeWebSocketTicketMessage(
      JSON.stringify({ type: "other", ticket: issued.ticket }),
      store,
      "world-a",
      "world/world-a/draft/shared"
    ),
    null
  );
  assert.equal(store.size(), 1);
});

test("ticket expiration applies to first-message authentication", () => {
  const store = new WebSocketTicketStore();
  const issued = store.issue(
    { subject: "user-1", displayName: "User One" },
    "world-a",
    "world/world-a/draft/shared",
    10,
    1_000
  );
  assert.equal(
    consumeWebSocketTicketMessage(
      JSON.stringify({ type: "authenticate", ticket: issued.ticket }),
      store,
      "world-a",
      "world/world-a/draft/shared",
      1_010
    ),
    null
  );
  assert.equal(store.size(), 0);
});

test("persist, apply and broadcast are ordered", async () => {
  const events: string[] = [];
  await persistApplyBroadcast(
    "update",
    async () => { events.push("persist"); },
    () => events.push("apply"),
    () => events.push("broadcast")
  );
  assert.deepEqual(events, ["persist", "apply", "broadcast"]);
});

test("document queue is keyed by document", async () => {
  const enqueue = createDocumentUpdateQueue();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const events: string[] = [];
  const first = enqueue("doc-a", async () => {
    events.push("a-start");
    await firstGate;
    events.push("a-end");
  });
  const second = enqueue("doc-b", async () => { events.push("b"); });
  await second;
  assert.deepEqual(events, ["a-start", "b"]);
  releaseFirst();
  await first;
  assert.deepEqual(events, ["a-start", "b", "a-end"]);
});

test("production startup rejects development auth and missing OIDC configuration", () => {
  const original = {
    NODE_ENV: process.env.NODE_ENV,
    MW_ALLOW_DEV_AUTH: process.env.MW_ALLOW_DEV_AUTH,
    OIDC_ISSUER: process.env.OIDC_ISSUER,
    OIDC_AUDIENCE: process.env.OIDC_AUDIENCE
  };
  try {
    process.env.NODE_ENV = "production";
    process.env.MW_ALLOW_DEV_AUTH = "true";
    delete process.env.OIDC_ISSUER;
    delete process.env.OIDC_AUDIENCE;
    assert.throws(() => validateAuthConfiguration(), /MW_ALLOW_DEV_AUTH/);

    process.env.MW_ALLOW_DEV_AUTH = "false";
    assert.throws(() => validateAuthConfiguration(), /OIDC_ISSUER/);
  } finally {
    restoreEnvironment(original);
  }
});

test("oversized and malformed Yjs updates are rejected before persistence", () => {
  const oversized = new Uint8Array(65_537);
  assert.equal(isYjsUpdateWithinLimit(oversized), false);
  assert.equal(isYjsUpdateWithinLimit(new Uint8Array(65_536)), true);

  const doc = new Y.Doc();
  const valid = new Y.Doc();
  valid.getMap("draft").set("ok", true);
  const malformed = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(isValidYjsUpdate(doc, Y.encodeStateAsUpdate(valid)), true);
  assert.equal(isValidYjsUpdate(doc, malformed), false);
  doc.destroy();
  valid.destroy();
});

test("controlled issuer verifies valid, rejects expired JWT credentials", async () => {
  const previous = {
    NODE_ENV: process.env.NODE_ENV,
    MW_ALLOW_DEV_AUTH: process.env.MW_ALLOW_DEV_AUTH,
    OIDC_ISSUER: process.env.OIDC_ISSUER,
    OIDC_AUDIENCE: process.env.OIDC_AUDIENCE
  };
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";

  const issuerServer = http.createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => issuerServer.listen(0, "127.0.0.1", resolve));
  const address = issuerServer.address();
  if (!address || typeof address === "string") throw new Error("issuer did not bind");
  const issuer = `http://127.0.0.1:${address.port}`;

  try {
    process.env.NODE_ENV = "production";
    process.env.MW_ALLOW_DEV_AUTH = "false";
    process.env.OIDC_ISSUER = issuer;
    process.env.OIDC_AUDIENCE = "market-worlds-test";

    const valid = await new SignJWT({ name: "Test User", token_use: "access", client_id: "market-worlds-test" })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(issuer)
      .setAudience("market-worlds-test")
      .setSubject("test-user")
      .setExpirationTime("5m")
      .sign(privateKey);
    const principal = await authenticateHeaders({ authorization: `Bearer ${valid}` });
    assert.equal(principal.subject, "test-user");

    const expired = await new SignJWT({ name: "Expired User", token_use: "access", client_id: "market-worlds-test" })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(issuer)
      .setAudience("market-worlds-test")
      .setSubject("expired-user")
      .setExpirationTime("-1s")
      .sign(privateKey);
    await assert.rejects(() =>
      authenticateHeaders({ authorization: `Bearer ${expired}` })
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      issuerServer.close((error) => error ? reject(error) : resolve())
    );
    restoreEnvironment(previous);
  }
});
