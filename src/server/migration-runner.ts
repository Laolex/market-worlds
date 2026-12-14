import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type pg from "pg";
import {
  changedTables,
  diffSnapshots,
  diffToProblems,
  lintMigrationSql,
  sessionChanges,
  sessionState,
  snapshotCatalog,
  type ContainmentProblem,
  type LintProblem
} from "./migration-containment.ts";
import {
  SchemaVerificationUnavailable,
  introspectSchema,
  validateLedgerTable,
  verifyAgainstReplay,
  type SchemaProblem,
  type TableInfo
} from "./schema-verify.ts";

/**
 * Versioned, forward-only SQL migrations.
 *
 * Files live in a directory as `NNNN_name.sql` (four digits, lower-case name),
 * numbered from 0001 with no gaps. Each file runs in its own transaction and is
 * recorded in `schema_migrations` with a checksum of its content. The runner
 * refuses to continue when an applied file has been edited, when the database
 * holds a version this code does not know, or when applied versions are not a
 * contiguous prefix.
 *
 * Baseline verification: migration 1 (the baseline) is idempotent so that an
 * existing database can adopt it, but idempotent SQL cannot tell a compatible
 * existing schema from a drifted one. So, inside the same transaction and before
 * the ledger row is written, the resulting schema is compared with the schema the
 * SQL produces from scratch (see schema-verify.ts). On any difference the
 * transaction is rolled back and nothing is recorded.
 *
 * Locking: a session-level advisory lock serializes runners. Acquisition is
 * bounded by `lockTimeoutMs`. Release is checked: if the unlock cannot be
 * confirmed, the run does not report success, and the connection is marked
 * unsafe. `runMigrationsOnPool` destroys such a connection instead of returning
 * it to the pool. A caller of the low-level `runMigrations` must do the same
 * (`error.connectionUnsafe === true` means: end the connection, never reuse it).
 *
 * Containment (A1.1.3): a migration is meant to change one schema, the target (current_schema()
 * when the run starts). Two layers enforce that: a lexical check that refuses, before anything
 * runs, any verified migration that is not plain CREATE/ALTER TABLE / CREATE INDEX without
 * qualified names (migration-containment.ts, lintMigrationSql), and a catalog snapshot of
 * everything outside the target schema taken before and after every migration, which refuses any
 * difference whatever the SQL looked like. The replay used for verification is held to the same
 * standard and must reproduce what the real run did. See docs/agents/A1.1-migrations.md for what
 * this does and does not cover.
 *
 * Statements that cannot run inside a transaction (for example CREATE INDEX
 * CONCURRENTLY) are not supported by this runner.
 */
export type Migration = { version: number; name: string; file: string; sql: string; checksum: string };

export type MigrationResult = { applied: string[]; alreadyApplied: string[] };

export type RunOptions = {
  /** Longest wait for the migration lock before failing with `lock_timeout`. Default 30 s. 0 tries once. */
  lockTimeoutMs?: number;
  /** Which migrations get structural verification. Default: only version 1 (the baseline). */
  verifyMigration?: (migration: Migration) => boolean;
  /**
   * Which migrations must pass the lexical check (CREATE TABLE / ALTER TABLE / CREATE INDEX only, no
   * qualified names, no search_path changes) before they run. Default: only version 1. This is the
   * first layer; the catalog-snapshot check below does not depend on it and is not turned off by it.
   */
  lintMigration?: (migration: Migration) => boolean;
  /**
   * Which migrations are checked for effects outside the target schema (catalog snapshots before and
   * after, inside a REPEATABLE READ transaction). Default: every migration. A migration that must
   * legitimately change something outside the target schema (for example CREATE EXTENSION) needs an
   * explicit opt-out here; there is no implicit one.
   */
  containMigration?: (migration: Migration) => boolean;
};

type MigrationErrorExtras = {
  details?: unknown;
  applied?: string[];
  connectionUnsafe?: boolean;
  lockReleaseFailed?: boolean;
  cleanupError?: string;
};

export class MigrationError extends Error {
  readonly code: string;
  /** Structured detail, for example the SchemaProblem list of `schema_incompatible`. */
  details?: unknown;
  /** Migrations committed during this run before the error (they are NOT undone). */
  applied: string[];
  /** True when the connection's state cannot be trusted: end it, do not reuse it or return it to a pool. */
  connectionUnsafe: boolean;
  /** True when the advisory lock could not be confirmed released. */
  lockReleaseFailed: boolean;
  cleanupError?: string;
  constructor(code: string, message: string, extras: MigrationErrorExtras = {}) {
    super(message);
    this.name = "MigrationError";
    this.code = code;
    this.details = extras.details;
    this.applied = extras.applied ?? [];
    this.connectionUnsafe = extras.connectionUnsafe ?? false;
    this.lockReleaseFailed = extras.lockReleaseFailed ?? false;
    this.cleanupError = extras.cleanupError;
  }
}

/** Advisory lock key for migrations. Distinct from the single-instance lock key. */
export const MIGRATION_LOCK_KEY: readonly [number, number] = [0x4d57, 2];
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const LOCK_POLL_INTERVAL_MS = 100;

/**
 * The runner's own bookkeeping table. `CREATE TABLE IF NOT EXISTS` only proves that something with this
 * name exists, so before the ledger is read or written it is validated against LEDGER_EXPECTED
 * (a test proves this description equals what LEDGER_DDL really creates).
 */
export const LEDGER_DDL = `
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`;
const textColumn = (name: string) => ({
  name, type: "text", notNull: true, default: null, identity: "", generated: "", collation: "pg_catalog.default", sequence: null
});
export const LEDGER_EXPECTED: TableInfo = {
  name: "schema_migrations",
  kind: "r",
  persistence: "p",
  isPartition: false,
  partitionKey: null,
  partitionBound: null,
  inheritsFrom: [],
  inheritedBy: [],
  partitionOf: [],
  partitionedInto: [],
  rowSecurity: false,
  forceRowSecurity: false,
  columns: [
    { name: "version", type: "integer", notNull: true, default: null, identity: "", generated: "", collation: null, sequence: null },
    textColumn("name"),
    textColumn("checksum"),
    { name: "applied_at", type: "timestamp with time zone", notNull: true, default: "now()", identity: "", generated: "", collation: null, sequence: null }
  ],
  constraints: [{ type: "p", def: "PRIMARY KEY (version)" }],
  indexes: [{ unique: true, def: "CREATE UNIQUE INDEX ON schema_migrations USING btree (version)" }],
  policies: [],
  triggers: [],
  rules: []
};

const FILE_PATTERN = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

export function checksumOf(sql: string): string {
  // Normalise line endings so a checkout with CRLF does not look like an edit.
  return crypto.createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

export function defaultMigrationsDir(): string {
  return path.join(import.meta.dirname, "migrations");
}

export function loadMigrations(dir: string = defaultMigrationsDir()): Migration[] {
  const entries = fs.readdirSync(dir).filter((entry) => !entry.startsWith("."));
  const migrations: Migration[] = [];
  for (const entry of entries) {
    const match = FILE_PATTERN.exec(entry);
    if (!match) {
      throw new MigrationError("invalid_migration_file", `Unexpected file in migrations directory: ${entry}`);
    }
    const sql = fs.readFileSync(path.join(dir, entry), "utf8");
    if (sql.trim().length === 0) {
      throw new MigrationError("empty_migration", `Migration ${entry} is empty`);
    }
    migrations.push({ version: Number(match[1]), name: match[2]!, file: entry, sql, checksum: checksumOf(sql) });
  }
  migrations.sort((a, b) => a.version - b.version);
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new MigrationError(
        "migration_numbering",
        `Migrations must be numbered 0001.. without gaps or duplicates; found ${migration.file} at position ${index + 1}`
      );
    }
  });
  return migrations;
}

type DbClient = pg.Client | pg.PoolClient;
type AppliedRow = { version: number; name: string; checksum: string };

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rejects option values that would make the lock wait unbounded or the run ambiguous. Runs before any connection is used. */
function validateOptions(options: RunOptions): void {
  const timeout = options.lockTimeoutMs;
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)) {
    throw new MigrationError("invalid_option", `lockTimeoutMs must be a finite number of milliseconds >= 0 (got ${String(timeout)}); an unbounded wait is not allowed`);
  }
  for (const name of ["verifyMigration", "lintMigration", "containMigration"] as const) {
    if (options[name] !== undefined && typeof options[name] !== "function") {
      throw new MigrationError("invalid_option", `${name} must be a function`);
    }
  }
}

async function acquireLock(client: DbClient, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const result = await client.query("SELECT pg_try_advisory_lock($1,$2) AS acquired", [...MIGRATION_LOCK_KEY]);
    if (result.rows[0]?.acquired === true) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new MigrationError(
        "lock_timeout",
        `Could not acquire the migration lock within ${timeoutMs} ms. Another migration run may be in progress; nothing was changed`
      );
    }
    await sleep(Math.min(LOCK_POLL_INTERVAL_MS, remaining));
  }
}

/** Returns null when the unlock is confirmed, otherwise a description of what went wrong. */
async function releaseLock(client: DbClient): Promise<string | null> {
  try {
    const result = await client.query("SELECT pg_advisory_unlock($1,$2) AS released", [...MIGRATION_LOCK_KEY]);
    return result.rows[0]?.released === true
      ? null
      : "pg_advisory_unlock reported that this session did not hold the lock (it was lost during the run)";
  } catch (error) {
    return reasonOf(error);
  }
}

function describeProblems(problems: Array<{ table: string; detail: string }>): string {
  const shown = problems.slice(0, 12).map((problem) => `  - ${problem.table}: ${problem.detail}`);
  if (problems.length > shown.length) shown.push(`  - ... and ${problems.length - shown.length} more`);
  return shown.join("\n");
}

function describeContainment(problems: ContainmentProblem[]): string {
  return describeProblems(problems.map((problem) => ({ table: problem.code, detail: problem.detail })));
}

function describeLint(problems: LintProblem[]): string {
  return describeProblems(problems.map((problem) => ({ table: problem.statement > 0 ? `${problem.code} (statement ${problem.statement})` : problem.code, detail: problem.detail })));
}

type ApplyPolicy = { verify: boolean; lint: boolean; contain: boolean };

async function applyOne(client: DbClient, migration: Migration, policy: ApplyPolicy): Promise<void> {
  // First layer: refuse SQL whose containment cannot be shown, before anything runs.
  if (policy.lint) {
    const lint = lintMigrationSql(migration.sql);
    if (lint.length > 0) {
      throw new MigrationError(
        "unsupported_migration_sql",
        `Migration ${migration.file} was not run: it uses constructs that cannot be shown to stay inside the target schema, and a migration that is verified or contained may only consist of CREATE TABLE, ALTER TABLE, CREATE INDEX and CREATE UNIQUE INDEX statements without schema-qualified names:\n${describeLint(lint)}`,
        { details: lint }
      );
    }
  }
  const snapshots = policy.verify || policy.contain;
  let phase: "execute" | "contain" | "verify" | "record" | "commit" = "execute";
  try {
    // REPEATABLE READ so that two catalog snapshots differ only by this transaction's own changes
    // (another session's concurrent DDL stays invisible).
    await client.query(snapshots ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    let target = "";
    let before: Awaited<ReturnType<typeof snapshotCatalog>> | undefined;
    let sessionBefore: Awaited<ReturnType<typeof sessionState>> | undefined;
    let infoBefore: TableInfo[] = [];
    if (snapshots) {
      const row = (await client.query("SELECT current_schema() AS schema")).rows[0] as { schema: string | null };
      if (!row.schema) throw new SchemaVerificationUnavailable("search_path contains no existing schema, so the target schema cannot be determined");
      target = row.schema;
      sessionBefore = await sessionState(client);
      before = await snapshotCatalog(client);
      if (policy.verify) infoBefore = await introspectSchema(client, target);
    }
    await client.query(migration.sql);
    let changed: string[] = [];
    if (snapshots && before && sessionBefore) {
      phase = "contain";
      const after = await snapshotCatalog(client);
      const violations: ContainmentProblem[] = [
        ...diffToProblems(diffSnapshots(before, after, { ignoreSchemas: [target] }), "outside_effect", `outside the target schema "${target}"`),
        ...sessionChanges(sessionBefore, await sessionState(client))
      ];
      if (violations.length > 0) {
        throw new MigrationError(
          "containment_violation",
          `Migration ${migration.file} affected things outside the target schema "${target}" or changed session state, so it was not committed and no ledger record was written. Everything it did was rolled back:\n${describeContainment(violations)}`,
          { details: violations }
        );
      }
      changed = changedTables(before, after, target);
    }
    if (policy.verify) {
      phase = "verify";
      const { schemaProblems, containmentProblems } = await verifyAgainstReplay(client, migration.sql, { changedTables: changed, before: infoBefore });
      if (containmentProblems.length > 0) {
        throw new MigrationError(
          "containment_violation",
          `Migration ${migration.file} could not be verified faithfully (the replay did not reproduce what the migration did, or escaped its scratch schema), so it was not committed and no ledger record was written:\n${describeContainment(containmentProblems)}`,
          { details: containmentProblems }
        );
      }
      if (schemaProblems.length > 0) {
        throw new MigrationError(
          "schema_incompatible",
          `Migration ${migration.file} did not produce the expected schema, so it was not committed and no ledger record was written. ` +
            `The existing database differs from the baseline in ways this migration does not repair. Fix the differences (or restore from a compatible schema) and run again:\n${describeProblems(schemaProblems)}`,
          { details: schemaProblems }
        );
      }
    }
    phase = "record";
    await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1,$2,$3)", [
      migration.version,
      migration.name,
      migration.checksum
    ]);
    phase = "commit";
    await client.query("COMMIT");
  } catch (error) {
    const rolledBack = await client.query("ROLLBACK").then(() => true, () => false);
    if (error instanceof MigrationError) {
      if (!rolledBack) error.connectionUnsafe = true;
      throw error;
    }
    if (error instanceof SchemaVerificationUnavailable) {
      throw new MigrationError("verification_unavailable", `Migration ${migration.file} was not committed: ${error.message}`, {
        connectionUnsafe: !rolledBack
      });
    }
    if (phase === "commit" && !rolledBack) {
      throw new MigrationError(
        "commit_outcome_unknown",
        `Migration ${migration.file}: the connection failed during COMMIT, so it is not known whether the migration and its ledger record were committed. Check schema_migrations before running again. Cause: ${reasonOf(error)}`,
        { connectionUnsafe: true }
      );
    }
    throw new MigrationError(
      "migration_failed",
      rolledBack
        ? `Migration ${migration.file} failed and was rolled back: ${reasonOf(error)}`
        : `Migration ${migration.file} failed and the rollback could not be confirmed because the connection is unusable (the server discards an uncommitted transaction when the session ends): ${reasonOf(error)}`,
      { connectionUnsafe: !rolledBack }
    );
  }
}

async function applyPending(
  client: DbClient,
  migrations: Migration[],
  policyFor: (migration: Migration) => ApplyPolicy,
  applied: string[]
): Promise<MigrationResult> {
  await client.query(LEDGER_DDL);
  const ledgerProblems = await validateLedgerTable(client, LEDGER_EXPECTED);
  if (ledgerProblems.length > 0) {
    throw new MigrationError(
      "ledger_incompatible",
      "The migration ledger schema_migrations exists but is not the structure this runner relies on, so nothing was read from or written to it and no migration was run. " +
        `Repair or replace the ledger (it is the record of what was applied) and run again:\n${describeProblems(ledgerProblems)}`,
      { details: ledgerProblems }
    );
  }
  const rows = (await client.query<AppliedRow>(
    "SELECT version, name, checksum FROM schema_migrations ORDER BY version"
  )).rows;

  const known = new Map(migrations.map((migration) => [migration.version, migration]));
  rows.forEach((row, index) => {
    if (row.version !== index + 1) {
      throw new MigrationError("applied_not_contiguous", `Applied migrations are not contiguous at version ${row.version}`);
    }
    const migration = known.get(row.version);
    if (!migration) {
      throw new MigrationError(
        "database_ahead_of_code",
        `Database has migration ${row.version} (${row.name}) that this code does not contain`
      );
    }
    if (migration.checksum !== row.checksum) {
      throw new MigrationError(
        "checksum_mismatch",
        `Migration ${migration.file} was changed after it was applied. Add a new migration instead of editing it`
      );
    }
  });

  const result: MigrationResult = {
    applied,
    alreadyApplied: rows.map((row) => `${String(row.version).padStart(4, "0")}_${row.name}`)
  };
  for (const migration of migrations.slice(rows.length)) {
    await applyOne(client, migration, policyFor(migration));
    applied.push(migration.file.replace(/\.sql$/, ""));
  }
  return result;
}

async function runWithLock(
  client: DbClient,
  migrations: Migration[],
  options: RunOptions,
  lastConnectionError: () => Error | undefined
): Promise<MigrationResult> {
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const verifyMigration = options.verifyMigration ?? ((migration: Migration) => migration.version === 1);
  const lintMigration = options.lintMigration ?? ((migration: Migration) => migration.version === 1);
  const containMigration = options.containMigration ?? (() => true);
  const policyFor = (migration: Migration): ApplyPolicy => ({
    verify: verifyMigration(migration),
    lint: lintMigration(migration),
    contain: containMigration(migration)
  });

  try {
    await acquireLock(client, lockTimeoutMs);
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    // The lock query itself failed. The lock may or may not have been taken on a connection that is still
    // alive, so the connection is unsafe: ending it makes the server release any lock it holds.
    const cause = lastConnectionError() ?? error;
    throw new MigrationError("lock_acquire_failed", `Could not acquire the migration lock because the connection failed: ${reasonOf(cause)}`, { connectionUnsafe: true });
  }

  const applied: string[] = [];
  let result: MigrationResult | undefined;
  let failure: unknown;
  let failed = false;
  try {
    result = await applyPending(client, migrations, policyFor, applied);
  } catch (error) {
    failed = true;
    failure = error;
  }

  const unlockProblem = await releaseLock(client);

  if (failed) {
    if (unlockProblem !== null && failure instanceof Error) {
      const annotated = failure as Error & Partial<MigrationErrorExtras>;
      annotated.lockReleaseFailed = true;
      annotated.connectionUnsafe = true;
      annotated.cleanupError = unlockProblem;
    }
    if (failure instanceof MigrationError && failure.applied.length === 0) failure.applied = [...applied];
    throw failure;
  }
  if (unlockProblem !== null) {
    throw new MigrationError(
      "lock_release_failed",
      `${applied.length > 0 ? `Migrations ${applied.join(", ")} were committed and are NOT rolled back` : "The run completed without changing the schema"}, ` +
        `but the migration lock could not be confirmed released: ${unlockProblem}. ` +
        "The database connection must be destroyed, not reused or returned to a pool",
      { connectionUnsafe: true, lockReleaseFailed: true, applied: [...applied], cleanupError: unlockProblem }
    );
  }
  return result!;
}

/**
 * Applies pending migrations. `client` must be a dedicated connection (not a
 * pooled query shortcut) because the advisory lock and transactions are
 * session-scoped. This function never releases or ends the connection; when it
 * throws an error with `connectionUnsafe === true`, the caller must end it.
 *
 * Error precedence: a migration error is never replaced by a cleanup error. If
 * both occur, the migration error is thrown with `lockReleaseFailed` and
 * `cleanupError` set. If the migrations committed and only the unlock failed,
 * `lock_release_failed` is thrown and `applied` lists what was committed.
 */
export async function runMigrations(client: DbClient, migrations: Migration[], options: RunOptions = {}): Promise<MigrationResult> {
  validateOptions(options);
  // A checked-out pooled client has no error listener of its own (pg-pool removes it at checkout). Without
  // one, a connection that drops while the runner is waiting between lock polls would be an unhandled
  // 'error' event and end the process. The failure surfaces on the next query instead.
  let connectionError: Error | undefined;
  const onError = (error: Error) => {
    connectionError = error;
  };
  client.on("error", onError);
  try {
    return await runWithLock(client, migrations, options, () => connectionError);
  } finally {
    client.removeListener("error", onError);
  }
}

/**
 * Checks a connection out of `pool`, runs the migrations, and returns the
 * connection. A connection that is unsafe (lock release unconfirmed, or the
 * rollback could not be confirmed) is destroyed instead of returned.
 */
export async function runMigrationsOnPool(pool: pg.Pool, migrations: Migration[], options: RunOptions = {}): Promise<MigrationResult> {
  validateOptions(options);
  const client = await pool.connect();
  let destroy = false;
  try {
    return await runMigrations(client, migrations, options);
  } catch (error) {
    destroy = (error as Partial<MigrationErrorExtras> | null)?.connectionUnsafe === true;
    throw error;
  } finally {
    client.release(destroy ? true : undefined);
  }
}
