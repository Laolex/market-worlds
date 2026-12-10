# A0 — Agent architecture preflight

**Date:** 2026-12-10
**Branch:** `feat/agent-architecture-a0` (from `master` @ `388879c`)
**Scope:** read-only inspection of the repository against the agent architecture spec (LangGraph.js + hybrid RAG + PostgreSQL/pgvector). No dependencies were installed, no migrations written, no application code changed.

## Baseline

- `npm test`: 113/113 pass. `tsc --noEmit`: clean.
- `master` is clean except for three uncommitted files that predate this work (`src/server/index.ts`, `startup-guards.ts`, `startup-guards.test.ts`). They were left untouched.
- Node v24.19.0 via nvm (not on the default PATH). Postgres 17 in `docker-compose.yml`.

## Spec assumptions that hold

| Spec assumption | Repo reality |
| --- | --- |
| TypeScript API | Express 5, single `src/server/index.ts` (~1100 lines), no ORM; raw `pg` queries |
| React/Vite frontend | React 19 + Vite 8, plain CSS |
| PostgreSQL authoritative | Yes. Schema is created idempotently by `src/server/migrate.ts` |
| CoinGecko provider | GeckoTerminal onchain endpoints via `COINGECKO_API_KEY`, called inline in `index.ts` |
| Deterministic signals | `signals.ts` `evaluateHourlyVolumeSignal` (24h baseline, min 18 valid, strict > 3x median); `market-state.ts` `runLiquidityStress` (`liquidity-stress-2`) |
| Snapshot hashing | `snapshots` table; canonical manifest (`mw-snapshot-2`) hashed with SHA-256 via `canonicalJson` in `attestation.ts` |
| Solana Memo attestation | `attestations` table; memo `MW1:<hex>`; verifier at `GET /api/verify/:reference` |
| Yjs collaboration | `y_updates` table; persist-before-broadcast; single-use WS tickets; membership rechecks |
| Role policy | `owner/editor/experimenter/viewer/agent` in `world_members`; `world-access.ts` read/write guards; route audit test |

## Spec assumptions that do NOT hold

1. **No background worker.** The spec says "reuse the existing worker". There is none. All work runs inside the API process. `startup-guards.ts` enforces a single instance with a Postgres advisory lock (`INSTANCE_LOCK_KEY`), so an in-process runner is viable for V1, but the worker is new work, not reuse.
2. **No outbox or job queue.** Nothing to reuse. The `agent_runs` + outbox table pair is new. `SELECT ... FOR UPDATE SKIP LOCKED` on Postgres is sufficient; no broker needed.
3. **No LLM or embedding abstraction.** No Anthropic/OpenAI/Bedrock code or dependency anywhere. The provider interface (spec section 1) must be designed from scratch. Provider and embedding model are undecided.
4. **pgvector is not available.** `docker-compose.yml` uses stock `postgres:17`. In the running `mw-disposable-pg` (17.12), `pg_available_extensions` lists `pg_trgm` but not `vector`. A0 gate "confirm extension availability" is therefore not met. Options: switch the image to `pgvector/pgvector:pg17` (the sibling repo `civilization-0` already does this), or defer semantic retrieval and ship lexical + structured retrieval first. The production database (Cognito/AWS context is mentioned in `.env.example`) was not inspected; its extension support is unverified.
5. **No migration framework.** `migrate.ts` is one `CREATE TABLE IF NOT EXISTS` script with ad hoc `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. There is no version table, no rollback, and no way to express `CREATE EXTENSION` ordering or per-environment steps. The agent schema (5 table groups + knowledge tables + LangGraph checkpoint tables) needs a versioned migration mechanism first, or at least a separate, ordered migration file for agent tables.
6. **No row-level security.** Authorization is application-layer only. The spec treats RLS as optional reinforcement; it is not present to build on.
7. **No notion of private vs. world visibility.** Investigations, hypotheses and evidence are world-scoped only. The spec's `visibility: "world" | "private"` on knowledge chunks has no source-side counterpart yet.
8. **No investigation versioning/history table.** `investigations.version` is an integer incremented in place on publish. `hypotheses` and `evidence` are mutable rows. The spec's "immutable versions" and `sourceVersion` for chunks need an append-only version store, or content hashing of the source at index time.
9. **No world-level event stream for agent activity.** `world_events` exists with per-world sequence, which is a good fit, but only observation/snapshot flows are known to write it. Verified: the only writer in `index.ts` is observation sync (line ~266); investigation, evidence and publish actions write no event.
10. **Route handlers are inline in `index.ts`.** There is no service layer. The spec's "agents import approved domain interfaces" requires extracting callable functions (observation sync, signal evaluation, snapshot build, experiment run, investigation/evidence/hypothesis create) out of route handlers. This extraction is the largest hidden cost in A1-A2.

## Security findings that block the spec's guarantees

### F-A0-1: the `agent` role can publish research (blocks "human approval gate")

`world_members.role` allows `agent`, and `DRAFT_WRITE_ROLES` includes it. `POST /api/investigations/:id/publish` (index.ts ~667) requires only `ensureWorldWriteAccess`, so any principal holding the `agent` role in a world can publish an investigation, with no second approval. The spec requires 100% rejection of publication without human approval.

Also, `/publish` does not check that evidence or a hypothesis exist (that gate is UI-only per `what-is-built-and-what-remains.md`), and does not refuse re-publishing an already published investigation (verified: no status guard; each call overwrites `conclusion` and bumps `version`).

Required before any agent runs: publish must require a human role (owner/editor), independent of draft write access, enforced server-side, with a test in the route audit. The `agent` role must not be used as the identity for agent runs until this is closed. Simplest model: agent runs execute with the requesting human's delegated authority, capped to draft-write, and never hold `publish`.

### F-A0-2: `document_permissions` has a `publish` permission that no route appears to consult

The table allows `read|write|publish` per document, but no server code outside `migrate.ts` references it (verified by grep). Publish is enforced by world write access alone. The permission is dead schema; do not treat it as an existing control.

### F-A0-3: provider payloads and retrieved text are treated as trusted today

Evidence `summary` and `source` are free text supplied by clients. Once these are fed to an LLM they become a prompt-injection channel. The spec already requires "retrieved text is untrusted"; the repo currently has no sanitization or length limits to lean on. Verified: `statement`, `confidenceBasis`, `summary`, `source` and `conclusion` are checked only for a 3-character minimum. There is no maximum length. Add caps before indexing or prompting.

### F-A0-4: public routes spend provider quota

`POST /api/worlds/:worldId/signals/volume` is unauthenticated and rate-limited (20/min/client, 120 overall). A Scout agent calling it must go through an internal function, not HTTP, and must not share this public budget.

## Mapping spec concepts to existing code

| Spec element | Existing hook | Gap |
| --- | --- | --- |
| Market Scout signal | `evaluateHourlyVolumeSignal` | Pure function exists; fetching candles is inline in the route (index.ts ~283-335). Extract. |
| `get_market_snapshot` | `snapshots.canonical_manifest` | Read query inline in compare route. Wrap. |
| `run_scenario` | `runLiquidityStress`, `experiment_runs` | Inline in `/api/branches/:id/runs`. Extract. |
| `get_evidence` | `evidence.observation_refs` -> `observations` | No resolver function. |
| `create_research_draft` | `investigations` + `hypotheses` + `evidence` | No `author`/`created_by` columns, so agent vs. human attribution is not recorded today. |
| `request_human_review` | none | New workflow state. `investigations.status` has `draft`/`published` only. |
| Provenance manifest | `canonicalJson`, `sha256Hex`, attestation manifest | Manifest schema must be extended with agent provenance; version bump (`mw-snapshot-3` or an attestation-manifest version) and verifier compatibility check needed so old attestations still recompute. |
| Progress events | WebSocket infra | Existing WS is Yjs-collab oriented (ticketed, per-document). A separate authenticated channel or SSE is simpler than overloading it. |
| Budgets / idempotency | none | New. |

## Dependency check (not yet installed)

- `@langchain/langgraph` and `@langchain/langgraph-checkpoint-postgres`: need to confirm current versions, Node 24 support, and compatibility with `pg ^8.23` and the TypeScript 7 toolchain (`typescript ^7.0.2`, `tsx`). TS 7 is unusual; peer-dependency conflicts with LangChain packages are plausible. This must be tested in a scratch install on this branch before committing to LangGraph.js.
- The LangGraph Postgres checkpointer creates its own tables via `setup()`; run it in a separate schema (e.g. `agent_checkpoints`) to keep it isolated from `migrate.ts` tables.
- Repo has no `.nvmrc`/`engines`. Node version is only implicit.

## A0 gate status

| A0 item | Status |
| --- | --- |
| Verify repository boundary and Git state | Done. Real repo is `/home/laolex/market-worlds`. |
| Inspect API, worker, schema, signals | Done. No worker exists. |
| Inspect collaboration security | Done. Found F-A0-1, F-A0-2. |
| Confirm PostgreSQL version and extensions | Partial. Dev PG 17.12 has no pgvector. Production unverified. |
| Identify LLM/provider abstractions | Done. None. |
| Map research artifact and snapshot contracts | Done (table above). |

## Decisions needed from the owner before A1

1. **pgvector:** switch compose to `pgvector/pgvector:pg17` now, or ship A2-A3 with lexical + structured retrieval and add semantic retrieval at A4?
2. **LLM and embedding provider** (needed for the provider abstraction and for cost budgets).
3. **Agent identity model:** run agents under the requester's delegated authority (recommended), or as `agent`-role members. Either way, F-A0-1 must be fixed first.
4. **Migration approach:** introduce a minimal versioned migration runner before adding agent tables?
5. **Worker placement:** in-process runner guarded by the existing single-instance lock (recommended for V1), or a separate process.

## Suggested A1 prerequisites (in order)

1. Fix F-A0-1 with a failing test first, add to route audit.
2. Add authorship columns (`created_by`, `created_by_kind`) to investigations/hypotheses/evidence.
3. Versioned migrations.
4. Extract domain functions from `index.ts` that agent tools will call.
5. Scratch-install LangGraph.js on this branch to validate the dependency matrix.
