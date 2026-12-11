# Shared development database inventory

**Database:** `market-worlds-postgres-1` (`127.0.0.1:55434`, database `marketworlds`, volume `marketworlds_pg`).
**Taken:** 2026-12-11, read-only. Every query ran with `default_transaction_read_only=on` (a test write was refused). The container was stopped before and was stopped again afterwards. Nothing was changed or deleted.

## Conclusion

Every row is development or probe data. There is no clean demonstration evidence to separate out: the one investigation that looks like real research is built on a legacy snapshot with no source observation behind it (see below). The stored hashes of all 4 snapshots, 4 attestations and 3 experiment runs still recompute with the current canonical JSON, so the data is intact; it is just not demonstration-grade.

## Contents

| Table | Rows | What they are |
|---|---:|---|
| `worlds` | 1 | `solana-main`, `owner_id` `local-user` (no such user row) |
| `users` | 7 | All test identities: `outsider`, `dev-ticket-user`, `revoked-user`, `dev-verifier`, `revoked-p03b`, `oversized-test`, and the development seed `dev-user`. No Cognito user. |
| `world_members` | 4 | **4 owners**, none a real person: `dev-verifier`, `dev-ticket-user`, `oversized-test` (made owners by the old first-subject bootstrap during probes) and `dev-user` (development seed) |
| `document_permissions` | 5 | `write` rows for five test identities. The server no longer reads this table for shared notes. |
| `investigations` | 6 | See below |
| `hypotheses` | 2 | One real-looking (`Volume changed independently of reserve`), one probe (`unauth hypothesis`) |
| `evidence` | 3 | Two CoinGecko OHLCV observations, one probe (`source: test`, `unauth evidence`) |
| `attestations` | 4 | 3 `prepared`, 1 `submitted` with signer `test` and signature `test` (registered before format validation existed; not a real transaction) |
| `observations` | 1 | One complete CoinGecko observation at sequence 1, 2026-12-05 |
| `snapshots` | 4 | 2 legacy `mw-snapshot-1` at sequence 0 (no observation behind them), 2 `mw-snapshot-2` at sequence 1 |
| `branches` / `experiment_runs` | 3 / 3 | All 25% haircut; 2 runs on model `liquidity-stress-1`, 1 on `liquidity-stress-2` |
| `y_updates` | 8 | Shared notes from `local-user` and `dev-verifier`. Decoded, the notes contain exactly `persisted-final-probe` and `authenticated-p0-probe`. |
| `world_events` | 1 | Not inspected beyond the count |
| `websocket_tickets` | 0 | Legacy table; tickets are kept in memory now |

### Investigations

| Id | Question | Status | Classification |
|---|---|---|---|
| `c659d843` | Why is volume unusual? | published | Development research. Has real OHLCV evidence and a hypothesis, but its snapshot is legacy `mw-snapshot-1` at sequence 0, so it cannot be traced to a stored observation. |
| `32ca20c0` | Final vertical-loop verification | published | Verification run |
| `2827f0e1` | Authorization verification | published | Probe (unauthorized hypothesis and evidence, fake attestation signer) |
| `45ded9e4` | Remediation authorization test | draft | Probe |
| `681ce51e` | P0-3B security test | draft | Probe |
| `4549fb61` | P0-3B final test | draft | Probe |

## Risks if this database is reused

- Three probe identities are **owners** of `solana-main`. They can only act through development auth, which production refuses, but they would keep owner rights in any environment that enabled it.
- The attestation with signer `test` reads as `submitted`. The current verifier and the confirm route would never mark it verified, but it is misleading in a list.
- Legacy snapshots predate observation linking and would fail today's provenance expectations.

## Options for isolation (each needs approval; none is done)

1. **Leave it as a labelled development database** (recommended). Do not use it for demonstrations; create demonstration data in a fresh database, which the startup guards and explicit-owner bootstrap now make safe. Optionally take a `pg_dump` backup first (read-only for the database).
2. **Label rows in place**: add a `data_origin` marker so the application can hide probe rows. This needs a migration and writes to this database.
3. **Remove probe memberships only**: delete the three probe owner rows from `world_members`. This changes access but keeps all research and collaboration history. Still a write.

Collaboration history (`y_updates`) is not deleted under any option.
