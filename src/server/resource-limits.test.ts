import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  clientKeyFor,
  createConnectionGate,
  parseTrustedProxyHops
} from "./connection-limits.ts";
import { WebSocketTicketStore } from "./collaboration-security.ts";

// ---------------------------------------------------------------------------
// Connection gate
// ---------------------------------------------------------------------------

test("gate: a client cannot hold more pending connections than its cap", () => {
  const gate = createConnectionGate({ perClient: 3, total: 100 });
  const slots = [1, 2, 3].map(() => gate.tryAcquire("a"));
  assert.ok(slots.every((slot) => slot !== null));
  assert.equal(gate.tryAcquire("a"), null);
  assert.equal(gate.pendingFor("a"), 3);
  // Another client is unaffected by the first client's flood.
  assert.notEqual(gate.tryAcquire("b"), null);
});

test("gate: the process-wide cap holds across many clients", () => {
  const gate = createConnectionGate({ perClient: 5, total: 4 });
  for (let i = 0; i < 4; i += 1) assert.notEqual(gate.tryAcquire(`c${i}`), null);
  assert.equal(gate.tryAcquire("fresh-client"), null);
  assert.equal(gate.pendingTotal(), 4);
});

test("gate: releasing frees exactly one slot and is idempotent", () => {
  const gate = createConnectionGate({ perClient: 2, total: 10 });
  const first = gate.tryAcquire("a")!;
  gate.tryAcquire("a")!;
  assert.equal(gate.tryAcquire("a"), null);
  first();
  first(); // a second release (close after success) must not free a second slot
  first();
  assert.equal(gate.pendingFor("a"), 1);
  assert.equal(gate.pendingTotal(), 1);
  assert.notEqual(gate.tryAcquire("a"), null);
  assert.equal(gate.tryAcquire("a"), null, "double release must not have created spare capacity");
});

test("gate: counts return to zero and client entries are removed after release", () => {
  const gate = createConnectionGate({ perClient: 3, total: 10 });
  const releases = Array.from({ length: 3 }, () => gate.tryAcquire("a")!);
  for (const release of releases) release();
  assert.equal(gate.pendingFor("a"), 0);
  assert.equal(gate.pendingTotal(), 0);
});

// ---------------------------------------------------------------------------
// Client identification behind a proxy
// ---------------------------------------------------------------------------

test("client key: without a configured proxy the header is ignored", () => {
  assert.equal(clientKeyFor("10.0.0.5", "6.6.6.6", 0), "10.0.0.5");
  assert.equal(clientKeyFor(undefined, undefined, 0), "unknown");
});

test("client key: one trusted proxy uses the last forwarded entry, not a forged first one", () => {
  // The client sent "X-Forwarded-For: 1.1.1.1" itself; the proxy appended the real peer.
  assert.equal(clientKeyFor("127.0.0.1", "1.1.1.1, 203.0.113.9", 1), "203.0.113.9");
  assert.equal(clientKeyFor("127.0.0.1", "203.0.113.9", 1), "203.0.113.9");
});

test("client key: two trusted proxies use the second entry from the right", () => {
  assert.equal(clientKeyFor("127.0.0.1", "forged, 203.0.113.9, 10.1.1.1", 2), "203.0.113.9");
});

test("client key: a header shorter than the proxy count falls back to the socket address", () => {
  assert.equal(clientKeyFor("127.0.0.1", "203.0.113.9", 2), "127.0.0.1");
  assert.equal(clientKeyFor("127.0.0.1", undefined, 1), "127.0.0.1");
  assert.equal(clientKeyFor("127.0.0.1", "", 1), "127.0.0.1");
});

test("client key: an array-valued header is treated as one list", () => {
  assert.equal(clientKeyFor("127.0.0.1", ["1.1.1.1", "203.0.113.9"], 1), "203.0.113.9");
});

test("proxy hops setting: unset is 0, valid integers pass, bad values fail startup", () => {
  assert.equal(parseTrustedProxyHops(undefined), 0);
  assert.equal(parseTrustedProxyHops(""), 0);
  assert.equal(parseTrustedProxyHops("1"), 1);
  for (const bad of ["-1", "1.5", "abc", "6"]) {
    assert.throws(() => parseTrustedProxyHops(bad), /MW_TRUSTED_PROXY_HOPS/, bad);
  }
});

// ---------------------------------------------------------------------------
// Ticket store growth
// ---------------------------------------------------------------------------

test("tickets: expired entries are swept and live ones are kept", () => {
  const store = new WebSocketTicketStore();
  const t0 = 1_000_000;
  const principal = { subject: "s", displayName: "s" };
  const expired = store.issue(principal, "w", "d", 1_000, t0);
  const live = store.issue(principal, "w", "d", 60_000, t0);
  assert.equal(store.size(), 2);
  assert.equal(store.sweepExpired(t0 + 5_000), 1);
  assert.equal(store.size(), 1);
  assert.equal(store.consume(expired.ticket, "w", "d", t0 + 5_001), null);
  assert.deepEqual(store.consume(live.ticket, "w", "d", t0 + 5_001), { subject: "s" });
});

test("tickets: issuing a large number of short-lived tickets does not grow without bound", () => {
  const store = new WebSocketTicketStore();
  const principal = { subject: "s", displayName: "s" };
  const t0 = 2_000_000;
  for (let i = 0; i < 3_000; i += 1) store.issue(principal, "w", "d", 1_000, t0);
  // Everything above has expired by now; the next issue past the threshold sweeps it.
  store.issue(principal, "w", "d", 30_000, t0 + 10_000);
  assert.ok(store.size() <= 2, `expected a swept store, found ${store.size()} entries`);
});

// ---------------------------------------------------------------------------
// Wiring: the limits are actually applied in index.ts (source-level check).
// ---------------------------------------------------------------------------

function upgradeHandlerSource(source: string): string {
  const start = source.indexOf('server.on("upgrade"');
  const end = source.indexOf("wss.on(\"connection\"", start);
  return source.slice(start, end);
}

function auditUpgradeHandler(source: string): string[] {
  const body = upgradeHandlerSource(source);
  const problems: string[] = [];
  if (!body.includes("allowUpgradeAttempt(")) problems.push("upgrade handler has no attempt-rate limit");
  if (!body.includes("pendingConnections.tryAcquire(")) problems.push("upgrade handler has no pending-connection cap");
  if (!/socket\.once\("close", release\)/.test(body)) problems.push("pending slot is not released on raw socket close");
  const connection = source.slice(source.indexOf('wss.on("connection"'));
  if (!connection.includes("releasePending()")) problems.push("connection handler never releases its pending slot");
  return problems;
}

test("upgrade handler applies the attempt limit, the pending cap, and releases on close", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.deepEqual(auditUpgradeHandler(source), []);
  assert.match(source, /allowTicketBySubject\(principal\.subject\)/);
});

test("upgrade audit negative controls", () => {
  const bare = `server.on("upgrade", (request, socket, head) => {\n  wss.handleUpgrade(request, socket, head, () => {});\n});\nwss.on("connection", () => {});`;
  const problems = auditUpgradeHandler(bare).join("\n");
  assert.match(problems, /no attempt-rate limit/);
  assert.match(problems, /no pending-connection cap/);
  assert.match(problems, /not released on raw socket close/);
  assert.match(problems, /never releases/);
});
