import test from "node:test";
import assert from "node:assert/strict";
import {
  AgentReadToolError,
  createAgentReadTools,
  type AgentReadGrant
} from "./agent-read-tools.ts";
import type {
  ResearchReadRepository,
  WorldInvestigationRecord
} from "./research-read-service.ts";
import type { WorldRole } from "./collaboration-security.ts";

const invocation = {
  grantId: "grant-1",
  agentId: "agent-1",
  runId: "run-1"
};

function grant(overrides: Partial<AgentReadGrant> = {}): AgentReadGrant {
  return {
    id: "grant-1",
    agentId: "agent-1",
    runId: "run-1",
    delegatedHumanSubject: "human-1",
    worldId: "world-1",
    investigationIds: null,
    capabilities: ["market_data.read", "snapshot.read", "investigation.read"],
    expiresAtMs: 10_000,
    revokedAtMs: null,
    ...overrides
  };
}

function worldInvestigation(id: string): WorldInvestigationRecord {
  return {
    id,
    worldId: "world-1",
    poolAddress: "pool-1",
    question: "Research question",
    status: "draft",
    conclusion: null,
    version: 1,
    publishedAt: null,
    createdAt: new Date(0),
    hypotheses: [],
    evidence: [],
    attestation: null
  };
}

function repository(
  overrides: Partial<ResearchReadRepository> = {}
): ResearchReadRepository {
  return {
    listWorldObservations: async () => [],
    listWorldSnapshots: async () => [],
    getSnapshot: async () => null,
    listWorldInvestigations: async () => [],
    findInvestigationById: async () => null,
    listHypotheses: async () => [],
    listEvidence: async () => [],
    ...overrides
  };
}

function tools(options: {
  grant?: AgentReadGrant | null;
  role?: WorldRole | null;
  repository?: ResearchReadRepository;
  now?: () => number;
}) {
  return createAgentReadTools({
    repository: options.repository ?? repository(),
    lookupGrant: async () => options.grant ?? null,
    lookupWorldRole: async () => options.role === undefined ? "viewer" : options.role,
    now: options.now ?? (() => 1_000)
  });
}

async function assertToolError(
  operation: () => Promise<unknown>,
  code: AgentReadToolError["code"]
): Promise<void> {
  await assert.rejects(operation, (error: unknown) =>
    error instanceof AgentReadToolError && error.code === code
  );
}

test("agent membership alone does not authorize an agent read tool", async () => {
  let repositoryCalls = 0;
  const toolSet = tools({
    grant: null,
    role: "agent",
    repository: repository({
      listWorldObservations: async () => {
        repositoryCalls += 1;
        return [];
      }
    })
  });

  await assertToolError(
    () => toolSet.listObservations(invocation, { worldId: "world-1" }),
    "grant_not_found"
  );
  assert.equal(repositoryCalls, 0);
});

test("every agent read tool requires a grant before accessing its repository", async () => {
  let repositoryCalls = 0;
  const recordRepositoryCall = async () => {
    repositoryCalls += 1;
    return [];
  };
  const toolSet = tools({
    grant: null,
    repository: repository({
      listWorldObservations: recordRepositoryCall,
      listWorldSnapshots: recordRepositoryCall,
      getSnapshot: async () => {
        repositoryCalls += 1;
        return null;
      },
      listWorldInvestigations: recordRepositoryCall,
      findInvestigationById: async () => {
        repositoryCalls += 1;
        return null;
      },
      listHypotheses: recordRepositoryCall,
      listEvidence: recordRepositoryCall
    })
  });

  const operations = [
    () => toolSet.listObservations(invocation, { worldId: "world-1" }),
    () => toolSet.listSnapshots(invocation, { worldId: "world-1" }),
    () => toolSet.getSnapshot(invocation, { worldId: "world-1", snapshotId: "snapshot-1" }),
    () => toolSet.listInvestigations(invocation, { worldId: "world-1" }),
    () => toolSet.getInvestigation(invocation, {
      worldId: "world-1",
      investigationId: "investigation-1"
    })
  ];

  for (const operation of operations) {
    await assertToolError(operation, "grant_not_found");
  }
  assert.equal(repositoryCalls, 0);
});

test("a revoked grant is denied before reading data", async () => {
  let repositoryCalls = 0;
  const toolSet = tools({
    grant: grant({ revokedAtMs: 900 }),
    repository: repository({
      listWorldSnapshots: async () => {
        repositoryCalls += 1;
        return [];
      }
    })
  });

  await assertToolError(
    () => toolSet.listSnapshots(invocation, { worldId: "world-1" }),
    "grant_revoked"
  );
  assert.equal(repositoryCalls, 0);
});

test("a grant cannot read a different world", async () => {
  const toolSet = tools({ grant: grant() });

  await assertToolError(
    () => toolSet.listSnapshots(invocation, { worldId: "world-2" }),
    "world_scope_denied"
  );
});

test("a grant must contain the capability for the requested tool", async () => {
  const toolSet = tools({
    grant: grant({ capabilities: ["snapshot.read"] })
  });

  await assertToolError(
    () => toolSet.listObservations(invocation, { worldId: "world-1" }),
    "capability_denied"
  );
});

test("an investigation-scoped grant cannot read another investigation", async () => {
  const toolSet = tools({
    grant: grant({ investigationIds: ["investigation-1"] })
  });

  await assertToolError(
    () => toolSet.getInvestigation(invocation, {
      worldId: "world-1",
      investigationId: "investigation-2"
    }),
    "investigation_scope_denied"
  );
});

test("invocation identity must match the grant", async () => {
  const toolSet = tools({ grant: grant() });

  await assertToolError(
    () => toolSet.listObservations(
      { ...invocation, agentId: "agent-2" },
      { worldId: "world-1" }
    ),
    "invocation_mismatch"
  );
});

test("investigation lists are filtered to the grant scope", async () => {
  let queriedIds: readonly string[] | undefined;
  const toolSet = tools({
    grant: grant({ investigationIds: ["investigation-1"] }),
    repository: repository({
      listWorldInvestigations: async (_worldId, investigationIds) => {
        queriedIds = investigationIds;
        const all = [
          worldInvestigation("investigation-1"),
          worldInvestigation("investigation-2")
        ];
        return investigationIds === undefined
          ? all
          : all.filter((item) => investigationIds.includes(item.id));
      }
    })
  });

  const result = await toolSet.listInvestigations(invocation, { worldId: "world-1" });
  assert.deepEqual(result.map((item) => item.id), ["investigation-1"]);
  assert.deepEqual(queriedIds, ["investigation-1"]);
});

test("each tool call reloads the grant and sees revocation", async () => {
  const activeGrant = grant();
  let lookups = 0;
  const toolSet = createAgentReadTools({
    repository: repository(),
    lookupGrant: async () => {
      lookups += 1;
      return activeGrant;
    },
    lookupWorldRole: async () => "viewer",
    now: () => 1_000
  });

  await toolSet.getSnapshot(invocation, { worldId: "world-1", snapshotId: "snapshot-1" });
  activeGrant.revokedAtMs = 1_100;
  await assertToolError(
    () => toolSet.getSnapshot(invocation, { worldId: "world-1", snapshotId: "snapshot-1" }),
    "grant_revoked"
  );
  assert.equal(lookups, 2);
});

test("delegated user must retain read membership", async () => {
  const toolSet = tools({
    grant: grant(),
    role: null
  });

  await assertToolError(
    () => toolSet.listObservations(invocation, { worldId: "world-1" }),
    "delegator_membership_required"
  );
});

test("read tools reject invalid page limits rather than silently coercing", async () => {
  const toolSet = tools({ grant: grant() });

  await assertToolError(
    () => toolSet.listObservations(invocation, { worldId: "world-1", limit: 201 }),
    "invalid_tool_input"
  );
});
