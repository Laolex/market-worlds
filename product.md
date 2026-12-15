# Market Worlds Product Specification

**Document purpose:** Product scope and behavior for Market Worlds V1. This document describes the intended product, including capabilities that are implemented and those still being completed. Implementation status is tracked separately in [what-is-built-and-what-remains.md](./what-is-built-and-what-remains.md).

## 1. Product summary

Market Worlds is a collaborative research workspace for exploring on-chain markets, preserving the observations used in an analysis, testing explicit market scenarios, and sharing evidence-backed conclusions.

V1 focuses on Solana liquidity pools. It combines public market exploration with authenticated, world-scoped research and collaboration. A research result should be traceable to its source observations and immutable snapshot. An on-chain attestation can prove the integrity of a published evidence package, but it does not prove that the underlying market data or conclusion is true.

## 2. Product goals

1. Make market activity and data coverage understandable without implying unsupported precision.
2. Help researchers move from a pool or market signal to a question, evidence, hypothesis, experiment, and conclusion.
3. Keep research reproducible by freezing source observations and experiment inputs.
4. Allow authorized world members to collaborate on shared notes and investigations.
5. Make evidence provenance and package integrity inspectable by other users.
6. Clearly communicate data freshness, missing inputs, model assumptions, access limits, and verification limits.

## 3. Product principles

- **Evidence before inference:** provider data, research notes, hypotheses, scenario outputs, and conclusions are distinct records.
- **Provenance is visible:** identify the source, retrieval time, observation references, model version, and hashes where available.
- **Missing is not zero:** absent or invalid market values are shown as missing or insufficient, never silently replaced with zero.
- **Relationships are not causation:** a shared token between pools is a connection for exploration, not proof that one pool affects another.
- **Scenarios are not forecasts:** a stress-test result describes the supplied assumptions and frozen inputs. It is not a price prediction or investment recommendation.
- **Integrity is not truth:** a matching attestation proves that a package matches its hash. It does not validate provider data, research quality, or a conclusion.
- **Access is explicit:** authenticated world membership and role determine who may read or change shared research.
- **Respect motion and accessibility preferences:** responsive controls, keyboard-operable interactions, readable data, and reduced-motion behavior are part of the product.

## 4. Users and permissions

### User types

- **Public visitor:** may explore the public market view. Cannot write shared notes, create research records, run authenticated experiments, or publish evidence.
- **World member:** may read world research according to their role and collaborate where their role allows.
- **Owner:** manages and writes within the world.
- **Editor:** writes shared research and investigations.
- **Experimenter:** creates and runs research experiments.
- **Agent:** a supported world permission role for an authorized agent identity. The role does not itself imply that autonomous research agents are implemented.
- **Viewer:** reads shared research but cannot write.

### Intended permission matrix

| Capability | Public visitor | Viewer | Owner, editor, experimenter, agent (except where stated) |
|---|---:|---:|---:|
| View public market data | Yes | Yes | Yes |
| Read world collaboration document | No | Yes | Yes |
| Add or change shared notes | No | No | Yes |
| Read investigations and evidence | No | Yes | Yes |
| Create or change investigations, hypotheses, and evidence | No | No | Yes |
| Capture market snapshots | No | No | Owner, editor, experimenter only |
| Request, approve, and execute an experiment | No | No | Owner, editor, experimenter only; explicit human approval required |
| Create an experiment branch and run | No | No | Server-side only, after validating and consuming the exact human approval |
| Prepare attestations | No | No | Yes |
| Publish conclusions | No | No | Owner and editor. Experimenter only with an explicit `publish` grant in `document_permissions` for that investigation. Agent never. |

This is the intended product policy. The API enforces it with separate read and write guards; the UI experience for a viewer still has to be checked (see what-is-built-and-what-remains.md).

## 5. Main user journey

1. Open the public Solana market view and inspect current provider-reported pools.
2. Search for a pool or address, or select a pool from the market map, tracked list, or volume ranking.
3. Review the pool identity, available metrics, hourly history, data coverage, and any signal result.
4. Sign in with Cognito to work in the Solana world.
5. Create or resume an investigation for the selected pool and write a specific research question.
6. Sync fresh provider observations and capture an immutable snapshot with a canonical manifest and hash.
7. Select an existing active delegated agent run, capture a fresh snapshot, review the exact experiment request, and explicitly approve it before the server creates a branch and runs the deterministic stress scenario.
8. Attach snapshots and experiment results to the investigation. Add one or more hypotheses and explain the confidence basis.
9. Write and publish a conclusion once the investigation has evidence and at least one hypothesis.
10. Prepare an evidence package, review its contents, and optionally submit its hash as a Solana Devnet Memo transaction.
11. Verify the package or transaction and review the verifier's explicit limitations.

Shared world notes are collaborative context for the world. They are not automatically attached to a pool or investigation; investigation evidence must be explicitly attached.

## 6. Functional requirements

### 6.1 Public market overview

- Show Solana on-chain pools returned by the configured CoinGecko Onchain API request.
- The current provider request retrieves the first page sorted by 24-hour volume. The set and values are provider-dependent and must not be presented as a complete Solana market census.
- Show aggregate reported liquidity and 24-hour volume only with the number of pools that supplied each metric.
- Keep provider source and data timing visible. Distinguish provider timestamps from the time the app loaded a response.
- Handle loading, empty, missing-data, provider-error, and unavailable-key states explicitly.
- Do not imply that market data is streaming or instant. Provider updates may be delayed.

### 6.2 Search, pool list, and market map

- Search pools by provider name or pool address.
- Allow pool selection from the tracked-pool list, pool-volume ranking, and map.
- Build map links from shared provider token identifiers.
- Explain the map's current scope: links show shared provider tokens, not causation.
- Use reported reserve values as the node-size measure and label that measure.
- Show visible and total pool/link counts when the view is capped.
- Preserve provider-returned token names. When a ticker contains non-Latin characters, warn users to verify token identity rather than silently rewriting it.

The current UI renders at most 14 pools and 32 map links at a time. These are presentation limits, not claims about the total market.

### 6.3 Pool inspector and hourly volume

- Show the selected pool name and address, reported reserve, reported 24-hour volume, pool creation date when supplied, visible map links, and base/quote token identifiers when supplied.
- Display hourly pool-volume history from provider OHLCV data with timestamps, gaps, currency, and the number of observations represented.
- The current dashboard plots up to the latest 48 valid hourly observations returned by the provider request.
- Keep the signal rule separate from the chart. The chart may display recent observations beyond the signal's baseline.
- If an input is absent, invalid, duplicated, or too sparse, return and display an insufficient-data state with an explanation.

### 6.4 Hourly volume signal

The current V2 rule is a descriptive heuristic:

- Target the latest completed hourly bucket.
- Compare it with the 24 preceding completed hourly buckets.
- Require at least 18 valid baseline buckets, in USD, with finite non-negative volumes.
- Calculate the median of valid baseline volumes.
- Report a signal only when target-hour volume is strictly greater than three times the baseline median.
- Record the rule version, target bucket, valid and missing baseline buckets, median, threshold, and target volume when calculable.
- Do not describe this heuristic as proof of manipulation, causation, or a trading recommendation.

### 6.5 Observations and snapshots

- Authenticated members with write permission can request a fresh pool observation from the configured provider.
- Store provider source, endpoint, observation/retrieval timestamps, pool address, measured state, completeness, and a SHA-256 hash of the received payload.
- Assign a monotonically increasing world sequence to recorded observations.
- Capture a snapshot at a world sequence and pool address. Its canonical manifest must include the referenced observations, market inputs, source watermarks, and data-quality details.
- Hash the canonical manifest and preserve it with the snapshot.
- Reject a snapshot if required inputs, including reserve and 24-hour volume, are unavailable or incomplete.
- A snapshot is an evidence record of what the system had observed. It does not guarantee that the provider data was correct.

### 6.6 Branches and experiments

- Direct branch and experiment-run creation endpoints are disabled; they return `human_approval_required`.
- An experiment request must reference an existing active agent run and a persisted run-scoped grant for `liquidity-stress-2`. Slice 4 does not create or simulate agent runs, and the provider/runtime integration is not implemented.
- Bind the request to the exact snapshot hash, model/version, parameters, world, investigation, requesting human, agent run, and one-hour expiry. Store the canonical request and its hash.
- Require an authorized human to approve the exact request. Record the approval envelope, approver, timestamp, and hash. Consume that approval atomically with branch/run creation and experiment persistence; exact retries return the existing result.
- Create the experiment branch from the approved snapshot with its versioned assumptions only as part of that transaction.
- Store experiment inputs, outputs, status, model version, and input hash.
- Use frozen snapshot inputs for a run. Do not silently substitute live values after the snapshot is created.
- Keep each run linked to its branch and make runs within a branch reviewable and comparable, including their assumptions, model versions, and input hashes.
- V1 includes the deterministic `liquidity-stress-2` reserve-haircut experiment.
- The current UI requests a 25% reserve haircut. The API requires a finite JSON number from 0 through 90 inclusive and rejects unknown parameters and type coercion. Branch override operations must separately enforce the ratified no-op rule.
- Surface the adjusted reserve, model version, snapshot reference, and input hash with the result.
- Label results as scenario analysis, not prediction.

### 6.7 Investigations, hypotheses, evidence, and conclusions

- Create an investigation for a world and pool with a research question.
- Load and persist investigations across reloads, grouped by pool. Allow a user to select among multiple investigations for the current pool.
- Attach market snapshot evidence and experiment-run evidence, retaining source identifiers, observation references, summaries, quality, and timestamps.
- Record hypotheses with both a statement and a confidence basis. Preserve evidence-for and evidence-against references where supplied.
- Require evidence and at least one hypothesis before publishing a conclusion in the V1 workflow.
- Preserve the conclusion and publication status. A published investigation is read-only in the current client workflow.
- Changes to the investigation, hypothesis set, or evidence set must make an older attestation visibly stale.

### 6.8 Collaboration

- Provide a world-scoped shared notes document using Yjs.
- Notes are shared at world level, not implicitly associated with a pool or investigation.
- Persist accepted Yjs updates before applying and broadcasting them.
- Replay persisted updates before admitting clients to the document.
- Serialize writes per document across connections.
- Recheck world membership for active connections and reject writes from viewers or revoked members.
- Obtain a short-lived, single-use collaboration ticket over authenticated HTTP and send it in the first WebSocket frame. Do not put credentials or tickets in the URL.
- Reject malformed or oversized frames and close connections that fail authentication.

### 6.9 Authentication and session handling

- Use the Cognito managed login with the OAuth authorization-code flow and PKCE.
- Validate callback state and nonce; exchange authorization codes without a client secret in the browser.
- Refresh access tokens as needed and support sign-out.
- The API validates the JWT signature through issuer JWKS and checks issuer, expiry, access-token use, and app-client audience/ID.
- Require authentication and world membership for canonical research writes.
- Do not enable public self-registration until owner bootstrap and membership provisioning have been deliberately secured.
- The development header identity is for local development only and must be rejected in production.

### 6.10 Evidence attestation and verification

- Prepare a canonical evidence package containing its investigation, hypotheses, and evidence.
- Hash the canonical package with SHA-256 and expose the hash and manifest for review.
- V1 submits a memo of the form `MW1:<64-character-hash>` to Solana Devnet when the user explicitly signs with a wallet.
- Record the network, signer, transaction signature, status, manifest, and timestamps.
- The public verifier should distinguish pending, finalized and verified, invalid, unavailable, and hash-mismatch outcomes.
- Verify a transaction against finalized Devnet state and verify that the memo digest matches the registered manifest hash.
- State the limitation in the UI and API: verification establishes package integrity, not the truth of source data or conclusion.
- V1 does not attest to Solana Mainnet and does not execute trades or custody assets.

## 7. Data model and provenance

The current persistence model includes:

- `worlds`, `users`, and `world_members` for ownership and membership.
- `document_permissions` for explicit document ACL records.
- `world_events` for sequenced world events.
- `observations` and `snapshots` for source data and frozen manifests.
- `branches` and `experiment_runs` for assumptions and reproducible scenarios.
- `agent_runs`, `agent_run_grants`, `agent_experiment_approvals`, and `agent_experiment_events` for attributed run scope, one-use human approval, execution, and audit lineage.
- `investigations`, `hypotheses`, and `evidence` for the research record.
- `attestations` for package hashes and chain registration.
- `y_updates` for persisted collaboration document updates.

Canonical inputs and outputs should remain inspectable and linked by identifiers. Hashes provide tamper-evidence for the stored representation, not independent validation of the provider or market.

## 8. Product scope and exclusions

### V1 scope

- One configured Solana research world.
- Public, read-only market exploration.
- Authenticated world-scoped collaboration and research.
- CoinGecko Onchain pool and OHLCV data.
- Descriptive hourly volume heuristic.
- Immutable observations and snapshots.
- Deterministic reserve-haircut experiment.
- Hypotheses, evidence, conclusions, and Devnet evidence attestation.

### Not included in the V1 contract

- Trading, order execution, portfolio custody, or financial advice.
- Claims that shared-token relationships establish causation.
- Claims that experiment outputs predict future market behavior.
- Mainnet attestation.
- Autonomous research agents. An `agent` membership role exists, but that is not an implemented agent workflow.
- Multi-instance collaboration deployment. The current process-local collaboration state requires a single API instance.
- Additional chains, providers, analytics models, or social integrations unless separately approved and specified.

## 9. Reliability, security, and deployment requirements

- Persist data before acknowledging collaboration updates.
- Recover Yjs state from persistence before serving a document.
- Enforce membership on reads and writes according to the permission matrix.
- Bound WebSocket payload size, authentication time, and unauthenticated resource use.
- Apply and verify rate limits under real bursts, not only unit tests.
- Keep database credentials and provider secrets server-side. Never place secrets in the browser or committed source.
- Surface provider, database, authentication, and persistence failures clearly.
- Until coordination for tickets, queues, and rate limits is distributed, deploy one API instance only. Do not silently scale horizontally.
- Run security and integration tests against a disposable database. Do not truncate or delete existing collaboration history as cleanup.

## 10. Frontend, visual direction, and motion handoff

### Product layout

Preserve the current research-dashboard information architecture:

1. Workspace sidebar with world navigation, tracked pools, and data-source context.
2. Top bar with world breadcrumb, pool/address search, and authentication state.
3. Market introduction and primary investigation action.
4. Coverage-aware market metrics.
5. Shared-token pool map beside the selected-pool inspector.
6. Pool-volume ranking beside world-wide collaboration notes.
7. Investigation and evidence workflow beside experiment and attestation controls.

Keep the market canvas, selected pool, investigation, shared notes, experiment, and evidence package visibly connected as one research journey. Do not turn the product dashboard into a marketing landing page or replace research controls with decorative cards.

### Visual system in the current build

- Dark, high-contrast market-workspace interface, based on the user-provided neon dashboard reference.
- CSS custom properties currently define: page `#07131d`, surfaces `#0c1b27`, `#102331`, and `#091722`, lines `#203846` and `#2b4959`, text `#e6f0f3`, muted text `#8299a7`, and mint accent `#55dfc2`.
- Current font stack is `"Avenir Next", Avenir, "Segoe UI", sans-serif`; compact data labels use system monospace.
- Use the existing Phosphor icon family. The project imports icon subpaths from `@phosphor-icons/react/dist/csr/*` because root-barrel imports caused NodeNext type-resolution errors.
- The client is React 19 + TypeScript + Vite with project-owned CSS. It does not currently use Tailwind, Framer Motion/Motion, GSAP, or a component design system.
- Keep provider data, access state, and workflow status real. The downloaded prototype is a layout/interaction reference with illustrative data, not a source of production market values.

### Motion contract

Motion communicates entrance hierarchy, map relationships, selected-pool state, or interaction feedback. It must not change the meaning, value, or apparent certainty of market data.

The current CSS motion includes:

- short `rise-in` transitions for page introduction, metric cards, and panels;
- staggered `node-appear` fades for map nodes;
- slow `edge-flow` dash movement to distinguish map relationships;
- a restrained repeating `selected-ring` around the selected node;
- hover/active transitions for map nodes and actions;
- The CSS defines a `chart-draw` keyframe, but it is not currently applied to the rendered hourly chart.

Keep motion brief and bounded, avoid adding perpetual animation to static data panels, and make graph movement subtle enough not to imply live price movement or causation. The `prefers-reduced-motion: reduce` rule must continue to disable smooth scrolling and collapse animation/transition duration. Any new animation needs a reduced-motion behavior and a clear user-facing purpose.

### Responsive and interaction behavior

- Preserve the current responsive layouts and test at the existing CSS breakpoints: 1180px, 950px, 760px, and 450px.
- The pool map, search, pool selection, and research controls must remain usable on narrow screens without horizontal overflow.
- Preserve visible keyboard focus, semantic labels, disabled/loading feedback, and clear errors.
- Keep animation and interactive behavior in existing client components and CSS unless a focused architecture change is justified.

### Frontend references and implementation resources

- **Primary visual guide:** `/home/laolex/Downloads/Neon Market Worlds Dashboard.png`.
- **Prototype archive:** `/home/laolex/Downloads/market-worlds-dashboard-prototype.zip`. It contains a standalone `index.html` and README. Treat its market content as illustrative and do not copy mock figures into the application.
- **Reference posts supplied by the user:** [dashboard/design tools](https://x.com/RealMarvelX/status/2128164028551692523) and [browser-based visual inspiration](https://x.com/bayyoo_/status/2128429220611473721).
- **Data-storytelling inspiration:** [Information is Beautiful](https://informationisbeautiful.net/). Use for visual storytelling ideas, not as a substitute for source provenance or analytical validation.
- **Current implementation source:** [main.tsx](./src/client/main.tsx), [styles.css](./src/client/styles.css), and [README.md](./README.md).
- **Previously explored tooling:** [Impeccable](https://github.com/pbakaus/impeccable) is useful as a design critique resource; [Motion](https://github.com/motiondivision/motion), [Emil Kowalski's skills](https://github.com/emilkowalski/skills), and [Magic UI](https://github.com/magicuidesign/magicui) are optional references, not current dependencies or mandatory design systems.
- Do not apply landing-page skill rules wholesale. The newer design-taste frontend skill explicitly excludes dashboards; the older version and industrial-brutalist skill have visual defaults that conflict with the current reference. Use their relevant accessibility or critique ideas selectively, not their default layouts or palettes.
- Before adding any animation, icon, component, or chart dependency, check [package.json](./package.json) and prefer the existing CSS, React, and Phosphor patterns when they satisfy the need.

## 11. Experience and accessibility requirements

- Retain the dark, high-contrast Market Worlds visual direction established by the supplied dashboard reference.
- Use a consistent Phosphor icon family and provide text labels for meaningful actions and status.
- Keep the map, inspector, research workflow, shared notes, experiments, and evidence controls understandable as one research journey.
- Support desktop, tablet, and mobile layouts without horizontal overflow.
- Support keyboard operation, visible focus, semantic labels, and clear disabled states.
- Respect `prefers-reduced-motion`; motion must explain hierarchy, state, or interaction and must not be required to understand data.
- Use restrained dashboard motion for hierarchy and feedback, including map-node reveal, relationship transitions, and selected-pool state. Avoid motion that obscures or distorts data.
- Provide loading, empty, error, and success states for network-backed workflows.
- Use actual provider values or explicitly marked examples. Do not invent market numbers.

## 12. V1 acceptance gates

V1 is ready for external research use only when all of the following are true:

1. The authenticated browser lifecycle is verified with the intended Cognito pool, including login callback, PKCE, state/nonce checks, API audience/issuer/signature/expiry validation, refresh, sign-out, and JWKS rotation behavior.
2. Viewer reads and writer actions match the permission matrix across the UI and API.
3. A user can create an investigation, sync evidence, snapshot it, run and attach an experiment, add a hypothesis, publish a conclusion, reload, and confirm the same record is persisted.
4. A user can prepare, sign, register, and independently verify a finalized Devnet memo without implying that market truth was proven.
5. Collaboration persistence, replay, serialization, authorization, revocation, malformed-frame handling, and rate limiting pass a repeatable disposable-database test run.
6. Unauthenticated WebSocket resource use is bounded, and the deployment enforces the current single-instance constraint.
7. Existing probe/synthetic database records are identified and isolated from clean demonstration evidence without deleting existing collaboration history.
8. Provider and browser failures, missing data, accessibility states, mobile behavior, and reduced-motion behavior are checked.
9. Repository boundaries and the baseline are audited before staging or creating a commit.
