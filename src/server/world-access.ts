import type { Response } from "express";
import type { AuthenticatedPrincipal, AuthenticatedRequest } from "./auth.ts";
import { roleCanReadDraft, roleCanWriteDraft, type WorldRole } from "./collaboration-security.ts";

/**
 * World access policy for HTTP routes (product.md section 4).
 *
 * Reading shared research needs any active membership, viewer included.
 * Changing it needs a write role. These are two separate checks so that a
 * read route can never be made stricter than the policy by reusing a write
 * guard, and a write route can never be loosened by reusing a read guard.
 */
export type WorldAccessLevel = "read" | "write";

export function roleAllows(level: WorldAccessLevel, role: WorldRole | null): boolean {
  return level === "read" ? roleCanReadDraft(role) : roleCanWriteDraft(role);
}

export type WorldRoleLookup = (
  principal: AuthenticatedPrincipal,
  worldId: string
) => Promise<WorldRole | null>;

/**
 * Builds the two guards around a role lookup. Each guard writes the error
 * response itself and returns false when the caller must stop. Fails closed:
 * no principal, no membership, or an unknown role all deny.
 */
export function createWorldAccessGuards(lookupRole: WorldRoleLookup) {
  async function ensure(
    level: WorldAccessLevel,
    req: AuthenticatedRequest,
    res: Response,
    worldId: string,
    humanOnly = false
  ): Promise<boolean> {
    if (!req.principal) {
      res.status(401).json({ error: "authentication_required" });
      return false;
    }
    const role = await lookupRole(req.principal, worldId);
    if (!role || !roleCanReadDraft(role)) {
      res.status(403).json({ error: "world_membership_required" });
      return false;
    }
    if (humanOnly && role === "agent") {
      res.status(403).json({ error: "human_actor_required" });
      return false;
    }
    if (!roleAllows(level, role)) {
      res.status(403).json({ error: "world_write_permission_required" });
      return false;
    }
    return true;
  }
  return {
    ensureWorldReadAccess: (req: AuthenticatedRequest, res: Response, worldId: string) =>
      ensure("read", req, res, worldId),
    ensureWorldWriteAccess: (req: AuthenticatedRequest, res: Response, worldId: string) =>
      ensure("write", req, res, worldId),
    ensureHumanWorldWriteAccess: (
      req: AuthenticatedRequest,
      res: Response,
      worldId: string
    ) => ensure("write", req, res, worldId, true)
  };
}
