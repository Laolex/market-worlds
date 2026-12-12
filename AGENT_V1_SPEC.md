# Agent Capability — Market Worlds V1

**Document:** `AGENT_V1_SPEC.md`  
**Status:** Planned for V1 (after basics and foundations are complete)  
**Repo:** `/home/laolex/market-worlds-v1`  
**Relationship to product.md:** Additive to `product.md`. Where `product.md` says the `agent` role exists but autonomous agents are out of scope, this document defines how the `agent` capability is included in V1 as a **bounded, human-supervised research agent** — not an autonomous trader or unsupervised actor.

---

## 1. Purpose

The `agent` capability lets an authorized agent identity perform research actions inside a Market Worlds world under explicit guardrails. The agent can gather evidence, run experiments, and prepare packages — but it **cannot publish conclusions, sign attestations, or write to the chain without human approval.** It is a research assistant, not an autonomous market actor.

This is consistent with `product.md` §8: V1 does not include autonomous research agents as a shipping workflow. The `agent` role and permission row already exist in `world_access.ts`; this spec defines what that role can actually do and how it is constrained.

---

## 2. Identity model

An agent is a world member with role `agent`. It is **not** a separate user table. It authenticates through the same Cognito/OIDC flow as a human member, but with a distinct subject that the operator provisions with the `agent` role. This keeps the existing `world_members` and `world_access` guards unchanged.

| Attribute | Requirement |
|-----------|-------------|
| Role | `agent` (already a known role in `worldRoleForSubject`) |
| Authentication | Same Cognito access token path; agent subject provisioned by operator |
| Distinguishability | Agent actions must be auditable as agent vs. human (see §6) |
| Self-registration | Disabled (same as human users; `AllowAdminCreateUserOnly: true`) |

The agent shares the same read/write guards as editor/experimenter (`ensureWorldWriteAccess`, `ensureWorldReadAccess`). No new route-level role is needed; the constraint is behavioral and audit-based, not route-based.

---

## 3. What the agent can do (V1)

| Action | Agent allowed? | Human approval required? | Notes |
|--------|----------------|--------------------------|-------|
| Read public market data | Yes | No | Same as any world member |
| Read investigations/evidence | Yes | No | Via `ensureWorldReadAccess` |
| Create investigation | Yes | No | Tied to a pool and research question |
| Sync observation (provider fetch) | Yes | No | Spends CoinGecko quota; rate-limited |
| Create snapshot | Yes | No | Immutable evidence record |
| Create branch | Yes | No | From a snapshot, with stated assumptions |
| Run experiment (`liquidity-stress-2`) | Yes | No | Deterministic, frozen inputs only |
| Attach snapshot/experiment evidence | Yes | No | To an investigation |
| Add hypothesis (statement + confidence basis) | Yes | No | Hypothesis must have confidence basis |
| Publish conclusion | **No** | **Yes** (human only) | Publish is human-gated in UI and API |
| Prepare attestation package | Yes | No | Builds canonical manifest + hash |
| Register/sign Devnet memo | **No** | **Yes** (human wallet sign) | `signAttestation` requires browser wallet |
| Confirm attestation on chain | **No** | **Yes** (human verify) | `/api/attestations/:id/confirm` is human action |
| Write shared Yjs notes | Yes | No | World-scoped collaboration document |

**Hard boundary:** The agent never calls `signDevnetMemo`, never submits a Solana transaction, and never publishes an investigation. These remain human-only actions requiring browser wallet interaction.

---

## 4. Guardrails (non-negotiable, from product.md principles)

1. **Integrity is not truth:** An agent-attested package proves the package matches its hash. It does not validate provider data, research quality, or a conclusion.
2. **Scenarios are not forecasts:** Agent experiment outputs are labeled scenario analysis, never price predictions or investment recommendations.
3. **Relationships are not causation:** Agent must not infer causation from shared-token map edges.
4. **Missing is not zero:** Agent must surface absent/invalid market values as missing, never substitute zero.
5. **Access is explicit:** Agent needs its own membership and role; no implicit agent privileges.

---

## 5. Audit trail

Every agent action must be distinguishable from a human action:

- `world_events.actor_id` records the subject (agent or human) who caused the event.
- Investigations, hypotheses, evidence, snapshots, branches, and runs store `created_by` (subject) so the UI can label "by agent" vs. "by [name]".
- Attestations record `signer` (wallet address) — always a human wallet for V1; agent never supplies a signer.
- The `confirmationFor` path (record `verified`) is write-gated and human-initiated; agent cannot confirm its own attestation.

Database columns to verify/add:
- `investigations.created_by` (subject text) — verify exists
- `hypotheses.created_by` — verify exists
- `evidence.created_by` — verify exists
- `snapshots.created_by` — verify exists
- `branches.created_by` — verify exists
- `experiment_runs.created_by` — verify exists

If any of these columns are missing, add them before agent capability is enabled.

---

## 6. Rate limits (agent-specific, provisional)

| Limit | Value | Rationale |
|-------|-------|-----------|
| Observation sync per agent per minute | 10 | Spends provider quota |
| Experiment runs per agent per minute | 5 | Deterministic but DB-write heavy |
| Hypotheses per agent per minute | 20 | Prevents spam |
| Attestation preparation per agent per minute | 3 | Precedes human-signing bottleneck |

These are per-process limits (same caveat as existing limits in `index.ts`: single-instance deployment only).

---

## 7. UI behavior

- Agent actions appear in the same research dashboard; agent-created records are labeled with a badge ("Agent") and the agent's subject truncated for display.
- The publish button, attestation-sign button, and confirmation button are **disabled** when the active principal is an agent, with a tooltip: "Human approval required."
- The agent can prepare an attestation (produce `MW1:<hash>`) but the sign flow (`signDevnetMemo`) is unavailable to an agent principal; a human must take over.

---

## 8. What is NOT in V1 (agent)

- Autonomous investigation triggering from the volume signal (no signal → investigation pipeline)
- LLM-generated hypotheses or conclusions
- Autonomous wallet signing or on-chain submission
- Multi-agent coordination or agent-to-agent messaging
- Mainnet attestation
- Trading, order execution, or custody

---

## 9. Dependencies on existing V1 work

The agent capability reuses, unchanged:
- Cognito OIDC + JWT validation (`auth.ts`, `oidc.ts`)
- World membership/role guards (`world-access.ts`)
- Observation sync, snapshots, branches, experiments (`index.ts` routes)
- Investigation/hypothesis/evidence/publish routes (`index.ts`)
- Attestation preparation and memo format (`attestation.ts`, `memoFor`, `MEMO_PREFIX`)
- Devnet memo signing (`devnet-memo.ts`) — human-only entry point
- Yjs collaboration (`collaboration-security.ts`)

New work scoped to this spec:
- Verify/add `created_by` columns on research tables
- Agent-specific rate-limit buckets in `index.ts`
- UI labels/disables for agent principal
- Unit tests for agent rate limits and action gating
- Browser wallet signin flow (see below) as the human override for attestation

---

## 10. Acceptance criteria (V1)

1. An operator-provisioned `agent` subject can create an investigation, sync an observation, snapshot it, run a stress experiment, attach evidence, and add a hypothesis — all through the existing API.
2. The same agent subject cannot publish an investigation, register a Devnet transaction signature, or call `/api/attestations/:id/confirm` (403).
3. Agent-created records are labeled in the UI with the agent subject.
4. Agent rate limits are enforced and tested.
5. The human browser-wallet signing path (Phantom) works end-to-end for a human operator to sign and register an attestation prepared by either a human or an agent.
