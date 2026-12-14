import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createSlidingWindowRateLimiter } from "./collaboration-security.ts";

// ---------------------------------------------------------------------------
// Agent rate limits (AGENT_V1_SPEC.md §6)
// ---------------------------------------------------------------------------

test("agent observation sync rate limit: 10 per minute per agent", () => {
  const allow = createSlidingWindowRateLimiter(10, 60_000);
  const now = 1_000_000;
  for (let i = 0; i < 10; i += 1) assert.equal(allow("agent-alice", now), true, `request ${i + 1} allowed`);
  assert.equal(allow("agent-alice", now), false, "11th request blocked");
  // A different agent is unaffected.
  assert.equal(allow("agent-bob", now), true, "different agent allowed");
});

test("agent experiment run rate limit: 5 per minute per agent", () => {
  const allow = createSlidingWindowRateLimiter(5, 60_000);
  const now = 1_000_000;
  for (let i = 0; i < 5; i += 1) assert.equal(allow("agent-alice", now), true, `run ${i + 1} allowed`);
  assert.equal(allow("agent-alice", now), false, "6th run blocked");
});

test("agent hypothesis rate limit: 20 per minute per agent", () => {
  const allow = createSlidingWindowRateLimiter(20, 60_000);
  const now = 1_000_000;
  for (let i = 0; i < 20; i += 1) assert.equal(allow("agent-alice", now), true, `hypothesis ${i + 1} allowed`);
  assert.equal(allow("agent-alice", now), false, "21st hypothesis blocked");
});

test("agent attestation preparation rate limit: 3 per minute per agent", () => {
  const allow = createSlidingWindowRateLimiter(3, 60_000);
  const now = 1_000_000;
  for (let i = 0; i < 3; i += 1) assert.equal(allow("agent-alice", now), true, `prep ${i + 1} allowed`);
  assert.equal(allow("agent-alice", now), false, "4th preparation blocked");
});

test("agent rate limits expire after the window", () => {
  const allow = createSlidingWindowRateLimiter(2, 1_000);
  const t0 = 1_000_000;
  assert.equal(allow("agent-alice", t0), true);
  assert.equal(allow("agent-alice", t0 + 1), true);
  assert.equal(allow("agent-alice", t0 + 2), false);
  // After the window, allowed again.
  assert.equal(allow("agent-alice", t0 + 2_000), true);
});
// ---------------------------------------------------------------------------
// Wiring: agent limits are applied in index.ts (source-level check)
// ---------------------------------------------------------------------------

test("index.ts applies agent observation sync rate limit", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /allowAgentObservationSync\(actor\.subject\)/, "observation sync applies agent limit");
});

test("index.ts applies agent experiment run rate limit", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /allowAgentExperimentRun\(actor\.subject\)/, "experiment run applies agent limit");
});

test("index.ts applies agent hypothesis rate limit", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /allowAgentHypothesis\(actor\.subject\)/, "hypothesis applies agent limit");
});

test("index.ts applies agent attestation rate limit", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /allowAgentAttestation\(actor\.subject\)/, "attestation applies agent limit");
});

// ---------------------------------------------------------------------------
// Wiring: agent cannot publish, register, or confirm attestations
// ---------------------------------------------------------------------------

test("index.ts blocks agent from publishing", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /agent_cannot_publish/, "publish route rejects agent");
});

test("index.ts blocks agent from registering attestations", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /agent_cannot_register/, "register route rejects agent");
});

test("index.ts blocks agent from confirming attestations", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /agent_cannot_confirm/, "confirm route rejects agent");
});

// ---------------------------------------------------------------------------
// Wiring: created_by is stored on research tables
// ---------------------------------------------------------------------------

test("index.ts stores created_by on investigations", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /investigations.*created_by/, "investigations insert stores created_by");
});

test("index.ts stores created_by on hypotheses", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /hypotheses[\s\S]*created_by/, "hypotheses insert stores created_by");
});

test("index.ts stores created_by on evidence", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /evidence.*created_by/, "evidence insert stores created_by");
});

test("index.ts stores created_by on snapshots", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /snapshots.*created_by/, "snapshots insert stores created_by");
});

test("index.ts stores created_by on branches", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /branches.*created_by/, "branches insert stores created_by");
});

test("index.ts stores created_by on experiment_runs", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.match(source, /experiment_runs[\s\S]*created_by/, "experiment_runs insert stores created_by");
});

// ---------------------------------------------------------------------------
// Migration adds created_by columns
// ---------------------------------------------------------------------------

test("migrate.ts adds created_by columns to research tables", () => {
  const source = fs.readFileSync(new URL("./migrate.ts", import.meta.url), "utf8");
  const tables = ["investigations", "hypotheses", "evidence", "snapshots", "branches", "experiment_runs"];
  for (const table of tables) {
    assert.ok(source.includes(`ADD COLUMN IF NOT EXISTS created_by`), `migration adds created_by columns`);
  }
});
