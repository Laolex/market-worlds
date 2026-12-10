/**
 * Deployment and onboarding guards that must hold before the API serves traffic.
 *
 * 1. Single instance. Collaboration rooms, update queues, tickets, connection
 *    caps and rate limits are all process-local. A second API instance on the
 *    same database would split rooms and multiply every limit without any
 *    error. The API therefore holds a PostgreSQL session advisory lock for its
 *    whole life and refuses to start if another instance holds it. If the
 *    lock's connection is lost the lock is gone, so the process must stop
 *    rather than keep serving without it.
 *
 * 2. Explicit first owner. A world with no members used to make whoever
 *    authenticated first its owner. Now only the subject named in
 *    MW_BOOTSTRAP_OWNER_SUB can become the owner of an empty world, and only
 *    while it is empty. With the setting absent, an empty world grants nobody
 *    anything (fail closed); membership is then provisioned by an operator.
 */

/** Two-integer advisory lock key: "MW" and 1. This key space does not overlap
 *  the single-bigint keys used for per-world bootstrap locks. */
export const INSTANCE_LOCK_KEY: readonly [number, number] = [0x4d57, 1];

export type LockConnection = {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  on(event: "error" | "end", listener: (error?: Error) => void): unknown;
  end(): Promise<void>;
};

export class InstanceLockUnavailableError extends Error {
  constructor() {
    super(
      "Another Market Worlds API instance holds the instance lock on this database. " +
      "Only one API instance may run while collaboration state, tickets and rate limits are process-local."
    );
    this.name = "InstanceLockUnavailableError";
  }
}

/**
 * Takes the instance lock on a dedicated connection and keeps it open.
 * Resolves with a release function. Rejects with InstanceLockUnavailableError
 * when another instance holds it. `onLost` is called once if the connection
 * drops or errors after the lock was taken.
 */
export async function acquireInstanceLock(
  connection: LockConnection,
  onLost: (reason: string) => void
): Promise<{ release: () => Promise<void> }> {
  await connection.connect();
  let released = false;
  let lost = false;
  const lose = (reason: string) => {
    if (released || lost) return;
    lost = true;
    onLost(reason);
  };
  let acquired = false;
  try {
    const result = await connection.query(
      "SELECT pg_try_advisory_lock($1, $2) AS acquired",
      [INSTANCE_LOCK_KEY[0], INSTANCE_LOCK_KEY[1]]
    );
    acquired = result.rows[0]?.acquired === true;
  } catch (error) {
    await connection.end().catch(() => undefined);
    throw error;
  }
  if (!acquired) {
    await connection.end().catch(() => undefined);
    throw new InstanceLockUnavailableError();
  }
  connection.on("error", (error) => lose(`instance lock connection error: ${error?.message ?? "unknown"}`));
  connection.on("end", () => lose("instance lock connection closed"));
  return {
    async release() {
      if (released) return;
      released = true;
      await connection.end().catch(() => undefined);
    }
  };
}

/** Reads MW_BOOTSTRAP_OWNER_SUB. Unset or blank means no automatic owner. */
export function parseBootstrapOwner(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (/\s/.test(trimmed) || trimmed.length > 128) {
    throw new Error("MW_BOOTSTRAP_OWNER_SUB must be a single subject identifier (no spaces, at most 128 characters)");
  }
  return trimmed;
}

/** Whether this authenticated subject may become owner of a world right now. */
export function mayBootstrapOwner(input: {
  worldHasMembers: boolean;
  subject: string;
  configuredOwner: string | null;
}): boolean {
  return !input.worldHasMembers &&
    input.configuredOwner !== null &&
    input.subject === input.configuredOwner;
}
