// World access for ApiNamespace methods: the Auth block replaces the old
// bearer-token OIDC middleware (src/server/auth.ts), and the policy itself
// stays in the pure helpers under src/server.
import {
  ApiError,
  AppSettingErrors,
  getDeploymentType,
  isBlocksError,
  sql,
  type AuthenticatedUser,
  type BlocksContext,
} from 'aws-cdk-blocks';
import { auth, bootstrapOwnerSub, db } from './resources.js';
import { usesLocalDevelopmentOwner } from './deployment-auth.js';
import { mayBootstrapOwner, parseBootstrapOwner } from '../src/server/startup-guards.ts';
import { roleCanReadDraft, type WorldRole } from '../src/server/collaboration-security.ts';
import { roleAllows, type WorldAccessLevel } from '../src/server/world-access.ts';

export type Principal = { subject: string; displayName: string };

const KNOWN_ROLES: readonly WorldRole[] = ['owner', 'editor', 'experimenter', 'viewer', 'agent'];

function claimString(claims: Readonly<Record<string, unknown>> | undefined, name: string): string | undefined {
  const value = claims?.[name];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * The app's principal for a signed-in user. The subject is the provider's raw
 * `sub` (the Cognito sub), which is what existing `users` / `world_members`
 * rows and the bootstrap owner setting hold, not the block's `${issuer}:${sub}`.
 */
export function principalOf(user: AuthenticatedUser): Principal {
  const subject = user.federatedIdentity?.sub ?? user.userSub;
  const displayName =
    claimString(user.claims, 'name') ?? claimString(user.claims, 'preferred_username') ?? subject;
  return { subject, displayName };
}

/**
 * The local stub's 'dev-user' may bootstrap an empty local world. Deployed
 * environments use `bootstrap-owner-sub`; missing or invalid means nobody.
 */
export async function configuredOwner(): Promise<string | null> {
  if (usesLocalDevelopmentOwner(getDeploymentType())) return 'dev-user';
  try {
    const value = await bootstrapOwnerSub.get();
    return parseBootstrapOwner(typeof value === 'string' ? value : String(value));
  } catch (error) {
    if (isBlocksError(error, AppSettingErrors.ParameterNotFound)) return null;
    if (error instanceof Error && error.message.startsWith('MW_BOOTSTRAP_OWNER_SUB')) {
      console.error('bootstrap-owner-sub is not a valid subject; no owner will be bootstrapped');
      return null;
    }
    throw error;
  }
}

export async function worldRoleForSubject(subject: string, worldId: string): Promise<WorldRole | null> {
  const membership = await db.queryOne<{ role: string }>(
    sql`SELECT role FROM world_members WHERE world_id = ${worldId} AND user_id = ${subject}`,
  );
  const role = membership?.role;
  return KNOWN_ROLES.find((knownRole) => knownRole === role) ?? null;
}

/**
 * Port of src/server/index.ts worldRoleForPrincipal: upsert the user row (before
 * any membership insert references it), then, under a per-world advisory lock,
 * bootstrap the configured owner into an empty world.
 */
export async function worldRoleForPrincipal(principal: Principal, worldId: string): Promise<WorldRole | null> {
  const owner = await configuredOwner();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`INSERT INTO users (id, subject, display_name)
          VALUES (${principal.subject}, ${principal.subject}, ${principal.displayName})
          ON CONFLICT (id) DO UPDATE SET subject = EXCLUDED.subject, display_name = EXCLUDED.display_name`,
    );
    await tx.query(sql`SELECT pg_advisory_xact_lock(hashtext(${'world-bootstrap:' + worldId}::text))`);
    const existing = await tx.queryOne(sql`SELECT 1 AS present FROM world_members WHERE world_id = ${worldId} LIMIT 1`);
    if (
      mayBootstrapOwner({
        worldHasMembers: existing !== null,
        subject: principal.subject,
        configuredOwner: owner,
      })
    ) {
      console.log(`Bootstrapping configured owner for empty world ${worldId}`);
      await tx.execute(
        sql`INSERT INTO world_members (world_id, user_id, role)
            VALUES (${worldId}, ${principal.subject}, 'owner')
            ON CONFLICT (world_id, user_id) DO NOTHING`,
      );
    }
  });
  return worldRoleForSubject(principal.subject, worldId);
}

/**
 * Guard for world-scoped API methods. 401 NotAuthenticatedException when
 * signed out; 403 world_membership_required without a readable role; 403
 * world_write_permission_required for a write without a write role.
 */
export async function requireWorldAccess(
  context: BlocksContext,
  worldId: string,
  level: WorldAccessLevel,
): Promise<Principal> {
  const user = await auth.requireAuth(context);
  const principal = principalOf(user);
  const role = await worldRoleForPrincipal(principal, worldId);
  if (!role || !roleCanReadDraft(role)) {
    throw new ApiError('world_membership_required', 403);
  }
  if (!roleAllows(level, role)) {
    throw new ApiError('world_write_permission_required', 403);
  }
  return principal;
}
