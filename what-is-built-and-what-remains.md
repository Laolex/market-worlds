# What Is Built and What Remains

**As of:** 2026-12-10  
**Project:** Market Worlds V1  
**Purpose:** Implementation status companion to [product.md](./product.md).

## Status summary

Market Worlds has a working data-driven dashboard and a substantial research workflow implemented. The build passes and the test suite has 149 passing tests. This is a development milestone, not a production-readiness sign-off.

Since the previous update (2026-12-07): viewer read access is fixed, unauthenticated WebSocket use is capped and burst-tested, the attestation verifier was corrected and checked against a finalized Devnet transaction, and the Cognito browser sign-in was hardened and exercised end to end with a real account. The baseline commit exists (`32edb58`).

Single-instance enforcement, an explicit first owner, provider-failure handling, branch-bound run inputs and attestation confirmation were added on 2026-12-10 and 2026-12-11. The authenticated research workflow is verified end to end through the API with real provider data.

Still open before V1: the browser pass of the workflow with a real account, the Phantom browser signing path, isolation of probe data in the shared database, and the accessibility/mobile/provider-failure checks. See "Remaining before calling V1 complete".

## Built

### Market dashboard

- React 19, TypeScript, Vite client with an Express API.
- Dark responsive dashboard based on the user's Market Worlds prototype and neon dashboard reference.
- Public read-only Solana market view using CoinGecko Onchain pool data.
- Pool search and selection, tracked-pool ranking, market summary, pool inspector, and shared-token map.
- Market totals display metric coverage. Missing values are not silently presented as zero.
- Map labels explain that edges are shared provider tokens, not evidence of causation. The visible map is capped and reports visible versus total counts.
- Pool inspector exposes token identifiers and warns about non-Latin ticker text so users can verify identity.
- Timestamped hourly volume chart with missing-data/gap handling and explicit observation count.
- Dashboard motion includes entrance transitions, map-node reveals, animated relationship edges, and selected-pool feedback. Reduced-motion behavior and responsive layout are implemented.

### Market signal and research data

- Hourly volume signal implementation uses the latest completed hour, up to 24 preceding completed hourly buckets, a minimum of 18 valid USD baseline buckets, and a strict greater-than-three-times-median threshold.
- Signal responses identify the rule version and include baseline coverage, missing buckets, target value, median, and threshold where calculable.
- Authenticated observation sync stores provider payload hash, source, endpoint, timestamps, pool state, completeness, and world sequence.
- Snapshot creation builds and stores a canonical manifest with a SHA-256 hash and rejects incomplete required market inputs.
- Branch and experiment APIs persist assumptions, frozen inputs, model version, input hash, outputs, and status.
- The API exposes recent experiment runs for a branch. A complete user-facing cross-run comparison experience is not yet verified.
- The deterministic `liquidity-stress-2` model is implemented. The UI runs a 25% reserve haircut; the API accepts 0-90%.

### Investigations and evidence workflow

- Investigation creation is tied to a selected pool and research question.
- Authenticated `GET /api/worlds/:worldId/investigations` returns saved investigations with hypotheses, evidence, and latest attestation.
- The list route was locally probed and returned HTTP 200 with six records. This was a read-only check.
- Client state groups investigations by pool, restores saved records, and offers selection when a pool has multiple investigations.
- The UI supports capturing a fresh market snapshot and attaching it as evidence.
- Experiment runs retain snapshot/run metadata and can be attached to the selected investigation with observation references, model version, hashes, and output summary.
- Hypotheses include a confidence basis. The UI can display saved hypotheses, gather a conclusion, and publish it.
- The publish action is gated in the UI on attached evidence and at least one hypothesis.
- Attestation freshness is compared with the investigation version plus its hypothesis and evidence IDs. Outdated packages are identified.
- Published investigations are treated as read-only by the current UI workflow.

### Authentication, authorization, and collaboration foundations

- Cognito authorization-code + PKCE browser login, callback state/nonce checks, token exchange, token storage in `sessionStorage`, refresh handling, and sign-out are implemented in the client. The logic lives in `src/client/oidc.ts` and is unit-tested.
- The callback is processed exactly once and removed from the address bar; a forged or replayed callback is reported without ending a valid session. A missing ID token or a missing nonce is rejected. An unreadable `expires_in` stores nothing. A refresh refused by Cognito ends the session with a visible message; a network or 5xx failure keeps the session and retries.
- The API validates Cognito access tokens using issuer JWKS (RS256 only) and checks issuer, expiry, `token_use=access`, and app-client ID. The key set is cached per issuer with a 30 s refetch cooldown, so forged `kid` values cannot trigger an outbound request each. A token signed with a newly rotated key may be refused for up to 30 s.
- A presented bearer token that fails validation never falls back to the development identity.
- Local development header identity is explicitly gated and production startup rejects development auth or missing OIDC settings.
- First-authenticated-user owner bootstrap exists only for an empty world; README warns against enabling public self-registration before replacing or constraining it.
- World membership roles include owner, editor, experimenter, viewer, and agent.
- HTTP routes use separate read and write guards (`src/server/world-access.ts`). Viewers can read investigations; writes need owner, editor, experimenter, or agent. `GET /api/branches/:branchId/compare` now requires authentication and membership (it was public). A test audits every route in `index.ts` against this rule.
- Shared Yjs collaboration updates are persisted before apply/broadcast, replayed before client admission, and serialized per document.
- Collaboration uses a short-lived, single-use ticket sent in the first WebSocket message, not in the URL.
- WebSocket messages have a 64 KiB maximum payload and an unauthenticated connection is closed after a 5-second authentication timeout.
- Unauthenticated WebSocket connections are capped: 10 pending per client address and 200 per process, plus 60 upgrade attempts per minute per address; excess attempts get HTTP 429. Collaboration tickets are limited to 10 per minute per user and expired tickets are swept. Behind a reverse proxy, set `MW_TRUSTED_PROXY_HOPS` so limits key on the real client. These limits are provisional, not derived from a capacity measurement, and are per process.
- The public volume-signal route (20 per minute per client, 120 overall) and the public verifier (30 per minute per client, 300 overall) are rate-limited because they spend provider and RPC quota. These numbers are provisional.
- Active collaboration membership is rechecked and revoked connections are closed.
- The API has a public verifier route (`GET /api/verify/:reference`) for package integrity and Devnet transaction checks. There is no verifier screen in the client yet. The verifier explicitly says that package integrity does not prove market truth.
- The verifier reads the digest only from an SPL Memo instruction whose entire content is `MW1:<64 lowercase hex>`; log scanning was removed. It reports the on-chain fee payer and whether it matches the registered signer. A lookup by attestation id never reports `verified` and returns `not_submitted` when no transaction is registered.
- Canonical JSON now hashes database timestamps as ISO strings. They were previously hashed as `{}`, so changing a timestamp did not change an attestation hash. Records stored earlier still recompute to their stored hash.
- Shared notes are world-wide context, not investigation-specific evidence.

### Verification completed

Command results as of 2026-12-10:

- `npm run build`: passes (no chunk-size warning).
- `npm test`: 149/149 pass. New since the last update: on-demand Devnet signing, run comparison, display name, verifier presentation, provider failure handling, branch assumptions and run inputs, attestation confirmation, startup guards (instance lock, bootstrap owner), route access matrix and route audit, connection limits and ticket sweep, attestation and memo parsing, the server token lifecycle (rejections, JWKS caching, rotation, issuer outage), and the client OIDC module (including the RFC 7636 PKCE vector).
- Mutation checks: each security fix was reverted in turn and the relevant tests failed, then the file was restored.

Live checks (disposable PostgreSQL containers only; the shared database was not used):

- **Role matrix over HTTP:** viewer reads 200, viewer write 403, non-member 403, no auth 401, compare route 401/403/200 as designed, signal route 429 on the 21st request.
- **WebSocket burst** (`npm run probe:ws-burst`): 50 unauthenticated connections from one machine gave 10 held and 40 refused with 429; all 10 closed with 1008 after the timeout; 71 of 80 rapid reconnects refused. With the limits raised to 100,000 the probe reported 3 failures (negative control).
- **Devnet attestation** (`npm run probe:devnet-attestation`, synthetic package, throwaway wallet): transaction `SWnGtxhqYyagFSRQrYjiT4xBaS67MjyVtm64EptMeN47cT5huGdLx3LCBLq1T2JLFBUU8Ue72GaDySokCrHY63j` (slot 530465479) verified at finalized commitment; a tampered manifest gave `hash_mismatch`; an unregistered digest gave `manifest_unavailable`; a foreign memo gave `invalid_transaction`. This attests a synthetic package, not research data, and proves package integrity only.
- **Browser sign-in against a controlled issuer** (`scripts/oidc-browser-check.ts`, headless Chrome, real client and API): 35/35 checks covering login, reload, forged and replayed callbacks, nonce failures, bad expiry, early refresh, rejected refresh, issuer outage and recovery, mid-session expiry, and sign-out.
- **Real Cognito pool, real account:** hosted login with first password change, callback and PKCE exchange, API validation of the real access token, reload, sign-out, and a second sign-in all worked. The account became owner of the disposable world only.

Not yet observed with the real pool: automatic refresh after the 60-minute access token lifetime, and a real JWKS rotation.

## Frontend handoff and design resources

### Source of truth

- [Client behavior and page structure](./src/client/main.tsx)
- [Visual tokens, layout, responsive rules, and CSS animations](./src/client/styles.css)
- [Development, authentication, and single-instance setup](./README.md)
- [Product and motion contract](./product.md)
- The dashboard is implemented with React 19, TypeScript, Vite, plain CSS, and Phosphor icons. No Motion/Framer Motion or GSAP dependency is installed. Preserve the existing approach unless a specific requirement justifies a dependency change.

### User-provided references

- Visual guide: `/home/laolex/Downloads/Neon Market Worlds Dashboard.png`
- Prototype archive: `/home/laolex/Downloads/market-worlds-dashboard-prototype.zip` (standalone HTML and README; mock market values are illustrative only)
- [Dashboard and design-tool post](https://x.com/RealMarvelX/status/2128164028551692523)
- [Browser-based inspiration post](https://x.com/bayyoo_/status/2128429220611473721)
- [Information is Beautiful](https://informationisbeautiful.net/) for data-storytelling inspiration

Use the screenshot and posts as design references, not as requirements to reproduce unrelated layouts. Preserve Market Worlds' dark navy/mint visual language, readable market data, and existing product information architecture. Do not introduce fake data, unmotivated perpetual motion, or a generic marketing-page layout.

### Current motion inventory

- Entrance transitions on the page introduction, metrics, and panels.
- Staggered map-node appearance.
- Slow dashed relationship-edge animation.
- Repeating selected-node ring and hover feedback.
- Global `prefers-reduced-motion` override.
- A one-time `chart-draw` entrance (700 ms) on the hourly volume line when a pool's chart first appears or another pool is chosen; it does not replay when the same pool's data refreshes, finishes instantly under reduced motion, and leaves the line fully visible if animation is disabled.

Before extending motion, confirm it communicates hierarchy, a state change, a relationship, or interaction feedback. Keep map positions and market values stable; the graph animation must not suggest live price movement or causation. Check reduced-motion and mobile behavior for every new effect.

### Optional design and motion references

- [Impeccable](https://github.com/pbakaus/impeccable): critique and polish guidance, not an automatic quality guarantee.
- [Motion](https://github.com/motiondivision/motion), [Emil Kowalski's skills](https://github.com/emilkowalski/skills), and [Magic UI](https://github.com/magicuidesign/magicui): optional references only; none is currently a project dependency.
- The general landing-page design skill is not a dashboard specification. Do not apply its default component or layout rules wholesale.

### Safe handoff instructions

1. Work in `/home/laolex/market-worlds`, not the unrelated active shell repository.
2. Read [product.md](./product.md) and this file before changing behavior or design.
3. Keep the product permission matrix, honest-data rules, snapshot provenance, and explicit attestation limitations intact.
4. Do not use the current shared database for unapproved writes or destructive cleanup. Use a disposable database for workflow and security tests.
5. Review new files before staging; the baseline commit exists.
6. Run `npm run build` and `npm test` for code changes. Current baseline: build passes, 149 tests pass.

## Remaining before calling V1 complete

### 1. Finish the Cognito lifecycle

- Observe one automatic refresh with the real pool (keep a signed-in tab open past 60 minutes).
- A real JWKS rotation cannot be triggered; record it when Cognito rotates.
- Done: the signed-in name shows the email from the ID token (display only; the API still identifies users by subject).

### 2. Check the viewer experience in the UI

The API role matrix is fixed and tested. Sign in as a viewer (a second Cognito user with the `viewer` role) and confirm write controls are disabled and read views load.

### 3. Exercise the end-to-end authenticated workflow

With the real account and a disposable database: create an investigation, capture an observation and snapshot, run the stress experiment, attach the snapshot and the run, add a hypothesis with a confidence basis, publish, reload and confirm everything persisted. Then prepare an attestation and, only with explicit approval, sign it from the browser wallet. The browser signing path (`signAttestation` in `main.tsx`) is untested.

### 4. Finish the attestation record

- Done: `POST /api/attestations/:id/confirm` (authenticated, write role) records `verified` and `confirmed_at` only when the attestation's own registered transaction is finalized, its memo commits to this attestation's manifest hash, the stored manifest still hashes to it, and the fee payer is the registered wallet. The public verifier stays read-only, and a verified attestation can no longer be re-registered. Verified live: a real finalized Devnet memo for a different package was reported as `memo_mismatch` and nothing was recorded. The verified path itself is covered by unit tests; it has not yet been exercised with a real matching transaction through this route.
- Done: a public verifier page at `/verify` and `/verify/<signature or attestation id>` (no sign-in). Every outcome has its own plain-language reading, unknown results are never shown as success, and the integrity-only limitation is always shown. The attestation panel links to it and offers "Check confirmation" after submission, which calls the confirm route and shows the result. Verified in headless Chrome by `npm run probe:verifier-browser` (18 checks, including a real finalized Devnet memo, keyboard entry and 360/450 px widths). The "Check confirmation" button has not been exercised in a browser yet (the dashboard needs a provider key in the check's environment), and the verified presentation is covered by unit tests only.
- Canonical JSON sorts keys with `localeCompare`, so the hash depends on locale ordering. Changing it needs a new schema version.

### 5. Produce clean, repeatable security evidence

- Done: `npm run evidence:collaboration -- <report.json>` runs 28 collaboration checks against its own API on a disposable database and writes a JSON report. Recorded run: `docs/evidence/collaboration-2026-12-11.json` (28/28, commit `89de7c4`, synthetic data). It covers tickets, first-frame authentication, replay and timeout, serialization across writers, persist-before-broadcast, replay before admission and after an API restart, viewer refusal, live and idle revocation, malformed and oversized frames, and the 20-per-second update limit. It passed three times on one database; with the viewer write check removed from the server, exactly the three viewer checks failed. It covers one API process only.
- Identified (read-only, 2026-12-11): every row in the shared database is development or probe data, including three probe identities that are world owners and an attestation registered with signer `test`. All stored hashes still recompute. Details and isolation options: `docs/evidence/shared-db-inventory-2026-12-11.md`. Isolation is not done; it needs a decision. Do not truncate `y_updates` or delete collaboration history.
- Done: a branch must state `assumptions.reserveHaircutPercent` (0-90), and runs take the haircut from the branch. A request may repeat the value; a different one is refused with `assumption_mismatch` (409). Verified live by `npm run probe:research-workflow` (34 checks).

### 6. Enforce the deployment boundary

- Done: the API takes a PostgreSQL session advisory lock at startup, refuses to start if another instance holds it, and stops if the lock's connection is lost. Verified live on a disposable database (second instance refused with exit code 1; terminating the lock connection stopped the first instance).
- The lock is per database. It does not stop two instances pointed at different databases, and the deployment must still not put a load balancer in front of more than one instance.
- Do not scale horizontally until tickets, room queues and rate limits are coordinated across instances.

### 7. Fix onboarding and bootstrap

- Self sign-up is now disabled in the Cognito pool (`AllowAdminCreateUserOnly: true`); users are created by an administrator.
- Done: an empty world grants nobody anything. Only the subject named in `MW_BOOTSTRAP_OWNER_SUB` becomes owner, and only while the world is empty. Verified live: strangers got 403 with and without the setting, the configured subject became owner once, and a world that already had an owner never gained another.
- Self sign-up can be reconsidered now, but invited users still need an operator to grant them a role.
- Non-members who call any authenticated route get a `users` row; decide whether that is acceptable.

### 8. Finish product and release checks

- Done (automated, signed-in owner view with a populated investigation, run history and prepared package): `npm run audit:a11y -- <app url> [report.json]` checks overflow at 1440/1180/950/760/450/360 px, accessible names, WCAG AA text contrast, keyboard focus order and visible focus, reduced motion, headings, landmarks and target size. It found a search field with no focus indicator, a "/" shortcut shown but not implemented, and buttons 11–13 px tall; all fixed, and the audit now reports 0 failures and 0 warnings (`docs/evidence/a11y-2026-12-11.json`). A page with planted defects was used to confirm the audit detects each kind of problem.
- Open: much text is 8–10 px (38 runs of 8 px on phones, including market values and token addresses). That is not a WCAG failure, but it works against "readable data"; it is a design decision.
- Not covered by automation: screen-reader wording and reading order, meaning carried by colour alone, the viewer's view, and the public verifier with a real "verified" result. These need a person.
- Provider failures: a CoinGecko request that timed out threw instead of returning `provider_error`. Handle provider network errors explicitly on every provider route.
- Done: the experiment panel shows the pool's run history (`GET /api/worlds/:worldId/runs?poolAddress=`, read access) compared with the newest run. Differences in snapshot, reserve, 24h volume, haircut and model version are highlighted and spelled out; missing values stay "missing". Verified through the API with two synthetic snapshots; the table itself has not been checked in a browser with live provider data.
- Done: the `chart-draw` entrance is applied to the hourly volume line (see the motion inventory). Verified in Chrome: it draws on first view and on a pool change, not on refresh of the same pool, is complete at once under reduced motion, and stays visible with animation disabled.
- Done: the Solana signing code is loaded only when a package is signed. Main bundle 664 kB → 401 kB minified (198 → 120 kB gzip); the signing chunk is 265 kB. Vite no longer warns about chunk size. Measured 2026-12-11; the 894 kB figure recorded earlier predates later changes. Remaining large parts of the main bundle are React DOM and Yjs, which the dashboard needs on load.
- Inspect provider freshness and failure states using real responses.

### 9. Make the workspace understandable (after the agent and onboarding work)

User feedback from the 2026-12-12 browser pass: the product feels unclear. Everything happens on one long page, the sidebar only scrolls within it, and little real information is given. Observed:

- Five sections (market canvas, collaboration, investigation, experiment, trust) compete on one screen with no sense of which step comes next.
- Steps are not explained: why snapshot before attaching, what a branch or a stress test is for, what an attestation proves.
- Results are shown mostly as hashes, IDs and short labels rather than what they mean for the research question.

Deferred by decision until the agent capability (`AGENT_V1_SPEC.md`) and onboarding (`ONBOARDING_V1_SPEC.md`) are in, since both change the screens and the flow. Likely directions to evaluate then: separate views per stage of the research journey, a visible "next step" for the current investigation, and plain-language explanations of each result next to its provenance details.

## Suggested order

1. The end-to-end research workflow with the real account, including the browser wallet signing path.
2. A browser pass of "Check confirmation" after a real Phantom submission.
3. Decide how to isolate the shared development database (options in the inventory); create demonstration data in a fresh database.
4. Accessibility, mobile, reduced-motion and performance checks before any production-readiness claim.

## Environment changes made outside the repository

- Cognito pool `us-east-1_JS5cNgdMH`: self sign-up disabled; one administrator-created user. App client: `http://127.0.0.1:5174/auth/callback` and `http://127.0.0.1:5174/` added alongside the 5173 addresses (port 5173 was in use by another project). Before/after configuration is kept outside the repository.
- A throwaway Devnet wallet key is stored outside the repository (`~/.cache/market-worlds-devnet/`, mode 0600) and holds Devnet test SOL only.

## Repository and data handling cautions

- The baseline commit is `32edb58` (34 files). `.env`, `node_modules/` and `dist/` are ignored. Review new files before staging; do not stage a parent repository wholesale.
- Do not commit `.env` or provider credentials.
- Do not clean the current shared database by truncating `y_updates` or deleting unknown rows. Use a disposable database for tests and demonstrations.
