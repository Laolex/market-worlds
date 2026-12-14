import type pg from "pg";

/**
 * Migration containment (A1.1.3).
 *
 * A migration is meant to change ONE schema (the target: current_schema() when the
 * run starts). Two independent layers enforce that. Neither is a substitute for
 * database privileges (the migration role should not be able to touch other
 * schemas at all; see docs/agents/A1.1-migrations.md), and neither claims to cover
 * every PostgreSQL behaviour. The limits are listed in the docs and in LIMITS below.
 *
 * 1. LEXICAL (lintMigrationSql). Applies to migrations that are verified (the
 *    baseline by default). The SQL must consist only of CREATE TABLE, ALTER TABLE,
 *    CREATE INDEX and CREATE UNIQUE INDEX statements, must contain no schema-qualified
 *    name, no dollar quoting, and none of a short list of words that read or change
 *    session state or run dynamic code. Anything else is refused BEFORE it executes,
 *    because for those constructs containment cannot be shown from the outside.
 *
 * 2. DYNAMIC (snapshotCatalog / diffSnapshots). Applies to every migration, and to the
 *    replay. A fingerprint of the system catalogs for everything outside the target
 *    schema is taken before and after the SQL runs, inside the same
 *    REPEATABLE READ transaction (so only this transaction's own changes can differ).
 *    Any difference is a violation, whatever the SQL looked like: a schema-qualified
 *    statement, a search_path change and restore, ALTER TABLE ... SET SCHEMA, a
 *    function that creates objects, and so on.
 */

export type LintProblemCode =
  | "unsupported_statement"
  | "qualified_name"
  | "denied_word"
  | "set_schema"
  | "dollar_quoting"
  | "unterminated_literal"
  | "unterminated_comment"
  | "no_statements";

export type LintProblem = { code: LintProblemCode; statement: number; detail: string };

type Token = { kind: "word" | "quoted" | "string" | "number" | "punct" | "semi"; text: string };

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/;

/**
 * Splits SQL into tokens, skipping comments. Strings and quoted identifiers become
 * single tokens so their contents are never inspected as keywords. Dollar quoting is
 * reported and stops the scan, because its body cannot be tokenised safely.
 */
function tokenize(sql: string): { tokens: Token[]; problems: Array<{ code: LintProblemCode; detail: string }> } {
  const tokens: Token[] = [];
  const problems: Array<{ code: LintProblemCode; detail: string }> = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth += 1; i += 2; }
        else if (sql[i] === "*" && sql[i + 1] === "/") { depth -= 1; i += 2; }
        else i += 1;
      }
      if (depth > 0) problems.push({ code: "unterminated_comment", detail: "a /* comment is never closed" });
      continue;
    }
    if (ch === "'") {
      // An E'..' string treats backslash as an escape; a plain string does not.
      const prev = sql[i - 1];
      const before = sql[i - 2];
      const escapeString = (prev === "E" || prev === "e") && (before === undefined || !WORD_PART.test(before));
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (escapeString && sql[j] === "\\") { j += 2; continue; }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; }
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) problems.push({ code: "unterminated_literal", detail: "a string literal is never closed" });
      tokens.push({ kind: "string", text: sql.slice(i, Math.min(j + 1, n)) });
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { j += 2; continue; }
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) problems.push({ code: "unterminated_literal", detail: "a quoted identifier is never closed" });
      tokens.push({ kind: "quoted", text: sql.slice(i, Math.min(j + 1, n)) });
      i = j + 1;
      continue;
    }
    if (ch === "$") {
      const tag = /^\$[A-Za-z_\u0080-\uffff]*\$/.exec(sql.slice(i, i + 80));
      if (tag) {
        problems.push({ code: "dollar_quoting", detail: `dollar-quoted text (${tag[0]}) hides its body from this check` });
        return { tokens, problems };
      }
    }
    if (WORD_START.test(ch)) {
      let j = i + 1;
      while (j < n && WORD_PART.test(sql[j]!)) j += 1;
      tokens.push({ kind: "word", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(sql[i + 1] ?? "") && !(WORD_PART.test(sql[i - 1] ?? "") || sql[i - 1] === '"' || sql[i - 1] === ")"))) {
      let j = i;
      while (j < n && /\d/.test(sql[j]!)) j += 1;
      if (sql[j] === "." && /\d/.test(sql[j + 1] ?? "")) { j += 1; while (j < n && /\d/.test(sql[j]!)) j += 1; }
      if (/[eE]/.test(sql[j] ?? "") && /[\d+-]/.test(sql[j + 1] ?? "")) { j += 2; while (j < n && /\d/.test(sql[j]!)) j += 1; }
      tokens.push({ kind: "number", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === ";") { tokens.push({ kind: "semi", text: ";" }); i += 1; continue; }
    tokens.push({ kind: "punct", text: ch });
    i += 1;
  }
  return { tokens, problems };
}

/** Statement kinds a verified migration may consist of. */
const ALLOWED_STATEMENT_STARTS: string[][] = [
  ["CREATE", "TABLE"],
  ["CREATE", "INDEX"],
  ["CREATE", "UNIQUE", "INDEX"],
  ["ALTER", "TABLE"]
];

/**
 * Words that, anywhere in a statement, either read or change session state or run
 * code the lexical check cannot see into. Compared case-insensitively against unquoted
 * words only. Any word starting with pg_ is refused as well (system functions and catalogs).
 */
const DENIED_WORDS = new Set([
  "SELECT", "EXECUTE", "CALL", "COPY", "SET_CONFIG", "SEARCH_PATH",
  "CURRENT_SETTING", "CURRENT_SCHEMA", "CURRENT_SCHEMAS", "CURRENT_DATABASE"
]);

const snippet = (tokens: Token[]) => tokens.slice(0, 8).map((t) => t.text).join(" ").slice(0, 80);

export function lintMigrationSql(sql: string): LintProblem[] {
  const { tokens, problems: lexical } = tokenize(sql);
  const out: LintProblem[] = lexical.map((problem) => ({ ...problem, statement: 0 }));

  // Qualified names: word/quoted '.' word/quoted/'*'. Numbers such as 1.5 are single tokens.
  tokens.forEach((token, index) => {
    if (token.kind !== "punct" || token.text !== ".") return;
    const left = tokens[index - 1];
    const right = tokens[index + 1];
    if (left && right && (left.kind === "word" || left.kind === "quoted") && (right.kind === "word" || right.kind === "quoted" || right.text === "*")) {
      out.push({ code: "qualified_name", statement: 0, detail: `${left.text}.${right.text}: a schema-qualified or dotted name can address another schema` });
    }
  });

  const statements: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.kind === "semi") { if (current.length > 0) statements.push(current); current = []; }
    else current.push(token);
  }
  if (current.length > 0) statements.push(current);
  if (statements.length === 0 && lexical.every((problem) => problem.code !== "dollar_quoting")) {
    out.push({ code: "no_statements", statement: 0, detail: "the migration contains no statements, so there would be nothing to verify" });
  }

  statements.forEach((statement, index) => {
    const number = index + 1;
    const words = statement.filter((t) => t.kind === "word").map((t) => t.text.toUpperCase());
    const leading = statement.slice(0, 3).map((t) => (t.kind === "word" ? t.text.toUpperCase() : ""));
    const allowed = ALLOWED_STATEMENT_STARTS.some((start) => start.every((word, i) => leading[i] === word));
    if (!allowed) {
      out.push({ code: "unsupported_statement", statement: number, detail: `"${snippet(statement)}" is not CREATE TABLE, ALTER TABLE, CREATE INDEX or CREATE UNIQUE INDEX` });
    }
    for (const word of new Set(words)) {
      if (DENIED_WORDS.has(word) || word.startsWith("PG_")) {
        out.push({ code: "denied_word", statement: number, detail: `${word.toLowerCase()} reads or changes session state or runs code that this check cannot see into` });
      }
    }
    for (let k = 0; k + 1 < statement.length; k += 1) {
      const a = statement[k]!;
      const b = statement[k + 1]!;
      if (a.kind === "word" && b.kind === "word" && a.text.toUpperCase() === "SET" && b.text.toUpperCase() === "SCHEMA") {
        out.push({ code: "set_schema", statement: number, detail: "SET SCHEMA moves a table out of the target schema" });
      }
    }
  });

  // Report each distinct problem once.
  const seen = new Set<string>();
  return out.filter((problem) => {
    const key = `${problem.code}|${problem.statement}|${problem.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Catalog snapshots
// ---------------------------------------------------------------------------

export type CatalogEntry = { schema: string; digest: string };
export type CatalogSnapshot = Map<string, CatalogEntry>;

/** What the snapshot covers and, importantly, what it does not. Repeated in the docs. */
export const LIMITS = [
  "row data: INSERT, UPDATE or DELETE on tables outside the target schema is not detected here (verified migrations cannot contain DML: the lexical check refuses it)",
  "sequence current values, large objects, comments, statistics",
  "operators, operator classes, casts, conversions, text search objects, aggregates' internals",
  "settings changed with ALTER SYSTEM (not allowed in a transaction) and anything else outside the database",
  "side effects outside PostgreSQL, such as COPY ... PROGRAM or dblink calls (denied lexically for verified migrations only)"
] as const;

const SNAPSHOT_SQL = `
WITH ns AS (
  SELECT oid, nspname FROM pg_namespace
   WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname !~ '^pg_toast'
)
SELECT 'ns:' || n.nspname AS key, n.nspname AS schema,
       md5(concat_ws('|', pg_get_userbyid(n.nspowner), coalesce(n.nspacl::text, ''))) AS digest
  FROM pg_namespace n JOIN ns ON ns.oid = n.oid
UNION ALL
SELECT 'rel:' || ns.nspname || '.' || c.relname || ':' || c.relkind::text, ns.nspname,
  md5(concat_ws('|',
    c.relkind, c.relpersistence, pg_get_userbyid(c.relowner), coalesce(c.relacl::text, ''), coalesce(c.reloptions::text, ''),
    c.relrowsecurity, c.relforcerowsecurity, c.relispartition, coalesce(pg_get_expr(c.relpartbound, c.oid), ''),
    coalesce(pg_get_partkeydef(c.oid), ''), c.reltablespace,
    coalesce((SELECT string_agg(concat_ws(',', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                  coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attidentity, a.attgenerated, a.attcollation,
                  coalesce(a.attacl::text, ''), coalesce(a.attoptions::text, '')), ';' ORDER BY a.attnum)
                FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
               WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), ''),
    coalesce((SELECT string_agg(con.conname || ':' || pg_get_constraintdef(con.oid), ';' ORDER BY con.conname)
                FROM pg_constraint con WHERE con.conrelid = c.oid), ''),
    coalesce((SELECT string_agg(pg_get_indexdef(i.indexrelid), ';' ORDER BY pg_get_indexdef(i.indexrelid))
                FROM pg_index i WHERE i.indrelid = c.oid), ''),
    coalesce((SELECT string_agg(pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text, ';' ORDER BY t.tgname)
                FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal), ''),
    coalesce((SELECT string_agg(pg_get_ruledef(r.oid), ';' ORDER BY r.rulename)
                FROM pg_rewrite r WHERE r.ev_class = c.oid), ''),
    coalesce((SELECT string_agg(p.polname || ':' || p.polcmd::text || ':' || p.polpermissive::text || ':' ||
                  coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ':' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') || ':' ||
                  coalesce(p.polroles::text, ''), ';' ORDER BY p.polname)
                FROM pg_policy p WHERE p.polrelid = c.oid), ''),
    coalesce((SELECT string_agg(pn.nspname || '.' || pc.relname, ',' ORDER BY pn.nspname, pc.relname)
                FROM pg_inherits h JOIN pg_class pc ON pc.oid = h.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace
               WHERE h.inhrelid = c.oid), ''),
    coalesce((SELECT string_agg(cn.nspname || '.' || cc.relname, ',' ORDER BY cn.nspname, cc.relname)
                FROM pg_inherits h JOIN pg_class cc ON cc.oid = h.inhrelid JOIN pg_namespace cn ON cn.oid = cc.relnamespace
               WHERE h.inhparent = c.oid), ''),
    coalesce((SELECT concat_ws(',', s.seqtypid::regtype, s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle)
                FROM pg_sequence s WHERE s.seqrelid = c.oid), ''),
    CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) ELSE '' END
  ))
  FROM pg_class c JOIN ns ON ns.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c')
UNION ALL
SELECT 'fn:' || ns.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', ns.nspname,
       md5((to_jsonb(p) - 'oid')::text)
  FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace
UNION ALL
SELECT 'type:' || ns.nspname || '.' || t.typname, ns.nspname,
       md5((to_jsonb(t) - 'oid')::text ||
           coalesce((SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), ''))
  FROM pg_type t JOIN ns ON ns.oid = t.typnamespace WHERE t.typtype IN ('e', 'd', 'r', 'm')
UNION ALL
SELECT 'coll:' || ns.nspname || '.' || co.collname, ns.nspname, md5((to_jsonb(co) - 'oid')::text)
  FROM pg_collation co JOIN ns ON ns.oid = co.collnamespace
UNION ALL
SELECT 'ext:' || e.extname, '', md5((to_jsonb(e) - 'oid')::text) FROM pg_extension e
UNION ALL
SELECT 'evt:' || e.evtname, '', md5((to_jsonb(e) - 'oid')::text) FROM pg_event_trigger e
UNION ALL
SELECT 'role:' || r.rolname, '', md5((to_jsonb(r) - 'oid')::text) FROM pg_roles r
UNION ALL
SELECT 'member:' || pg_get_userbyid(m.roleid) || '>' || pg_get_userbyid(m.member), '', md5((to_jsonb(m) - 'oid')::text) FROM pg_auth_members m
UNION ALL
SELECT 'dbset:' || s.setdatabase || ':' || s.setrole, '', md5(coalesce(s.setconfig::text, '')) FROM pg_db_role_setting s
UNION ALL
SELECT 'pub:' || p.pubname, '', md5((to_jsonb(p) - 'oid')::text) FROM pg_publication p
UNION ALL
SELECT 'fdw:' || w.fdwname, '', md5((to_jsonb(w) - 'oid')::text) FROM pg_foreign_data_wrapper w
UNION ALL
SELECT 'fsrv:' || s.srvname, '', md5((to_jsonb(s) - 'oid')::text) FROM pg_foreign_server s
`;

/**
 * Fingerprints the catalog state of the whole database except the system schemas.
 * Run inside a REPEATABLE READ transaction so that two snapshots differ only by this
 * transaction's own changes. search_path is set to pg_catalog while it runs so that
 * object definitions print fully qualified, and put back afterwards.
 */
export async function snapshotCatalog(client: Pick<pg.Client, "query">): Promise<CatalogSnapshot> {
  const original = (await client.query("SELECT current_setting('search_path') AS value")).rows[0].value as string;
  await client.query("SELECT set_config('search_path', 'pg_catalog', true)");
  const rows = (await client.query(SNAPSHOT_SQL)).rows as Array<{ key: string; schema: string; digest: string }>;
  await client.query("SELECT set_config('search_path', $1, true)", [original]);
  const snapshot: CatalogSnapshot = new Map();
  for (const row of rows) snapshot.set(row.key, { schema: row.schema, digest: row.digest });
  return snapshot;
}

export type SnapshotDiff = { added: string[]; removed: string[]; changed: string[] };

/**
 * Compares two snapshots. `ignoreSchemas` leaves out entries that belong to those
 * schemas (and their `ns:` entries); `onlySchema` keeps only that schema's entries.
 * Entries with no schema (roles, extensions, ...) are global and are never ignored
 * by `ignoreSchemas`.
 */
export function diffSnapshots(
  before: CatalogSnapshot,
  after: CatalogSnapshot,
  options: { ignoreSchemas?: string[]; onlySchema?: string } = {}
): SnapshotDiff {
  const ignore = new Set(options.ignoreSchemas ?? []);
  const wanted = (entry: CatalogEntry) =>
    (options.onlySchema === undefined || entry.schema === options.onlySchema) && !(entry.schema !== "" && ignore.has(entry.schema));
  const diff: SnapshotDiff = { added: [], removed: [], changed: [] };
  for (const [key, entry] of after) {
    const previous = before.get(key);
    if (!previous) { if (wanted(entry)) diff.added.push(key); }
    else if (previous.digest !== entry.digest && wanted(entry)) diff.changed.push(key);
  }
  for (const [key, entry] of before) if (!after.has(key) && wanted(entry)) diff.removed.push(key);
  diff.added.sort(); diff.removed.sort(); diff.changed.sort();
  return diff;
}

export type ContainmentCode =
  | "outside_effect"
  | "session_state_changed"
  | "replay_outside_effect"
  | "replay_empty"
  | "unexpected_target_change";

export type ContainmentProblem = { code: ContainmentCode; object: string; detail: string };

const readableKey = (key: string) => key.replace(/^rel:/, "").replace(/:([a-zA-Z])$/, " ($1)");

export function diffToProblems(diff: SnapshotDiff, code: "outside_effect" | "replay_outside_effect", where: string): ContainmentProblem[] {
  return [
    ...diff.added.map((key) => ({ code, object: key, detail: `created ${where}: ${readableKey(key)}` })),
    ...diff.changed.map((key) => ({ code, object: key, detail: `changed ${where}: ${readableKey(key)}` })),
    ...diff.removed.map((key) => ({ code, object: key, detail: `dropped ${where}: ${readableKey(key)}` }))
  ];
}

export type SessionState = { searchPath: string; currentUser: string; sessionUser: string };

export async function sessionState(client: Pick<pg.Client, "query">): Promise<SessionState> {
  const row = (await client.query(
    "SELECT current_setting('search_path') AS search_path, current_user AS current_user, session_user AS session_user"
  )).rows[0];
  return { searchPath: row.search_path, currentUser: row.current_user, sessionUser: row.session_user };
}

export function sessionChanges(before: SessionState, after: SessionState): ContainmentProblem[] {
  const problems: ContainmentProblem[] = [];
  if (before.searchPath !== after.searchPath) problems.push({ code: "session_state_changed", object: "search_path", detail: `search_path was "${before.searchPath}" and is now "${after.searchPath}"` });
  if (before.currentUser !== after.currentUser) problems.push({ code: "session_state_changed", object: "role", detail: `current role was ${before.currentUser} and is now ${after.currentUser}` });
  if (before.sessionUser !== after.sessionUser) problems.push({ code: "session_state_changed", object: "session_user", detail: `session user was ${before.sessionUser} and is now ${after.sessionUser}` });
  return problems;
}

/** Names of ordinary and partitioned tables the SQL created or changed inside `schema`. */
export function changedTables(before: CatalogSnapshot, after: CatalogSnapshot, schema: string): string[] {
  const diff = diffSnapshots(before, after, { onlySchema: schema });
  const names: string[] = [];
  for (const key of [...diff.added, ...diff.changed]) {
    const match = /^rel:[^.]+\.(.+):([rp])$/.exec(key);
    if (match) names.push(match[1]!);
  }
  return [...new Set(names)].sort();
}
