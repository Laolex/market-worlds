import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { AuthenticatedRequest } from "./auth.ts";
import {
  createSlidingWindowRateLimiter,
  type WorldRole
} from "./collaboration-security.ts";
import { createWorldAccessGuards, roleAllows } from "./world-access.ts";

const WRITE_ROLES: WorldRole[] = ["owner", "editor", "experimenter", "agent"];
const ALL_ROLES: WorldRole[] = [...WRITE_ROLES, "viewer"];

// ---------------------------------------------------------------------------
// Policy: product.md section 4 permission matrix.
// ---------------------------------------------------------------------------

test("role policy: viewers read but do not write; no membership does neither", () => {
  for (const role of ALL_ROLES) assert.equal(roleAllows("read", role), true, `${role} read`);
  for (const role of WRITE_ROLES) assert.equal(roleAllows("write", role), true, `${role} write`);
  assert.equal(roleAllows("write", "viewer"), false);
  assert.equal(roleAllows("read", null), false);
  assert.equal(roleAllows("write", null), false);
  // An unrecognized role value must be denied, not treated as a member.
  assert.equal(roleAllows("read", "admin" as unknown as WorldRole), false);
  assert.equal(roleAllows("write", "admin" as unknown as WorldRole), false);
});

// ---------------------------------------------------------------------------
// Guards over real HTTP. The app below registers one read route and one write
// route behind the production guards, with a controllable role lookup.
// ---------------------------------------------------------------------------

type Harness = {
  call: (method: "GET" | "POST", path: string, headers?: Record<string, string>) =>
    Promise<{ status: number; body: Record<string, unknown> }>;
  handlerRuns: () => number;
  lookups: () => Array<{ subject: string; worldId: string }>;
  close: () => Promise<void>;
};

async function harness(roles: Record<string, WorldRole | null | "throw">): Promise<Harness> {
  let runs = 0;
  const lookups: Array<{ subject: string; worldId: string }> = [];
  const guards = createWorldAccessGuards(async (principal, worldId) => {
    lookups.push({ subject: principal.subject, worldId });
    const role = roles[principal.subject];
    if (role === "throw") throw new Error("role lookup failed");
    return role ?? null;
  });
  const app = express();
  // Stand-in for requireAuthenticated: the subject comes from a test header.
  app.use((req, _res, next) => {
    const subject = req.header("x-test-subject");
    if (subject) {
      (req as AuthenticatedRequest).principal = { subject, displayName: subject };
    }
    next();
  });
  app.get("/worlds/:worldId/read", async (req, res) => {
    if (!(await guards.ensureWorldReadAccess(req as AuthenticatedRequest, res, String(req.params.worldId)))) return;
    runs += 1;
    res.json({ ok: true });
  });
  app.post("/worlds/:worldId/write", async (req, res) => {
    if (!(await guards.ensureWorldWriteAccess(req as AuthenticatedRequest, res, String(req.params.worldId)))) return;
    runs += 1;
    res.json({ ok: true });
  });
  app.post("/worlds/:worldId/human-write", async (req, res) => {
    if (!(await guards.ensureHumanWorldWriteAccess(req as AuthenticatedRequest, res, String(req.params.worldId)))) return;
    runs += 1;
    res.json({ ok: true });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    async call(method, path, headers = {}) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
    handlerRuns: () => runs,
    lookups: () => lookups,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}

test("read route: every membership role is allowed, including viewer", async () => {
  const h = await harness({ a: "owner", b: "editor", c: "experimenter", d: "agent", e: "viewer" });
  try {
    for (const subject of ["a", "b", "c", "d", "e"]) {
      const result = await h.call("GET", "/worlds/w1/read", { "x-test-subject": subject });
      assert.equal(result.status, 200, `subject ${subject}`);
    }
    assert.equal(h.handlerRuns(), 5);
  } finally {
    await h.close();
  }
});

test("write route: viewer is refused, write roles are allowed", async () => {
  const h = await harness({ a: "owner", b: "editor", c: "experimenter", d: "agent", e: "viewer" });
  try {
    for (const subject of ["a", "b", "c", "d"]) {
      const result = await h.call("POST", "/worlds/w1/write", { "x-test-subject": subject });
      assert.equal(result.status, 200, `subject ${subject}`);
    }
    const viewer = await h.call("POST", "/worlds/w1/write", { "x-test-subject": "e" });
    assert.equal(viewer.status, 403);
    assert.equal(viewer.body.error, "world_write_permission_required");
    assert.equal(h.handlerRuns(), 4, "the viewer's write must not reach the handler");
  } finally {
    await h.close();
  }
});

test("human-only write guard denies the agent membership role", async () => {
  const h = await harness({ owner: "owner", experimenter: "experimenter", agent: "agent", viewer: "viewer" });
  try {
    for (const subject of ["owner", "experimenter"]) {
      assert.equal((await h.call("POST", "/worlds/w1/human-write", { "x-test-subject": subject })).status, 200);
    }
    const agent = await h.call("POST", "/worlds/w1/human-write", { "x-test-subject": "agent" });
    assert.deepEqual({ status: agent.status, body: agent.body }, {
      status: 403,
      body: { error: "human_actor_required" }
    });
    const viewer = await h.call("POST", "/worlds/w1/human-write", { "x-test-subject": "viewer" });
    assert.deepEqual({ status: viewer.status, body: viewer.body }, {
      status: 403,
      body: { error: "world_write_permission_required" }
    });
    assert.equal(h.handlerRuns(), 2);
  } finally {
    await h.close();
  }
});

test("non-members are denied on both read and write and never reach the handler", async () => {
  const h = await harness({ stranger: null });
  try {
    const read = await h.call("GET", "/worlds/w1/read", { "x-test-subject": "stranger" });
    const write = await h.call("POST", "/worlds/w1/write", { "x-test-subject": "stranger" });
    const unknownSubject = await h.call("GET", "/worlds/w1/read", { "x-test-subject": "nobody" });
    for (const result of [read, write, unknownSubject]) {
      assert.equal(result.status, 403);
      assert.equal(result.body.error, "world_membership_required");
    }
    assert.equal(h.handlerRuns(), 0);
  } finally {
    await h.close();
  }
});

test("no principal is a 401 and does not consult role lookup", async () => {
  const h = await harness({ a: "owner" });
  try {
    const read = await h.call("GET", "/worlds/w1/read");
    const write = await h.call("POST", "/worlds/w1/write");
    assert.equal(read.status, 401);
    assert.equal(write.status, 401);
    assert.equal(h.lookups().length, 0);
    assert.equal(h.handlerRuns(), 0);
  } finally {
    await h.close();
  }
});

test("an unrecognized role value fails closed on read and write", async () => {
  const h = await harness({ odd: "admin" as unknown as WorldRole });
  try {
    assert.equal((await h.call("GET", "/worlds/w1/read", { "x-test-subject": "odd" })).status, 403);
    assert.equal((await h.call("POST", "/worlds/w1/write", { "x-test-subject": "odd" })).status, 403);
    assert.equal(h.handlerRuns(), 0);
  } finally {
    await h.close();
  }
});

test("a failing role lookup never grants access", async () => {
  const h = await harness({ flaky: "throw" });
  try {
    const read = await h.call("GET", "/worlds/w1/read", { "x-test-subject": "flaky" }).catch(() => null);
    // Express 5 turns the rejected promise into a 500; a dropped connection is also a denial.
    assert.ok(read === null || read.status >= 500, "a lookup failure must be an error, not a success");
    assert.equal(h.handlerRuns(), 0);
  } finally {
    await h.close();
  }
});

test("the role lookup receives the requested world, so membership is per world", async () => {
  const h = await harness({ a: "viewer" });
  try {
    await h.call("GET", "/worlds/world-x/read", { "x-test-subject": "a" });
    await h.call("GET", "/worlds/world-y/read", { "x-test-subject": "a" });
    assert.deepEqual(h.lookups(), [
      { subject: "a", worldId: "world-x" },
      { subject: "a", worldId: "world-y" }
    ]);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Route audit: the access rule every registered route in index.ts must follow.
// This reads source text, so it proves wiring, not runtime behavior; the guard
// behavior itself is covered above.
// ---------------------------------------------------------------------------

type RouteBlock = { method: string; path: string; body: string };

function extractRoutes(source: string): RouteBlock[] {
  const routePattern = /^\s*app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/gm;
  const starts = [...source.matchAll(routePattern)].map((match) => ({
    method: match[1]!.toUpperCase(),
    path: match[2]!,
    index: match.index!
  }));
  const upgradeIndex = source.indexOf('server.on("upgrade"');
  return starts.map((route, i) => {
    const next = starts[i + 1]?.index ?? Number.POSITIVE_INFINITY;
    const end = Math.min(next, upgradeIndex > route.index ? upgradeIndex : Number.POSITIVE_INFINITY, source.length);
    return { method: route.method, path: route.path, body: source.slice(route.index, end) };
  });
}

// Routes that are public or authenticated-only by design. Anything not listed
// here must be authenticated and use the guard that matches its HTTP method.
const PUBLIC_BY_DESIGN = new Set([
  "GET /api/health",
  "GET /api/worlds",
  "GET /api/market/pools"
]);
const AUTHENTICATED_NO_WORLD = new Set(["GET /api/auth/session"]);
const REJECTED_EXPERIMENT_BYPASSES = new Set([
  "POST /api/snapshots/:snapshotId/branches",
  "POST /api/branches/:branchId/runs"
]);
const TRANSACTION_AUTHORIZED_EXPERIMENT_ROUTES = new Map([
  [
    "POST /api/experiment-approvals/:authorizationId/approve",
    "experimentAuthorizations.approve("
  ],
  [
    "POST /api/experiment-approvals/:authorizationId/execute",
    "experimentAuthorizations.execute("
  ]
]);

function auditRoutes(source: string): string[] {
  const problems: string[] = [];
  const routes = extractRoutes(source);
  for (const route of routes) {
    const id = `${route.method} ${route.path}`;
    const authenticated = route.body.includes("requireAuthenticated");
    const read = route.body.includes("ensureWorldReadAccess(");
    const write = route.body.includes("ensureWorldWriteAccess(") ||
      route.body.includes("ensureHumanWorldWriteAccess(");
    if (PUBLIC_BY_DESIGN.has(id)) continue;
    if (REJECTED_EXPERIMENT_BYPASSES.has(id)) {
      if (!authenticated) problems.push(`${id}: must require authentication`);
      if (!route.body.includes("human_approval_required")) {
        problems.push(`${id}: must reject direct experiment writes`);
      }
      continue;
    }
    const transactionAuthorization = TRANSACTION_AUTHORIZED_EXPERIMENT_ROUTES.get(id);
    if (transactionAuthorization) {
      if (!authenticated) problems.push(`${id}: must require authentication`);
      if (!route.body.includes(transactionAuthorization)) {
        problems.push(`${id}: must use transactional experiment authorization service`);
      }
      continue;
    }
    if (id === "GET /api/verify/:reference") {
      // Public by design, but it calls the shared Devnet RPC, so it must be limited.
      if (!route.body.includes("allowVerifyByClient(") || !route.body.includes("allowVerifyOverall(")) {
        problems.push(`${id}: public route calls the Devnet RPC and has no rate limit`);
      }
      continue;
    }
    if (id === "POST /api/attestations/:id/register") {
      if (!write) problems.push(`${id}: must use ensureWorldWriteAccess`);
      if (!route.body.includes("looksLikeTransactionSignature(") || !route.body.includes("looksLikeWalletAddress(")) {
        problems.push(`${id}: must validate signer and signature formats`);
      }
      continue;
    }
    if (id === "POST /api/investigations/:id/publish") {
      // Publishing is not a draft write: it needs the publish policy, which
      // refuses agents and viewers, rechecked inside the publishing transaction.
      if (!write) problems.push(`${id}: must use ensureWorldWriteAccess`);
      if (!route.body.includes("publishDecision(")) {
        problems.push(`${id}: must apply publishDecision, not draft write access alone`);
      }
      continue;
    }
    if (id === "POST /api/worlds/:worldId/signals/volume") {
      if (authenticated || read || write) continue; // may later be authenticated
      if (!route.body.includes("allowSignalByClient(") || !route.body.includes("allowSignalOverall(")) {
        problems.push(`${id}: public route spends provider quota and has no rate limit`);
      }
      continue;
    }
    if (AUTHENTICATED_NO_WORLD.has(id)) {
      if (!authenticated) problems.push(`${id}: must require authentication`);
      continue;
    }
    if (id === "POST /api/collaboration/:worldId/ticket") {
      if (!authenticated) problems.push(`${id}: must require authentication`);
      if (!route.body.includes("roleCanReadDraft(")) problems.push(`${id}: must check read membership`);
      if (!route.body.includes("allowTicketBySubject(")) problems.push(`${id}: ticket issuance has no rate limit`);
      continue;
    }
    if (!authenticated) problems.push(`${id}: not authenticated and not on the public allowlist`);
    if (route.method === "GET") {
      if (!read) problems.push(`${id}: GET route must use ensureWorldReadAccess`);
      if (write) problems.push(`${id}: GET route must not use the write guard (blocks viewers)`);
    } else {
      if (!write) problems.push(`${id}: ${route.method} route must use ensureWorldWriteAccess`);
      if (read) problems.push(`${id}: ${route.method} route must not use only the read guard`);
    }
  }
  return problems;
}

test("route audit: every route in index.ts follows the access rule", () => {
  const source = ["./index.ts", "./investigation-routes.ts"]
    .map((file) => fs.readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n");
  const routes = extractRoutes(source).map((route) => `${route.method} ${route.path}`);
  // Guard against the extractor silently matching nothing.
  assert.ok(routes.length >= 19, `expected at least 19 routes, found ${routes.length}`);
  for (const expected of [
    "GET /api/branches/:branchId/compare",
    "GET /api/worlds/:worldId/investigations",
    "GET /api/investigations/:id",
    "POST /api/investigations/:id/publish",
    "POST /api/worlds/:worldId/signals/volume",
    "POST /api/collaboration/:worldId/ticket"
  ]) {
    assert.ok(routes.includes(expected), `route not found by audit: ${expected}`);
  }
  assert.deepEqual(auditRoutes(source), []);
});

test("route audit negative controls: it fails on the defects this change fixes", () => {
  const compareUnauthenticated = `app.get("/api/branches/:branchId/compare", async (req, res) => {\n  res.json({});\n});\n`;
  assert.match(auditRoutes(compareUnauthenticated).join("\n"), /compare: not authenticated/);

  const readUsingWriteGuard =
    `app.get("/api/investigations/:id", requireAuthenticated, async (req, res) => {\n` +
    `  if (!(await ensureWorldWriteAccess(req, res, "w"))) return;\n});\n`;
  const readProblems = auditRoutes(readUsingWriteGuard).join("\n");
  assert.match(readProblems, /must use ensureWorldReadAccess/);
  assert.match(readProblems, /must not use the write guard/);

  const writeWithoutGuard =
    `app.post("/api/worlds/:worldId/investigations", requireAuthenticated, async (req, res) => {\n  res.json({});\n});\n`;
  assert.match(auditRoutes(writeWithoutGuard).join("\n"), /must use ensureWorldWriteAccess/);

  const unlimitedTickets =
    `app.post("/api/collaboration/:worldId/ticket", requireAuthenticated, async (req, res) => {\n  roleCanReadDraft(r);\n});\n`;
  assert.match(auditRoutes(unlimitedTickets).join("\n"), /ticket issuance has no rate limit/);

  const unlimitedVerify = `app.get("/api/verify/:reference", async (req, res) => {\n  res.json({});\n});\n`;
  assert.match(auditRoutes(unlimitedVerify).join("\n"), /calls the Devnet RPC and has no rate limit/);

  const unvalidatedRegister =
    `app.post("/api/attestations/:id/register", requireAuthenticated, async (req, res) => {\n  if (!(await ensureWorldWriteAccess(req, res, "w"))) return;\n});\n`;
  assert.match(auditRoutes(unvalidatedRegister).join("\n"), /must validate signer and signature formats/);

  const unlimitedSignal = `app.post("/api/worlds/:worldId/signals/volume", async (req, res) => {\n  res.json({});\n});\n`;
  assert.match(auditRoutes(unlimitedSignal).join("\n"), /no rate limit/);

  const publishWithDraftAccessOnly =
    `app.post("/api/investigations/:id/publish", requireAuthenticated, async (req, res) => {\n  if (!(await ensureWorldWriteAccess(req, res, "w"))) return;\n});\n`;
  assert.match(auditRoutes(publishWithDraftAccessOnly).join("\n"), /must apply publishDecision/);
  const unauditedExperimentExecution =
    `app.post("/api/experiment-approvals/:authorizationId/execute", requireAuthenticated, async (req, res) => {\n  res.json({});\n});\n`;
  assert.match(
    auditRoutes(unauditedExperimentExecution).join("\n"),
    /must use transactional experiment authorization service/
  );
  const newPublicRoute = `app.get("/api/secret", async (req, res) => {\n  res.json({});\n});\n`;
  assert.match(auditRoutes(newPublicRoute).join("\n"), /not on the public allowlist/);
});

// ---------------------------------------------------------------------------
// Rate limiter: bounded memory must not change which requests are allowed.
// ---------------------------------------------------------------------------

test("rate limiter keeps enforcing the limit after sweeping many expired keys", () => {
  const allow = createSlidingWindowRateLimiter(2, 1_000);
  const t0 = 1_000_000;
  assert.equal(allow("client", t0), true);
  assert.equal(allow("client", t0 + 1), true);
  assert.equal(allow("client", t0 + 2), false);
  // Enough distinct keys to cross the sweep threshold; all expire before the next phase.
  for (let i = 0; i < 6_000; i += 1) allow(`flood-${i}`, t0 + 3);
  // Within the window: the blocked client must still be blocked after a sweep ran.
  assert.equal(allow("client", t0 + 500), false);
  // After the window the client is allowed again.
  assert.equal(allow("client", t0 + 2_000), true);
});
