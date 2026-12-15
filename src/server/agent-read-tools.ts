import { poolAddressValid } from "./investigation-routes.ts";
import { roleAllows } from "./world-access.ts";
import type { WorldRole } from "./collaboration-security.ts";
import type {
  EvidenceRecord,
  HypothesisRecord,
  InvestigationRecord,
  ObservationRecord,
  ResearchReadRepository,
  SnapshotSummaryRecord,
  SnapshotRecord,
  WorldInvestigationRecord
} from "./research-read-service.ts";

export type AgentReadCapability =
  | "market_data.read"
  | "snapshot.read"
  | "investigation.read";

export type AgentReadGrant = {
  id: string;
  agentId: string;
  runId: string;
  delegatedHumanSubject: string;
  worldId: string;
  investigationIds: readonly string[] | null;
  capabilities: readonly AgentReadCapability[];
  expiresAtMs: number;
  revokedAtMs: number | null;
};

export type AgentReadInvocation = {
  grantId: string;
  agentId: string;
  runId: string;
};

export type AgentReadToolErrorCode =
  | "invalid_tool_input"
  | "grant_not_found"
  | "grant_revoked"
  | "grant_expired"
  | "invocation_mismatch"
  | "world_scope_denied"
  | "investigation_scope_denied"
  | "capability_denied"
  | "delegator_membership_required";

export class AgentReadToolError extends Error {
  constructor(readonly code: AgentReadToolErrorCode) {
    super(code);
    this.name = "AgentReadToolError";
  }
}

export type AgentReadToolDependencies = {
  repository: ResearchReadRepository;
  lookupGrant: (grantId: string) => Promise<AgentReadGrant | null>;
  lookupWorldRole: (subject: string, worldId: string) => Promise<WorldRole | null>;
  now?: () => number;
};

export type AgentInvestigationDetail = {
  investigation: InvestigationRecord;
  hypotheses: HypothesisRecord[];
  evidence: EvidenceRecord[];
};

function requireText(value: unknown): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AgentReadToolError("invalid_tool_input");
  }
}

function requireLimit(value: number | undefined, defaultValue: number, max: number): number {
  const limit = value ?? defaultValue;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new AgentReadToolError("invalid_tool_input");
  }
  return limit;
}

export function createAgentReadTools({
  repository,
  lookupGrant,
  lookupWorldRole,
  now = Date.now
}: AgentReadToolDependencies) {
  async function authorize(
    invocation: AgentReadInvocation,
    capability: AgentReadCapability,
    worldId: string,
    investigationId?: string
  ): Promise<AgentReadGrant> {
    requireText(invocation.grantId);
    requireText(invocation.agentId);
    requireText(invocation.runId);
    requireText(worldId);
    if (investigationId !== undefined) requireText(investigationId);

    const grant = await lookupGrant(invocation.grantId);
    if (!grant) throw new AgentReadToolError("grant_not_found");
    if (grant.id !== invocation.grantId) throw new AgentReadToolError("invocation_mismatch");
    if (grant.revokedAtMs !== null) throw new AgentReadToolError("grant_revoked");
    if (!Number.isSafeInteger(grant.expiresAtMs) ||
        grant.expiresAtMs < 0 ||
        grant.expiresAtMs <= now()) {
      throw new AgentReadToolError("grant_expired");
    }
    if (grant.agentId !== invocation.agentId || grant.runId !== invocation.runId) {
      throw new AgentReadToolError("invocation_mismatch");
    }
    if (grant.worldId !== worldId) throw new AgentReadToolError("world_scope_denied");
    if (investigationId !== undefined &&
        grant.investigationIds !== null &&
        !grant.investigationIds.includes(investigationId)) {
      throw new AgentReadToolError("investigation_scope_denied");
    }
    if (!grant.capabilities.includes(capability)) {
      throw new AgentReadToolError("capability_denied");
    }

    const role = await lookupWorldRole(grant.delegatedHumanSubject, worldId);
    if (!roleAllows("read", role)) {
      throw new AgentReadToolError("delegator_membership_required");
    }
    return grant;
  }

  return {
    async listObservations(
      invocation: AgentReadInvocation,
      input: { worldId: string; poolAddress?: string; limit?: number }
    ): Promise<ObservationRecord[]> {
      requireText(input.worldId);
      if (input.poolAddress !== undefined &&
          (typeof input.poolAddress !== "string" || !poolAddressValid(input.poolAddress))) {
        throw new AgentReadToolError("invalid_tool_input");
      }
      const limit = requireLimit(input.limit, 100, 200);
      await authorize(invocation, "market_data.read", input.worldId);
      return repository.listWorldObservations({
        worldId: input.worldId,
        poolAddress: input.poolAddress ?? null,
        limit
      });
    },

    async listSnapshots(
      invocation: AgentReadInvocation,
      input: { worldId: string; limit?: number }
    ): Promise<SnapshotSummaryRecord[]> {
      requireText(input.worldId);
      const limit = requireLimit(input.limit, 50, 100);
      await authorize(invocation, "snapshot.read", input.worldId);
      return repository.listWorldSnapshots(input.worldId, limit);
    },

    async getSnapshot(
      invocation: AgentReadInvocation,
      input: { worldId: string; snapshotId: string }
    ): Promise<SnapshotRecord | null> {
      requireText(input.worldId);
      requireText(input.snapshotId);
      await authorize(invocation, "snapshot.read", input.worldId);
      return repository.getSnapshot(input.worldId, input.snapshotId);
    },

    async listInvestigations(
      invocation: AgentReadInvocation,
      input: { worldId: string }
    ): Promise<WorldInvestigationRecord[]> {
      requireText(input.worldId);
      const grant = await authorize(invocation, "investigation.read", input.worldId);
      return repository.listWorldInvestigations(
        input.worldId,
        grant.investigationIds ?? undefined
      );
    },

    async getInvestigation(
      invocation: AgentReadInvocation,
      input: { worldId: string; investigationId: string }
    ): Promise<AgentInvestigationDetail | null> {
      requireText(input.worldId);
      requireText(input.investigationId);
      await authorize(
        invocation,
        "investigation.read",
        input.worldId,
        input.investigationId
      );
      const investigation = await repository.findInvestigationById(
        input.investigationId,
        input.worldId
      );
      if (!investigation) return null;
      const [hypotheses, evidence] = await Promise.all([
        repository.listHypotheses(input.investigationId),
        repository.listEvidence(input.investigationId)
      ]);
      return { investigation, hypotheses, evidence };
    }
  };
}
