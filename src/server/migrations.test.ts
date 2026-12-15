import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import {
  LEDGER_DDL,
  LEDGER_EXPECTED,
  MIGRATION_LOCK_KEY,
  MigrationError,
  checksumOf,
  loadMigrations,
  runMigrations as runMigrationsStrict,
  runMigrationsOnPool,
  type Migration,
  type RunOptions
} from "./migration-runner.ts";
import { compareSchemas, findIntroducedExtras, introspectSchema, type ColumnInfo, type TableInfo } from "./schema-verify.ts";
import {
  changedTables,
  diffSnapshots,
  lintMigrationSql,
  sessionChanges,
  type CatalogSnapshot
} from "./migration-containment.ts";

// Most tests below exercise the runner's other behaviour with throwaway SQL (SELECT 1/0, pg_sleep, ...) that
// the lexical layer would refuse for version 1. They switch only that layer off; the catalog-snapshot
// containment and the verification stay on. Tests of the lexical layer call runMigrationsStrict.
const runMigrations = (client: pg.Client | pg.PoolClient, migrations: Migration[], options: RunOptions = {}) =>
  runMigrationsStrict(client, migrations, { lintMigration: () => false, ...options });

function dirWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mw-migrations-"));
  for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), sql);
  return dir;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof MigrationError ? error.code : `other:${String(error)}`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// File rules. Always run.
// ---------------------------------------------------------------------------
test("the shipped migrations load, are numbered from 0001 without gaps, and start with the baseline", () => {
  const migrations = loadMigrations();
  assert.ok(migrations.length >= 1);
  assert.equal(migrations[0]!.file, "0001_baseline.sql");
  migrations.forEach((migration, index) => assert.equal(migration.version, index + 1));
});

test("loading rejects gaps, duplicates, bad names and empty files", () => {
  assert.equal(codeOf(() => loadMigrations(dirWith({ "0001_a.sql": "select 1", "0003_c.sql": "select 1" }))), "migration_numbering");
  assert.equal(codeOf(() => loadMigrations(dirWith({ "0001_a.sql": "select 1", "0001_b.sql": "select 1" }))), "migration_numbering");
  assert.equal(codeOf(() => loadMigrations(dirWith({ "0002_a.sql": "select 1" }))), "migration_numbering");
  assert.equal(codeOf(() => loadMigrations(dirWith({ "1_a.sql": "select 1" }))), "invalid_migration_file");
  assert.equal(codeOf(() => loadMigrations(dirWith({ "0001_Bad.sql": "select 1" }))), "invalid_migration_file");
  assert.equal(codeOf(() => loadMigrations(dirWith({ "0001_a.sql": "select 1", "notes.txt": "x" }))), "invalid_migration_file");
  assert.equal(codeOf(() => loadMigrations(dirWith({ "0001_a.sql": "  \n" }))), "empty_migration");
});

test("checksums follow content, and ignore CRLF versus LF", () => {
  assert.equal(checksumOf("select 1;\nselect 2;\n"), checksumOf("select 1;\r\nselect 2;\r\n"));
  assert.notEqual(checksumOf("select 1;"), checksumOf("select 2;"));
});

// ---------------------------------------------------------------------------
// Behavior against real PostgreSQL.
//
// Set MW_TEST_DATABASE_URL to a DISPOSABLE database. Every test creates its
// own schema and drops it afterwards. Without the variable these are skipped
// (reported as skipped, not passed).
// ---------------------------------------------------------------------------
const databaseUrl = process.env.MW_TEST_DATABASE_URL;
const skip = databaseUrl ? false : "MW_TEST_DATABASE_URL is not set";

const loadBaselineMigrations = () => loadMigrations().slice(0, 1);

function scopedUrl(schema: string): string {
  const url = new URL(databaseUrl!);
  // The timeout turns a lock that is never released into a failing test instead of a hung run.
  url.searchParams.set("options", `-c search_path=${schema} -c statement_timeout=15000`);
  return url.toString();
}

async function withSchema(fn: (ctx: { connect: () => Promise<pg.Client>; schema: string }) => Promise<void>) {
  const schema = `mw_mig_${crypto.randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const clients: pg.Client[] = [];
  const connect = async () => {
    const client = new pg.Client({ connectionString: scopedUrl(schema) });
    // A connection killed on purpose by a test must not crash the process.
    client.on("error", () => undefined);
    await client.connect();
    clients.push(client);
    return client;
  };
  try {
    await fn({ connect, schema });
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

const tablesOf = async (client: pg.Client) =>
  (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() ORDER BY 1")).rows.map(
    (row) => row.table_name as string
  );

const EXPECTED_BASELINE_TABLES = [
  "attestations", "branches", "document_permissions", "evidence", "experiment_runs", "hypotheses",
  "investigations", "observations", "schema_migrations", "snapshots", "users", "world_events",
  "world_members", "worlds", "y_updates"
];

test("a fresh database gets the baseline schema and a migration record", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    const result = await runMigrations(client, migrations);
    assert.deepEqual(result.applied, ["0001_baseline"]);
    assert.deepEqual(await tablesOf(client), EXPECTED_BASELINE_TABLES);
    const recorded = await client.query("SELECT version,name,checksum FROM schema_migrations");
    assert.deepEqual(recorded.rows, [{ version: 1, name: "baseline", checksum: migrations[0]!.checksum }]);
  });
});

test("running again applies nothing and changes nothing", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    await runMigrations(client, migrations);
    const first = (await client.query("SELECT applied_at FROM schema_migrations")).rows[0].applied_at;
    const again = await runMigrations(client, migrations);
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.alreadyApplied, ["0001_baseline"]);
    assert.deepEqual((await client.query("SELECT applied_at FROM schema_migrations")).rows[0].applied_at, first);
  });
});

test("a database that already has the old schema adopts the baseline and keeps its data", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    // The state of every existing deployment: tables created by the old migrate.ts, no schema_migrations.
    await client.query(migrations[0]!.sql);
    await client.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
    const result = await runMigrations(client, migrations);
    assert.deepEqual(result.applied, ["0001_baseline"]);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM worlds WHERE id='keep'")).rows[0].n, 1);
  });
});

test("later migrations apply in order, each recorded", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const dir = dirWith({
      "0001_a.sql": "CREATE TABLE a (id int);",
      "0002_b.sql": "CREATE TABLE b (id int); INSERT INTO b VALUES ((SELECT count(*) FROM a)::int);"
    });
    const result = await runMigrations(client, loadMigrations(dir));
    assert.deepEqual(result.applied, ["0001_a", "0002_b"]);
    assert.deepEqual((await client.query("SELECT version FROM schema_migrations ORDER BY 1")).rows.map((r) => r.version), [1, 2]);
    // A third file added later runs alone.
    fs.writeFileSync(path.join(dir, "0003_c.sql"), "CREATE TABLE c (id int);");
    const next = await runMigrations(client, loadMigrations(dir));
    assert.deepEqual(next.applied, ["0003_c"]);
    assert.deepEqual(next.alreadyApplied, ["0001_a", "0002_b"]);
  });
});

test("editing an applied migration is refused and nothing else runs", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const dir = dirWith({ "0001_a.sql": "CREATE TABLE a (id int);" });
    await runMigrations(client, loadMigrations(dir));
    fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id int, extra int);");
    fs.writeFileSync(path.join(dir, "0002_b.sql"), "CREATE TABLE b (id int);");
    await assert.rejects(runMigrations(client, loadMigrations(dir)), (error: MigrationError) => error.code === "checksum_mismatch");
    assert.ok(!(await tablesOf(client)).includes("b"), "the pending migration must not run after a mismatch");
    assert.deepEqual((await client.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version), [1]);
  });
});

test("a database ahead of the code is refused", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadMigrations();
    await runMigrations(client, migrations);
    await client.query("INSERT INTO schema_migrations (version,name,checksum) VALUES (3,'from_newer_code','x')");
    await assert.rejects(runMigrations(client, migrations), (error: MigrationError) => error.code === "database_ahead_of_code");
  });
});

test("non-contiguous applied versions are refused", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    await client.query("CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    await client.query("INSERT INTO schema_migrations (version,name,checksum) VALUES (2,'b','x')");
    await assert.rejects(runMigrations(client, loadBaselineMigrations()), (error: MigrationError) => error.code === "applied_not_contiguous");
  });
});

test("a failing migration rolls back completely and records nothing", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const dir = dirWith({
      "0001_ok.sql": "CREATE TABLE ok (id int);",
      "0002_broken.sql": "CREATE TABLE half (id int); SELECT 1/0;",
      "0003_after.sql": "CREATE TABLE after (id int);"
    });
    await assert.rejects(runMigrations(client, loadMigrations(dir)), (error: MigrationError) => error.code === "migration_failed");
    const tables = await tablesOf(client);
    assert.ok(tables.includes("ok"), "the earlier committed migration stays");
    assert.ok(!tables.includes("half"), "the failed migration's partial work is rolled back");
    assert.ok(!tables.includes("after"), "later migrations do not run");
    assert.deepEqual((await client.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version), [1]);
    // The connection is usable afterwards and the runner can resume once the file is fixed.
    fs.writeFileSync(path.join(dir, "0002_broken.sql"), "CREATE TABLE half (id int);");
    const resumed = await runMigrations(client, loadMigrations(dir));
    assert.deepEqual(resumed.applied, ["0002_broken", "0003_after"]);
  });
});

test("a migration and its record commit together: if recording fails, the migration is undone", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    // The migration succeeds on its own, then makes the runner's INSERT into schema_migrations fail.
    const dir = dirWith({
      "0001_base.sql": "CREATE TABLE base (id int);",
      "0002_sabotage.sql":
        "CREATE TABLE applied_but_unrecorded (id int); ALTER TABLE schema_migrations ADD CONSTRAINT never CHECK (version < 2) NOT VALID;"
    });
    await assert.rejects(runMigrations(client, loadMigrations(dir)), (error: MigrationError) => error.code === "migration_failed");
    const tables = await tablesOf(client);
    assert.ok(!tables.includes("applied_but_unrecorded"), "schema changes must not survive when the migration could not be recorded");
    assert.deepEqual((await client.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version), [1]);
  });
});

test("concurrent runners serialize: each migration is applied exactly once", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    // Plain CREATE TABLE (no IF NOT EXISTS) fails for whichever runner is second unless the lock works.
    const migrations: Migration[] = loadMigrations(dirWith({
      "0001_a.sql": "CREATE TABLE a (id int); SELECT pg_sleep(0.3);",
      "0002_b.sql": "CREATE TABLE b (id int);"
    }));
    const runners = await Promise.all([connect(), connect(), connect()]);
    const results = await Promise.all(runners.map((client) => runMigrations(client, migrations)));
    const appliedCounts = results.map((result) => result.applied.length).sort();
    assert.deepEqual(appliedCounts, [0, 0, 2], "one runner applies both, the others find nothing to do");
    const check = runners[0]!;
    assert.deepEqual((await check.query("SELECT version FROM schema_migrations ORDER BY 1")).rows.map((r) => r.version), [1, 2]);
  });
});

test("the advisory lock is released after a run, including after a failure", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const first = await connect();
    const second = await connect();
    // A held lock fails this connection's lock request quickly instead of hanging the run.
    await second.query("SET statement_timeout = 3000");
    const dir = dirWith({ "0001_bad.sql": "SELECT 1/0;" });
    await assert.rejects(runMigrations(first, loadMigrations(dir)));
    fs.writeFileSync(path.join(dir, "0001_bad.sql"), "CREATE TABLE fine (id int);");
    // Would hang forever if `first` still held the lock.
    const result = await Promise.race([
      runMigrations(second, loadMigrations(dir)),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("lock still held")), 5_000))
    ]);
    assert.deepEqual(result.applied, ["0001_bad"]);
  });
});

// ===========================================================================
// A1.1 corrections: baseline adoption verification, lock lifecycle, lock timeout
// ===========================================================================

// ---------------------------------------------------------------------------
// Comparison rules. Pure, always run.
// ---------------------------------------------------------------------------
const col = (name: string, type = "text", extra: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name, type, notNull: false, default: null, identity: "", generated: "", collation: null, sequence: null, ...extra
});
const tbl = (name: string, columns: ColumnInfo[], constraints: TableInfo["constraints"] = [], indexes: TableInfo["indexes"] = [], extra: Partial<TableInfo> = {}): TableInfo =>
  ({
    name, kind: "r", persistence: "p", isPartition: false, partitionKey: null, partitionBound: null,
    inheritsFrom: [], inheritedBy: [], partitionOf: [], partitionedInto: [],
    rowSecurity: false, forceRowSecurity: false, columns, constraints, indexes, policies: [], triggers: [], rules: [], ...extra
  });
const codes = (problems: ReturnType<typeof compareSchemas>) => problems.map((problem) => problem.code).sort();

test("compare: identical structure has no problems; unrelated extra tables are ignored", () => {
  const expected = [tbl("t", [col("id", "text", { notNull: true })], [{ type: "p", def: "PRIMARY KEY (id)" }], [{ unique: true, def: "CREATE UNIQUE INDEX ON t USING btree (id)" }])];
  assert.deepEqual(compareSchemas(expected, structuredClone(expected)), []);
  assert.deepEqual(compareSchemas(expected, [...structuredClone(expected), tbl("unrelated", [col("x")])]), []);
});

test("compare: a missing table is a problem (and column order is not)", () => {
  const expected = [tbl("t", [col("a"), col("b")])];
  assert.deepEqual(codes(compareSchemas(expected, [])), ["missing_table"]);
  assert.deepEqual(compareSchemas(expected, [tbl("t", [col("b"), col("a")])]), [], "order is not semantic");
});

test("compare: missing column, and each kind of column difference", () => {
  const base = col("n", "integer", { notNull: true, default: "0" });
  const expected = [tbl("t", [base])];
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [])])), ["missing_column"]);
  for (const [label, changed] of [
    ["type", { ...base, type: "text" }],
    ["length", { ...base, type: "character varying(10)" }],
    ["nullability", { ...base, notNull: false }],
    ["default", { ...base, default: "5" }],
    ["identity", { ...base, identity: "a" }],
    ["generated", { ...base, generated: "s" }]
  ] as const) {
    assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [changed])])), ["column_mismatch"], label);
  }
});

test("compare: extra columns are tolerated only when they cannot break the baseline's inserts", () => {
  const expected = [tbl("t", [col("a")])];
  assert.deepEqual(compareSchemas(expected, [tbl("t", [col("a"), col("nullable")])]), []);
  assert.deepEqual(compareSchemas(expected, [tbl("t", [col("a"), col("defaulted", "integer", { notNull: true, default: "0" })])]), []);
  assert.deepEqual(compareSchemas(expected, [tbl("t", [col("a"), col("ident", "bigint", { notNull: true, identity: "a" })])]), []);
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [col("a"), col("required", "text", { notNull: true })])])), ["extra_required_column"]);
});

test("compare: constraints must match by definition; extras on a baseline table are refused", () => {
  const pk = { type: "p", def: "PRIMARY KEY (id)" };
  const check = { type: "c", def: "CHECK ((role <> ''::text))" };
  const expected = [tbl("t", [col("id")], [pk, check])];
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [col("id")], [pk])])), ["missing_constraint"]);
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [col("id")], [pk, check, { type: "u", def: "UNIQUE (id)" }])])), ["unexpected_constraint"]);
  // A weakened check is both a missing and an unexpected constraint.
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [col("id")], [pk, { type: "c", def: "CHECK (true)" }])])), ["missing_constraint", "unexpected_constraint"]);
});

test("compare: missing indexes are problems; extra non-unique indexes are fine, extra unique ones are not", () => {
  const unique = { unique: true, def: "CREATE UNIQUE INDEX ON t USING btree (id)" };
  const expected = [tbl("t", [col("id")], [], [unique])];
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [col("id")])])), ["missing_index"]);
  assert.deepEqual(compareSchemas(expected, [tbl("t", [col("id")], [], [unique, { unique: false, def: "CREATE INDEX ON t USING btree (id)" }])]), []);
  assert.deepEqual(codes(compareSchemas(expected, [tbl("t", [col("id")], [], [unique, { unique: true, def: "CREATE UNIQUE INDEX ON t USING btree (other)" }])])), ["unexpected_unique_index"]);
});

// ---------------------------------------------------------------------------
// Helpers for the database-backed tests below.
// ---------------------------------------------------------------------------
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await sleep(50);
  }
}

/** Makes the runner's unlock call throw, as if the connection failed at that moment. */
function failUnlock(client: pg.Client | pg.PoolClient): void {
  const real = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
  (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("pg_advisory_unlock")) throw new Error("injected unlock failure");
    return real(...args);
  };
}

const errorOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as MigrationError);
const ledgerVersions = async (client: pg.Client) =>
  (await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS has")).rows[0].has
    ? (await client.query("SELECT version FROM schema_migrations ORDER BY 1")).rows.map((row) => row.version as number)
    : [];
// Counted before and after each run and compared (not against zero): a leftover from some other run must not decide this test.
const scratchSchemas = async (client: pg.Client) =>
  (await client.query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE 'mw_expected_%'")).rows[0].n as number;
const ownLockCount = async (client: pg.Client) =>
  (await client.query(
    "SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND classid=$1 AND objid=$2 AND pid=pg_backend_pid()",
    [...MIGRATION_LOCK_KEY]
  )).rows[0].n as number;

// ---------------------------------------------------------------------------
// Baseline adoption: verify the result before recording the baseline.
// ---------------------------------------------------------------------------
test("adoption: compatible existing databases are verified and recorded, and nothing extra is repaired or removed", { skip }, async () => {
  const cases: Array<{ name: string; setup: string; stillThere?: string }> = [
    { name: "exactly the old schema", setup: "" },
    {
      name: "an older observations table that the baseline's own ALTERs complete",
      setup: "ALTER TABLE observations DROP COLUMN endpoint, DROP COLUMN provider_observed_at, DROP COLUMN market_state, DROP COLUMN completeness"
    },
    {
      name: "an identity sequence whose current value has advanced (options are compared, the current value is not)",
      setup: "INSERT INTO y_updates (world_id, document_id, actor_id, update_base64) VALUES ('keep','d','a','x'),('keep','d','a','y'); SELECT setval(pg_get_serial_sequence('y_updates','id'), 5000)"
    },
    {
      name: "extras that cannot affect baseline writes: other table, nullable column, defaulted NOT NULL column, plain index",
      setup: "CREATE TABLE legacy_notes (id int); ALTER TABLE users ADD COLUMN email text; ALTER TABLE users ADD COLUMN flag boolean NOT NULL DEFAULT false; CREATE INDEX users_email_idx ON users (email)",
      stillThere: "legacy_notes"
    }
  ];
  for (const scenario of cases) {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const migrations = loadBaselineMigrations();
      await client.query(migrations[0]!.sql);
      await client.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
      if (scenario.setup) await client.query(scenario.setup);
      const scratchBefore = await scratchSchemas(client);
      const result = await runMigrations(client, migrations);
      assert.deepEqual(result.applied, ["0001_baseline"], scenario.name);
      assert.deepEqual(await ledgerVersions(client), [1], scenario.name);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM worlds WHERE id='keep'")).rows[0].n, 1, `${scenario.name}: data kept`);
      assert.equal(await scratchSchemas(client), scratchBefore, `${scenario.name}: scratch schema removed`);
      if (scenario.stillThere) assert.ok((await tablesOf(client)).includes(scenario.stillThere), "unrelated objects are left alone");
    });
  }
});

const DRIFTS: Array<{ name: string; setup: string; code: string; mention: RegExp }> = [
  { name: "missing column", setup: "ALTER TABLE worlds DROP COLUMN head_sequence", code: "missing_column", mention: /worlds.*head_sequence/ },
  { name: "changed column type", setup: "ALTER TABLE investigations ALTER COLUMN version DROP DEFAULT; ALTER TABLE investigations ALTER COLUMN version TYPE text USING version::text", code: "column_mismatch", mention: /investigations.*version/ },
  { name: "changed nullability", setup: "ALTER TABLE users ALTER COLUMN display_name DROP NOT NULL", code: "column_mismatch", mention: /users.*display_name/ },
  { name: "changed default", setup: "ALTER TABLE worlds ALTER COLUMN head_sequence SET DEFAULT 5", code: "column_mismatch", mention: /worlds.*head_sequence/ },
  { name: "dropped CHECK (any role string would be accepted)", setup: "ALTER TABLE world_members DROP CONSTRAINT world_members_role_check", code: "missing_constraint", mention: /world_members.*CHECK/ },
  { name: "weakened CHECK", setup: "ALTER TABLE world_members DROP CONSTRAINT world_members_role_check; ALTER TABLE world_members ADD CONSTRAINT loose CHECK (role <> '')", code: "missing_constraint", mention: /world_members/ },
  { name: "dropped UNIQUE", setup: "ALTER TABLE observations DROP CONSTRAINT observations_world_id_sequence_key", code: "missing_constraint", mention: /observations.*UNIQUE/ },
  { name: "dropped foreign key", setup: "ALTER TABLE hypotheses DROP CONSTRAINT hypotheses_investigation_id_fkey", code: "missing_constraint", mention: /hypotheses.*FOREIGN KEY/ },
  { name: "baseline table name occupied by a view", setup: "DROP TABLE evidence; CREATE VIEW evidence AS SELECT 1 AS id", code: "missing_table", mention: /evidence/ },
  { name: "extra NOT NULL column without a default", setup: "ALTER TABLE users ADD COLUMN pin text NOT NULL DEFAULT 'x'; ALTER TABLE users ALTER COLUMN pin DROP DEFAULT", code: "extra_required_column", mention: /users.*pin/ },
  { name: "extra unique constraint on a baseline table", setup: "ALTER TABLE users ADD CONSTRAINT extra_unique UNIQUE (display_name)", code: "unexpected_constraint", mention: /users.*UNIQUE/ },
  // Behavioural and durability drift (A1.1.2). None of these changes a column, but each changes what writes or reads do.
  { name: "trigger on a baseline table", setup: "CREATE FUNCTION ev_noop() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$; CREATE TRIGGER ev_t BEFORE INSERT ON worlds FOR EACH ROW EXECUTE FUNCTION ev_noop()", code: "unexpected_trigger", mention: /worlds.*TRIGGER/ },
  { name: "disabled trigger on a baseline table (still drift)", setup: "CREATE FUNCTION ev_noop() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$; CREATE TRIGGER ev_t BEFORE INSERT ON worlds FOR EACH ROW EXECUTE FUNCTION ev_noop(); ALTER TABLE worlds DISABLE TRIGGER ev_t", code: "unexpected_trigger", mention: /worlds.*TRIGGER/ },
  { name: "rewrite rule that discards inserts", setup: "CREATE RULE ev_r AS ON INSERT TO worlds DO INSTEAD NOTHING", code: "unexpected_rule", mention: /worlds.*rewrite rule/ },
  { name: "row level security enabled", setup: "ALTER TABLE worlds ENABLE ROW LEVEL SECURITY", code: "row_security_mismatch", mention: /worlds.*row level security enabled/ },
  { name: "row level security forced", setup: "ALTER TABLE worlds ENABLE ROW LEVEL SECURITY; ALTER TABLE worlds FORCE ROW LEVEL SECURITY", code: "row_security_mismatch", mention: /worlds.*forced/ },
  { name: "row level security policy", setup: "ALTER TABLE users ENABLE ROW LEVEL SECURITY; CREATE POLICY ev_p ON users USING (true)", code: "unexpected_policy", mention: /users.*policy/ },
  { name: "table made UNLOGGED", setup: "ALTER TABLE y_updates SET UNLOGGED", code: "persistence_mismatch", mention: /y_updates.*UNLOGGED/ },
  { name: "identity sequence increment changed", setup: "ALTER TABLE y_updates ALTER COLUMN id SET INCREMENT BY 5", code: "column_mismatch", mention: /y_updates.*id.*sequence options/ },
  { name: "identity sequence made to cycle", setup: "ALTER TABLE y_updates ALTER COLUMN id SET CYCLE", code: "column_mismatch", mention: /y_updates.*id.*sequence options/ },
  { name: "column collation changed", setup: 'ALTER TABLE worlds ALTER COLUMN name TYPE text COLLATE "C"', code: "column_mismatch", mention: /worlds.*name.*collation/ }
];

test("adoption: every drift is refused, nothing is recorded, and the baseline's own changes are rolled back", { skip }, async () => {
  for (const drift of DRIFTS) {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const migrations = loadBaselineMigrations();
      await client.query(migrations[0]!.sql);
      await client.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
      // world_events is missing, so the baseline WOULD create it. If the refusal did not roll back, it would survive.
      await client.query("DROP TABLE world_events");
      await client.query(drift.setup);
      const pathBefore = (await client.query("SHOW search_path")).rows[0].search_path;
      const scratchBefore = await scratchSchemas(client);

      const error = await errorOf(runMigrations(client, migrations));
      assert.ok(error instanceof MigrationError, `${drift.name}: expected MigrationError, got ${String(error)}`);
      assert.equal(error.code, "schema_incompatible", drift.name);
      const problems = error.details as Array<{ code: string; table: string; detail: string }>;
      assert.ok(problems.some((problem) => problem.code === drift.code && drift.mention.test(`${problem.table}: ${problem.detail}`)),
        `${drift.name}: expected ${drift.code} mentioning ${drift.mention}, got ${JSON.stringify(problems)}`);
      assert.match(error.message, /not committed and no ledger record was written/, drift.name);
      assert.equal(error.connectionUnsafe, false, `${drift.name}: a refusal leaves the connection usable`);

      assert.deepEqual(await ledgerVersions(client), [], `${drift.name}: baseline must not be recorded`);
      assert.ok(!(await tablesOf(client)).includes("world_events"), `${drift.name}: the baseline's own changes must be rolled back`);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM worlds WHERE id='keep'")).rows[0].n, 1, `${drift.name}: existing data untouched`);
      assert.equal(await scratchSchemas(client), scratchBefore, `${drift.name}: scratch schema must not survive a refusal`);
      assert.equal((await client.query("SHOW search_path")).rows[0].search_path, pathBefore, `${drift.name}: search_path unchanged`);
      assert.equal(await ownLockCount(client), 0, `${drift.name}: lock released`);
    });
  }
});

test("adoption: after the operator repairs the drift, the same database is adopted", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    await client.query(migrations[0]!.sql);
    await client.query("ALTER TABLE worlds DROP COLUMN head_sequence");
    assert.equal((await errorOf(runMigrations(client, migrations)))?.code, "schema_incompatible");
    await client.query("ALTER TABLE worlds ADD COLUMN head_sequence bigint NOT NULL DEFAULT 0");
    const result = await runMigrations(client, migrations);
    assert.deepEqual(result.applied, ["0001_baseline"]);
    assert.deepEqual(await ledgerVersions(client), [1]);
  });
});

test("verification fails closed when the migration role cannot create a scratch schema", { skip }, async (t) => {
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  const role = `mw_nocreate_${crypto.randomBytes(4).toString("hex")}`;
  try {
    await admin.query(`CREATE ROLE ${role} NOLOGIN`);
  } catch (error) {
    await admin.end();
    t.skip(`cannot create a role in this database: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  try {
    await withSchema(async ({ connect, schema }) => {
      await admin.query(`GRANT ALL ON SCHEMA ${schema} TO ${role}`);
      const client = await connect();
      await client.query(`SET ROLE ${role}`);
      const error = await errorOf(runMigrations(client, loadBaselineMigrations()));
      assert.ok(error instanceof MigrationError);
      assert.equal(error.code, "verification_unavailable");
      assert.match(error.message, /CREATE privilege on the database/);
      await client.query("RESET ROLE");
      assert.deepEqual(await ledgerVersions(client), [], "nothing is recorded");
      assert.ok(!(await tablesOf(client)).includes("worlds"), "the baseline's tables are rolled back, not left half-adopted");
    });
  } finally {
    await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    await admin.end();
  }
});

test("only the baseline is verified: later migrations are not replayed", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    // 0002 reads a table that exists only in the real schema. Replaying it into a scratch schema would fail.
    const dir = dirWith({ "0001_a.sql": "CREATE TABLE a (id int);", "0002_use_a.sql": "INSERT INTO a VALUES (1);" });
    const result = await runMigrations(client, loadMigrations(dir));
    assert.deepEqual(result.applied, ["0001_a", "0002_use_a"]);
  });
});

test("verification can be switched off only by an explicit option, and then drift is accepted", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    await client.query(migrations[0]!.sql);
    await client.query("ALTER TABLE worlds DROP COLUMN head_sequence");
    assert.equal((await errorOf(runMigrations(client, migrations)))?.code, "schema_incompatible", "default: verified");
    const result = await runMigrations(client, migrations, { verifyMigration: () => false });
    assert.deepEqual(result.applied, ["0001_baseline"], "explicit opt-out records the baseline over drift");
  });
});

// ---------------------------------------------------------------------------
// Lock lifecycle: bounded acquisition, checked release, connection discard.
// ---------------------------------------------------------------------------
test("lock acquisition is bounded: a held lock ends in lock_timeout, changes nothing, and leaves the connection usable", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const holder = await connect();
    await holder.query("SELECT pg_advisory_lock($1,$2)", [...MIGRATION_LOCK_KEY]);
    const client = await connect();
    const started = Date.now();
    const error = await errorOf(runMigrations(client, loadBaselineMigrations(), { lockTimeoutMs: 400 }));
    const waited = Date.now() - started;
    assert.ok(error instanceof MigrationError);
    assert.equal(error.code, "lock_timeout");
    assert.ok(waited >= 350 && waited < 5_000, `waited ${waited} ms, expected about 400`);
    assert.equal(error.connectionUnsafe, false, "no lock was taken, so the connection is fine");
    assert.deepEqual(await tablesOf(client), [], "nothing was created, not even the ledger");
    assert.equal((await client.query("SELECT 1 AS ok")).rows[0].ok, 1);

    const immediate = await errorOf(runMigrations(client, loadBaselineMigrations(), { lockTimeoutMs: 0 }));
    assert.equal(immediate?.code, "lock_timeout", "a zero timeout tries once");

    await holder.query("SELECT pg_advisory_unlock($1,$2)", [...MIGRATION_LOCK_KEY]);
    const result = await runMigrations(client, loadBaselineMigrations(), { lockTimeoutMs: 20_000 });
    assert.deepEqual(result.applied, ["0001_baseline"], "works as soon as the lock is free");
  });
});

test("an unlock failure after a successful run is reported as such, not as success and not as a rollback", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    failUnlock(client);
    const migrations = loadBaselineMigrations();
    const error = await errorOf(runMigrations(client, migrations));
    assert.ok(error instanceof MigrationError, "must not resolve as success");
    assert.equal(error.code, "lock_release_failed");
    assert.equal(error.lockReleaseFailed, true);
    assert.equal(error.connectionUnsafe, true);
    assert.deepEqual(error.applied, ["0001_baseline"]);
    assert.match(error.message, /committed and are NOT rolled back/);
    assert.doesNotMatch(error.message, /failed and was rolled back/);
    assert.match(error.cleanupError ?? "", /injected unlock failure/);

    // The migration really is committed (seen from another session)...
    const other = await connect();
    assert.deepEqual(await ledgerVersions(other), [1]);
    // ...and the lock really is still held until the connection is destroyed.
    assert.equal((await errorOf(runMigrations(other, migrations, { lockTimeoutMs: 300 })))?.code, "lock_timeout");
    await client.end();
    const after = await runMigrations(other, migrations, { lockTimeoutMs: 10_000 });
    assert.deepEqual(after.applied, [], "once the connection is destroyed the lock is free");
  });
});

test("a lock lost during the run is detected at release", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const dir = dirWith({ "0001_a.sql": "CREATE TABLE a (id int);", "0002_drops_lock.sql": "SELECT pg_advisory_unlock_all();" });
    const error = await errorOf(runMigrations(client, loadMigrations(dir)));
    assert.ok(error instanceof MigrationError);
    assert.equal(error.code, "lock_release_failed");
    assert.match(error.cleanupError ?? "", /did not hold the lock/);
    assert.deepEqual(error.applied, ["0001_a", "0002_drops_lock"]);
    assert.equal(error.connectionUnsafe, true);
  });
});

test("when the migration and the unlock both fail, the migration error is the one reported", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    failUnlock(client);
    const dir = dirWith({ "0001_bad.sql": "SELECT 1/0;" });
    const error = await errorOf(runMigrations(client, loadMigrations(dir)));
    assert.ok(error instanceof MigrationError);
    assert.equal(error.code, "migration_failed", "the original failure is not replaced by the cleanup failure");
    assert.match(error.message, /division by zero/);
    assert.equal(error.lockReleaseFailed, true);
    assert.equal(error.connectionUnsafe, true);
    assert.match(error.cleanupError ?? "", /injected unlock failure/);
    assert.deepEqual(await ledgerVersions(await connect()), []);
  });
});

test("the pool wrapper returns a safe connection and destroys an unsafe one", { skip }, async () => {
  await withSchema(async ({ connect, schema }) => {
    const pool = new pg.Pool({ connectionString: scopedUrl(schema), max: 2 });
    pool.on("error", () => undefined);
    try {
      const migrations = loadBaselineMigrations();
      const ok = await runMigrationsOnPool(pool, migrations);
      assert.deepEqual(ok.applied, ["0001_baseline"]);
      assert.equal(pool.totalCount, 1);
      assert.equal(pool.idleCount, 1, "a safe connection goes back to the pool");

      const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
      (pool as unknown as { connect: unknown }).connect = async () => {
        const client = await realConnect();
        failUnlock(client);
        return client;
      };
      const error = await errorOf(runMigrationsOnPool(pool, migrations));
      assert.equal(error?.code, "lock_release_failed");
      assert.equal(pool.totalCount, 0, "the unsafe connection was destroyed, not returned");
      assert.equal(pool.idleCount, 0);

      // Destroying it freed the lock, so a new session can take it at once.
      const other = await connect();
      assert.deepEqual((await runMigrations(other, migrations, { lockTimeoutMs: 10_000 })).applied, []);
    } finally {
      await pool.end();
    }
  });
});

test("a connection killed mid-migration: no false claim of rollback, lock freed, nothing left behind", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const runner = await connect();
    const killer = await connect();
    const pid = (await runner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const dir = dirWith({ "0001_slow.sql": "CREATE TABLE half (id int); SELECT pg_sleep(30);" });
    const running = errorOf(runMigrations(runner, loadMigrations(dir)));
    await waitFor(async () =>
      (await killer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND query LIKE '%pg_sleep%'", [pid])).rowCount === 1
    );
    await killer.query("SELECT pg_terminate_backend($1)", [pid]);
    const error = await running;
    assert.ok(error instanceof MigrationError);
    assert.equal(error.code, "migration_failed");
    assert.equal(error.connectionUnsafe, true);
    assert.match(error.message, /rollback could not be confirmed/);
    assert.doesNotMatch(error.message, /failed and was rolled back/, "must not claim a rollback it could not perform");

    fs.writeFileSync(path.join(dir, "0001_slow.sql"), "CREATE TABLE half (id int);");
    const next = await runMigrations(killer, loadMigrations(dir), { lockTimeoutMs: 20_000 });
    assert.deepEqual(next.applied, ["0001_slow"], "the lock was freed and the partial table is gone");
  });
});

// ---------------------------------------------------------------------------
// Found while preparing the A1.1 review archive (measured on the previous build):
//  - lockTimeoutMs of NaN, Infinity or a non-number made the lock wait unbounded (NaN polled every ~1 ms);
//  - a pooled connection lost while waiting for the lock was an unhandled 'error' event that ended the process.
// ---------------------------------------------------------------------------
test("invalid options are rejected before any connection is used, so the lock wait can never be unbounded", async () => {
  const untouchedClient = new Proxy({}, { get: () => { throw new Error("the connection must not be touched"); } }) as unknown as pg.Client;
  const untouchedPool = { connect: async () => { throw new Error("no connection may be checked out"); } } as unknown as pg.Pool;
  const bad: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, "abc", "100", null, {}, true];
  for (const value of bad) {
    const options = { lockTimeoutMs: value as number };
    const direct = await errorOf(runMigrations(untouchedClient, [], options));
    assert.equal(direct?.code, "invalid_option", `runMigrations lockTimeoutMs=${String(value)}`);
    const pooled = await errorOf(runMigrationsOnPool(untouchedPool, [], options));
    assert.equal(pooled?.code, "invalid_option", `runMigrationsOnPool lockTimeoutMs=${String(value)}`);
  }
  assert.equal((await errorOf(runMigrations(untouchedClient, [], { verifyMigration: "yes" as unknown as () => boolean })))?.code, "invalid_option");
  assert.match(String((await errorOf(runMigrations(untouchedClient, [], { lockTimeoutMs: Number.NaN })))?.message), /unbounded wait is not allowed/);
});

async function lostWhileWaiting(connect: () => Promise<pg.Client>, startRun: (killPid: () => Promise<void>) => Promise<unknown>, pidOf: () => number) {
  const holder = await connect();
  await holder.query("SELECT pg_advisory_lock($1,$2)", [...MIGRATION_LOCK_KEY]);
  const killer = await connect();
  try {
    const running = startRun(async () => {
      // Between two polls the runner's session is idle after its last pg_try_advisory_lock.
      await waitFor(async () =>
        pidOf() !== 0 &&
        (await killer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='idle' AND query LIKE '%pg_try_advisory_lock%'", [pidOf()])).rowCount === 1
      );
      await killer.query("SELECT pg_terminate_backend($1)", [pidOf()]);
    });
    return await running;
  } finally {
    await holder.query("SELECT pg_advisory_unlock($1,$2)", [...MIGRATION_LOCK_KEY]).catch(() => undefined);
  }
}

test("a connection lost while waiting for the lock is a classified, unsafe failure (raw client)", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const runner = await connect();
    const pid = (await runner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const error = await lostWhileWaiting(connect, async (kill) => {
      const running = errorOf(runMigrations(runner, loadBaselineMigrations(), { lockTimeoutMs: 20_000 }));
      await kill();
      return running;
    }, () => pid) as MigrationError | null;
    assert.ok(error instanceof MigrationError, `expected MigrationError, got ${String(error)}`);
    assert.equal(error.code, "lock_acquire_failed");
    assert.equal(error.connectionUnsafe, true);
    assert.match(error.message, /connection failed/);
  });
});

test("a connection lost while waiting for the lock does not crash the process, and the pool discards it", { skip }, async () => {
  await withSchema(async ({ connect, schema }) => {
    const pool = new pg.Pool({ connectionString: scopedUrl(schema), max: 2 });
    pool.on("error", () => undefined); // what an application does for idle clients; it does not cover checked-out ones
    let pid = 0;
    const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    (pool as unknown as { connect: unknown }).connect = async () => {
      const client = await realConnect();
      pid = (client as unknown as { processID: number }).processID;
      return client;
    };
    try {
      const error = await lostWhileWaiting(connect, async (kill) => {
        const running = errorOf(runMigrationsOnPool(pool, loadBaselineMigrations(), { lockTimeoutMs: 20_000 }));
        await kill();
        return running;
      }, () => pid) as MigrationError | null;
      assert.ok(error instanceof MigrationError, `expected MigrationError, got ${String(error)}`);
      assert.equal(error.code, "lock_acquire_failed");
      assert.equal(error.connectionUnsafe, true);
      await sleep(100);
      assert.equal(pool.totalCount, 0, "the dead connection must not stay in the pool");
    } finally {
      await pool.end();
    }
  });
});

// ===========================================================================
// A1.1.2: behavioural comparison and ledger validation
// ===========================================================================

// ---------------------------------------------------------------------------
// New comparison rules. Pure, always run.
// ---------------------------------------------------------------------------
test("compare: durability, row level security, triggers, rules and policies", () => {
  const same = () => [tbl("t", [col("id")])];
  assert.deepEqual(compareSchemas(same(), same()), []);
  assert.deepEqual(codes(compareSchemas(same(), [tbl("t", [col("id")], [], [], { persistence: "u" })])), ["persistence_mismatch"]);
  assert.deepEqual(codes(compareSchemas(same(), [tbl("t", [col("id")], [], [], { rowSecurity: true })])), ["row_security_mismatch"]);
  assert.deepEqual(codes(compareSchemas(same(), [tbl("t", [col("id")], [], [], { rowSecurity: true, forceRowSecurity: true })])), ["row_security_mismatch"]);
  assert.deepEqual(codes(compareSchemas(same(), [tbl("t", [col("id")], [], [], { triggers: ["CREATE TRIGGER BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION f() [enabled=O]"] })])), ["unexpected_trigger"]);
  assert.deepEqual(codes(compareSchemas(same(), [tbl("t", [col("id")], [], [], { rules: ["CREATE RULE AS ON INSERT TO t DO INSTEAD NOTHING;"] })])), ["unexpected_rule"]);
  assert.deepEqual(codes(compareSchemas(same(), [tbl("t", [col("id")], [], [], { policies: ["* PERMISSIVE TO public USING true WITH CHECK -"] })])), ["unexpected_policy"]);
  // Missing ones are problems too, and an enabled/disabled change is a different trigger.
  const withTrigger = (state: string) => [tbl("t", [col("id")], [], [], { triggers: [`CREATE TRIGGER BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION f() [enabled=${state}]`] })];
  assert.deepEqual(compareSchemas(withTrigger("O"), withTrigger("O")), []);
  assert.deepEqual(codes(compareSchemas(withTrigger("O"), withTrigger("D"))), ["missing_trigger", "unexpected_trigger"]);
  assert.deepEqual(codes(compareSchemas(withTrigger("O"), same())), ["missing_trigger"]);
});

test("compare: collation and sequence options are compared; a sequence's current value is not part of the data", () => {
  const seq = (increment: number) => `bigint start 1 increment ${increment} min 1 max 9223372036854775807 cache 1 cycle false`;
  const expected = [tbl("t", [col("id", "bigint", { notNull: true, identity: "a", sequence: seq(1) }), col("name", "text", { collation: "pg_catalog.default" })])];
  assert.deepEqual(compareSchemas(expected, structuredClone(expected)), []);
  const otherSeq = structuredClone(expected); otherSeq[0]!.columns[0]!.sequence = seq(5);
  assert.deepEqual(codes(compareSchemas(expected, otherSeq)), ["column_mismatch"]);
  assert.match(compareSchemas(expected, otherSeq)[0]!.detail, /sequence options/);
  const otherCollation = structuredClone(expected); otherCollation[0]!.columns[1]!.collation = "pg_catalog.C";
  assert.deepEqual(codes(compareSchemas(expected, otherCollation)), ["column_mismatch"]);
  assert.match(compareSchemas(expected, otherCollation)[0]!.detail, /collation/);
});

// ---------------------------------------------------------------------------
// Behaviour the verifier deliberately does NOT manage. This test documents the decision.
// ---------------------------------------------------------------------------
test("unmanaged operational configuration is accepted, exactly as documented", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    await client.query(migrations[0]!.sql);
    await client.query("COMMENT ON TABLE worlds IS 'operational note'");
    await client.query("ALTER TABLE worlds SET (fillfactor = 70)");
    await client.query("REVOKE ALL ON worlds FROM PUBLIC");
    const result = await runMigrations(client, migrations);
    assert.deepEqual(result.applied, ["0001_baseline"], "comments, storage parameters and privileges are not verified");
  });
});

// ---------------------------------------------------------------------------
// The migration ledger is part of the integrity mechanism, so it is validated before it is trusted.
// ---------------------------------------------------------------------------
const LEDGER_OK = "CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())";
const NOOP_FUNCTION = "CREATE FUNCTION ev_noop() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$";

test("ledger: the structure the runner expects is exactly what its DDL creates", { skip }, async () => {
  await withSchema(async ({ connect, schema }) => {
    const client = await connect();
    await client.query(LEDGER_DDL);
    const actual = await introspectSchema(client, schema, "schema_migrations");
    assert.deepEqual(actual, [LEDGER_EXPECTED]);
  });
});

const LEDGERS: Array<{ name: string; setup: string; code: string; mention: RegExp }> = [
  { name: "no primary key", setup: "CREATE TABLE schema_migrations (version integer NOT NULL, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()); INSERT INTO schema_migrations (version,name,checksum) VALUES (1,'baseline','not-the-real-checksum')", code: "missing_constraint", mention: /PRIMARY KEY/ },
  { name: "version is text", setup: "CREATE TABLE schema_migrations (version text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())", code: "column_mismatch", mention: /version.*type text/ },
  { name: "missing column", setup: "CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())", code: "missing_column", mention: /checksum/ },
  { name: "nullable checksum", setup: "CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text, applied_at timestamptz NOT NULL DEFAULT now()); INSERT INTO schema_migrations (version,name,checksum) VALUES (1,'baseline','not-the-real-checksum')", code: "column_mismatch", mention: /checksum.*nullable/ },
  { name: "applied_at without a default", setup: "CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL)", code: "column_mismatch", mention: /applied_at.*default/ },
  { name: "extra NOT NULL column without a default", setup: `${LEDGER_OK}; ALTER TABLE schema_migrations ADD COLUMN operator text NOT NULL DEFAULT 'x'; ALTER TABLE schema_migrations ALTER COLUMN operator DROP DEFAULT`, code: "extra_required_column", mention: /operator/ },
  { name: "UNLOGGED ledger (emptied by crash recovery)", setup: "CREATE UNLOGGED TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())", code: "persistence_mismatch", mention: /UNLOGGED/ },
  { name: "trigger on the ledger", setup: `${LEDGER_OK}; ${NOOP_FUNCTION}; CREATE TRIGGER ev_t BEFORE INSERT ON schema_migrations FOR EACH ROW EXECUTE FUNCTION ev_noop()`, code: "unexpected_trigger", mention: /TRIGGER/ },
  { name: "row level security on the ledger", setup: `${LEDGER_OK}; ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY`, code: "row_security_mismatch", mention: /row level security enabled/ },
  { name: "rule that silently discards ledger inserts", setup: `${LEDGER_OK}; CREATE RULE ev_r AS ON INSERT TO schema_migrations DO INSTEAD NOTHING`, code: "unexpected_rule", mention: /rewrite rule/ },
  { name: "a view with that name", setup: "CREATE VIEW schema_migrations AS SELECT 1 AS version, 'x'::text AS name, 'x'::text AS checksum, now() AS applied_at", code: "wrong_object", mention: /view/ },
  { name: "a partitioned table with that name", setup: "CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()) PARTITION BY RANGE (version)", code: "wrong_object", mention: /partitioned table/ },
  { name: "a ledger that has an inheritance child", setup: `${LEDGER_OK}; CREATE TABLE ledger_child () INHERITS (schema_migrations)`, code: "unexpected_inheritance", mention: /ledger_child.*inherits? from schema_migrations/ },
  { name: "a temporary table shadowing the ledger", setup: "CREATE TEMP TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())", code: "wrong_object", mention: /temporary table/ }
];

test("ledger: every malformed or shadowed ledger is refused before anything is read or written", { skip }, async () => {
  for (const ledger of LEDGERS) {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      await client.query(ledger.setup);
      const rowCount = async () => (await client.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n as number;
      const rowsBefore = ledger.name.includes("view") || ledger.name.includes("partitioned") ? null : await rowCount();

      const error = await errorOf(runMigrations(client, loadBaselineMigrations()));
      assert.ok(error instanceof MigrationError, `${ledger.name}: expected MigrationError, got ${String(error)}`);
      assert.equal(error.code, "ledger_incompatible", `${ledger.name}: ${error.message}`);
      const problems = error.details as Array<{ code: string; table: string; detail: string }>;
      assert.ok(problems.some((problem) => problem.code === ledger.code && ledger.mention.test(problem.detail)),
        `${ledger.name}: expected ${ledger.code} mentioning ${ledger.mention}, got ${JSON.stringify(problems)}`);
      assert.match(error.message, /nothing was read from or written to it and no migration was run/, ledger.name);
      assert.equal(error.connectionUnsafe, false, `${ledger.name}: refusal leaves the connection usable`);
      assert.ok(!(await tablesOf(client)).includes("worlds"), `${ledger.name}: no migration may have run`);
      if (rowsBefore !== null) assert.equal(await rowCount(), rowsBefore, `${ledger.name}: no ledger row may be written`);
      assert.equal(await ownLockCount(client), 0, `${ledger.name}: lock released`);
    });
  }
});

test("ledger: validation comes before reading, so a bad ledger is reported as such and not as a checksum problem", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    // Without validation the row below would be read and reported as checksum_mismatch.
    await client.query("CREATE TABLE schema_migrations (version integer NOT NULL, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()); INSERT INTO schema_migrations (version,name,checksum) VALUES (1,'baseline','not-the-real-checksum')");
    assert.equal((await errorOf(runMigrations(client, loadBaselineMigrations())))?.code, "ledger_incompatible");
  });
});

test("ledger: a ledger that was fine and is altered later is caught at the next run, even with nothing pending", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    const migrations = loadBaselineMigrations();
    assert.deepEqual((await runMigrations(client, migrations)).applied, ["0001_baseline"]);
    assert.deepEqual((await runMigrations(client, migrations)).applied, [], "healthy ledger, nothing pending");
    await client.query(`${NOOP_FUNCTION}; CREATE TRIGGER ev_t BEFORE UPDATE ON schema_migrations FOR EACH ROW EXECUTE FUNCTION ev_noop()`);
    const error = await errorOf(runMigrations(client, migrations));
    assert.equal(error?.code, "ledger_incompatible");
  });
});

test("ledger: an equivalent ledger created some other way is accepted, and extras that cannot matter are left alone", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    await client.query("CREATE TABLE schema_migrations (version integer, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), note text, CONSTRAINT my_own_name PRIMARY KEY (version))");
    const result = await runMigrations(client, loadBaselineMigrations());
    assert.deepEqual(result.applied, ["0001_baseline"], "constraint name and an extra nullable column do not matter");
    assert.equal((await client.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='schema_migrations' AND column_name='note'")).rows[0].n, 1, "the extra column is not removed");
  });
});

// ===========================================================================
// A1.1.3: migration containment and inheritance
// ===========================================================================

const BASELINE_SQL = loadBaselineMigrations()[0]!.sql;
const lintCodes = (sql: string) => [...new Set(lintMigrationSql(sql).map((problem) => problem.code))].sort();

// ---------------------------------------------------------------------------
// Lexical layer. Pure, always run.
// ---------------------------------------------------------------------------
test("lexical layer: the shipped baseline passes it", () => {
  assert.deepEqual(lintMigrationSql(BASELINE_SQL), []);
});

test("lexical layer: constructs that could leave the target schema are refused before anything runs", () => {
  const refused: Array<[string, string, string[]]> = [
    ["schema-qualified CREATE TABLE", "CREATE TABLE public.ev_x (id int);", ["qualified_name"]],
    ["quoted qualified name", 'CREATE TABLE "public"."ev_x" (id int);', ["qualified_name"]],
    ["qualified name in a reference", "CREATE TABLE t (id int REFERENCES other.parent(id));", ["qualified_name"]],
    ["qualified index", "CREATE INDEX i ON public.t (id);", ["qualified_name"]],
    ["SET search_path", "SET search_path = public;", ["denied_word", "unsupported_statement"]],
    ["SET LOCAL search_path then DDL", "SET LOCAL search_path TO public; CREATE TABLE t (id int);", ["denied_word", "unsupported_statement"]],
    ["set_config in a default", "CREATE TABLE t (a text DEFAULT set_config('search_path', 'public', true));", ["denied_word"]],
    ["SET SCHEMA", "CREATE TABLE t (id int); ALTER TABLE t SET SCHEMA other;", ["set_schema"]],
    ["SELECT statement", "SELECT 1;", ["denied_word", "unsupported_statement"]],
    ["CREATE TABLE AS SELECT", "CREATE TABLE t AS SELECT 1 AS id;", ["denied_word"]],
    ["INSERT", "CREATE TABLE t (id int); INSERT INTO t VALUES (1);", ["unsupported_statement"]],
    ["DROP", "DROP TABLE t;", ["unsupported_statement"]],
    ["GRANT", "GRANT ALL ON t TO PUBLIC;", ["unsupported_statement"]],
    ["CREATE FUNCTION", "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1';", ["unsupported_statement"]],
    ["CREATE EXTENSION", "CREATE EXTENSION vector;", ["unsupported_statement"]],
    ["CREATE TEMP TABLE", "CREATE TEMP TABLE t (id int);", ["unsupported_statement"]],
    ["CREATE UNLOGGED TABLE", "CREATE UNLOGGED TABLE t (id int);", ["unsupported_statement"]],
    ["CREATE SCHEMA", "CREATE SCHEMA other;", ["unsupported_statement"]],
    ["DO block", "DO $$ BEGIN PERFORM 1; END $$;", ["dollar_quoting"]],
    ["tagged dollar quoting", "CREATE TABLE t (a text DEFAULT $tag$x$tag$);", ["dollar_quoting"]],
    ["pg_ system function in a default", "CREATE TABLE t (a int DEFAULT pg_backend_pid());", ["denied_word"]],
    ["current_setting in a check", "CREATE TABLE t (a text CHECK (current_setting('x', true) IS NULL));", ["denied_word"]],
    ["current_schema in a default", "CREATE TABLE t (a text DEFAULT current_schema());", ["denied_word"]],
    ["COPY", "CREATE TABLE t (id int); COPY t FROM PROGRAM 'echo';", ["denied_word", "unsupported_statement"]],
    ["nothing but comments", "-- only a comment\n/* and another */", ["no_statements"]],
    ["unterminated string", "CREATE TABLE t (a text DEFAULT 'oops);", ["unterminated_literal"]],
    ["unterminated comment", "CREATE TABLE t (id int); /* never closed", ["unterminated_comment"]]
  ];
  for (const [name, sql, expected] of refused) {
    const found: string[] = lintCodes(sql);
    for (const code of expected) assert.ok(found.includes(code), `${name}: expected ${code}, got ${found.join(",")}`);
  }
});

test("lexical layer: negative controls. Ordinary DDL, and the same words inside strings, comments and quoted identifiers, are accepted", () => {
  const accepted: Array<[string, string]> = [
    ["a typical table", "CREATE TABLE IF NOT EXISTS t (id text PRIMARY KEY, n numeric(10,2) DEFAULT 1.5, j jsonb DEFAULT '{}'::jsonb, c timestamptz DEFAULT now(), r text REFERENCES o(id) ON DELETE SET NULL, UNIQUE (n));"],
    ["ALTER and indexes", "ALTER TABLE t ADD COLUMN IF NOT EXISTS z text; ALTER TABLE t ALTER COLUMN z SET DEFAULT 'x'; CREATE INDEX IF NOT EXISTS i ON t (z); CREATE UNIQUE INDEX IF NOT EXISTS u ON t (z);"],
    ["lower case and odd spacing", "create   table\n  if not exists t (id int);\nalter table t add column x int;"],
    ["denied words in a string", "CREATE TABLE t (a text DEFAULT 'SELECT public.x; SET search_path; pg_sleep; $$');"],
    ["denied words in line and block comments", "-- SELECT public.x; SET search_path = public\n/* DROP TABLE a.b; /* nested pg_sleep */ */\nCREATE TABLE t (id int);"],
    ["denied words as quoted identifiers", 'CREATE TABLE t ("select" int, "public.x" int, "search_path" int);'],
    ["a number with a decimal point", "CREATE TABLE t (a numeric DEFAULT 0.5, b numeric DEFAULT 10.25, c double precision DEFAULT 1e3);"],
    ["escape string with a backslash-quote", "CREATE TABLE t (a text DEFAULT E'it\\'s fine; SELECT public.x');"],
    ["Windows line endings", "CREATE TABLE t (\r\n  id int\r\n);\r\n"]
  ];
  for (const [name, sql] of accepted) assert.deepEqual(lintMigrationSql(sql), [], name);
});

test("lexical layer: each problem names the statement it is in", () => {
  const problems = lintMigrationSql("CREATE TABLE ok (id int);\nCREATE TABLE public.bad (id int);\nDROP TABLE ok;");
  assert.deepEqual(problems.map((p) => [p.code, p.statement]), [["qualified_name", 0], ["unsupported_statement", 3]]);
});

// ---------------------------------------------------------------------------
// Snapshot diff and session state. Pure, always run.
// ---------------------------------------------------------------------------
const snap = (entries: Record<string, [string, string]>): CatalogSnapshot =>
  new Map(Object.entries(entries).map(([key, [schema, digest]]) => [key, { schema, digest }]));

test("snapshot diff: added, changed and removed entries, with schema filters", () => {
  const before = snap({ "rel:a.t:r": ["a", "1"], "rel:b.u:r": ["b", "1"], "rel:b.gone:r": ["b", "1"], "ns:b": ["b", "1"], "role:x": ["", "1"] });
  const after = snap({ "rel:a.t:r": ["a", "2"], "rel:b.u:r": ["b", "1"], "rel:b.new:r": ["b", "1"], "ns:b": ["b", "1"], "role:x": ["", "2"], "role:y": ["", "1"] });
  assert.deepEqual(diffSnapshots(before, before), { added: [], removed: [], changed: [] });
  assert.deepEqual(diffSnapshots(before, after), { added: ["rel:b.new:r", "role:y"], removed: ["rel:b.gone:r"], changed: ["rel:a.t:r", "role:x"] });
  // The target schema is ignored; global entries (no schema) never are.
  assert.deepEqual(diffSnapshots(before, after, { ignoreSchemas: ["a"] }), { added: ["rel:b.new:r", "role:y"], removed: ["rel:b.gone:r"], changed: ["role:x"] });
  assert.deepEqual(diffSnapshots(before, after, { ignoreSchemas: ["a", "b"] }), { added: ["role:y"], removed: [], changed: ["role:x"] });
  assert.deepEqual(diffSnapshots(before, after, { onlySchema: "b" }), { added: ["rel:b.new:r"], removed: ["rel:b.gone:r"], changed: [] });
  assert.deepEqual(changedTables(before, after, "a"), ["t"]);
  assert.deepEqual(changedTables(before, after, "b"), ["new"]);
});

test("session state: a changed search_path or role is reported", () => {
  const base = { searchPath: "app", currentUser: "mig", sessionUser: "mig" };
  assert.deepEqual(sessionChanges(base, { ...base }), []);
  assert.deepEqual(sessionChanges(base, { ...base, searchPath: "public" }).map((p) => p.object), ["search_path"]);
  assert.deepEqual(sessionChanges(base, { ...base, currentUser: "other" }).map((p) => p.object), ["role"]);
});

// ---------------------------------------------------------------------------
// Inheritance and partitioning in the comparison. Pure, always run.
// ---------------------------------------------------------------------------
test("compare: inheritance involving a baseline table is refused in either direction and at any depth", () => {
  const expected = [tbl("worlds", [col("id")])];
  const same = () => [tbl("worlds", [col("id")])];
  assert.deepEqual(compareSchemas(expected, same()), []);

  const child = compareSchemas(expected, [tbl("worlds", [col("id")], [], [], { inheritedBy: ["ev_child"] })]);
  assert.deepEqual(codes(child), ["unexpected_inheritance"]);
  assert.match(child[0]!.detail, /ev_child inherits from worlds.*SELECT on worlds also returns their rows/);

  const parent = compareSchemas(expected, [tbl("worlds", [col("id")], [], [], { inheritsFrom: ["ev_parent"] })]);
  assert.deepEqual(codes(parent), ["unexpected_inheritance"]);
  assert.match(parent[0]!.detail, /worlds inherits from ev_parent/);

  const deep = compareSchemas(expected, [tbl("worlds", [col("id")], [], [], { inheritedBy: ["ev_child", "ev_grandchild"], inheritsFrom: ["ev_p1", "ev_p2"] })]);
  assert.deepEqual(codes(deep), ["unexpected_inheritance", "unexpected_inheritance"]);
  assert.ok(deep.some((p) => /ev_child, ev_grandchild inherit from worlds/.test(p.detail)));
  assert.ok(deep.some((p) => /inherits from ev_p1, ev_p2/.test(p.detail)));

  // A relationship in another schema is reported schema-qualified.
  assert.match(compareSchemas(expected, [tbl("worlds", [col("id")], [], [], { inheritedBy: ["other.child"] })])[0]!.detail, /other\.child/);
});

test("compare: an inheritance relationship that is EXPECTED must be there, and equal sets pass", () => {
  const expected = [tbl("child", [col("id")], [], [], { inheritsFrom: ["parent"] })];
  assert.deepEqual(compareSchemas(expected, [tbl("child", [col("id")], [], [], { inheritsFrom: ["parent"] })]), []);
  assert.deepEqual(codes(compareSchemas(expected, [tbl("child", [col("id")])])), ["missing_inheritance"]);
});

test("compare: partitioning is reported as partitioning, never as inheritance", () => {
  const expected = [tbl("t", [col("id")])];
  const partitioned = compareSchemas(expected, [tbl("t", [col("id")], [], [], { kind: "p", partitionKey: "HASH (id)" })]);
  assert.deepEqual(codes(partitioned), ["partitioning_mismatch", "partitioning_mismatch"]);
  assert.ok(partitioned.some((p) => /partitioned, expected an ordinary table/.test(p.detail)));
  assert.ok(partitioned.some((p) => /partition key HASH \(id\)/.test(p.detail)));

  const asPartition = compareSchemas(expected, [tbl("t", [col("id")], [], [], { isPartition: true, partitionBound: "FOR VALUES IN ('x')", partitionOf: ["p"] })]);
  assert.ok(asPartition.every((p) => p.code === "partitioning_mismatch"), JSON.stringify(asPartition));
  assert.ok(asPartition.some((p) => /is a partition/.test(p.detail)));

  const withPartitions = compareSchemas([tbl("t", [col("id")], [], [], { kind: "p", partitionKey: "HASH (id)" })],
    [tbl("t", [col("id")], [], [], { kind: "p", partitionKey: "HASH (id)", partitionedInto: ["t_0"] })]);
  assert.deepEqual(codes(withPartitions), ["partitioning_mismatch"]);
  assert.ok(!codes(partitioned).includes("unexpected_inheritance") && !codes(asPartition).includes("unexpected_inheritance"));
});

test("compare: the partition diagnostic describes BOTH sides, including a bound that differs between two partitions", () => {
  const part = (bound: string, parent = "ev_pp") => tbl("world_events", [col("id")], [], [], { isPartition: true, partitionBound: bound, partitionOf: [parent] });
  const standalone = () => tbl("world_events", [col("id")]);

  // A table that should be standalone has been attached as a partition.
  const attached = compareSchemas([standalone()], [part("FOR VALUES IN ('w1')")]).filter((p) => /table is a partition \(/.test(p.detail));
  assert.equal(attached.length, 1);
  assert.match(attached[0]!.detail, /table is a partition \(FOR VALUES IN \('w1'\)\) of ev_pp, expected a standalone table/);

  // A table that should be a partition has been detached.
  const detached = compareSchemas([part("FOR VALUES IN ('w1')")], [standalone()]).filter((p) => /table is a standalone table/.test(p.detail));
  assert.equal(detached.length, 1);
  assert.match(detached[0]!.detail, /table is a standalone table, expected a partition \(FOR VALUES IN \('w1'\)\) of ev_pp/);

  // Both are partitions of the same parent, only the bound differs: reported, and not described as "standalone".
  const rebounded = compareSchemas([part("FOR VALUES IN ('w1')")], [part("FOR VALUES IN ('w2')")]);
  assert.deepEqual(rebounded.map((p) => p.code), ["partitioning_mismatch"], "exactly one problem: nothing else reports this");
  assert.match(rebounded[0]!.detail, /table is a partition \(FOR VALUES IN \('w2'\)\) of ev_pp, expected a partition \(FOR VALUES IN \('w1'\)\) of ev_pp/);
  assert.doesNotMatch(rebounded[0]!.detail, /standalone/);

  // Identical partitions: no problem.
  assert.deepEqual(compareSchemas([part("FOR VALUES IN ('w1')")], [part("FOR VALUES IN ('w1')")]), []);
});

test("replay faithfulness: a nullable column or plain index the migration added but the replay did not is refused, one that was already there is not", () => {
  const expected = [tbl("t", [col("id")], [], [])];
  const idx = { unique: false, def: "CREATE INDEX ON t USING btree (id)" };
  const before = [tbl("t", [col("id"), col("legacy")], [], [idx])];
  const unchanged = [tbl("t", [col("id"), col("legacy")], [], [idx])];
  assert.deepEqual(findIntroducedExtras(expected, before, unchanged), [], "pre-existing extras are tolerated");
  const added = [tbl("t", [col("id"), col("legacy"), col("added_now")], [], [idx, { unique: false, def: "CREATE INDEX ON t USING btree (added_now)" }])];
  const problems = findIntroducedExtras(expected, before, added);
  assert.deepEqual(problems.map((p) => p.code), ["unexpected_target_change", "unexpected_target_change"]);
  assert.ok(problems.some((p) => /added column added_now/.test(p.detail)) && problems.some((p) => /CREATE INDEX ON t USING btree \(added_now\)/.test(p.detail)));
  // A table that did not exist before: everything extra is new.
  assert.equal(findIntroducedExtras(expected, [], [tbl("t", [col("id"), col("x")])]).length, 1);
});

test("options: the two new options must be functions", async () => {
  const untouched = new Proxy({}, { get: () => { throw new Error("the connection must not be touched"); } }) as unknown as pg.Client;
  for (const name of ["lintMigration", "containMigration"] as const) {
    const error = await errorOf(runMigrationsStrict(untouched, [], { [name]: "yes" as unknown as () => boolean }));
    assert.equal(error?.code, "invalid_option", name);
  }
});

// ---------------------------------------------------------------------------
// Helpers for the database-backed containment and inheritance tests
// ---------------------------------------------------------------------------
type Problem = { code: string; table?: string; object?: string; detail: string };
const problemsOf = (error: MigrationError | null) => ((error?.details ?? []) as Problem[]);
const detailsText = (error: MigrationError | null) => problemsOf(error).map((p) => `${p.code}|${p.object ?? p.table ?? ""}|${p.detail}`).join("\n");
const hexId = () => crypto.randomBytes(4).toString("hex");

/** A second schema in the same database that a migration must not touch. Dropped afterwards. */
async function withOutside(fn: (outside: string, admin: pg.Client) => Promise<void>) {
  const outside = `mw_out_${hexId()}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${outside}; CREATE TABLE ${outside}.t (id int PRIMARY KEY, n text)`);
  try {
    await fn(outside, admin);
  } finally {
    await admin.query(`DROP SCHEMA ${outside} CASCADE`).catch(() => undefined);
    await admin.end();
  }
}

/** What a refused migration must leave behind: nothing recorded, nothing created, session as it was. */
async function assertRefusedCleanly(client: pg.Client, error: MigrationError | null, expected: { code: string; tablesBefore: string[]; scratchBefore: number; pathBefore: string; label: string }) {
  const { code, tablesBefore, scratchBefore, pathBefore, label } = expected;
  assert.ok(error instanceof MigrationError, `${label}: expected a MigrationError, got ${String(error)}`);
  assert.equal(error.code, code, `${label}: ${error.message.split("\n")[0]}`);
  assert.equal(error.connectionUnsafe, false, `${label}: a refusal leaves the connection usable`);
  assert.deepEqual(await ledgerVersions(client), [], `${label}: no ledger row`);
  assert.deepEqual((await tablesOf(client)).filter((t) => t !== "schema_migrations"), tablesBefore.filter((t) => t !== "schema_migrations"), `${label}: no table created in or removed from the target`);
  assert.equal(await scratchSchemas(client), scratchBefore, `${label}: scratch schema removed`);
  assert.equal((await client.query("SHOW search_path")).rows[0].search_path, pathBefore, `${label}: search_path as before`);
  assert.equal(await ownLockCount(client), 0, `${label}: lock released`);
  assert.equal((await client.query("SELECT 1 AS ok")).rows[0].ok, 1, `${label}: connection still usable`);
}

async function snapshotState(client: pg.Client) {
  return {
    tablesBefore: await tablesOf(client),
    scratchBefore: await scratchSchemas(client),
    pathBefore: (await client.query("SHOW search_path")).rows[0].search_path as string
  };
}

// ---------------------------------------------------------------------------
// C1: containment
// ---------------------------------------------------------------------------
test("C1.1 a schema-qualified CREATE TABLE public... is refused, by both layers, and nothing is left behind", { skip }, async () => {
  const name = `ev_escaped_${hexId()}`;
  const sql = `CREATE TABLE IF NOT EXISTS legit (id int);\nCREATE TABLE IF NOT EXISTS public.${name} (id int);`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  const publicHas = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename=$1", [name])).rows[0].n as number;
  try {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const state = await snapshotState(client);
      // Layer 1: the lexical check refuses it before it runs.
      const lexical = await errorOf(runMigrationsStrict(client, loadMigrations(dirWith({ "0001_x.sql": sql }))));
      await assertRefusedCleanly(client, lexical, { code: "unsupported_migration_sql", ...state, label: "lexical" });
      assert.ok(problemsOf(lexical).some((p) => p.code === "qualified_name" && /public\./.test(p.detail)), detailsText(lexical));
      assert.equal(await publicHas(), 0, "lexical: nothing was created in public");
      // Layer 2 alone: with the lexical check off, the catalog snapshot catches it.
      const dynamic = await errorOf(runMigrations(client, loadMigrations(dirWith({ "0001_x.sql": sql }))));
      await assertRefusedCleanly(client, dynamic, { code: "containment_violation", ...state, label: "dynamic" });
      assert.ok(problemsOf(dynamic).some((p) => p.code === "outside_effect" && p.object === `rel:public.${name}:r`), detailsText(dynamic));
      assert.match(dynamic!.message, /not committed and no ledger record was written/);
      assert.equal(await publicHas(), 0, "dynamic: the table in public was rolled back");
      assert.ok(!(await tablesOf(client)).includes("legit"), "dynamic: the legitimate table in the same migration was rolled back too");
    });
  } finally {
    await admin.query(`DROP TABLE IF EXISTS public.${name}`).catch(() => undefined);
    await admin.end();
  }
});

test("C1.2 changing search_path to another schema and restoring it is refused, even over real drift the plain baseline refuses", { skip }, async () => {
  await withOutside(async (outside) => {
    await withSchema(async ({ connect, schema }) => {
      const client = await connect();
      await client.query(BASELINE_SQL);
      await client.query("ALTER TABLE worlds DROP COLUMN head_sequence");
      const state = await snapshotState(client);
      const sneaky = `SET LOCAL search_path = ${outside};\n${BASELINE_SQL}\nSET LOCAL search_path = ${schema};\n`;

      // Control: the unwrapped baseline is refused for this drift.
      const plain = await errorOf(runMigrations(client, loadBaselineMigrations()));
      assert.equal(plain?.code, "schema_incompatible", "control: the plain baseline is refused");

      const lexical = await errorOf(runMigrationsStrict(client, loadMigrations(dirWith({ "0001_baseline.sql": sneaky }))));
      await assertRefusedCleanly(client, lexical, { code: "unsupported_migration_sql", ...state, label: "lexical" });
      assert.ok(problemsOf(lexical).some((p) => p.code === "denied_word" && /search_path/.test(p.detail)), detailsText(lexical));

      const dynamic = await errorOf(runMigrations(client, loadMigrations(dirWith({ "0001_baseline.sql": sneaky }))));
      await assertRefusedCleanly(client, dynamic, { code: "containment_violation", ...state, label: "dynamic" });
      const created = problemsOf(dynamic).filter((p) => p.code === "outside_effect" && p.object?.startsWith(`rel:${outside}.`));
      assert.ok(created.length >= 14, `the 14 baseline tables landed in the other schema: ${created.length}`);
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=$1`, [outside])).rows[0].n, 1, "rolled back: only the original table remains in the other schema");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='worlds' AND column_name='head_sequence' AND table_schema=$1", [schema])).rows[0].n, 0, "the drift is still reported, not hidden");
    });
  });
});

test("C1.2b a search_path change that is NOT restored is caught as session state as well as the objects it misplaced", { skip }, async () => {
  await withOutside(async (outside) => {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const state = await snapshotState(client);
      const error = await errorOf(runMigrations(client, loadMigrations(dirWith({ "0001_x.sql": `SET LOCAL search_path = ${outside}; CREATE TABLE IF NOT EXISTS ev_misplaced (id int);` }))));
      await assertRefusedCleanly(client, error, { code: "containment_violation", ...state, label: "unrestored" });
      const found = problemsOf(error).map((p) => p.code);
      assert.ok(found.includes("session_state_changed") && found.includes("outside_effect"), detailsText(error));
    });
  });
});

const OUTSIDE_EFFECTS: Array<{ name: string; sql: (o: string) => string; lexical: string; key: RegExp; undone: (o: string, admin: pg.Client) => Promise<boolean> }> = [
  {
    name: "modify an existing table outside the target (ALTER TABLE other.t ADD COLUMN)",
    sql: (o) => `ALTER TABLE ${o}.t ADD COLUMN x int;`, lexical: "qualified_name", key: /^rel:mw_out_\w+\.t:r$/,
    undone: async (o, a) => (await a.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name='t' AND column_name='x'", [o])).rows[0].n === 0
  },
  {
    name: "change privileges on an existing table outside the target (GRANT)",
    sql: (o) => `GRANT ALL ON ${o}.t TO PUBLIC;`, lexical: "unsupported_statement", key: /^rel:mw_out_\w+\.t:r$/,
    undone: async (o, a) => (await a.query("SELECT relacl IS NULL AS clean FROM pg_class WHERE oid = ($1 || '.t')::regclass", [o])).rows[0].clean === true
  },
  {
    name: "move a table out of the target (ALTER TABLE ... SET SCHEMA)",
    sql: (o) => `CREATE TABLE moved (id int); ALTER TABLE moved SET SCHEMA ${o};`, lexical: "set_schema", key: /^rel:mw_out_\w+\.moved:r$/,
    undone: async (o, a) => (await a.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=$1 AND tablename='moved'", [o])).rows[0].n === 0
  },
  {
    name: "create a function outside the target",
    sql: (o) => `CREATE FUNCTION ${o}.ev_f() RETURNS int LANGUAGE sql AS 'SELECT 1';`, lexical: "unsupported_statement", key: /^fn:mw_out_\w+\.ev_f\(\)$/,
    undone: async (o, a) => (await a.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname='ev_f' AND pronamespace = $1::regnamespace", [o])).rows[0].n === 0
  },
  {
    name: "drop a table outside the target",
    sql: (o) => `DROP TABLE ${o}.t;`, lexical: "unsupported_statement", key: /^rel:mw_out_\w+\.t:r$/,
    undone: async (o, a) => (await a.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=$1 AND tablename='t'", [o])).rows[0].n === 1
  },
  {
    name: "create a schema",
    sql: (o) => `CREATE SCHEMA ${o}_new;`, lexical: "unsupported_statement", key: /^ns:mw_out_\w+_new$/,
    undone: async (o, a) => (await a.query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname=$1", [`${o}_new`])).rows[0].n === 0
  },
  {
    name: "create a role (a global object)",
    sql: (o) => `CREATE ROLE ${o}_r;`, lexical: "unsupported_statement", key: /^role:mw_out_\w+_r$/,
    undone: async (o, a) => (await a.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname=$1", [`${o}_r`])).rows[0].n === 0
  }
];

test("C1.3 changing or creating things outside the target schema is refused, and every effect is rolled back", { skip }, async () => {
  for (const effect of OUTSIDE_EFFECTS) {
    await withOutside(async (outside, admin) => {
      try {
        await withSchema(async ({ connect }) => {
          const client = await connect();
          const state = await snapshotState(client);
          const dir = () => loadMigrations(dirWith({ "0001_x.sql": effect.sql(outside) }));

          const lexical = await errorOf(runMigrationsStrict(client, dir()));
          await assertRefusedCleanly(client, lexical, { code: "unsupported_migration_sql", ...state, label: `${effect.name} / lexical` });
          assert.ok(problemsOf(lexical).some((p) => p.code === effect.lexical), `${effect.name}: lexical expected ${effect.lexical}: ${detailsText(lexical)}`);

          const dynamic = await errorOf(runMigrations(client, dir()));
          await assertRefusedCleanly(client, dynamic, { code: "containment_violation", ...state, label: `${effect.name} / dynamic` });
          assert.ok(problemsOf(dynamic).some((p) => p.code === "outside_effect" && effect.key.test(p.object ?? "")), `${effect.name}: ${detailsText(dynamic)}`);
          assert.ok(await effect.undone(outside, admin), `${effect.name}: the effect must be rolled back`);
        });
      } finally {
        await admin.query(`DROP ROLE IF EXISTS ${outside}_r`).catch(() => undefined);
      }
    });
  }
});

test("C1.3b containment applies to every migration, not only the verified one, and the opt-out is explicit", { skip }, async () => {
  await withOutside(async (outside) => {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const dir = dirWith({ "0001_a.sql": "CREATE TABLE a (id int);", "0002_b.sql": `CREATE TABLE b (id int); CREATE TABLE ${outside}.leak (id int);` });
      const refused = await errorOf(runMigrations(client, loadMigrations(dir)));
      assert.equal(refused?.code, "containment_violation");
      assert.deepEqual(await ledgerVersions(client), [1], "0001 stays committed, 0002 recorded nothing");
      assert.ok(!(await tablesOf(client)).includes("b"), "0002 rolled back");
      const allowed = await runMigrations(client, loadMigrations(dir), { containMigration: (migration) => migration.version !== 2 });
      assert.deepEqual(allowed.applied, ["0002_b"], "an explicit opt-out lets that one migration through");
    });
  });
});

test("C1.3c another session's DDL during a migration is not mistaken for the migration's own effect", { skip }, async () => {
  await withOutside(async (outside, admin) => {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const running = runMigrations(client, loadMigrations(dirWith({ "0001_slow.sql": "CREATE TABLE slow (id int); SELECT pg_sleep(1.2);" })));
      await sleep(400);
      await admin.query(`CREATE TABLE ${outside}.by_someone_else (id int); CREATE ROLE ${outside}_other`);
      try {
        const result = await running;
        assert.deepEqual(result.applied, ["0001_slow"]);
      } finally {
        await admin.query(`DROP ROLE IF EXISTS ${outside}_other`).catch(() => undefined);
      }
    });
  });
});

/** The expected-state replay reproduces the real run. These migrations make the two differ on purpose (lexical layer off). */
const IS_REPLAY = "current_schema() LIKE 'mw_expected_%'";

test("C1.4 an empty or incomplete replay against a populated target is refused", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    await client.query(BASELINE_SQL); // populated target
    await client.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
    const state = await snapshotState(client);

    // Empty: the replay does nothing at all while the real run creates a table.
    const empty = await errorOf(runMigrations(client, loadMigrations(dirWith({ "0001_x.sql": `DO $m$ BEGIN IF ${IS_REPLAY} THEN RETURN; END IF; CREATE TABLE ev_real_only (id int); END $m$;` }))));
    await assertRefusedCleanly(client, empty, { code: "containment_violation", ...state, label: "empty replay" });
    const emptyCodes = problemsOf(empty).map((p) => p.code);
    assert.ok(emptyCodes.includes("replay_empty") && emptyCodes.includes("unexpected_target_change"), detailsText(empty));

    // Incomplete: the replay produces one of the two tables the real run creates.
    const incomplete = await errorOf(runMigrations(client, loadMigrations(dirWith({
      "0001_x.sql": `DO $m$ BEGIN CREATE TABLE ev_both (id int); IF NOT (${IS_REPLAY}) THEN CREATE TABLE ev_real_only (id int); END IF; END $m$;`
    }))));
    await assertRefusedCleanly(client, incomplete, { code: "containment_violation", ...state, label: "incomplete replay" });
    assert.ok(problemsOf(incomplete).some((p) => p.code === "unexpected_target_change" && p.object === "ev_real_only"), detailsText(incomplete));
    assert.ok(!problemsOf(incomplete).some((p) => p.code === "replay_empty"), "the replay was not empty");
    assert.equal((await client.query("SELECT count(*)::int AS n FROM worlds WHERE id='keep'")).rows[0].n, 1, "existing data untouched");
  });
});

test("C1.5 an unexpected object or change in the target that the replay does not reproduce is refused; pre-existing unrelated objects are not", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    await client.query(BASELINE_SQL);
    const state = await snapshotState(client);
    const real = (statement: string) => `${BASELINE_SQL}\nDO $m$ BEGIN IF NOT (${IS_REPLAY}) THEN ${statement} END IF; END $m$;`;

    const cases: Array<[string, string, RegExp]> = [
      ["an extra table", "CREATE TABLE ev_unexpected (id int);", /table ev_unexpected in the target, but the replay did not produce it/],
      ["an extra nullable column on a baseline table", "ALTER TABLE worlds ADD COLUMN ev_extra text;", /added column ev_extra to worlds, but the replay did not/],
      ["an extra plain index on a baseline table", "CREATE INDEX ev_idx ON worlds (name);", /added CREATE INDEX ON worlds USING btree \(name\), but the replay did not/]
    ];
    for (const [label, statement, expected] of cases) {
      const error = await errorOf(runMigrations(client, loadMigrations(dirWith({ "0001_x.sql": real(statement) }))));
      await assertRefusedCleanly(client, error, { code: "containment_violation", ...state, label });
      assert.ok(problemsOf(error).some((p) => p.code === "unexpected_target_change" && expected.test(p.detail)), `${label}: ${detailsText(error)}`);
    }

    // Negative control: the same kinds of extras, but already present before the run, are tolerated (they are not the migration's doing).
    await client.query("CREATE TABLE legacy_notes (id int); ALTER TABLE users ADD COLUMN email text; CREATE INDEX users_email_idx ON users (email)");
    const accepted = await runMigrations(client, loadBaselineMigrations());
    assert.deepEqual(accepted.applied, ["0001_baseline"]);
    assert.ok((await tablesOf(client)).includes("legacy_notes"), "pre-existing objects are left alone");
  });
});

test("C1.6 a replay that escapes its scratch schema is refused", { skip }, async () => {
  await withOutside(async (outside) => {
    await withSchema(async ({ connect }) => {
      const client = await connect();
      const state = await snapshotState(client);
      // The real run is clean. Only the replay writes outside its scratch schema.
      const sql = `CREATE TABLE ok (id int);\nDO $m$ BEGIN IF ${IS_REPLAY} THEN EXECUTE 'CREATE TABLE ${outside}.replay_leak (id int)'; END IF; END $m$;`;
      const error = await errorOf(runMigrations(client, loadMigrations(dirWith({ "0001_x.sql": sql }))));
      await assertRefusedCleanly(client, error, { code: "containment_violation", ...state, label: "replay escape" });
      assert.ok(problemsOf(error).some((p) => p.code === "replay_outside_effect" && p.object === `rel:${outside}.replay_leak:r`), detailsText(error));
    });
  });
});

test("C1.7 the shipped baseline still works under every default: fresh, repeated, and adopting an existing schema", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const fresh = await connect();
    const scratchBefore = await scratchSchemas(fresh);
    assert.deepEqual((await runMigrationsStrict(fresh, loadBaselineMigrations())).applied, ["0001_baseline"], "fresh database, default lexical + containment + verification");
    assert.deepEqual((await runMigrationsStrict(fresh, loadBaselineMigrations())).applied, [], "second run applies nothing");
    assert.equal(await scratchSchemas(fresh), scratchBefore, "no scratch schema left behind");
    assert.equal((await tablesOf(fresh)).filter((t) => t !== "schema_migrations").length, 14, "the 14 baseline tables");
  });
  await withSchema(async ({ connect }) => {
    const existing = await connect();
    await existing.query(BASELINE_SQL);
    await existing.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
    assert.deepEqual((await runMigrationsStrict(existing, loadBaselineMigrations())).applied, ["0001_baseline"], "existing compatible schema, all defaults");
    assert.equal((await existing.query("SELECT count(*)::int AS n FROM worlds WHERE id='keep'")).rows[0].n, 1);
  });
});

// ---------------------------------------------------------------------------
// C2: inheritance and partitioning
// ---------------------------------------------------------------------------
const INHERITANCE_CASES: Array<{ id: string; name: string; setup: string | ((outside: string) => string); mention: RegExp }> = [
  { id: "C2.1", name: "a child table inherits from a baseline table", setup: "CREATE TABLE ev_child () INHERITS (worlds); INSERT INTO ev_child (id,name,scope,owner_id) VALUES ('hidden','c','x','x')", mention: /ev_child inherits from worlds.*SELECT on worlds also returns their rows/ },
  { id: "C2.2", name: "a baseline table inherits from another table", setup: "CREATE TABLE ev_parent (created_at timestamptz); ALTER TABLE worlds INHERIT ev_parent", mention: /worlds inherits from ev_parent/ },
  { id: "C2.3a", name: "multi-level: a grandchild below a baseline table", setup: "CREATE TABLE ev_c1 () INHERITS (worlds); CREATE TABLE ev_c2 () INHERITS (ev_c1)", mention: /ev_c1, ev_c2 inherit from worlds/ },
  { id: "C2.3b", name: "multi-level: a baseline table below a two-level chain", setup: "CREATE TABLE ev_p2 (created_at timestamptz); CREATE TABLE ev_p1 () INHERITS (ev_p2); ALTER TABLE worlds INHERIT ev_p1", mention: /worlds inherits from ev_p1, ev_p2/ },
  { id: "C2.3c", name: "multi-level: a baseline table in the middle of a chain", setup: "CREATE TABLE ev_top (created_at timestamptz); ALTER TABLE worlds INHERIT ev_top; CREATE TABLE ev_leaf () INHERITS (worlds)", mention: /worlds inherits from ev_top|ev_leaf inherits from worlds/ },
  { id: "C2.3d", name: "a descendant in another schema", setup: (outside) => `CREATE TABLE ${outside}.far_child () INHERITS (worlds)`, mention: /mw_out_\w+\.far_child inherits from worlds/ },
  { id: "C2.3e", name: "a table that inherits from TWO baseline tables", setup: "CREATE TABLE ev_two (x int) INHERITS (worlds, users)", mention: /ev_two inherits from (worlds|users)/ }
];

test("C2.1-C2.3 inheritance involving a baseline table is refused in either direction and at any depth, with a clear diagnostic", { skip }, async () => {
  for (const scenario of INHERITANCE_CASES) {
    await withOutside(async (outside) => {
      await withSchema(async ({ connect }) => {
        const client = await connect();
        await client.query(BASELINE_SQL);
        await client.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
        await client.query(typeof scenario.setup === "function" ? scenario.setup(outside) : scenario.setup);
        const state = await snapshotState(client);
        const error = await errorOf(runMigrations(client, loadBaselineMigrations()));
        await assertRefusedCleanly(client, error, { code: "schema_incompatible", ...state, label: `${scenario.id} ${scenario.name}` });
        const problems = problemsOf(error);
        assert.ok(problems.some((p) => p.code === "unexpected_inheritance" && scenario.mention.test(p.detail)), `${scenario.id}: expected ${scenario.mention}\n${detailsText(error)}`);
        assert.ok(!problems.some((p) => p.code === "partitioning_mismatch"), `${scenario.id}: inheritance must not be reported as partitioning`);
        assert.match(error!.message, /not committed and no ledger record was written/);
        assert.equal((await client.query("SELECT count(*)::int AS n FROM ONLY worlds WHERE id='keep'")).rows[0].n, 1, "existing data untouched");
      });
    });
  }
});

test("C2.1b the strict defaults refuse it too (lexical layer on)", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    await client.query(BASELINE_SQL);
    await client.query("CREATE TABLE ev_child () INHERITS (worlds)");
    const error = await errorOf(runMigrationsStrict(client, loadBaselineMigrations()));
    assert.equal(error?.code, "schema_incompatible");
    assert.deepEqual(await ledgerVersions(client), []);
  });
});

test("C2.4 negative control: a valid existing schema with no inheritance is accepted, data kept, and unrelated tables are left alone", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    const client = await connect();
    await client.query(BASELINE_SQL);
    await client.query("INSERT INTO worlds (id,name,scope,owner_id) VALUES ('keep','Keep','solana','o')");
    // Unrelated tables that inherit from EACH OTHER do not involve a baseline table.
    await client.query("CREATE TABLE ev_unrelated_parent (a int); CREATE TABLE ev_unrelated_child () INHERITS (ev_unrelated_parent)");
    const result = await runMigrationsStrict(client, loadBaselineMigrations());
    assert.deepEqual(result.applied, ["0001_baseline"]);
    assert.deepEqual(await ledgerVersions(client), [1]);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM worlds WHERE id='keep'")).rows[0].n, 1);
    assert.ok((await tablesOf(client)).includes("ev_unrelated_child"));
  });
});

test("C2.5 partitioning of a baseline table is reported as partitioning, separately from inheritance", { skip }, async () => {
  await withSchema(async ({ connect }) => {
    // (a) a baseline table that is itself partitioned
    const a = await connect();
    await a.query(BASELINE_SQL);
    await a.query("DROP TABLE evidence");
    await a.query("CREATE TABLE evidence (id text, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE, kind text NOT NULL, source text NOT NULL, observation_refs jsonb NOT NULL DEFAULT '[]'::jsonb, summary text NOT NULL, quality text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()) PARTITION BY HASH (id)");
    const state = await snapshotState(a);
    const errorA = await errorOf(runMigrations(a, loadBaselineMigrations()));
    await assertRefusedCleanly(a, errorA, { code: "schema_incompatible", ...state, label: "partitioned baseline table" });
    const pa = problemsOf(errorA);
    assert.ok(pa.some((p) => p.code === "partitioning_mismatch" && /partitioned, expected an ordinary table/.test(p.detail)), detailsText(errorA));
    assert.ok(!pa.some((p) => p.code === "unexpected_inheritance"), "partitioning is not inheritance");
  });
  await withSchema(async ({ connect }) => {
    // (b) a baseline table attached as a partition of another table, and (c) a table partitioned below a baseline table is not possible, so b only
    const b = await connect();
    await b.query(BASELINE_SQL);
    await b.query("CREATE TABLE ev_pp (world_id text NOT NULL, sequence bigint NOT NULL, type text NOT NULL, actor_id text, payload jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now()) PARTITION BY LIST (world_id)");
    await b.query("ALTER TABLE ev_pp ATTACH PARTITION world_events FOR VALUES IN ('w1')");
    const state = await snapshotState(b);
    const errorB = await errorOf(runMigrations(b, loadBaselineMigrations()));
    await assertRefusedCleanly(b, errorB, { code: "schema_incompatible", ...state, label: "baseline table attached as a partition" });
    const pb = problemsOf(errorB);
    assert.ok(pb.some((p) => p.code === "partitioning_mismatch" && /world_events/.test(p.table ?? "") && /is a partition/.test(p.detail)), detailsText(errorB));
    assert.ok(!pb.some((p) => p.code === "unexpected_inheritance"), "partition membership is not ordinary inheritance");
  });
});

test("C2.6 introspection reads inheritance from the catalogs, not from names", { skip }, async () => {
  await withSchema(async ({ connect, schema }) => {
    const client = await connect();
    await client.query("CREATE TABLE a (id int); CREATE TABLE b () INHERITS (a); CREATE TABLE c () INHERITS (b); CREATE TABLE a_child_by_name (id int)");
    const byName = new Map((await introspectSchema(client, schema)).map((t) => [t.name, t]));
    assert.deepEqual(byName.get("a")!.inheritedBy, ["b", "c"], "descendants at every depth");
    assert.deepEqual(byName.get("c")!.inheritsFrom, ["a", "b"], "ancestors at every depth");
    assert.deepEqual(byName.get("b")!.inheritsFrom, ["a"]);
    assert.deepEqual(byName.get("b")!.inheritedBy, ["c"]);
    assert.deepEqual(byName.get("a_child_by_name")!.inheritsFrom, [], "a name that looks related is not a relationship");
    assert.deepEqual([byName.get("a")!.partitionOf, byName.get("a")!.partitionedInto], [[], []], "ordinary inheritance is not partitioning");
  });
});
