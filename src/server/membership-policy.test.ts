import test from "node:test";
import assert from "node:assert/strict";
import {
  INVITE_TTL_DEFAULT_MS,
  INVITE_TTL_MAX_MS,
  INVITE_TTL_MIN_MS,
  decideMembership,
  hashInviteToken,
  looksLikeInviteToken,
  newInviteToken,
  parseInviteTtl,
  parseRole,
  parseSubject,
  type MembershipAction,
} from "./membership-policy.ts";

// ---------------------------------------------------------------------------
// Role and subject parsing
// ---------------------------------------------------------------------------

test("parseRole accepts every known role and rejects anything else", () => {
  for (const role of ["owner", "editor", "experimenter", "viewer", "agent"] as const) {
    assert.equal(parseRole(role), role);
  }
  for (const bad of ["", "admin", "OWNER", "Owner", null, undefined, 42, {}, []]) {
    assert.equal(parseRole(bad), null, JSON.stringify(bad));
  }
});

test("parseSubject accepts Cognito sub formats and rejects emails and garbage", () => {
  for (const good of [
    "74582488-9081-7086-c1d3-4a76170f44ba", // UUID sub
    "us-east-1_abc123:COGNITO",             // Cognito sub with federated provider
    "agent-service-account",                // agent style
    "a",                                    // minimum
    "A".repeat(128),                        // maximum
  ]) {
    assert.ok(parseSubject(good) !== null, `should accept ${good}`);
  }
  for (const bad of [
    "",
    " ",
    "laolex55@gmail.com",   // email is not a subject
    "@cognito",
    "sub with spaces",
    "a".repeat(129),
    null,
    undefined,
    42
  ]) {
    assert.equal(parseSubject(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------------------
// Membership decisions
// ---------------------------------------------------------------------------

const allow = (action: MembershipAction) => ({ actor: "owner" as const, action });
const deny = (actor: "owner" | "editor" | "experimenter" | "viewer" | "agent" | null, action: MembershipAction, expectedError: string) =>
  ({ actor, action, expectedError });

test("grant: owner and editor may add members; only owner may grant owner or agent", () => {
  for (const actor of ["owner", "editor"] as const) {
    assert.equal(decideMembership(actor, { kind: "grant", role: "viewer" }).allowed, true);
    assert.equal(decideMembership(actor, { kind: "grant", role: "editor" }).allowed, true);
  }
  assert.equal(decideMembership("owner", { kind: "grant", role: "owner" }).allowed, true);
  assert.equal(decideMembership("owner", { kind: "grant", role: "agent" }).allowed, true);
  for (const role of ["owner", "agent"] as const) {
    const result = decideMembership("editor", { kind: "grant", role });
    assert.equal(result.allowed, false);
    if (!result.allowed) assert.equal(result.error, "only_owner_can_grant_role");
  }
  for (const actor of ["experimenter", "viewer", "agent", null] as const) {
    const result = decideMembership(actor, { kind: "grant", role: "viewer" });
    assert.equal(result.allowed, false, `${actor} should not grant membership`);
  }
});

test("change: owner only; not to itself; not the last owner; same role is 400", () => {
  const change = (from: string, to: string, self = false, owners = 2) =>
    decideMembership("owner", { kind: "change", targetRole: from as any, newRole: to as any, self, owners });
  assert.equal(change("viewer", "editor").allowed, true);
  assert.equal(change("editor", "owner").allowed, true);
  assert.equal(change("owner", "viewer", false, 2).allowed, true);
  const demoteLast = change("owner", "viewer", false, 1);
  assert.equal(demoteLast.allowed, false);
  if (!demoteLast.allowed) assert.equal(demoteLast.error, "cannot_demote_last_owner");
  const selfChange = change("editor", "viewer", true);
  assert.equal(selfChange.allowed, false);
  if (!selfChange.allowed) assert.equal(selfChange.error, "cannot_change_own_role");
  const unchanged = change("viewer", "viewer");
  assert.equal(unchanged.allowed, false);
  if (!unchanged.allowed) assert.equal(unchanged.status, 400);
  for (const actor of ["editor", "experimenter", "viewer", "agent", null] as const) {
    assert.equal(decideMembership(actor, { kind: "change", targetRole: "viewer", newRole: "editor", self: false, owners: 2 }).allowed, false, `${actor} cannot change roles`);
  }
});

test("remove: owner only; not itself; not the last owner", () => {
  assert.equal(decideMembership("owner", { kind: "remove", targetRole: "editor", self: false, owners: 2 }).allowed, true);
  const removeSelf = decideMembership("owner", { kind: "remove", targetRole: "owner", self: true, owners: 1 });
  assert.equal(removeSelf.allowed, false);
  if (!removeSelf.allowed) assert.equal(removeSelf.error, "cannot_remove_own_membership");
  const removeLast = decideMembership("owner", { kind: "remove", targetRole: "owner", self: false, owners: 1 });
  assert.equal(removeLast.allowed, false);
  if (!removeLast.allowed) assert.equal(removeLast.error, "cannot_remove_last_owner");
  for (const actor of ["editor", "experimenter", "viewer", "agent", null] as const) {
    assert.equal(decideMembership(actor, { kind: "remove", targetRole: "viewer", self: false, owners: 2 }).allowed, false, `${actor} cannot remove members`);
  }
});

// ---------------------------------------------------------------------------
// Invite TTL
// ---------------------------------------------------------------------------

test("parseInviteTtl: default, in-range, and out-of-range", () => {
  assert.equal(parseInviteTtl(undefined), INVITE_TTL_DEFAULT_MS);
  assert.equal(parseInviteTtl(null), INVITE_TTL_DEFAULT_MS);
  assert.equal(parseInviteTtl(INVITE_TTL_MIN_MS), INVITE_TTL_MIN_MS);
  assert.equal(parseInviteTtl(INVITE_TTL_MAX_MS), INVITE_TTL_MAX_MS);
  assert.equal(parseInviteTtl(INVITE_TTL_MIN_MS - 1), null);
  assert.equal(parseInviteTtl(INVITE_TTL_MAX_MS + 1), null);
  assert.equal(parseInviteTtl(0), null);
  assert.equal(parseInviteTtl(-1), null);
  assert.equal(parseInviteTtl(INVITE_TTL_MIN_MS - 0.1), null, "just under the minimum is rejected");
  assert.equal(parseInviteTtl("1000"), null, "strings not accepted");
});

// ---------------------------------------------------------------------------
// Token handling
// ---------------------------------------------------------------------------

test("invite tokens: 32 base64url characters, stored as a SHA-256 hash", () => {
  const { token, tokenHash } = newInviteToken();
  assert.match(token, /^[A-Za-z0-9_-]{32}$/, "token must be 32 base64url characters");
  assert.equal(tokenHash, hashInviteToken(token));
  assert.notEqual(tokenHash, token);
  assert.equal(hashInviteToken(token).length, 64, "hash is a 64-character hex string");
  // Different tokens have different hashes.
  const { token: t2, tokenHash: h2 } = newInviteToken();
  assert.notEqual(token, t2);
  assert.notEqual(tokenHash, h2);
});

test("looksLikeInviteToken: exact format only", () => {
  const { token } = newInviteToken();
  assert.equal(looksLikeInviteToken(token), true);
  assert.equal(looksLikeInviteToken(""), false);
  assert.equal(looksLikeInviteToken("a".repeat(31)), false, "too short");
  assert.equal(looksLikeInviteToken("a".repeat(33)), false, "too long");
  assert.equal(looksLikeInviteToken("a".repeat(32)), true);
  assert.equal(looksLikeInviteToken("x+y/z".padEnd(32, "a")), false, "wrong alphabet");
  assert.equal(looksLikeInviteToken("../api".padEnd(32, "a")), false, "path traversal");
});
