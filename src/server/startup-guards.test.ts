import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  INSTANCE_LOCK_KEY,
  InstanceLockUnavailableError,
  acquireInstanceLock,
  mayBootstrapOwner,
  parseBootstrapOwner,
  type LockConnection
} from "./startup-guards.ts";

/** Fake connection standing in for pg.Client; `locked` simulates another holder. */
function fakeConnection(options: { lockHeldElsewhere?: boolean; queryFails?: boolean } = {}) {
  const listeners: Record<string, Array<(error?: Error) => void>> = { error: [], end: [] };
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  let ended = 0;
  const connection: LockConnection = {
    async connect() { return undefined; },
    async query(text, values) {
      calls.push({ text, values });
      if (options.queryFails) throw new Error("database unavailable");
      return { rows: [{ acquired: !options.lockHeldElsewhere }] };
    },
    on(event, listener) { listeners[event]!.push(listener); return connection; },
    async end() { ended += 1; }
  };
  return {
    connection,
    calls,
    ended: () => ended,
    emit: (event: "error" | "end", error?: Error) => { for (const listener of listeners[event]!) listener(error); }
  };
}

// ---------------------------------------------------------------------------
// Instance lock
// ---------------------------------------------------------------------------

test("instance lock: taken with a non-blocking session lock on the fixed two-part key, connection kept open", async () => {
  const fake = fakeConnection();
  const lock = await acquireInstanceLock(fake.connection, () => assert.fail("must not report loss"));
  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0]!.text, /pg_try_advisory_lock\(\$1, \$2\)/, "must not block waiting for another instance");
  assert.doesNotMatch(fake.calls[0]!.text, /xact/, "a transaction-scoped lock would be released immediately");
  assert.deepEqual(fake.calls[0]!.values, [...INSTANCE_LOCK_KEY]);
  assert.equal(fake.ended(), 0, "the connection holding the lock must stay open");
  await lock.release();
  assert.equal(fake.ended(), 1);
});

test("instance lock: a second instance is refused with a clear error and closes its connection", async () => {
  const fake = fakeConnection({ lockHeldElsewhere: true });
  await assert.rejects(
    () => acquireInstanceLock(fake.connection, () => undefined),
    (error: unknown) => error instanceof InstanceLockUnavailableError && /Only one API instance/.test(error.message)
  );
  assert.equal(fake.ended(), 1);
});

test("instance lock: a database error during acquisition refuses startup rather than skipping the lock", async () => {
  const fake = fakeConnection({ queryFails: true });
  await assert.rejects(() => acquireInstanceLock(fake.connection, () => undefined), /database unavailable/);
  assert.equal(fake.ended(), 1);
});

test("instance lock: losing the connection after acquisition is reported exactly once", async () => {
  const fake = fakeConnection();
  const reasons: string[] = [];
  await acquireInstanceLock(fake.connection, (reason) => reasons.push(reason));
  fake.emit("error", new Error("connection terminated unexpectedly"));
  fake.emit("end");
  fake.emit("end");
  assert.equal(reasons.length, 1);
  assert.match(reasons[0]!, /connection terminated unexpectedly/);
});

test("instance lock: a deliberate release is not reported as a loss", async () => {
  const fake = fakeConnection();
  const reasons: string[] = [];
  const lock = await acquireInstanceLock(fake.connection, (reason) => reasons.push(reason));
  await lock.release();
  fake.emit("end");
  assert.deepEqual(reasons, []);
});

// ---------------------------------------------------------------------------
// Bootstrap owner
// ---------------------------------------------------------------------------

test("bootstrap setting: unset or blank means no automatic owner; malformed values fail startup", () => {
  assert.equal(parseBootstrapOwner(undefined), null);
  assert.equal(parseBootstrapOwner(""), null);
  assert.equal(parseBootstrapOwner("   "), null);
  assert.equal(parseBootstrapOwner(" 74582488-9081-7086-c1d3-4a76170f44ba "), "74582488-9081-7086-c1d3-4a76170f44ba");
  assert.throws(() => parseBootstrapOwner("two subjects"), /MW_BOOTSTRAP_OWNER_SUB/);
  assert.throws(() => parseBootstrapOwner("x".repeat(129)), /MW_BOOTSTRAP_OWNER_SUB/);
});

test("bootstrap decision: only the configured subject, only while the world is empty", () => {
  const owner = "configured-owner";
  assert.equal(mayBootstrapOwner({ worldHasMembers: false, subject: owner, configuredOwner: owner }), true);
  // The defect this replaces: anyone first to an empty world became owner.
  assert.equal(mayBootstrapOwner({ worldHasMembers: false, subject: "first-stranger", configuredOwner: owner }), false);
  assert.equal(mayBootstrapOwner({ worldHasMembers: false, subject: "first-stranger", configuredOwner: null }), false);
  assert.equal(mayBootstrapOwner({ worldHasMembers: false, subject: owner, configuredOwner: null }), false);
  // Once the world has any member, the setting grants nothing more.
  assert.equal(mayBootstrapOwner({ worldHasMembers: true, subject: owner, configuredOwner: owner }), false);
  // Exact match only.
  assert.equal(mayBootstrapOwner({ worldHasMembers: false, subject: `${owner} `, configuredOwner: owner }), false);
  assert.equal(mayBootstrapOwner({ worldHasMembers: false, subject: owner.toUpperCase(), configuredOwner: owner }), false);
});

// ---------------------------------------------------------------------------
// Wiring in index.ts (source-level: proves the guards are used, not runtime behavior)
// ---------------------------------------------------------------------------

test("index.ts takes the instance lock before listening and gates bootstrap on the configured owner", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const start = source.slice(source.indexOf("async function start()"));
  const lockAt = start.indexOf("acquireInstanceLock(");
  const listenAt = start.indexOf("server.listen(");
  assert.ok(lockAt > 0 && listenAt > lockAt, "the lock must be taken before the server listens");
  assert.equal((source.match(/server\.listen\(/g) ?? []).length, 1, "no other code path may start listening");
  assert.match(start, /new pg\.Client\(/, "the lock needs a dedicated connection, not a pooled one");
  assert.match(start, /process\.exit\(1\)/, "losing the lock must stop the process");

  const role = source.slice(source.indexOf("async function worldRoleForPrincipal"), source.indexOf("async function worldRoleForSubject"));
  const insertAt = role.indexOf("INSERT INTO world_members");
  const gateAt = role.indexOf("mayBootstrapOwner(");
  assert.ok(gateAt > 0 && gateAt < insertAt, "the owner insert must sit behind mayBootstrapOwner");
  assert.match(role, /\n\s*if \(mayBootstrapOwner\(\{/, "mayBootstrapOwner must be the entire condition, not one operand");
  // The hardened routes use addMembership() instead of inline INSERT statements.
  assert.ok(source.includes("async function addMembership("), "membership inserts must go through addMembership");
  assert.equal((source.match(/INSERT INTO world_members/g) ?? []).length, 2,
    "two direct INSERTs: one in the bootstrap, one in addMembership() — route handlers must not add more");
  assert.ok(source.includes("inWorldTransaction("), "membership mutations must use inWorldTransaction");
  assert.ok(source.includes("decideMembership("), "membership mutations must use decideMembership");
});
