import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import pg from "pg";
import type { AuthenticatedRequest } from "./auth.ts";
import type { WorldRole } from "./collaboration-security.ts";
import { investigationDocumentId, publishDecision, registerInvestigationRoutes } from "./investigation-routes.ts";
import { createWorldAccessGuards } from "./world-access.ts";

// ---------------------------------------------------------------------------
// Pure policy table. Always runs.
// ---------------------------------------------------------------------------
test("publishDecision: agents and viewers never publish, even with an explicit grant", () => {
  for (const grant of [false, true]) {
    assert.deepEqual(publishDecision("agent", grant), { allowed: false, reason: "agent_cannot_publish" });
    assert.deepEqual(publishDecision("viewer", grant), { allowed: false, reason: "publish_permission_required" });
    assert.deepEqual(publishDecision(null, grant), { allowed: false, reason: "world_membership_required" });
    assert.equal(publishDecision("owner", grant).allowed, true);
    assert.equal(publishDecision("editor", grant).allowed, true);
  }
  assert.equal(publishDecision("experimenter", false).allowed, false);
  assert.equal(publishDecision("experimenter", true).allowed, true);
  assert.equal(publishDecision("admin" as unknown as WorldRole, true).allowed, false);
});

// ---------------------------------------------------------------------------
// HTTP tests against the real routes and a real PostgreSQL schema.
//
// Set MW_TEST_DATABASE_URL to a DISPOSABLE database. Each run creates its own
// schema, applies migrate.ts to it, and drops it afterwards. Without the
// variable these tests are skipped (and reported as skipped), not passed.
// ---------------------------------------------------------------------------
const databaseUrl = process.env.MW_TEST_DATABASE_URL;
const skip = databaseUrl ? false : "MW_TEST_DATABASE_URL is not set";

const WORLD = "w-publish";
const schema = `mw_pub_${crypto.randomBytes(5).toString("hex")}`;
const members: Record<string, WorldRole> = {
  owner1: "owner", editor1: "editor", exp1: "experimenter", expGranted: "experimenter",
  agent1: "agent", viewer1: "viewer", revoked1: "editor", racer1: "editor"
};

let pool: pg.Pool;
let server: http.Server;
let baseUrl = "";
// Runs after the first access check passes, before the publishing transaction.
let afterFirstCheck: ((subject: string) => Promise<void>) | null = null;
// Runs right after the publishing transaction has read the caller's publish grant.
let afterGrantRead: (() => Promise<void>) | null = null;

/** The real pool, except that `afterGrantRead` fires after the grant query on a transaction client. */
function poolWithGrantHook(real: pg.Pool): pg.Pool {
  return {
    query: real.query.bind(real),
    connect: async () => {
      const client = await real.connect();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
        const result = await query(...args);
        const text = typeof args[0] === "string" ? args[0] : "";
        if (afterGrantRead && text.includes("FROM document_permissions")) await afterGrantRead();
        return result;
      };
      return client;
    }
  } as unknown as pg.Pool;
}

function scopedUrl(): string {
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

before(async () => {
  if (skip) return;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  execFileSync(process.execPath, ["--import", "tsx", "src/server/migrate.ts"], {
    env: { ...process.env, DATABASE_URL: scopedUrl(), MW_ALLOW_DEV_AUTH: "false" },
    stdio: "pipe"
  });
  pool = new pg.Pool({ connectionString: scopedUrl() });
  for (const id of [WORLD]) {
    await pool.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ($1,$1,'solana','owner1') ON CONFLICT DO NOTHING", [id]);
  }
  for (const subject of [...Object.keys(members), "stranger1"]) {
    await pool.query("INSERT INTO users (id,subject,display_name) VALUES ($1,$1,$1)", [subject]);
  }
  for (const [subject, role] of Object.entries(members)) {
    await pool.query("INSERT INTO world_members (world_id,user_id,role) VALUES ($1,$2,$3)", [WORLD, subject, role]);
  }

  // The production guards, with a role lookup that reads the real membership table.
  const guards = createWorldAccessGuards(async (principal, worldId) => {
    const row = await pool.query("SELECT role FROM world_members WHERE world_id=$1 AND user_id=$2", [worldId, principal.subject]);
    return (row.rows[0]?.role as WorldRole | undefined) ?? null;
  });
  const app = express();
  app.use(express.json());
  // Stand-in for requireAuthenticated: the subject comes from a test header.
  const requireAuthenticated: express.RequestHandler = (req, res, next) => {
    const subject = req.header("x-test-subject");
    if (!subject) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    (req as AuthenticatedRequest).principal = { subject, displayName: subject };
    next();
  };
  registerInvestigationRoutes(app, {
    pool: poolWithGrantHook(pool),
    requireAuthenticated,
    ensureWorldWriteAccess: async (req, res, worldId) => {
      const ok = await guards.ensureWorldWriteAccess(req, res, worldId);
      if (ok && afterFirstCheck) await afterFirstCheck(req.principal!.subject);
      return ok;
    }
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (skip) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
  await pool.end();
});

async function call(path: string, subject: string | null, body: Record<string, unknown> = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(subject ? { "x-test-subject": subject } : {}) },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** An investigation straight in the database, so each test controls exactly what exists. */
async function seedInvestigation(options: { hypothesis?: boolean; evidence?: boolean; status?: string } = {}) {
  const { hypothesis = true, evidence = true, status = "draft" } = options;
  const id = crypto.randomUUID();
  await pool.query(
    "INSERT INTO investigations (id,world_id,pool_address,question,status) VALUES ($1,$2,$3,'why',$4)",
    [id, WORLD, "A".repeat(40), status]
  );
  if (hypothesis) {
    await pool.query(
      "INSERT INTO hypotheses (id,investigation_id,statement,confidence_basis) VALUES ($1,$2,'volume rose','median ratio')",
      [crypto.randomUUID(), id]
    );
  }
  if (evidence) {
    await pool.query(
      "INSERT INTO evidence (id,investigation_id,kind,source,summary,quality) VALUES ($1,$2,'observation','coingecko','pool volume','complete')",
      [crypto.randomUUID(), id]
    );
  }
  return id;
}

async function state(id: string) {
  const row = await pool.query("SELECT status,conclusion,version,published_at FROM investigations WHERE id=$1", [id]);
  return row.rows[0] as { status: string; conclusion: string | null; version: number; published_at: Date | null };
}

const publish = (id: string, subject: string | null) =>
  call(`/api/investigations/${id}/publish`, subject, { conclusion: "Volume spike was real." });

test("agent publication is denied and changes nothing", { skip }, async () => {
  const id = await seedInvestigation();
  const result = await publish(id, "agent1");
  assert.equal(result.status, 403);
  assert.equal(result.body.error, "agent_cannot_publish");
  assert.deepEqual(await state(id), { status: "draft", conclusion: null, version: 1, published_at: null });
});

test("agent publication is denied even with an explicit publish grant", { skip }, async () => {
  const id = await seedInvestigation();
  await pool.query(
    "INSERT INTO document_permissions (world_id,document_id,user_id,permission) VALUES ($1,$2,'agent1','publish')",
    [WORLD, investigationDocumentId(WORLD, id)]
  );
  const result = await publish(id, "agent1");
  assert.equal(result.status, 403);
  assert.equal(result.body.error, "agent_cannot_publish");
  assert.equal((await state(id)).status, "draft");
});

test("agent denial comes before readiness checks, so it reveals nothing about the draft", { skip }, async () => {
  const id = await seedInvestigation({ hypothesis: false, evidence: false });
  const result = await publish(id, "agent1");
  assert.equal(result.status, 403);
  assert.equal(result.body.missing, undefined);
});

test("viewer publication is denied", { skip }, async () => {
  const id = await seedInvestigation();
  const result = await publish(id, "viewer1");
  assert.equal(result.status, 403);
  assert.equal((await state(id)).status, "draft");
});

test("unauthorized users are denied: no credentials, non-member", { skip }, async () => {
  const id = await seedInvestigation();
  assert.equal((await publish(id, null)).status, 401);
  const stranger = await publish(id, "stranger1");
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.error, "world_membership_required");
  assert.equal((await state(id)).status, "draft");
});

test("authorized humans publish: owner and editor", { skip }, async () => {
  for (const subject of ["owner1", "editor1"]) {
    const id = await seedInvestigation();
    const result = await publish(id, subject);
    assert.equal(result.status, 200, subject);
    assert.equal(result.body.investigation.status, "published");
    const after = await state(id);
    assert.equal(after.status, "published");
    assert.equal(after.conclusion, "Volume spike was real.");
    assert.equal(after.version, 2);
    assert.ok(after.published_at);
  }
});

test("experimenter publishes only with an explicit grant for that investigation", { skip }, async () => {
  const id = await seedInvestigation();
  const denied = await publish(id, "exp1");
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "publish_permission_required");

  // A grant for a different investigation does not carry over.
  const other = await seedInvestigation();
  await pool.query(
    "INSERT INTO document_permissions (world_id,document_id,user_id,permission) VALUES ($1,$2,'expGranted','publish')",
    [WORLD, investigationDocumentId(WORLD, other)]
  );
  assert.equal((await publish(id, "expGranted")).status, 403);
  assert.equal((await publish(other, "expGranted")).status, 200);
  assert.equal((await state(id)).status, "draft");
});

test("a read or write grant is not a publish grant", { skip }, async () => {
  const id = await seedInvestigation();
  for (const permission of ["read", "write"]) {
    await pool.query(
      "INSERT INTO document_permissions (world_id,document_id,user_id,permission) VALUES ($1,$2,'exp1',$3)",
      [WORLD, investigationDocumentId(WORLD, id), permission]
    );
  }
  assert.equal((await publish(id, "exp1")).status, 403);
});

test("missing hypothesis, missing evidence, and both are refused", { skip }, async () => {
  const noHypothesis = await seedInvestigation({ hypothesis: false });
  const a = await publish(noHypothesis, "owner1");
  assert.equal(a.status, 422);
  assert.deepEqual(a.body.missing, ["hypothesis"]);

  const noEvidence = await seedInvestigation({ evidence: false });
  const b = await publish(noEvidence, "owner1");
  assert.equal(b.status, 422);
  assert.deepEqual(b.body.missing, ["evidence"]);

  const neither = await seedInvestigation({ hypothesis: false, evidence: false });
  const c = await publish(neither, "owner1");
  assert.equal(c.status, 422);
  assert.deepEqual(c.body.missing, ["hypothesis", "evidence"]);

  for (const id of [noHypothesis, noEvidence, neither]) assert.equal((await state(id)).status, "draft");
});

test("a short conclusion and an unknown investigation are rejected", { skip }, async () => {
  const id = await seedInvestigation();
  const short = await call(`/api/investigations/${id}/publish`, "owner1", { conclusion: "x" });
  assert.equal(short.status, 400);
  const missing = await publish(crypto.randomUUID(), "owner1");
  assert.equal(missing.status, 404);
});

test("duplicate publication is refused and the published record is not overwritten", { skip }, async () => {
  const id = await seedInvestigation();
  assert.equal((await publish(id, "owner1")).status, 200);
  const before = await state(id);
  const again = await call(`/api/investigations/${id}/publish`, "editor1", { conclusion: "A different conclusion." });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "already_published");
  assert.deepEqual(await state(id), before);
});

test("concurrent publication: exactly one request wins", { skip }, async () => {
  const id = await seedInvestigation();
  const results = await Promise.all([publish(id, "owner1"), publish(id, "editor1"), publish(id, "owner1")]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal((await state(id)).version, 2);
});

test("a publish attempt on an already-published investigation by an agent is a 403, not a 409", { skip }, async () => {
  const id = await seedInvestigation({ status: "published" });
  assert.equal((await publish(id, "agent1")).status, 403);
});

test("revoked membership is denied", { skip }, async () => {
  const id = await seedInvestigation();
  await pool.query("DELETE FROM world_members WHERE world_id=$1 AND user_id='revoked1'", [WORLD]);
  const result = await publish(id, "revoked1");
  assert.equal(result.status, 403);
  assert.equal(result.body.error, "world_membership_required");
  assert.equal((await state(id)).status, "draft");
});

test("membership revoked after the first check but before publishing is caught", { skip }, async () => {
  const id = await seedInvestigation();
  afterFirstCheck = async (subject) => {
    if (subject === "racer1") await pool.query("DELETE FROM world_members WHERE world_id=$1 AND user_id='racer1'", [WORLD]);
  };
  try {
    const result = await publish(id, "racer1");
    assert.equal(result.status, 403);
    assert.equal(result.body.error, "world_membership_required");
    assert.equal((await state(id)).status, "draft");
  } finally {
    afterFirstCheck = null;
  }
});

test("a role downgraded to agent after the first check cannot publish", { skip }, async () => {
  const id = await seedInvestigation();
  await pool.query("INSERT INTO users (id,subject,display_name) VALUES ('demoted1','demoted1','demoted1')");
  await pool.query("INSERT INTO world_members (world_id,user_id,role) VALUES ($1,'demoted1','editor')", [WORLD]);
  afterFirstCheck = async (subject) => {
    if (subject === "demoted1") {
      await pool.query("UPDATE world_members SET role='agent' WHERE world_id=$1 AND user_id='demoted1'", [WORLD]);
    }
  };
  try {
    const result = await publish(id, "demoted1");
    assert.equal(result.status, 403);
    assert.equal(result.body.error, "agent_cannot_publish");
    assert.equal((await state(id)).status, "draft");
  } finally {
    afterFirstCheck = null;
  }
});

test("an authorized agent can still create drafts: investigation, hypothesis, evidence", { skip }, async () => {
  const created = await call(`/api/worlds/${WORLD}/investigations`, "agent1", {
    poolAddress: "B".repeat(40),
    question: "What moved this pool?"
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.status, "draft");
  const id = created.body.id as string;

  const hypothesis = await call(`/api/investigations/${id}/hypotheses`, "agent1", {
    statement: "A single wallet drove the volume",
    confidenceBasis: "top-wallet share"
  });
  assert.equal(hypothesis.status, 200);
  const evidence = await call(`/api/investigations/${id}/evidence`, "agent1", {
    source: "coingecko", summary: "hourly volume 4x median"
  });
  assert.equal(evidence.status, 200);

  // The draft is complete, yet the agent still cannot publish it; a human can.
  assert.equal((await publish(id, "agent1")).status, 403);
  assert.equal((await state(id)).status, "draft");
  assert.equal((await publish(id, "owner1")).status, 200);
});

test("viewers and strangers cannot create drafts", { skip }, async () => {
  const body = { poolAddress: "C".repeat(40), question: "Anything?" };
  assert.equal((await call(`/api/worlds/${WORLD}/investigations`, "viewer1", body)).status, 403);
  assert.equal((await call(`/api/worlds/${WORLD}/investigations`, "stranger1", body)).status, 403);
  assert.equal((await call(`/api/worlds/${WORLD}/investigations`, null, body)).status, 401);
});

test("revoking an experimenter's grant cannot slip past a publication that already read it", { skip }, async () => {
  const id = await seedInvestigation();
  const documentId = investigationDocumentId(WORLD, id);
  await pool.query(
    "INSERT INTO document_permissions (world_id,document_id,user_id,permission) VALUES ($1,$2,'expGranted','publish')",
    [WORLD, documentId]
  );
  let revocationFinished = false;
  let revocation: Promise<unknown> = Promise.resolve();
  let finishedWhileTransactionOpen: boolean | null = null;
  afterGrantRead = async () => {
    afterGrantRead = null; // fire once
    // The revoking admin acts now: the publication transaction holds its read of the grant.
    revocation = pool
      .query("DELETE FROM document_permissions WHERE world_id=$1 AND document_id=$2 AND user_id='expGranted' AND permission='publish'", [WORLD, documentId])
      .then(() => { revocationFinished = true; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    finishedWhileTransactionOpen = revocationFinished;
  };
  try {
    const result = await publish(id, "expGranted");
    assert.equal(result.status, 200, "the publication read a valid grant and is allowed to finish");
    assert.equal(finishedWhileTransactionOpen, false, "the revocation must wait for the publishing transaction, not complete inside it");
    await revocation;
    assert.equal(revocationFinished, true, "the revocation completes once the publication has committed");
    assert.equal((await state(id)).status, "published");
    const left = await pool.query("SELECT 1 FROM document_permissions WHERE document_id=$1 AND user_id='expGranted'", [documentId]);
    assert.equal(left.rowCount, 0, "the grant is gone after the revocation");
    // After revocation, a further attempt is denied (here: duplicate guard comes after authorization).
    const again = await publish(id, "expGranted");
    assert.equal(again.status, 403);
    assert.equal(again.body.error, "publish_permission_required");
  } finally {
    afterGrantRead = null;
  }
});
