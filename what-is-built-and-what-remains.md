# What Is Built and What Remains

**As of:** 2026-12-07  
**Project:** Market Worlds V1  
**Purpose:** Implementation status companion to [product.md](./product.md).

## Status summary

Market Worlds has a working data-driven dashboard and a substantial research workflow implemented. The build and current 29-test suite pass. This is a development milestone, not a production-readiness sign-off: the complete authenticated browser journey has not yet been exercised, several deployment/security gates remain, and the project has no baseline commit.

The P0-3C collaboration checkpoint is accepted for the single-server development configuration. The next gate is P0-3D, identity and deployment boundary: real Cognito lifecycle verification, resource protection, live rate-limit evidence, and an enforced single-instance assumption.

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

- Cognito authorization-code + PKCE browser login, callback state/nonce checks, token exchange, token storage in `sessionStorage`, refresh handling, and sign-out are implemented in the client.
- The API validates Cognito access tokens using issuer JWKS and checks issuer, expiry, `token_use=access`, and app-client ID.
- Local development header identity is explicitly gated and production startup rejects development auth or missing OIDC settings.
- First-authenticated-user owner bootstrap exists only for an empty world; README warns against enabling public self-registration before replacing or constraining it.
- World membership roles include owner, editor, experimenter, viewer, and agent.
- Shared Yjs collaboration updates are persisted before apply/broadcast, replayed before client admission, and serialized per document.
- Collaboration uses a short-lived, single-use ticket sent in the first WebSocket message, not in the URL.
- WebSocket messages have a 64 KiB maximum payload and an unauthenticated connection is closed after a 5-second authentication timeout.
- Active collaboration membership is rechecked and revoked connections are closed.
- The application has a public verifier for package integrity and Devnet transaction checks. The verifier explicitly says that package integrity does not prove market truth.
- Shared notes are world-wide context, not investigation-specific evidence.

### Verification completed

- `npm run build`: passed after the latest client/API changes.
- `npm test`: 29/29 passed.
- Tests cover collaboration ticket lifecycle and access, Yjs persistence/order/replay/rate-limit behavior, controlled OIDC token validation, liquidity stress, and hourly signal behavior.
- The public dashboard was reloaded in the browser after the earlier HMR error; the research UI rendered and no new page errors were observed.
- No investigation, hypothesis, experiment, publish, or attestation writes were submitted to the shared database during that browser check.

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
- A `chart-draw` keyframe exists in CSS but is unused; do not describe the current chart as animated.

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
5. Do not stage or commit until the Market Worlds project boundary and untracked-file state have been reviewed.
6. Run `npm run build` and `npm test` for code changes. Current baseline: build passes, 29 tests pass, and the main client bundle emits a size warning.

## Remaining before calling V1 complete

### 1. Verify the real Cognito browser lifecycle

The implementation exists, but a controlled test issuer and a successful build do not prove the real browser lifecycle. Verify against the intended Cognito pool:

- authorization-code callback and PKCE exchange;
- correct issuer, app-client audience, signature, expiration, and access-token claims;
- state and nonce rejection behavior;
- refresh, expiration, sign-out, and session recovery;
- JWKS rotation and failure handling.

### 2. Fix and verify viewer read access

The product policy says viewers may read shared research. The current investigations-list route calls the same world-access helper used for writes, so a viewer may be denied access to that read endpoint. Separate read authorization from write authorization and test the role matrix across all relevant API routes.

### 3. Exercise the end-to-end authenticated workflow

After an authorized Cognito sign-in, test a disposable investigation through:

1. create investigation;
2. capture provider observation and snapshot;
3. run stress experiment;
4. attach snapshot and experiment evidence;
5. add hypothesis and confidence basis;
6. publish conclusion;
7. reload and confirm all state is still present;
8. prepare and, only with explicit user approval, submit a Devnet attestation.

The current browser was in public view. No shared-database writes have been used to claim this flow works end to end.

### 4. Close unauthenticated WebSocket resource gaps

- The five-second authentication timeout and 64 KiB frame limit are implemented.
- A clear per-IP or other unauthenticated connection cap has not been established.
- Run a live burst test for rate limits. Current tests validate the algorithm, not a live multi-connection burst against the running service.
- Continue to treat process-local ticket stores, queues, and rate limits as a single-instance deployment constraint.

### 5. Produce clean, repeatable security evidence

- Run collaboration/auth security probes against a disposable database.
- Identify and isolate synthetic/probe rows already present in the current database.
- Do not truncate `y_updates` or delete collaboration history casually. Use a disposable database for clean evidence.
- Add focused route-level integration tests for investigation listing, role access, persistence, and the end-to-end research workflow where the existing test setup permits.
- Confirm that branch assumptions and run parameters cannot diverge silently; the reserve-haircut value is currently supplied separately to the run endpoint.

### 6. Enforce the deployment boundary

- Keep the API at one instance while collaboration coordination is process-local.
- Document and enforce this constraint in deployment configuration or startup checks before external use.
- Do not horizontally scale the API until tickets, room queues, and rate limits are coordinated across instances.

### 7. Audit onboarding and bootstrap

- Confirm Cognito managed login, callback, and sign-out configuration match the application environment.
- Decide and verify the user-registration policy.
- Ensure first-user ownership bootstrap cannot be used to claim an unintended empty production world.

### 8. Finish product and release checks

- Test authenticated and viewer experiences at desktop and mobile widths, including keyboard navigation and reduced motion.
- Complete and verify a run-comparison experience that makes differences in assumptions, inputs, and model versions explicit.
- Decide whether to remove the unused chart-draw keyframe or apply a restrained chart entrance that honors reduced motion.
- Analyze the production bundle. Vite currently warns that the main JavaScript chunk is about 894 kB after minification.
- Reconcile all API read/write access with [product.md](./product.md)'s permission matrix.
- Inspect provider freshness and failure states using real responses.
- Confirm Devnet verification against a finalized transaction and a matching stored manifest; do not describe an unverified submission as verified.

## Repository and data handling cautions

- The Market Worlds repository currently has no baseline commit/HEAD and project files appear untracked. Audit the exact project boundary before staging; do not stage a parent repository wholesale.
- Do not commit `.env` or provider credentials.
- Do not clean the current shared database by truncating `y_updates` or deleting unknown rows. Use a disposable database for tests and demonstrations.

## Suggested order

1. Correct viewer read authorization and add targeted route tests.
2. Complete the authenticated Cognito workflow in a controlled/disposable environment.
3. Verify Devnet attestation and verification with a finalized transaction.
4. Add connection caps and run live burst/resource tests.
5. Run clean, repeatable security tests on a disposable database and document evidence.
6. Enforce single-instance deployment and review registration/bootstrap.
7. Complete accessibility, mobile, performance, and repository-baseline checks before any production-readiness claim.
