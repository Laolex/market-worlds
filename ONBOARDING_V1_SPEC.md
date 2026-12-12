# Onboarding Capability — Market Worlds V1

**Document:** `ONBOARDING_V1_SPEC.md`  
**Status:** Planned for V1 (after basics and foundations are complete)  
**Repo:** `/home/laolex/market-worlds-v1`  
**Relationship to product.md:** Additive to `product.md`. Defines how new users join a world, how the first owner is established, and how membership is managed.

---

## 1. Purpose

A better onboarding process lets an operator bring new researchers into a Market Worlds world without direct database manipulation. It covers:

1. **First owner bootstrap** — how the very first member of a world becomes owner
2. **Invite flow** — how an operator invites a new member by Cognito subject
3. **Invite acceptance** — how the invited user joins and receives a role
4. **Member management** — listing members, changing roles, removing members
5. **UI onboarding screens** — welcome, invite acceptance, member directory

This is explicitly **not** public self-registration. `product.md` §6.9 states: *"Do not enable public self-registration until owner bootstrap and membership provisioning have been deliberately secured."* Self sign-up remains disabled in Cognito (`AllowAdminCreateUserOnly: true`); users are created by an administrator.

---

## 2. Identity and membership model

| Concept | Detail |
|---------|--------|
| User | A row in `users` (id, subject, display_name). Subject is the Cognito `sub`. |
| World membership | A row in `world_members` (world_id, user_id, role). Roles: owner, editor, experimenter, viewer, agent. |
| Invite | A pending membership in `membership_invites` (token, world_id, role, invited_by, expires_at, accepted_at). |
| First owner | Only `MW_BOOTSTRAP_OWNER_SUB` can claim an empty world; only while empty. After that, members are provisioned by an operator. |

An authenticated user with no world membership gets `403 world_membership_required` on all world-scoped routes — no implicit grants, no auto-created membership.

---

## 3. API endpoints

### 3.1 List members
`GET /api/worlds/:worldId/members` — read access  
Returns all members of the world with their user id, subject, display name, role, and created at.

### 3.2 Add / invite a member
`POST /api/worlds/:worldId/members` — write access (owner or editor)  
Body: `{ subject: string, role: WorldRole }`  
Creates the user row if needed and inserts a `world_members` row. Fails if the user is already a member.

### 3.3 Change a member's role
`PATCH /api/worlds/:worldId/members/:userId` — write access (owner only)  
Body: `{ role: WorldRole }`  
Cannot demote the last owner. Cannot change one's own role (self-deprotection).

### 3.4 Remove a member
`DELETE /api/worlds/:worldId/members/:userId` — write access (owner only)  
Cannot remove the last owner. Cannot remove oneself.

### 3.5 Create an invite
`POST /api/worlds/:worldId/invites` — write access (owner or editor)  
Body: `{ role: WorldRole, expiresInMs?: number }`  
Returns a single-use invite token. The token is emailed/copied to the invitee out of band.

### 3.6 Accept an invite
`POST /api/invites/:token/accept` — public (no authentication required)  
Body: `{ subject: string, displayName: string }`  
Validates the token (single-use, not expired), creates/updates the user row, inserts the membership, marks the invite accepted. Returns the world id and role.

---

## 4. Guardrails

- **No implicit membership:** Authentication alone does not grant world access. A user must be a member of `solana-main` (or the target world) to read or write world-scoped resources.
- **Owner protection:** There is always at least one owner. The last owner cannot be removed or demoted.
- **Single-use invites:** An invite token can be accepted exactly once and expires after its TTL (default 7 days).
- **Operator provisioning only:** No public registration endpoint. Users exist in Cognito before they can be invited; the API maps a Cognito `sub` to a local `users` row.
- **Audit trail:** Membership changes are recorded in `world_events` (type `MemberAdded`, `MemberRemoved`, `RoleChanged`) with the actor's subject.

---

## 5. Database changes

New table:

```sql
CREATE TABLE IF NOT EXISTS membership_invites (
  id text PRIMARY KEY,
  world_id text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','editor','experimenter','viewer','agent')),
  invited_by text NOT NULL REFERENCES users(id),
  token text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

No new columns are required on existing tables. The `users` table already stores `subject` (Cognito `sub`) and `display_name`.

---

## 6. UI onboarding screens

### 6.1 Welcome / world selection (first visit)
- Public visitor sees the market canvas (read-only).
- If authenticated but not a member of any world: show "You are not yet a member of a world. Ask an operator to invite you, or enter an invite token."
- Provide an input field to paste an invite token and submit to `/api/invites/:token/accept`.

### 6.2 Member directory (authenticated, any member)
- List current members with roles.
- Owner/editor sees "Invite member" button (opens role + subject input → `POST /api/members`).
- Owner sees role-change and remove controls for other members.

### 6.3 Invite acceptance (public page, `/invite/:token`)
- Form: subject (Cognito sub) + display name.
- Submit to `POST /api/invites/:token/accept`.
- On success: redirect to sign-in, then to the world.

---

## 7. Acceptance criteria (V1)

1. An operator can invite a new member by Cognito subject with a chosen role.
2. The invited user can accept the invite with subject + display name and becomes a member.
3. A member can list all members of their world.
4. An owner can change another member's role (but not their own, and not the last owner's).
5. An owner can remove another member (but not themselves, and not the last owner).
6. A non-member gets `403` on all world-scoped routes.
7. Invite tokens are single-use and expire.
8. All new routes are covered by unit tests and the route audit in `world-access.test.ts`.
9. The build passes and all 150+ tests continue to pass.
