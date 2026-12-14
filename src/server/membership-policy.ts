import crypto from "node:crypto";
import type { WorldRole } from "./collaboration-security.ts";

/**
 * Who may manage world membership (ONBOARDING_V1_SPEC.md section 3).
 *
 * Membership is not ordinary research writing, so it has its own rule rather
 * than reusing the draft write guard (which also admits experimenters and
 * agents):
 *  - add a member / create an invite: owner or editor;
 *  - grant the owner or agent role: owner only (agents act autonomously, so
 *    granting that role is an owner decision);
 *  - change a role or remove a member: owner only;
 *  - nobody changes their own role or removes themselves;
 *  - the last owner can be neither demoted nor removed.
 */
export const WORLD_ROLES: readonly WorldRole[] = ["owner", "editor", "experimenter", "viewer", "agent"];
const OWNER_ONLY_GRANTS: readonly WorldRole[] = ["owner", "agent"];

export function parseRole(value: unknown): WorldRole | null {
  return typeof value === "string" && (WORLD_ROLES as readonly string[]).includes(value) ? value as WorldRole : null;
}

export type MembershipAction =
  | { kind: "grant"; role: WorldRole }            // add a member or create an invite for this role
  | { kind: "change"; targetRole: WorldRole; newRole: WorldRole; self: boolean; owners: number }
  | { kind: "remove"; targetRole: WorldRole; self: boolean; owners: number };

export type MembershipDecision =
  | { allowed: true }
  | { allowed: false; status: 400 | 403; error: string };

const deny = (status: 400 | 403, error: string): MembershipDecision => ({ allowed: false, status, error });

export function decideMembership(actor: WorldRole | null, action: MembershipAction): MembershipDecision {
  if (actor === null) return deny(403, "world_membership_required");
  if (action.kind === "grant") {
    if (actor !== "owner" && actor !== "editor") return deny(403, "membership_management_requires_owner_or_editor");
    if (OWNER_ONLY_GRANTS.includes(action.role) && actor !== "owner") return deny(403, "only_owner_can_grant_role");
    return { allowed: true };
  }
  if (actor !== "owner") return deny(403, "membership_management_requires_owner");
  if (action.self) return deny(403, action.kind === "change" ? "cannot_change_own_role" : "cannot_remove_own_membership");
  if (action.kind === "change") {
    if (action.targetRole === action.newRole) return deny(400, "role_unchanged");
    if (action.targetRole === "owner" && action.newRole !== "owner" && action.owners <= 1) return deny(403, "cannot_demote_last_owner");
    return { allowed: true };
  }
  if (action.targetRole === "owner" && action.owners <= 1) return deny(403, "cannot_remove_last_owner");
  return { allowed: true };
}

/** Invite lifetime: default 7 days, between 5 minutes and 30 days. */
export const INVITE_TTL_DEFAULT_MS = 7 * 24 * 60 * 60 * 1000;
export const INVITE_TTL_MIN_MS = 5 * 60 * 1000;
export const INVITE_TTL_MAX_MS = 30 * 24 * 60 * 60 * 1000;

export function parseInviteTtl(value: unknown): number | null {
  if (value === undefined || value === null) return INVITE_TTL_DEFAULT_MS;
  const n = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(n) || n < INVITE_TTL_MIN_MS || n > INVITE_TTL_MAX_MS) return null;
  return n;
}

/** Invite tokens are shown once and stored only as a SHA-256 hash, like collaboration tickets. */
export function newInviteToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(24).toString("base64url");
  return { token, tokenHash: hashInviteToken(token) };
}
export function hashInviteToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}
/** A token as issued: 32 base64url characters. Anything else is not looked up. */
export function looksLikeInviteToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{32}$/.test(value);
}

/**
 * A Cognito subject as accepted from an operator adding a member. The app keys
 * users and memberships by subject (users.id = users.subject), so this must be
 * the exact `sub`, not an email address.
 */
export function parseSubject(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s) ? s : null;
}
