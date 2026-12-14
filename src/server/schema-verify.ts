import crypto from "node:crypto";
import type pg from "pg";
import {
  diffSnapshots,
  diffToProblems,
  snapshotCatalog,
  type ContainmentProblem
} from "./migration-containment.ts";

/**
 * Structural AND behavioural verification of a migration's result (used for the
 * baseline) and validation of the runner's own ledger table.
 *
 * The expected structure is not written by hand for the baseline. The
 * migration's own SQL is replayed into a scratch schema inside the same
 * transaction, the scratch schema is introspected, and the real schema is
 * compared with it. The comparison is limited to the tables the migration
 * creates ("baseline-owned"). Per table it compares:
 *
 *   structure   - the object is a real table (a view of the same name fails);
 *                 columns: type, nullability, default, identity, generation, collation;
 *                 constraints (primary key, unique, check, foreign key, exclusion) and
 *                 indexes, by definition (names are ignored); column order is not compared.
 *   behaviour   - things that change what a write or a read does without changing a column:
 *                 triggers (definition and enabled state), rewrite rules, row level security
 *                 (enabled, forced, and the policies), and the options of the sequence behind
 *                 an identity or serial column (type, start, increment, min, max, cache, cycle;
 *                 never its current value).
 *   durability  - LOGGED versus UNLOGGED (an UNLOGGED table is emptied by crash recovery).
 *   inheritance - ordinary table inheritance involving a baseline table, in EITHER direction and
 *                 at ANY depth (ancestors and descendants, read from pg_inherits). Inheritance
 *                 changes query results: SELECT on a parent returns its descendants' rows.
 *   partitioning- kind (ordinary or partitioned), partition key, and partition membership.
 *                 Partition links are stored in pg_inherits too, but are reported as
 *                 partitioning_mismatch, never as inheritance.
 *
 * EXTRAS are tolerated only when they cannot change what the baseline's own
 * writes do: other tables, extra columns that are nullable or have a default,
 * and extra non-unique indexes. An extra NOT NULL column without a default, or
 * an extra constraint, unique index, trigger, rule or policy on a baseline table
 * is refused.
 *
 * NOT compared (unmanaged operational configuration, by decision): privileges
 * and ownership, comments, storage parameters, tablespace and access method,
 * publications and event triggers. They are accepted silently; see
 * docs/agents/A1.1-migrations.md.
 *
 * Nothing here repairs anything. The caller decides what to do with the problems.
 */
type Queryable = Pick<pg.Client, "query">;

export type ColumnInfo = {
  name: string;
  type: string;
  notNull: boolean;
  default: string | null;
  identity: string;
  generated: string;
  /** schema-qualified collation name, or null for types without collation */
  collation: string | null;
  /** options of the sequence behind this column, or null when it has none */
  sequence: string | null;
};
export type ConstraintInfo = { type: string; def: string };
export type IndexInfo = { unique: boolean; def: string };
export type TableInfo = {
  name: string;
  /** pg_class.relkind: 'r' ordinary table, 'p' partitioned table */
  kind: string;
  /** pg_class.relpersistence: 'p' permanent (LOGGED), 'u' UNLOGGED, 't' temporary */
  persistence: string;
  /** true when this table is itself a partition of another table */
  isPartition: boolean;
  /** pg_get_partkeydef for a partitioned table, otherwise null */
  partitionKey: string | null;
  /** the partition bound of a partition, otherwise null */
  partitionBound: string | null;
  /** ordinary inheritance: every table this one inherits from, directly or through others (schema.name, or name inside the schema being read) */
  inheritsFrom: string[];
  /** ordinary inheritance: every table that inherits from this one, directly or through others */
  inheritedBy: string[];
  /** partitioning: tables this one is a partition of, at any depth */
  partitionOf: string[];
  /** partitioning: partitions below this table, at any depth */
  partitionedInto: string[];
  rowSecurity: boolean;
  forceRowSecurity: boolean;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  indexes: IndexInfo[];
  policies: string[];
  triggers: string[];
  rules: string[];
};

export type SchemaProblemCode =
  | "missing_table"
  | "wrong_object"
  | "missing_column"
  | "column_mismatch"
  | "extra_required_column"
  | "missing_constraint"
  | "unexpected_constraint"
  | "missing_index"
  | "unexpected_unique_index"
  | "persistence_mismatch"
  | "unexpected_inheritance"
  | "missing_inheritance"
  | "partitioning_mismatch"
  | "row_security_mismatch"
  | "missing_policy"
  | "unexpected_policy"
  | "missing_trigger"
  | "unexpected_trigger"
  | "missing_rule"
  | "unexpected_rule";

export type SchemaProblem = { code: SchemaProblemCode; table: string; detail: string };

/** Raised when verification cannot be performed at all (as opposed to finding a mismatch). */
export class SchemaVerificationUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaVerificationUnavailable";
  }
}

const constraintKey = (c: ConstraintInfo) => `${c.type}|${c.def}`;
const persistenceLabel = (p: string) => (p === "p" ? "LOGGED" : p === "u" ? "UNLOGGED" : p === "t" ? "TEMPORARY" : `'${p}'`);

function diffMultiset(expected: string[], actual: string[]): { missing: string[]; extra: string[] } {
  const available = new Map<string, number>();
  for (const item of actual) available.set(item, (available.get(item) ?? 0) + 1);
  const missing: string[] = [];
  for (const item of expected) {
    const count = available.get(item) ?? 0;
    if (count === 0) missing.push(item);
    else available.set(item, count - 1);
  }
  const extra: string[] = [];
  for (const [item, count] of available) for (let i = 0; i < count; i += 1) extra.push(item);
  return { missing, extra };
}

export function compareSchemas(expected: TableInfo[], actual: TableInfo[]): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const actualByName = new Map(actual.map((table) => [table.name, table]));

  for (const want of expected) {
    const have = actualByName.get(want.name);
    if (!have) {
      problems.push({ code: "missing_table", table: want.name, detail: "no such table (a view or other object of that name does not count)" });
      continue;
    }

    if (have.persistence !== want.persistence) {
      problems.push({ code: "persistence_mismatch", table: want.name, detail: `table is ${persistenceLabel(have.persistence)}, expected ${persistenceLabel(want.persistence)}` });
    }
    if (have.kind !== want.kind) {
      problems.push({ code: "partitioning_mismatch", table: want.name, detail: `table is ${have.kind === "p" ? "partitioned" : "an ordinary table"}, expected ${want.kind === "p" ? "partitioned" : "an ordinary table"}` });
    }
    if (have.partitionKey !== want.partitionKey) {
      problems.push({ code: "partitioning_mismatch", table: want.name, detail: `partition key ${have.partitionKey ?? "none"}, expected ${want.partitionKey ?? "none"}` });
    }
    if (have.isPartition !== want.isPartition || have.partitionBound !== want.partitionBound) {
      const describe = (info: TableInfo) => (info.isPartition ? `a partition (${info.partitionBound ?? "?"}) of ${info.partitionOf.join(", ") || "another table"}` : "a standalone table");
      problems.push({ code: "partitioning_mismatch", table: want.name, detail: `table is ${describe(have)}, expected ${describe(want)}` });
    }
    for (const [field, label] of [["partitionOf", "is a partition of"], ["partitionedInto", "has partitions"]] as const) {
      const delta = diffMultiset(want[field], have[field]);
      if (delta.missing.length > 0 || delta.extra.length > 0) {
        problems.push({ code: "partitioning_mismatch", table: want.name, detail: `table ${label} ${have[field].join(", ") || "nothing"}, expected ${want[field].join(", ") || "nothing"}` });
      }
    }
    {
      const parents = diffMultiset(want.inheritsFrom, have.inheritsFrom);
      if (parents.extra.length > 0) {
        problems.push({ code: "unexpected_inheritance", table: want.name, detail: `${want.name} inherits from ${parents.extra.join(", ")} (directly or through other tables), so its rows appear in queries on those tables` });
      }
      if (parents.missing.length > 0) {
        problems.push({ code: "missing_inheritance", table: want.name, detail: `${want.name} should inherit from ${parents.missing.join(", ")}` });
      }
      const children = diffMultiset(want.inheritedBy, have.inheritedBy);
      if (children.extra.length > 0) {
        problems.push({ code: "unexpected_inheritance", table: want.name, detail: `${children.extra.join(", ")} inherit${children.extra.length === 1 ? "s" : ""} from ${want.name} (directly or through other tables), so SELECT on ${want.name} also returns their rows` });
      }
      if (children.missing.length > 0) {
        problems.push({ code: "missing_inheritance", table: want.name, detail: `${children.missing.join(", ")} should inherit from ${want.name}` });
      }
    }
    if (have.rowSecurity !== want.rowSecurity || have.forceRowSecurity !== want.forceRowSecurity) {
      const describe = (enabled: boolean, forced: boolean) => `row level security ${enabled ? "enabled" : "disabled"}${forced ? " and forced" : ""}`;
      problems.push({
        code: "row_security_mismatch",
        table: want.name,
        detail: `${describe(have.rowSecurity, have.forceRowSecurity)}, expected ${describe(want.rowSecurity, want.forceRowSecurity)}`
      });
    }

    const haveColumns = new Map(have.columns.map((column) => [column.name, column]));
    const wantColumns = new Set(want.columns.map((column) => column.name));
    for (const wantColumn of want.columns) {
      const haveColumn = haveColumns.get(wantColumn.name);
      if (!haveColumn) {
        problems.push({ code: "missing_column", table: want.name, detail: `column ${wantColumn.name} (${wantColumn.type}) is missing` });
        continue;
      }
      const differences: string[] = [];
      if (haveColumn.type !== wantColumn.type) differences.push(`type ${haveColumn.type}, expected ${wantColumn.type}`);
      if (haveColumn.notNull !== wantColumn.notNull) differences.push(`${haveColumn.notNull ? "NOT NULL" : "nullable"}, expected ${wantColumn.notNull ? "NOT NULL" : "nullable"}`);
      if (haveColumn.default !== wantColumn.default) differences.push(`default ${haveColumn.default ?? "none"}, expected ${wantColumn.default ?? "none"}`);
      if (haveColumn.identity !== wantColumn.identity) differences.push(`identity '${haveColumn.identity}', expected '${wantColumn.identity}'`);
      if (haveColumn.generated !== wantColumn.generated) differences.push(`generated '${haveColumn.generated}', expected '${wantColumn.generated}'`);
      if (haveColumn.collation !== wantColumn.collation) differences.push(`collation ${haveColumn.collation ?? "none"}, expected ${wantColumn.collation ?? "none"}`);
      if (haveColumn.sequence !== wantColumn.sequence) differences.push(`sequence options (${haveColumn.sequence ?? "none"}), expected (${wantColumn.sequence ?? "none"})`);
      if (differences.length > 0) {
        problems.push({ code: "column_mismatch", table: want.name, detail: `column ${wantColumn.name}: ${differences.join("; ")}` });
      }
    }
    for (const haveColumn of have.columns) {
      if (wantColumns.has(haveColumn.name)) continue;
      const required = haveColumn.notNull && haveColumn.default === null && haveColumn.identity === "" && haveColumn.generated === "";
      if (required) {
        problems.push({ code: "extra_required_column", table: want.name, detail: `extra column ${haveColumn.name} is NOT NULL without a default, so inserts that the baseline allows would fail` });
      }
    }

    const available = new Map<string, number>();
    for (const constraint of have.constraints) available.set(constraintKey(constraint), (available.get(constraintKey(constraint)) ?? 0) + 1);
    for (const constraint of want.constraints) {
      const count = available.get(constraintKey(constraint)) ?? 0;
      if (count === 0) problems.push({ code: "missing_constraint", table: want.name, detail: `${constraint.def} is missing` });
      else available.set(constraintKey(constraint), count - 1);
    }
    for (const constraint of have.constraints) {
      const count = available.get(constraintKey(constraint)) ?? 0;
      if (count > 0) {
        problems.push({ code: "unexpected_constraint", table: want.name, detail: `extra constraint ${constraint.def} can reject rows the baseline accepts` });
        available.set(constraintKey(constraint), count - 1);
      }
    }

    const indexes = new Map<string, number>();
    for (const index of have.indexes) indexes.set(index.def, (indexes.get(index.def) ?? 0) + 1);
    for (const index of want.indexes) {
      const count = indexes.get(index.def) ?? 0;
      if (count === 0) problems.push({ code: "missing_index", table: want.name, detail: `${index.def} is missing` });
      else indexes.set(index.def, count - 1);
    }
    for (const index of have.indexes) {
      const count = indexes.get(index.def) ?? 0;
      if (count > 0) {
        indexes.set(index.def, count - 1);
        if (index.unique) problems.push({ code: "unexpected_unique_index", table: want.name, detail: `extra unique index ${index.def} can reject rows the baseline accepts` });
      }
    }

    const triggers = diffMultiset(want.triggers, have.triggers);
    for (const trigger of triggers.missing) problems.push({ code: "missing_trigger", table: want.name, detail: `${trigger} is missing` });
    for (const trigger of triggers.extra) problems.push({ code: "unexpected_trigger", table: want.name, detail: `extra trigger ${trigger} can change or reject writes` });
    const rules = diffMultiset(want.rules, have.rules);
    for (const rule of rules.missing) problems.push({ code: "missing_rule", table: want.name, detail: `${rule} is missing` });
    for (const rule of rules.extra) problems.push({ code: "unexpected_rule", table: want.name, detail: `extra rewrite rule ${rule} can change or discard writes` });
    const policies = diffMultiset(want.policies, have.policies);
    for (const policy of policies.missing) problems.push({ code: "missing_policy", table: want.name, detail: `row level security policy ${policy} is missing` });
    for (const policy of policies.extra) problems.push({ code: "unexpected_policy", table: want.name, detail: `extra row level security policy ${policy} changes who can see or write rows` });
  }
  return problems;
}

/**
 * Reads tables, columns, constraints, indexes, triggers, rules, policies and
 * sequence options of one schema (optionally one table). The caller should have
 * set search_path to that schema (inside a transaction) so that pg_get_*
 * functions print unqualified names; qualifiers are also stripped here as a
 * second line of defence.
 */
export async function introspectSchema(client: Queryable, schema: string, onlyTable: string | null = null): Promise<TableInfo[]> {
  const strip = (text: string) => text.split(`"${schema}".`).join("").split(`${schema}.`).join("");
  const args = [schema, onlyTable];

  const tableRows = (await client.query(
    `SELECT c.relname AS name, c.relkind::text AS kind, c.relpersistence::text AS persistence, c.relrowsecurity AS row_security, c.relforcerowsecurity AS force_row_security,
            c.relispartition AS is_partition, pg_get_partkeydef(c.oid) AS partition_key, pg_get_expr(c.relpartbound, c.oid) AS partition_bound
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r','p') AND ($2::text IS NULL OR c.relname = $2)
      ORDER BY c.relname`,
    args
  )).rows as Array<{ name: string; kind: string; persistence: string; row_security: boolean; force_row_security: boolean; is_partition: boolean; partition_key: string | null; partition_bound: string | null }>;

  // Ancestors and descendants at any depth. Ordinary inheritance and partitioning are both stored in
  // pg_inherits; a link whose child has relispartition is a partition link. Each chain follows one
  // kind of link only, so the two are never mixed.
  const relationRows = (await client.query(
    `WITH RECURSIVE tbl AS (
       SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r','p') AND ($2::text IS NULL OR c.relname = $2)
     ), links AS (
       SELECT h.inhrelid AS child, h.inhparent AS parent, ch.relispartition AS is_partition
         FROM pg_inherits h JOIN pg_class ch ON ch.oid = h.inhrelid
     ), up AS (
       SELECT t.oid AS root, l.parent AS rel, l.is_partition FROM tbl t JOIN links l ON l.child = t.oid
       UNION
       SELECT u.root, l.parent, l.is_partition FROM up u JOIN links l ON l.child = u.rel AND l.is_partition = u.is_partition
     ), down AS (
       SELECT t.oid AS root, l.child AS rel, l.is_partition FROM tbl t JOIN links l ON l.parent = t.oid
       UNION
       SELECT d.root, l.child, l.is_partition FROM down d JOIN links l ON l.parent = d.rel AND l.is_partition = d.is_partition
     )
     SELECT rc.relname AS table_name, 'up' AS direction, x.is_partition, on_.nspname || '.' || oc.relname AS other
       FROM up x JOIN pg_class rc ON rc.oid = x.root JOIN pg_class oc ON oc.oid = x.rel JOIN pg_namespace on_ ON on_.oid = oc.relnamespace
     UNION ALL
     SELECT rc.relname, 'down', x.is_partition, on_.nspname || '.' || oc.relname
       FROM down x JOIN pg_class rc ON rc.oid = x.root JOIN pg_class oc ON oc.oid = x.rel JOIN pg_namespace on_ ON on_.oid = oc.relnamespace
     ORDER BY 1, 2, 4`,
    args
  )).rows as Array<{ table_name: string; direction: "up" | "down"; is_partition: boolean; other: string }>;

  const columnRows = (await client.query(
    `SELECT c.relname AS table_name, a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS not_null,
            pg_get_expr(d.adbin, d.adrelid) AS default_expr,
            a.attidentity::text AS identity, a.attgenerated::text AS generated,
            co.qualified AS collation, sq.description AS sequence
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
       LEFT JOIN (SELECT o.oid, cn.nspname || '.' || o.collname AS qualified
                    FROM pg_collation o JOIN pg_namespace cn ON cn.oid = o.collnamespace) co
              ON co.oid = a.attcollation AND a.attcollation <> 0
       LEFT JOIN LATERAL (
              SELECT format('%s start %s increment %s min %s max %s cache %s cycle %s',
                            format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle) AS description
                FROM pg_sequence s
               WHERE s.seqrelid = to_regclass(pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname))
            ) sq ON true
      WHERE n.nspname = $1 AND c.relkind IN ('r','p') AND ($2::text IS NULL OR c.relname = $2)
      ORDER BY c.relname, a.attnum`,
    args
  )).rows as Array<{ table_name: string; name: string; type: string; not_null: boolean; default_expr: string | null; identity: string; generated: string; collation: string | null; sequence: string | null }>;

  const constraintRows = (await client.query(
    `SELECT cl.relname AS table_name, con.contype::text AS type, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class cl ON cl.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = $1 AND cl.relkind IN ('r','p') AND con.contype IN ('p','u','c','f','x') AND ($2::text IS NULL OR cl.relname = $2)
      ORDER BY cl.relname, con.contype, def`,
    args
  )).rows as Array<{ table_name: string; type: string; def: string }>;

  const indexRows = (await client.query(
    `SELECT t.relname AS table_name, ix.indisunique AS unique, pg_get_indexdef(ix.indexrelid) AS def
       FROM pg_index ix
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND t.relkind IN ('r','p') AND ix.indisvalid AND ($2::text IS NULL OR t.relname = $2)
      ORDER BY t.relname, def`,
    args
  )).rows as Array<{ table_name: string; unique: boolean; def: string }>;

  const triggerRows = (await client.query(
    `SELECT cl.relname AS table_name, t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS def
       FROM pg_trigger t
       JOIN pg_class cl ON cl.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname = $1 AND cl.relkind IN ('r','p') AND ($2::text IS NULL OR cl.relname = $2)
      ORDER BY cl.relname, def`,
    args
  )).rows as Array<{ table_name: string; enabled: string; def: string }>;

  const ruleRows = (await client.query(
    `SELECT cl.relname AS table_name, pg_get_ruledef(r.oid) AS def
       FROM pg_rewrite r
       JOIN pg_class cl ON cl.oid = r.ev_class
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE r.rulename <> '_RETURN' AND n.nspname = $1 AND cl.relkind IN ('r','p') AND ($2::text IS NULL OR cl.relname = $2)
      ORDER BY cl.relname, def`,
    args
  )).rows as Array<{ table_name: string; def: string }>;

  const policyRows = (await client.query(
    `SELECT cl.relname AS table_name, p.polcmd::text AS cmd, p.polpermissive AS permissive,
            COALESCE((SELECT string_agg(CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r) END, ',' ORDER BY r) FROM unnest(p.polroles) AS r), 'public') AS roles,
            pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
       FROM pg_policy p
       JOIN pg_class cl ON cl.oid = p.polrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = $1 AND cl.relkind IN ('r','p') AND ($2::text IS NULL OR cl.relname = $2)
      ORDER BY cl.relname, cmd, qual`,
    args
  )).rows as Array<{ table_name: string; cmd: string; permissive: boolean; roles: string; qual: string | null; with_check: string | null }>;

  const tables = new Map<string, TableInfo>();
  for (const row of tableRows) {
    tables.set(row.name, {
      name: row.name, kind: row.kind, persistence: row.persistence, isPartition: row.is_partition,
      partitionKey: row.partition_key, partitionBound: row.partition_bound,
      inheritsFrom: [], inheritedBy: [], partitionOf: [], partitionedInto: [],
      rowSecurity: row.row_security, forceRowSecurity: row.force_row_security,
      columns: [], constraints: [], indexes: [], policies: [], triggers: [], rules: []
    });
  }
  const tableFor = (name: string) => tables.get(name)!;
  const normalizeWhitespace = (text: string) => text.replace(/\s+/g, " ").trim();

  const here = `${schema}.`;
  for (const row of relationRows) {
    const other = row.other.startsWith(here) ? row.other.slice(here.length) : row.other;
    const table = tableFor(row.table_name);
    const list = row.is_partition ? (row.direction === "up" ? table.partitionOf : table.partitionedInto) : (row.direction === "up" ? table.inheritsFrom : table.inheritedBy);
    list.push(other);
  }
  for (const table of tables.values()) {
    table.inheritsFrom.sort(); table.inheritedBy.sort(); table.partitionOf.sort(); table.partitionedInto.sort();
  }
  for (const row of columnRows) {
    tableFor(row.table_name).columns.push({
      name: row.name,
      type: strip(row.type),
      notNull: row.not_null,
      default: row.default_expr === null ? null : strip(row.default_expr),
      identity: row.identity,
      generated: row.generated,
      collation: row.collation,
      sequence: row.sequence
    });
  }
  for (const row of constraintRows) tableFor(row.table_name).constraints.push({ type: row.type, def: strip(row.def) });
  for (const row of indexRows) {
    // The index name is not part of its identity; the table qualifier is stripped.
    const def = strip(row.def).replace(/^CREATE (UNIQUE )?INDEX \S+ ON /, "CREATE $1INDEX ON ");
    tableFor(row.table_name).indexes.push({ unique: row.unique, def });
  }
  for (const row of triggerRows) {
    const def = normalizeWhitespace(strip(row.def)).replace(/^CREATE (CONSTRAINT )?TRIGGER \S+ /, "CREATE $1TRIGGER ");
    tableFor(row.table_name).triggers.push(`${def} [enabled=${row.enabled}]`);
  }
  for (const row of ruleRows) {
    tableFor(row.table_name).rules.push(normalizeWhitespace(strip(row.def)).replace(/^CREATE RULE \S+ AS/, "CREATE RULE AS"));
  }
  for (const row of policyRows) {
    tableFor(row.table_name).policies.push(
      strip(`${row.cmd} ${row.permissive ? "PERMISSIVE" : "RESTRICTIVE"} TO ${row.roles} USING ${row.qual ?? "-"} WITH CHECK ${row.with_check ?? "-"}`)
    );
  }
  return [...tables.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const OBJECT_KIND: Record<string, string> = {
  r: "table", p: "partitioned table", v: "view", m: "materialized view", f: "foreign table", S: "sequence", i: "index", c: "composite type", t: "TOAST table"
};

/**
 * Validates an existing ledger table before the runner reads or writes it.
 * `CREATE TABLE IF NOT EXISTS` only proves that SOMETHING with that name exists.
 * The object is resolved the way the runner's own unqualified queries resolve it
 * (through search_path, temporary schema first), so a temporary table shadowing
 * the ledger is caught, and then compared with the structure the runner relies on.
 */
export async function validateLedgerTable(client: Queryable, expected: TableInfo): Promise<SchemaProblem[]> {
  const found = (await client.query(
    `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass($1)`,
    [expected.name]
  )).rows[0] as { schema: string; name: string; kind: string } | undefined;
  if (!found) return [{ code: "missing_table", table: expected.name, detail: "cannot be resolved through search_path" }];

  const problems: SchemaProblem[] = [];
  if (found.kind !== "r") {
    return [{ code: "wrong_object", table: expected.name, detail: `resolves to a ${OBJECT_KIND[found.kind] ?? `relation of kind '${found.kind}'`}, not a plain table` }];
  }
  if (found.schema.startsWith("pg_temp")) {
    // Nothing else about a temporary table matters, and listing its other differences would only bury this one.
    return [{ code: "wrong_object", table: expected.name, detail: "resolves to a temporary table that shadows the real ledger; it would vanish with the session" }];
  }
  const actual = await introspectSchema(client, found.schema, found.name);
  problems.push(...compareSchemas([expected], actual));
  return problems;
}

async function setSearchPath(client: Queryable, schema: string): Promise<void> {
  // is_local = true: the setting ends with the surrounding transaction, even on error.
  await client.query("SELECT set_config('search_path', quote_ident($1), true)", [schema]);
}

/** Context the runner has from the real run, used to check the replay against it. */
export type ReplayContext = {
  /** tables the real run created or changed in the target schema (from the catalog snapshots) */
  changedTables: string[];
  /** the target schema's tables as they were BEFORE the migration ran */
  before: TableInfo[];
};

export type ReplayResult = { schemaProblems: SchemaProblem[]; containmentProblems: ContainmentProblem[] };

/**
 * Extras that compareSchemas tolerates on a table the baseline owns (a nullable or
 * defaulted column, a non-unique index) are only tolerable when they were already
 * there. If the real run added one and the replay did not, the replay is not a
 * faithful picture of the real run.
 */
export function findIntroducedExtras(expected: TableInfo[], before: TableInfo[], actual: TableInfo[]): ContainmentProblem[] {
  const problems: ContainmentProblem[] = [];
  const beforeByName = new Map(before.map((table) => [table.name, table]));
  const actualByName = new Map(actual.map((table) => [table.name, table]));
  for (const want of expected) {
    const have = actualByName.get(want.name);
    if (!have) continue;
    const previous = beforeByName.get(want.name);
    const wantColumns = new Set(want.columns.map((column) => column.name));
    for (const column of have.columns) {
      if (wantColumns.has(column.name)) continue;
      if (!previous || !previous.columns.some((c) => c.name === column.name)) {
        problems.push({ code: "unexpected_target_change", object: want.name, detail: `the migration added column ${column.name} to ${want.name}, but the replay did not` });
      }
    }
    const wantIndexes = new Set(want.indexes.map((index) => index.def));
    for (const index of have.indexes) {
      if (wantIndexes.has(index.def)) continue;
      if (!previous || !previous.indexes.some((i) => i.def === index.def)) {
        problems.push({ code: "unexpected_target_change", object: want.name, detail: `the migration added ${index.def}, but the replay did not` });
      }
    }
  }
  return problems;
}

/**
 * Must run inside the migration's transaction, after the migration SQL was
 * executed against the real schema. Builds the expected structure by replaying
 * `migrationSql` into a scratch schema, then:
 *   - requires the replay to have touched nothing but the scratch schema (catalog
 *     snapshots of everything else, before and after, must be identical);
 *   - requires the replay to have produced at least one table, because an empty
 *     expected schema would let any target pass;
 *   - requires every table the real run created or changed in the target to be one
 *     the replay also produced, and every extra the real run added to be reproduced;
 *   - compares the target with the replay (compareSchemas).
 * The scratch schema is dropped before returning. Needs CREATE privilege on the
 * database; without it, throws SchemaVerificationUnavailable (fail closed).
 */
export async function verifyAgainstReplay(client: Queryable, migrationSql: string, context: ReplayContext): Promise<ReplayResult> {
  const target = (await client.query("SELECT current_schema() AS schema")).rows[0]?.schema as string | null;
  if (!target) throw new SchemaVerificationUnavailable("search_path contains no existing schema, so there is nothing to verify");
  const originalPath = (await client.query("SHOW search_path")).rows[0].search_path as string;
  const scratch = `mw_expected_${crypto.randomBytes(6).toString("hex")}`;

  try {
    await client.query(`CREATE SCHEMA ${scratch}`);
  } catch (error) {
    if ((error as { code?: string }).code === "42501") {
      throw new SchemaVerificationUnavailable(
        "Schema verification builds the expected schema in a temporary schema and needs CREATE privilege on the database. Grant it to the migration role; the migration was not recorded."
      );
    }
    throw error;
  }
  const replayBefore = await snapshotCatalog(client);
  await setSearchPath(client, scratch);
  await client.query(migrationSql);
  const replayAfter = await snapshotCatalog(client);
  await setSearchPath(client, target);

  const containmentProblems: ContainmentProblem[] = diffToProblems(
    diffSnapshots(replayBefore, replayAfter, { ignoreSchemas: [scratch] }),
    "replay_outside_effect",
    "by the replay outside its scratch schema"
  );

  const expected = await introspectSchema(client, scratch);
  const actual = await introspectSchema(client, target);
  await client.query("SELECT set_config('search_path', $1, true)", [originalPath]);
  await client.query(`DROP SCHEMA ${scratch} CASCADE`);

  if (expected.length === 0) {
    containmentProblems.push({ code: "replay_empty", object: scratch, detail: "the replay produced no tables, so there is nothing to compare the target with and verification would pass vacuously" });
  }
  const expectedNames = new Set(expected.map((table) => table.name));
  for (const name of context.changedTables) {
    if (!expectedNames.has(name)) {
      containmentProblems.push({ code: "unexpected_target_change", object: name, detail: `the migration created or changed table ${name} in the target, but the replay did not produce it` });
    }
  }
  containmentProblems.push(...findIntroducedExtras(expected, context.before, actual));
  return { schemaProblems: compareSchemas(expected, actual), containmentProblems };
}
