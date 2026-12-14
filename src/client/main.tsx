import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ActivityIcon as Activity } from "@phosphor-icons/react/dist/csr/Pulse";
import { ArrowUpRightIcon as ArrowUpRight } from "@phosphor-icons/react/dist/csr/ArrowUpRight";
import { ChartLineUpIcon as ChartLineUp } from "@phosphor-icons/react/dist/csr/ChartLineUp";
import { CheckCircleIcon as CheckCircle } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { ClockIcon as Clock } from "@phosphor-icons/react/dist/csr/Clock";
import { DatabaseIcon as Database } from "@phosphor-icons/react/dist/csr/Database";
import { FileMagnifyingGlassIcon as FileMagnifyingGlass } from "@phosphor-icons/react/dist/csr/FileMagnifyingGlass";
import { FlaskIcon as Flask } from "@phosphor-icons/react/dist/csr/Flask";
import { GlobeHemisphereWestIcon as GlobeHemisphereWest } from "@phosphor-icons/react/dist/csr/GlobeHemisphereWest";
import { InfoIcon as Info } from "@phosphor-icons/react/dist/csr/Info";
import { MagnifyingGlassIcon as MagnifyingGlass } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { NetworkIcon as Network } from "@phosphor-icons/react/dist/csr/Network";
import { NotePencilIcon as NotePencil } from "@phosphor-icons/react/dist/csr/NotePencil";
import { PlusIcon as Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { ShieldCheckIcon as ShieldCheck } from "@phosphor-icons/react/dist/csr/ShieldCheck";
import { UsersThreeIcon as UsersThree } from "@phosphor-icons/react/dist/csr/UsersThree";
import { WarningCircleIcon as WarningCircle } from "@phosphor-icons/react/dist/csr/WarningCircle";
import * as Y from "yjs";
import {
  OIDC_KEYS,
  claimCallback,
  clearLoginAttempt,
  clearEverything,
  clearSession,
  createLoginRequest,
  displayNameFromIdToken,
  idTokenNonceMatches,
  logoutUrl,
  sessionStatus,
  storeTokens,
  type OidcConfig
} from "./oidc.ts";
import { VerificationPanel, VerifierPage } from "./verifier.tsx";
import { RunComparison } from "./run-comparison-view.tsx";
import { SECTION_IDS, clickStillHolds, isSectionId, sectionAtScroll, type SectionId } from "./section-nav.ts";
import {
  confirmationAction,
  describeVerification,
  verifierReference,
  type VerificationView
} from "./verification.ts";
import "./styles.css";

declare global {
  var __marketWorldsRoot: Root | undefined;
}

type Pool = {
  id: string;
  type: string;
  attributes: {
    address: string;
    name: string;
    pool_created_at: string;
    reserve_in_usd: string | null;
    volume_usd: Record<string, string>;
  };
  relationships: {
    base_token?: { data?: { id?: string } };
    quote_token?: { data?: { id?: string } };
  };
};

type GraphNode = {
  pool: Pool;
  x: number;
  y: number;
  size: number;
};

type HourlyVolumePoint = { timestamp: number; volume: number };
type ChartPoint = HourlyVolumePoint & { x: number; y: number };
type WorldRole = "owner" | "editor" | "experimenter" | "viewer" | "agent";

type ResearchAction =
  | "investigation"
  | "evidence"
  | "experiment"
  | "hypothesis"
  | "publish"
  | "attestation"
  | "signing"
  | "confirming";

type InvestigationRecord = {
  id: string;
  worldId: string;
  poolAddress: string;
  question: string;
  status: string;
  conclusion: string | null;
  version: number;
  publishedAt: string | null;
  createdAt: string;
  hypotheses: HypothesisRecord[];
  evidence: InvestigationEvidenceRecord[];
  attestation: AttestationRecord | null;
};

type NewInvestigationResponse = Pick<
  InvestigationRecord,
  "id" | "worldId" | "poolAddress" | "question" | "status"
>;

type HypothesisRecord = {
  id: string;
  statement: string;
  confidenceBasis: string;
  status: string;
  createdAt: string;
};

type InvestigationEvidenceRecord = {
  id: string;
  kind: string;
  source: string;
  observationRefs: string[];
  summary: string;
  quality: string;
  createdAt: string;
};

type ExperimentResult = {
  id: string;
  inputsHash: string;
  modelVersion: string;
  inputs: {
    reserveHaircutPercent: number;
    snapshotId: string;
    snapshotSequence: number;
    snapshotHash: string;
    market: {
      poolAddress: string;
      reserveUsd: number;
      volume24hUsd: number;
      observationId: string;
    };
  };
  outputs: { adjustedReserveUsd: number };
};

type ExperimentRecord = {
  branchId: string;
  snapshot: SnapshotResponse;
  result: ExperimentResult;
};

type AttestationRecord = {
  id: string;
  network: string;
  manifestHash: string;
  memo: string;
  signer: string | null;
  transactionSignature: string | null;
  status: string;
  createdAt: string;
  manifest: {
    investigation?: { version?: number };
    hypotheses?: Array<{ id?: string }>;
    evidence?: Array<{ id?: string }>;
  };
};

type SnapshotResponse = {
  id: string;
  manifestHash: string;
  manifest: {
    sequence: number;
    observationIds: string[];
    marketInputs: {
      poolAddress: string;
      reserveUsd: number;
      volume24hUsd: number;
      retrievedAt: string;
      observationId: string;
    };
  };
};

type BranchResponse = { branch: { id: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attestationMatchesInvestigation(
  attestation: AttestationRecord,
  investigation: InvestigationRecord
): boolean {
  const manifest = attestation.manifest;
  const matchesIds = (
    included: Array<{ id?: string }> | undefined,
    current: Array<{ id: string }>
  ) => {
    if (!included) return false;
    const includedIds = included.map((item) => item.id).sort();
    const currentIds = current.map((item) => item.id).sort();
    return includedIds.length === currentIds.length &&
      includedIds.every((id, index) => id === currentIds[index]);
  };
  return manifest.investigation?.version === investigation.version &&
    matchesIds(manifest.hypotheses, investigation.hypotheses) &&
    matchesIds(manifest.evidence, investigation.evidence);
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  action: string
): Promise<T> {
  const response = await fetch(url, init);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`${action} returned an unreadable server response.`);
  }
  if (!isRecord(payload)) {
    throw new Error(`${action} returned an invalid server response.`);
  }
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : "";
    const knownErrors: Record<string, string> = {
      insufficient_snapshot_data: "Provider data is incomplete. Refresh the pool observation and try again.",
      provider_key_unavailable: "The market data provider is not configured on the server.",
      provider_error: "The market data provider rejected the request. Try again later.",
      provider_timeout: "The market data provider did not answer in time. Try again.",
      provider_unreachable: "The market data provider could not be reached. Check the connection and try again.",
      investigation_not_found: "The investigation could not be found.",
      invalid_pool_address: "The selected pool address is invalid.",
      invalid_hypothesis: "Provide both a hypothesis and its confidence basis.",
      invalid_conclusion: "Write a conclusion before publishing.",
      attestation_not_submitted: "Sign and submit the package before checking its confirmation.",
      attestation_already_verified: "This package is already recorded as verified.",
      attestation_changed: "The attestation changed while it was being checked. Reload and try again.",
      rpc_unavailable: "Solana Devnet could not be reached. Try again in a minute.",
      rate_limited: "Too many checks right now. Wait a minute and try again.",
      assumption_mismatch: "A run must use its branch's stated haircut."
    };
    throw new Error(knownErrors[code] ?? `${action} failed (HTTP ${response.status}).`);
  }
  return payload as T;
}

function numericValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function hasNumericValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "" &&
    Number.isFinite(Number(value));
}

function hasNonLatinLetters(value: string): boolean {
  return Array.from(value).some((character) =>
    /\p{L}/u.test(character) && !/\p{Script=Latin}/u.test(character)
  );
}

function formatCurrency(value: number, compact = false): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: compact ? "compact" : "standard",
    maximumFractionDigits: compact ? 1 : 0
  }).format(value);
}

function poolTokens(pool: Pool): string[] {
  return [
    pool.relationships.base_token?.data?.id,
    pool.relationships.quote_token?.data?.id
  ].filter((value): value is string => Boolean(value));
}

function chartPoints(points: HourlyVolumePoint[], width: number, height: number): ChartPoint[] {
  if (!points.length) return [];
  const values = points.map((point) => point.volume);
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const spread = maximum - minimum;
  const firstTimestamp = points[0].timestamp;
  const lastTimestamp = points.at(-1)?.timestamp ?? firstTimestamp;
  const duration = lastTimestamp - firstTimestamp || 1;
  return points.map((point) => ({
    ...point,
    x: lastTimestamp === firstTimestamp
      ? width / 2
      : ((point.timestamp - firstTimestamp) / duration) * width,
    y: spread === 0
      ? height / 2
      : height - ((point.volume - minimum) / spread) * (height - 12) - 6
  }));
}

function chartPath(points: ChartPoint[]): string {
  return points.map((point, index) => {
    const previous = points[index - 1];
    const startsSegment = !previous || point.timestamp - previous.timestamp > 5_400;
    return `${startsSegment ? "M" : "L"}${point.x.toFixed(1)},${point.y.toFixed(1)}`;
  }).join(" ");
}

function formatHourLabel(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit"
  }).format(new Date(timestamp * 1000));
}

type CognitoConfig = OidcConfig;
function cognitoConfig(): CognitoConfig | null {
  const issuer = import.meta.env.VITE_COGNITO_ISSUER as string | undefined;
  const domain = import.meta.env.VITE_COGNITO_DOMAIN as string | undefined;
  const clientId = import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined;
  const redirectUri = import.meta.env.VITE_COGNITO_REDIRECT_URI as string | undefined;
  const logoutUri = import.meta.env.VITE_COGNITO_LOGOUT_URI as string | undefined;
  if (!issuer || !domain || !clientId || !redirectUri || !logoutUri) return null;
  return { issuer, domain: domain.replace(/\/$/, ""), clientId, redirectUri, logoutUri };
}
async function exchangeCognitoCode(
  config: CognitoConfig,
  code: string,
  codeVerifier: string
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    code,
    redirect_uri: config.redirectUri,
    code_verifier: codeVerifier
  });
  const response = await fetch(`${config.domain}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  if (!response.ok) throw new Error("Cognito authorization code exchange failed");
  return await response.json() as Record<string, unknown>;
}
/**
 * "rejected": Cognito refused the refresh token (expired, revoked, signed out
 * elsewhere), so the session is over. "unavailable": we could not tell (network
 * or server trouble), so the session is kept and the refresh is tried again.
 */
type RefreshOutcome = "ok" | "rejected" | "unavailable";
async function refreshCognitoSession(config: CognitoConfig): Promise<RefreshOutcome> {
  const refreshToken = sessionStorage.getItem(OIDC_KEYS.refreshToken);
  if (!refreshToken) return "rejected";
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: config.clientId,
    refresh_token: refreshToken
  });
  let response: Response;
  try {
    response = await fetch(`${config.domain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
  } catch {
    return "unavailable";
  }
  if (response.status >= 500 || response.status === 429) return "unavailable";
  if (!response.ok) return "rejected";
  try {
    const payload = await response.json() as Record<string, unknown>;
    return storeTokens(sessionStorage, payload, Date.now()) ? "ok" : "rejected";
  } catch {
    return "unavailable";
  }
}
async function startCognitoLogin(config: CognitoConfig): Promise<void> {
  location.assign(await createLoginRequest(sessionStorage, config));
}
function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = sessionStorage.getItem(OIDC_KEYS.accessToken);
  if (token) return { ...extra, Authorization: `Bearer ${token}` };
  if (import.meta.env.DEV) {
    return {
      ...extra,
      "x-mw-dev-user": "dev-user",
      "x-mw-dev-name": "Development User"
    };
  }
  return extra;
}

function App() {
  const [pools, setPools] = useState<Pool[]>([]);
  const [selected, setSelected] = useState<Pool | null>(null);
  const [error, setError] = useState("");
  // Sign-in problems get their own message so an unrelated market-data failure cannot overwrite them.
  const [authError, setAuthError] = useState("");
  const [syncState, setSyncState] = useState("connecting");
  const [authReady, setAuthReady] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [principalName, setPrincipalName] = useState("");
  const [userRole, setUserRole] = useState<WorldRole | null>(null);
  const [userSubject, setUserSubject] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [marketRetrievedAt, setMarketRetrievedAt] = useState("");
  const [annotation, setAnnotation] = useState("");
  const [annotations, setAnnotations] = useState<string[]>([]);
  const [signal, setSignal] = useState<Record<string, unknown> | null>(null);
  const [signalError, setSignalError] = useState("");
  const [investigationQuestion, setInvestigationQuestion] = useState("");
  const [hypothesisStatement, setHypothesisStatement] = useState("");
  const [confidenceBasis, setConfidenceBasis] = useState("");
  const [conclusionDraft, setConclusionDraft] = useState("");
  const [investigations, setInvestigations] = useState<Record<string, InvestigationRecord[]>>({});
  const [activeInvestigationIds, setActiveInvestigationIds] = useState<Record<string, string>>({});
  const [experimentsByPool, setExperimentsByPool] = useState<Record<string, ExperimentRecord>>({});
  const [researchAction, setResearchAction] = useState<ResearchAction | null>(null);
  const [researchError, setResearchError] = useState("");
  const [confirmation, setConfirmation] = useState<{ attestationId: string; view: VerificationView } | null>(null);
  // --- Onboarding state ---
  const [membershipStatus, setMembershipStatus] = useState<"unknown" | "member" | "non-member" | "error">("unknown");
  const [onboardingScreen, setOnboardingScreen] = useState<"welcome" | "members" | null>(null);
  const [members, setMembers] = useState<Array<{ userId: string; subject: string; displayName: string; role: string; createdAt: string }>>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [inviteTokenInput, setInviteTokenInput] = useState("");
  const [inviteError, setInviteError] = useState("");
  const [inviteSuccess, setInviteSuccess] = useState("");
  const [inviteSubject, setInviteSubject] = useState("");
  const [inviteRole, setInviteRole] = useState("viewer");
  const [inviteDisplayName, setInviteDisplayName] = useState("");
  const [acceptingInvite, setAcceptingInvite] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  // Sidebar: mark the section in view, and give every click visible feedback.
  const [activeSection, setActiveSection] = useState<SectionId>(() => {
    const fromHash = location.hash.slice(1);
    return isSectionId(fromHash) ? fromHash : "overview";
  });
  const clickedAt = useRef<number | null>(null);
  // While a sidebar click's scroll is still moving, scrolling must not change the choice.
  // The hold lasts until scrolling has been still for a moment (long scrolls take longer).
  const scrollHold = useRef<{ settle: number; deadline: number } | null>(null);
  const releaseHoldLater = useCallback((stillFor = 180) => {
    const hold = scrollHold.current;
    if (!hold) return;
    window.clearTimeout(hold.settle);
    const finish = () => { scrollHold.current = null; clickedAt.current = window.scrollY; };
    if (performance.now() > hold.deadline) { finish(); return; }
    hold.settle = window.setTimeout(finish, stillFor);
  }, []);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      if (scrollHold.current) { releaseHoldLater(); return; }
      if (clickStillHolds(clickedAt.current, window.scrollY)) return;
      clickedAt.current = null;
      const tops = SECTION_IDS.filter((id) => id !== "overview").flatMap((id) => {
        const el = document.getElementById(id);
        return el ? [{ id, top: el.getBoundingClientRect().top }] : [];
      });
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      setActiveSection(sectionAtScroll(tops, { atBottom, viewportHeight: window.innerHeight }));
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [releaseHoldLater]);
  // A link that names a section (/#experiments): the browser's own jump happens before the
  // dashboard has rendered its data, so it lands nowhere. Scroll there once the layout is final.
  const namedSectionHandled = useRef(false);
  useEffect(() => {
    if (namedSectionHandled.current || pools.length === 0) return;
    namedSectionHandled.current = true;
    const named = location.hash.slice(1);
    if (!isSectionId(named) || named === "overview") return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(named);
      if (!target) return;
      scrollHold.current = { settle: 0, deadline: performance.now() + 4_000 };
      setActiveSection(named);
      target.scrollIntoView({ behavior: "auto", block: "start" });
      releaseHoldLater(300);
    });
    return () => cancelAnimationFrame(frame);
  }, [pools.length, releaseHoldLater]);
  function goToSection(event: React.MouseEvent<HTMLAnchorElement>, id: SectionId) {
    const target = document.getElementById(id);
    if (!target) return;
    event.preventDefault();
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    history.replaceState(null, "", `#${id}`);
    setActiveSection(id);
    // Hold the choice until the user scrolls away; the smooth scroll itself must not undo it.
    clickedAt.current = null;
    if (scrollHold.current) window.clearTimeout(scrollHold.current.settle);
    // Released once scrolling is still, never longer than 4 s. The first wait is longer:
    // browsers can take a quarter of a second to start a smooth scroll after the click.
    scrollHold.current = { settle: 0, deadline: performance.now() + 4_000 };
    releaseHoldLater(500);
    // Move focus to the section (keyboard and screen-reader users land there) and mark it
    // briefly, so the click is visible even when the page cannot scroll any further.
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    target.classList.remove("section-targeted");
    void target.offsetWidth;
    target.classList.add("section-targeted");
    window.setTimeout(() => target.classList.remove("section-targeted"), 1600);
  }
  // "/" focuses pool search, as the hint in the search box says. Ignored while typing elsewhere.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      event.preventDefault();
      searchInput.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const [runsByPool, setRunsByPool] = useState<Record<string, unknown[]>>({});
  const [runsError, setRunsError] = useState("");
  const loadRuns = useCallback(async (poolAddress: string) => {
    try {
      const response = await fetch(
        `/api/worlds/solana-main/runs?poolAddress=${encodeURIComponent(poolAddress)}`,
        { headers: authHeaders() }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json() as { data?: unknown[] };
      setRunsByPool((current) => ({ ...current, [poolAddress]: Array.isArray(payload.data) ? payload.data : [] }));
      setRunsError("");
    } catch {
      setRunsError("Run history could not be loaded.");
    }
  }, []);
  const [investigationsLoading, setInvestigationsLoading] = useState(false);

  const refreshInvestigations = useCallback(async () => {
    setInvestigationsLoading(true);
    try {
      const payload = await requestJson<{ data: InvestigationRecord[] }>(
        "/api/worlds/solana-main/investigations",
        { headers: authHeaders() },
        "Loading saved investigations"
      );
      const grouped: Record<string, InvestigationRecord[]> = {};
      for (const investigation of payload.data) {
        (grouped[investigation.poolAddress] ??= []).push(investigation);
      }
      setInvestigations(grouped);
      setActiveInvestigationIds((current) => {
        const next: Record<string, string> = {};
        for (const [poolAddress, records] of Object.entries(grouped)) {
          const preferred = current[poolAddress];
          next[poolAddress] = records.some((record) => record.id === preferred)
            ? preferred
            : records[0].id;
        }
        return next;
      });
    } finally {
      setInvestigationsLoading(false);
    }
  }, []);

  const doc = useMemo(() => new Y.Doc(), []);
  const sharedAnnotations = useMemo(
    () => doc.getArray<string>("annotations"),
    [doc]
  );
  const matchingPools = useMemo(() => {
    const term = search.trim().toLowerCase();
    return term
      ? pools.filter((pool) =>
        pool.attributes.name.toLowerCase().includes(term) ||
        pool.attributes.address.toLowerCase().includes(term)
      )
      : pools;
  }, [pools, search]);
  const graphNodes = useMemo<GraphNode[]>(() => {
    const visible = matchingPools.slice(0, 14);
    if (selected && !visible.some((pool) => pool.id === selected.id)) {
      visible[visible.length - 1] = selected;
    }
    if (!visible.length) return [];
    const largestReserve = Math.max(
      1,
      ...visible.map((pool) => numericValue(pool.attributes.reserve_in_usd))
    );
    const selectedPool = selected && visible.some((pool) => pool.id === selected.id)
      ? selected
      : visible[0];
    const surrounding = visible.filter((pool) => pool.id !== selectedPool.id);
    return [
      {
        pool: selectedPool,
        x: 50,
        y: 50,
        size: 60
      },
      ...surrounding.map((pool, index) => {
        const angle = -Math.PI / 2 + (index * Math.PI * 2) / Math.max(surrounding.length, 1);
        const reserve = numericValue(pool.attributes.reserve_in_usd);
        return {
          pool,
          x: 50 + 34 * Math.cos(angle),
          y: 50 + 35 * Math.sin(angle),
          size: 34 + Math.round(20 * Math.sqrt(reserve / largestReserve))
        };
      })
    ];
  }, [matchingPools, selected]);
  const graphEdges = useMemo(() => {
    const edges: Array<{ from: GraphNode; to: GraphNode }> = [];
    for (let i = 0; i < graphNodes.length; i += 1) {
      for (let j = i + 1; j < graphNodes.length; j += 1) {
        const leftTokens = poolTokens(graphNodes[i].pool);
        const rightTokens = new Set(poolTokens(graphNodes[j].pool));
        if (leftTokens.some((token) => rightTokens.has(token))) {
          edges.push({ from: graphNodes[i], to: graphNodes[j] });
        }
      }
    }
    return edges;
  }, [graphNodes]);
  const visibleGraphEdges = graphEdges.slice(0, 32);
  const marketTotals = useMemo(() => ({
    reserve: pools.reduce((total, pool) =>
      total + (hasNumericValue(pool.attributes.reserve_in_usd)
        ? Number(pool.attributes.reserve_in_usd)
        : 0), 0),
    reserveCoverage: pools.filter((pool) =>
      hasNumericValue(pool.attributes.reserve_in_usd)
    ).length,
    volume: pools.reduce((total, pool) =>
      total + (hasNumericValue(pool.attributes.volume_usd?.h24)
        ? Number(pool.attributes.volume_usd?.h24)
        : 0), 0),
    volumeCoverage: pools.filter((pool) =>
      hasNumericValue(pool.attributes.volume_usd?.h24)
    ).length
  }), [pools]);

  useEffect(() => {
    const config = cognitoConfig();
    if (!config) {
      setAuthReady(true);
      setAuthenticated(import.meta.env.DEV);
      return;
    }

    void (async () => {
      try {
        // Claimed synchronously before any await, so a second run of this effect
        // (StrictMode, or a quick reload) cannot race the first for the same code.
        const callback = claimCallback(sessionStorage, location, (path) => history.replaceState({}, "", path));
        if (callback.kind !== "none") {
          try {
            if (callback.kind === "error") throw new Error(callback.reason);
            const payload = await exchangeCognitoCode(config, callback.code, callback.verifier);
            if (!storeTokens(sessionStorage, payload, Date.now())) {
              throw new Error("Cognito did not return a usable access token");
            }
            if (!idTokenNonceMatches(sessionStorage, payload.id_token)) {
              clearSession(sessionStorage);
              throw new Error("Invalid Cognito callback nonce");
            }
          } catch (callbackFailure) {
            // Report it, but carry on: a bad or forged callback link must not end a
            // session that is still valid. With no session, the checks below sign out.
            setAuthError(callbackFailure instanceof Error ? callbackFailure.message : "Sign-in failed");
          } finally {
            clearLoginAttempt(sessionStorage);
          }
        }
        if (sessionStatus(sessionStorage, Date.now()) !== "valid") {
          const outcome = await refreshCognitoSession(config);
          if (outcome === "rejected") clearSession(sessionStorage);
          if (outcome !== "ok") throw new Error("Sign-in required");
        }
        const sessionResponse = await fetch("/api/auth/session", { headers: authHeaders() });
        if (!sessionResponse.ok) throw new Error("Sign-in required");
        const session = await sessionResponse.json() as {
          principal?: { subject?: string; displayName?: string };
        };
        // Prefer the email from the ID token for display; the API's subject stays the identity.
        setPrincipalName(displayNameFromIdToken(sessionStorage.getItem(OIDC_KEYS.idToken))
          ?? session.principal?.displayName ?? "Authenticated user");
        setUserSubject(session.principal?.subject ?? null);
        setAuthenticated(true);
      } catch (e) {
        setAuthenticated(false);
        const message = e instanceof Error ? e.message : "Sign-in required";
        if (message !== "Sign-in required") setAuthError(message);
      } finally {
        setAuthReady(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (!authReady || !authenticated) return;
    const config = cognitoConfig();
    if (!config) return;
    const timer = window.setInterval(() => {
      if (sessionStatus(sessionStorage, Date.now()) === "valid") return;
      void refreshCognitoSession(config).then((outcome) => {
        if (outcome !== "rejected") return; // ok, or unavailable and retried on the next tick
        // The session is over. Say so instead of leaving a signed-in screen whose requests all fail.
        clearSession(sessionStorage);
        setAuthenticated(false);
        setAuthError("Your session has ended. Sign in again to continue.");
      });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [authReady, authenticated]);

  // Check whether the authenticated principal is a member of the world.
  // Non-members see the welcome screen with an invite-token input instead of the dashboard.
  useEffect(() => {
    if (!authReady || !authenticated) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/worlds/solana-main/members", { headers: authHeaders() });
        if (response.status === 403) {
          setMembershipStatus("non-member");
          return;
        }
        if (!response.ok) {
          setMembershipStatus("error");
          return;
        }
        const payload = await response.json() as { data?: unknown[] };
        const rows = Array.isArray(payload.data) ? payload.data : [];
        const memberList = rows.map((row) => {
          const r = row as Record<string, unknown>;
          return ({
            userId: String(r.userId ?? ""),
            subject: String(r.subject ?? ""),
            displayName: String(r.displayName ?? ""),
            role: String(r.role ?? ""),
            createdAt: String(r.createdAt ?? ""),
          });
        });
        setMembers(memberList);
        setMembershipStatus("member");
      } catch {
        setMembershipStatus("error");
      }
    })();
    return () => { cancelled = true; };
  }, [authReady, authenticated]);

  useEffect(() => {
    fetch("/api/worlds", { headers: authHeaders() })
      .then((r) => r.ok ? r.json() : Promise.reject(new Error("World unavailable")))
      .then(() => fetch("/api/market/pools", { headers: authHeaders() }))
      .then((r) => r.ok ? r.json() : Promise.reject(new Error("Market data unavailable")))
      .then((payload) => {
        setPools(payload.data ?? []);
        setSelected(payload.data?.[0] ?? null);
        setMarketRetrievedAt(new Date().toISOString());
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!authReady || !authenticated) return;
    let ws: WebSocket | null = null;
    let cancelled = false;
    let wsReady = false;
    let applyingRemote = false;
    const pendingUpdates: ArrayBuffer[] = [];
    void (async () => {
      const ticketResponse = await fetch("/api/collaboration/solana-main/ticket", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" })
      });
      if (!ticketResponse.ok) {
        setSyncState("authentication required");
        return;
      }
      const ticketPayload = await ticketResponse.json();
      if (cancelled) return;
      const base =
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/collaboration/solana-main`;
      ws = new WebSocket(base);
      ws.onopen = () => {
        setSyncState("authenticating");
        ws?.send(JSON.stringify({ type: "authenticate", ticket: ticketPayload.ticket }));
      };
      ws.onclose = () => {
        wsReady = false;
        setSyncState("disconnected");
      };
      ws.onmessage = (event) => {
        event.data.arrayBuffer().then((buffer: ArrayBuffer) => {
          if (cancelled) return;
          wsReady = true;
          applyingRemote = true;
          try {
            Y.applyUpdate(doc, new Uint8Array(buffer));
          } finally {
            applyingRemote = false;
          }
          while (pendingUpdates.length && ws?.readyState === WebSocket.OPEN) {
            const pendingUpdate = pendingUpdates.shift();
            if (!pendingUpdate) break;
            ws.send(pendingUpdate);
          }
          setSyncState("synchronized");
        });
      };
    })();
    const sendUpdate = (update: Uint8Array) => {
      if (applyingRemote) return;
      const copy = update.slice().buffer;
      if (wsReady && ws?.readyState === WebSocket.OPEN) ws.send(copy);
      else pendingUpdates.push(copy);
    };
    doc.on("update", sendUpdate);
    sharedAnnotations.observe(() => {
      setAnnotations(sharedAnnotations.toArray());
    });
    return () => {
      cancelled = true;
      doc.off("update", sendUpdate);
      ws?.close();
    };
  }, [doc, sharedAnnotations, authReady, authenticated]);

  useEffect(() => {
    if (!selected) return;
    setSignal(null);
    setSignalError("");
    fetch("/api/worlds/solana-main/signals/volume", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ poolAddress: selected.attributes.address })
    })
      .then((r) => r.ok ? r.json() : Promise.reject(new Error("Signal unavailable")))
    .then((payload) => {
      setSignal(payload);
      setSignalError("");
    })
    .catch((e: unknown) => {
      const message = e instanceof Error ? e.message : "Signal unavailable";
      setSignalError(message);
      setError(message);
    });
  }, [selected, authReady, authenticated]);

  useEffect(() => {
    if (!authReady || !authenticated) return;
    void refreshInvestigations().catch((e: unknown) => {
      setResearchError(e instanceof Error ? e.message : "Could not load saved investigations.");
    });
  }, [authReady, authenticated, refreshInvestigations]);

  const selectedInvestigations = selected
    ? investigations[selected.attributes.address] ?? []
    : null;
  const activeInvestigation = selected && selectedInvestigations
    ? selectedInvestigations.find((record) =>
      record.id === activeInvestigationIds[selected.attributes.address]
    ) ?? selectedInvestigations[0] ?? null
    : null;
  const activeEvidence = activeInvestigation?.evidence ?? [];
  const activeMarketEvidence = activeEvidence.find((item) => item.kind === "market_snapshot") ?? null;
  const activeExperiment = selected
    ? experimentsByPool[selected.attributes.address] ?? null
    : null;
  const activeExperimentResult = activeExperiment?.result ?? null;
  const activeAttestation = activeInvestigation?.attestation ?? null;
  const activeAttestationIsCurrent = Boolean(
    activeInvestigation &&
    activeAttestation &&
    attestationMatchesInvestigation(activeAttestation, activeInvestigation)
  );
  const experimentEvidenceSource = activeExperimentResult
    ? `Market Worlds ${activeExperimentResult.modelVersion} run ${activeExperimentResult.id}`
    : "";
  const activeExperimentAttached = Boolean(activeInvestigation && activeExperimentResult &&
    activeInvestigation.evidence.some((item) => item.source === experimentEvidenceSource));

  async function withResearchAction(
    action: ResearchAction,
    operation: () => Promise<void>
  ) {
    if (researchAction || investigationsLoading) return;
    setResearchAction(action);
    setResearchError("");
    try {
      await operation();
    } catch (e) {
      setResearchError(e instanceof Error ? e.message : "The research action failed.");
    } finally {
      setResearchAction(null);
    }
  }

  function addAnnotation() {
    const value = annotation.trim();
    if (!value) return;
    sharedAnnotations.push([value]);
    setAnnotation("");
  }

  async function createInvestigation() {
    if (!selected) return;
    const pool = selected;
    const question = investigationQuestion.trim() ||
      `Why is ${pool.attributes.name} showing unusual volume behavior?`;
    if (question.length < 3) {
      setResearchError("Enter a research question with at least three characters.");
      return;
    }
    await withResearchAction("investigation", async () => {
      const created = await requestJson<NewInvestigationResponse>(
        "/api/worlds/solana-main/investigations",
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ poolAddress: pool.attributes.address, question })
        },
        "Creating the investigation"
      );
      const record: InvestigationRecord = {
        ...created,
        conclusion: null,
        version: 1,
        publishedAt: null,
        createdAt: new Date().toISOString(),
        hypotheses: [],
        evidence: [],
        attestation: null
      };
      setInvestigations((current) => ({
        ...current,
        [pool.attributes.address]: [
          record,
          ...(current[pool.attributes.address] ?? [])
        ]
      }));
      setActiveInvestigationIds((current) => ({
        ...current,
        [pool.attributes.address]: record.id
      }));
      setInvestigationQuestion("");
    });
  }

  async function captureEvidence() {
    if (!selected || !activeInvestigation || activeInvestigation.status === "published") return;
    const pool = selected;
    const investigation = activeInvestigation;
    await withResearchAction("evidence", async () => {
      const sync = await requestJson<{ sequence: number; payloadHash: string }>(
        "/api/worlds/solana-main/observations/sync",
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ poolAddress: investigation.poolAddress })
        },
        "Syncing the provider observation"
      );
      if (!sync.payloadHash || !Number.isFinite(sync.sequence)) {
        throw new Error("The provider observation did not include a valid sequence and hash.");
      }

      const snapshot = await requestJson<SnapshotResponse>(
        "/api/worlds/solana-main/snapshots",
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ poolAddress: investigation.poolAddress })
        },
        "Creating the market snapshot"
      );
      const observationRefs = snapshot.manifest.observationIds;
      if (!Array.isArray(observationRefs) || !observationRefs.length) {
        throw new Error("The snapshot contains no source observations, so it cannot be attached as evidence.");
      }

      const market = snapshot.manifest.marketInputs;
      const summary = [
        `${pool.attributes.name} provider snapshot`,
        `reserve ${formatCurrency(market.reserveUsd, true)}`,
        `24h volume ${formatCurrency(market.volume24hUsd, true)}`,
        `world sequence ${snapshot.manifest.sequence}`,
        `retrieved ${market.retrievedAt}`,
        `snapshot SHA-256 ${snapshot.manifestHash}`
      ].join("; ");
      const evidence =       await requestJson<{ id: string }>(
        `/api/investigations/${investigation.id}/evidence`,
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            kind: "market_snapshot",
            source: "CoinGecko Onchain API",
            observationRefs,
            summary,
            quality: "provider_reported"
          })
        },
        "Attaching snapshot evidence"
      );
      await refreshInvestigations();
    });
  }

  async function runExperiment() {
    if (!selected) return;
    const pool = selected;
    await withResearchAction("experiment", async () => {
      await requestJson<{ sequence: number }>(
        "/api/worlds/solana-main/observations/sync",
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ poolAddress: pool.attributes.address })
        },
        "Syncing the provider observation"
      );
      const snapshot = await requestJson<SnapshotResponse>(
        "/api/worlds/solana-main/snapshots",
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ poolAddress: pool.attributes.address })
        },
        "Creating the market snapshot"
      );
      const branchPayload = await requestJson<BranchResponse>(
        `/api/snapshots/${snapshot.id}/branches`,
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            name: "25 percent reserve stress",
            assumptions: { reserveHaircutPercent: 25 }
          })
        },
        "Creating the stress-test branch"
      );
      const result = await requestJson<ExperimentResult>(
        `/api/branches/${branchPayload.branch.id}/runs`,
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ reserveHaircutPercent: 25 })
        },
        "Running the reserve stress test"
      );
      const experiment = { branchId: branchPayload.branch.id, snapshot, result };
      void loadRuns(pool.attributes.address);
      setExperimentsByPool((current) => ({
        ...current,
        [pool.attributes.address]: experiment
      }));
      const investigation = activeInvestigation?.poolAddress === pool.attributes.address
        ? activeInvestigation
        : null;
      if (investigation && investigation.status !== "published") {
        await saveExperimentEvidence(investigation, experiment);
      }
    });
  }

  async function saveExperimentEvidence(
    investigation: InvestigationRecord,
    experiment: ExperimentRecord
  ) {
    const result = experiment.result;
    const source = `Market Worlds ${result.modelVersion} run ${result.id}`;
    if (investigation.evidence.some((item) => item.source === source)) return;
    const observationRefs = experiment.snapshot.manifest.observationIds;
    if (!Array.isArray(observationRefs) || !observationRefs.length) {
      throw new Error("The experiment snapshot has no source observations to cite.");
    }
    const summary = [
      `Experiment run ${result.id}`,
      `model ${result.modelVersion}`,
      `input SHA-256 ${result.inputsHash}`,
      `snapshot SHA-256 ${experiment.snapshot.manifestHash}`,
      `${result.inputs.reserveHaircutPercent}% reserve haircut`,
      `starting reserve ${formatCurrency(result.inputs.market.reserveUsd, true)}`,
      `adjusted reserve ${formatCurrency(result.outputs.adjustedReserveUsd, true)}`
    ].join("; ");
    await requestJson<{ id: string }>(
      `/api/investigations/${investigation.id}/evidence`,
      {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          kind: "experiment_run",
          source,
          observationRefs,
          summary,
          quality: "modeled"
        })
      },
      "Attaching the experiment result"
    );
    await refreshInvestigations();
  }

  async function attachExperimentToInvestigation() {
    if (!activeInvestigation || !activeExperiment || activeInvestigation.status === "published") return;
    const investigation = activeInvestigation;
    const experiment = activeExperiment;
    await withResearchAction("evidence", () =>
      saveExperimentEvidence(investigation, experiment)
    );
  }

  async function addHypothesis() {
    if (!activeInvestigation || activeInvestigation.status === "published") return;
    const investigation = activeInvestigation;
    const statement = hypothesisStatement.trim();
    const basis = confidenceBasis.trim();
    if (statement.length < 3 || basis.length < 3) {
      setResearchError("Add a hypothesis and explain the evidence behind your confidence.");
      return;
    }
    await withResearchAction("hypothesis", async () => {
      await requestJson<{ id: string }>(
        `/api/investigations/${investigation.id}/hypotheses`,
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ statement, confidenceBasis: basis })
        },
        "Saving the hypothesis"
      );
      setHypothesisStatement("");
      setConfidenceBasis("");
      await refreshInvestigations();
    });
  }

  async function publishInvestigation() {
    if (!activeInvestigation || activeInvestigation.status === "published") return;
    const investigation = activeInvestigation;
    const conclusion = conclusionDraft.trim();
    if (conclusion.length < 3) {
      setResearchError("Write a conclusion with at least three characters before publishing.");
      return;
    }
    await withResearchAction("publish", async () => {
      await requestJson<{ investigation: Record<string, unknown> }>(
        `/api/investigations/${investigation.id}/publish`,
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ conclusion })
        },
        "Publishing the investigation"
      );
      setConclusionDraft("");
      await refreshInvestigations();
    });
  }

  async function prepareAttestation() {
    if (!activeInvestigation || !activeEvidence.length) return;
    const investigation = activeInvestigation;
    await withResearchAction("attestation", async () => {
      await requestJson<{ id: string }>(
        "/api/worlds/solana-main/attestations",
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ investigationId: investigation.id })
        },
        "Preparing the evidence package"
      );
      await refreshInvestigations();
    });
  }

  async function signAttestation() {
    if (!activeInvestigation || !activeAttestation || !activeAttestationIsCurrent) return;
    const attestation = activeAttestation;
    await withResearchAction("signing", async () => {
      // Loaded on demand: the Solana libraries are not part of the initial bundle.
      const { signDevnetMemo } = await import("./devnet-memo.ts");
      const submitted = await signDevnetMemo(attestation.memo);
      await requestJson<{ attestation: Record<string, unknown> }>(
        `/api/attestations/${attestation.id}/register`,
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            signer: submitted.signer,
            signature: submitted.signature
          })
        },
        "Registering the Devnet attestation"
      );
      await refreshInvestigations();
    });
  }

  /* ========================================================================
     Onboarding: membership and invite API calls
     ======================================================================== */

  async function loadMembers() {
    setMembersLoading(true);
    setInviteError("");
    try {
      const response = await fetch("/api/worlds/solana-main/members", { headers: authHeaders() });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json() as { data?: unknown[] };
      const rows = Array.isArray(payload.data) ? payload.data : [];
      setMembers(rows.map((row) => {
        const r = row as Record<string, unknown>;
        return ({
          userId: String(r.userId ?? ""),
          subject: String(r.subject ?? ""),
          displayName: String(r.displayName ?? ""),
          role: String(r.role ?? ""),
          createdAt: String(r.createdAt ?? ""),
        });
      }));
    } catch {
      setInviteError("Could not load members.");
    } finally {
      setMembersLoading(false);
    }
  }

  async function addMember(subject: string, role: string) {
    setInviteError("");
    const created = await requestJson<{ userId: string; subject: string; role: string }>(
      "/api/worlds/solana-main/members",
      {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ subject, role })
      },
      "Adding the member"
    );
    await loadMembers();
    setInviteSuccess(`Added ${created.subject} as ${created.role}.`);
    return created;
  }

  async function changeMemberRole(userId: string, role: string) {
    setInviteError("");
    await requestJson<{ userId: string; role: string }>(
      `/api/worlds/solana-main/members/${userId}`,
      {
        method: "PATCH",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ role })
      },
      "Changing the member role"
    );
    await loadMembers();
    setInviteSuccess("Role updated.");
  }

  async function removeMember(userId: string) {
    setInviteError("");
    await requestJson<{ userId: string; removed: boolean }>(
      `/api/worlds/solana-main/members/${userId}`,
      {
        method: "DELETE",
        headers: authHeaders()
      },
      "Removing the member"
    );
    await loadMembers();
    setInviteSuccess("Member removed.");
  }

  async function createInvite(role: string) {
    setInviteError("");
    const created = await requestJson<{ token: string; expiresAt: string; role: string }>(
      "/api/worlds/solana-main/invites",
      {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ role })
      },
      "Creating the invite"
    );
    setInviteTokenInput(created.token);
    setInviteSuccess(`Invite created for ${created.role}. Share the token: ${created.token}`);
  }

  async function acceptInvite(token: string, subject: string, displayName: string) {
    setAcceptingInvite(true);
    setInviteError("");
    try {
      const accepted = await requestJson<{ worldId: string; userId: string; subject: string; displayName: string; role: string }>(
        `/api/invites/${encodeURIComponent(token)}/accept`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subject, displayName })
        },
        "Accepting the invite"
      );
      setInviteSuccess(`Welcome, ${accepted.displayName}. You are now a ${accepted.role} of ${accepted.worldId}. Sign in to continue.`);
      setInviteSubject("");
      setInviteDisplayName("");
    } catch {
      // error already set by requestJson via withResearchAction? No—this is direct.
      throw new Error("Invite acceptance failed.");
    } finally {
      setAcceptingInvite(false);
    }
  }

  useEffect(() => {
    if (!authReady || !authenticated || !selected) return;
    void loadRuns(selected.attributes.address);
  }, [authReady, authenticated, selected, loadRuns]);
  async function checkConfirmation() {
    if (!activeAttestation?.transactionSignature) return;
    const attestation = activeAttestation;
    await withResearchAction("confirming", async () => {
      const payload = await requestJson<Record<string, unknown>>(
        `/api/attestations/${attestation.id}/confirm`,
        { method: "POST", headers: authHeaders() },
        "Checking the Devnet confirmation"
      );
      setConfirmation({ attestationId: attestation.id, view: describeVerification(payload) });
      await refreshInvestigations();
    });
  }
  async function signIn() {
    const config = cognitoConfig();
    if (!config) {
      setAuthError("Cognito is not configured");
      return;
    }
    await startCognitoLogin(config);
  }

  function signOut() {
    const config = cognitoConfig();
    clearEverything(sessionStorage);
    if (!config) {
      setAuthenticated(false);
      return;
    }
    location.assign(logoutUrl(config));
  }

  const selectedReserve = numericValue(selected?.attributes.reserve_in_usd);
  const selectedVolume = numericValue(selected?.attributes.volume_usd?.h24);
  const volumeRank = [...matchingPools]
    .sort((left, right) =>
      numericValue(right.attributes.volume_usd?.h24) -
      numericValue(left.attributes.volume_usd?.h24)
    )
    .slice(0, 6);
  const largestVolume = Math.max(
    1,
    ...volumeRank.map((pool) => numericValue(pool.attributes.volume_usd?.h24))
  );
  const statusLabel = signal
    ? signal.status === "signal"
      ? "Volume signal detected"
      : signal.status === "no_signal"
        ? "No signal detected"
        : "Insufficient data"
    : signalError
      ? "Signal unavailable"
      : selected ? "Checking hourly history" : "Select a pool";
  const baselineValidHours = numericValue(signal?.baselineValidObservations);
  const baselineExpectedHours = numericValue(signal?.baselineExpectedBuckets);
  const baselineRequiredHours = numericValue(signal?.requiredValidBaselineObservations);
  const signalSummary = signal
    ? `${baselineValidHours} of ${baselineExpectedHours} baseline hours valid · ${baselineRequiredHours} required`
    : signalError
      ? "Could not load the selected pool's volume signal"
      : selected ? "Evaluates the selected pool against prior completed hours" : "Choose a pool to evaluate";
  const hourlyVolumes: HourlyVolumePoint[] = Array.isArray(signal?.hourlyVolumes)
    ? signal.hourlyVolumes.filter((point): point is HourlyVolumePoint =>
      typeof point === "object" &&
      point !== null &&
      typeof point.timestamp === "number" &&
      typeof point.volume === "number" &&
      Number.isFinite(point.timestamp) &&
      Number.isFinite(point.volume) &&
      point.volume >= 0
    ).sort((left, right) => left.timestamp - right.timestamp)
    : [];
  const firstHourlyVolume = hourlyVolumes[0];
  const latestHourlyVolume = hourlyVolumes.at(-1);
  const hourlyObservationLabel = `${hourlyVolumes.length} hourly observation${hourlyVolumes.length === 1 ? "" : "s"}`;
  const volumeHistoryPoints = chartPoints(hourlyVolumes, 700, 112);
  const volumeHistoryPath = chartPath(volumeHistoryPoints);
  const chartEmptyMessage = hourlyVolumes.length
    ? "Only one hourly observation was returned; a line needs at least two."
    : "No valid hourly observations were returned for this pool.";

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#overview" aria-label="Market Worlds home">
          <span className="brand-mark">M</span>
          <span>Market <b>Worlds</b></span>
        </a>

        <div className="world-switch">
          <GlobeHemisphereWest className="world-monogram-icon" size={18} weight="regular" aria-hidden="true" />
          <span><small>ACTIVE WORLD</small><strong>Solana ecosystem</strong></span>
        </div>

        <div className="nav-label">WORKSPACE</div>
        <nav className="primary-nav" aria-label="Workspace">
          {([
            ["overview", GlobeHemisphereWest, "Overview"],
            ["market-canvas", Network, "Market canvas"],
            ["research-notes", UsersThree, "Collaboration"],
            ...(membershipStatus === "member"
              ? [["members", UsersThree, "Members"] as const]
              : []),
            ["experiments", Flask, "Experiments"],
            ["attestations", ShieldCheck, "Trust & evidence"]
          ] as const).map(([id, Icon, label]) => (
            <a key={id} href={`#${id}`} className={activeSection === id ? "active" : undefined}
              aria-current={activeSection === id ? "location" : undefined}
              onClick={(event) => goToSection(event, id)}>
              <Icon size={15} weight="regular" aria-hidden="true" /> {label}
            </a>
          ))}
        </nav>

        <div className="sidebar-pools">
          <div className="nav-label">{search ? "MATCHING POOLS" : "TRACKED POOLS"} <span>{matchingPools.length}</span></div>
          {matchingPools.slice(0, 5).map((pool, index) => (
            <button
              key={pool.id}
              className={`sidebar-pool ${selected?.id === pool.id ? "selected" : ""}`}
              onClick={() => setSelected(pool)}
            >
              <span className={`pool-glyph tone-${index % 4}`}><Database size={13} weight="regular" aria-hidden="true" /></span>
              <span className="sidebar-pool-name">{pool.attributes.name}</span>
              <span className="sidebar-pool-volume">
                {hasNumericValue(pool.attributes.volume_usd?.h24)
                  ? formatCurrency(numericValue(pool.attributes.volume_usd?.h24), true)
                  : "—"}
              </span>
            </button>
          ))}
          {!matchingPools.length && <p className="sidebar-empty">No pools match this search.</p>}
        </div>

        <div className="sidebar-bottom">
          <Database className="source-icon" size={17} weight="regular" aria-hidden="true" />
          <div><strong>Market data source</strong><small>CoinGecko Onchain API</small></div>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div className="breadcrumb"><span>Worlds</span><b>/</b> Solana ecosystem</div>
          <label className="search-box">
            <MagnifyingGlass size={15} weight="regular" aria-hidden="true" />
            <input
              ref={searchInput}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search pools or addresses"
              aria-label="Search pools or addresses"
              aria-keyshortcuts="/"
            />
            <kbd aria-hidden="true">/</kbd>
          </label>
          <div className="topbar-actions">
            <div className={`sync-status ${syncState === "synchronized" ? "online" : ""}`}>
              <span className="status-dot" />
              {authenticated ? syncState : "Public view"}
            </div>
            {principalName && <span className="principal">{principalName}</span>}
            {authReady && (authenticated
              ? <button className="account-button" onClick={signOut}>Sign out</button>
              : <button className="account-button sign-in" onClick={() => void signIn()}>Sign in</button>)}
          </div>
        </header>

        <main className="dashboard" id="overview">
          {membershipStatus === "non-member" && (
            <section className="page-intro welcome-screen">
              <div>
                <div className="eyebrow">WELCOME TO MARKET WORLDS</div>
                <h1>Join the Solana research world</h1>
                <p>You are signed in but not yet a member of a world. To collaborate on research, accept an invite from an operator.</p>
              </div>
              <div className="welcome-card">
                <h2>Accept an invite</h2>
                <p>Enter the invite token you received from a world operator, along with your Cognito subject and display name.</p>
                <label htmlFor="accept-invite-token">Invite token</label>
                <input
                  id="accept-invite-token"
                  value={inviteTokenInput}
                  onChange={(event) => setInviteTokenInput(event.target.value)}
                  placeholder="Paste the invite token"
                  disabled={acceptingInvite}
                />
                <label htmlFor="accept-invite-subject">Cognito subject (sub)</label>
                <input
                  id="accept-invite-subject"
                  value={inviteSubject}
                  onChange={(event) => setInviteSubject(event.target.value)}
                  placeholder="Your Cognito subject ID"
                  disabled={acceptingInvite}
                />
                <label htmlFor="accept-invite-display-name">Display name</label>
                <input
                  id="accept-invite-display-name"
                  value={inviteDisplayName}
                  onChange={(event) => setInviteDisplayName(event.target.value)}
                  placeholder="How you will appear to other members"
                  disabled={acceptingInvite}
                />
                <button
                  className="primary-action"
                  onClick={() => {
                    if (!inviteTokenInput.trim() || !inviteSubject.trim()) return;
                    void acceptInvite(inviteTokenInput, inviteSubject, inviteDisplayName);
                  }}
                  disabled={!inviteTokenInput.trim() || !inviteSubject.trim() || acceptingInvite}
                >
                  {acceptingInvite ? "Accepting…" : "Accept invite"}
                </button>
                {inviteError && <p className="error-banner" role="alert">{inviteError}</p>}
                {inviteSuccess && <p className="success-banner">{inviteSuccess}</p>}
              </div>
            </section>
          )}
          {membershipStatus !== "non-member" && (
            <>
          {error && <div className="error-banner" role="alert">{error}</div>}

          <section className="page-intro">
            <div>
              <div className="eyebrow">MARKET WORLD <span className="intro-divider" /> SOLANA</div>
              <h1>See how the market <em>connects.</em></h1>
              <p>Explore pool activity, follow shared-token links, and build a research trail.</p>
            </div>
            <button
              className="primary-action"
              onClick={() => authenticated ? void createInvestigation() : void signIn()}
              disabled={!selected || researchAction !== null || investigationsLoading}
              title={authenticated ? "Start an investigation for the selected pool" : "Sign in to create an investigation"}
            >
              <Plus size={15} weight="bold" aria-hidden="true" /> New investigation
            </button>
          </section>

          {!authenticated && (
            <div className="public-notice">
              <span className="notice-label"><Info size={15} weight="regular" aria-hidden="true" /> Read-only market view</span>
              <p>Sign in to collaborate, save investigations, run experiments, and publish evidence.</p>
              <button onClick={() => void signIn()}>Continue with Cognito <ArrowUpRight size={13} weight="bold" aria-hidden="true" /></button>
            </div>
          )}

          <section className="metrics-grid" aria-label="Market overview">
            <article className="metric-card metric-primary">
              <span className="metric-label">Pools tracked</span>
              <strong>{pools.length ? pools.length.toLocaleString() : "—"}</strong>
              <small>{pools.length ? "Solana on-chain markets" : "Waiting for market data"}</small>
              <Database className="metric-mark" size={25} weight="light" aria-hidden="true" />
            </article>
            <article className="metric-card">
              <span className="metric-label">Tracked liquidity</span>
              <strong>{pools.length ? formatCurrency(marketTotals.reserve, true) : "—"}</strong>
              <small>{pools.length
                ? `Reported reserves · ${marketTotals.reserveCoverage}/${pools.length} pools`
                : "Waiting for market data"}</small>
              <ChartLineUp className="metric-mark" size={25} weight="light" aria-hidden="true" />
            </article>
            <article className="metric-card">
              <span className="metric-label">24h pool volume</span>
              <strong>{pools.length ? formatCurrency(marketTotals.volume, true) : "—"}</strong>
              <small>{pools.length
                ? `Reported · ${marketTotals.volumeCoverage}/${pools.length} pools`
                : "Waiting for market data"}</small>
              <Activity className="metric-mark" size={25} weight="light" aria-hidden="true" />
            </article>
            <article className="metric-card signal-metric">
              <span className="metric-label">Hourly volume signal</span>
              <strong className={signal?.status === "signal" ? "signal-found" : ""}>{statusLabel}</strong>
              <small>{signalSummary}</small>
              {signal?.status === "signal"
                ? <WarningCircle className="signal-glyph signal" size={20} weight="regular" aria-hidden="true" />
                : signal?.status === "no_signal"
                  ? <CheckCircle className="signal-glyph" size={20} weight="regular" aria-hidden="true" />
                  : signal?.status === "insufficient_data" || signalError
                    ? <WarningCircle className="signal-glyph insufficient" size={20} weight="regular" aria-hidden="true" />
                    : <Clock className="signal-glyph" size={20} weight="regular" aria-hidden="true" />}
            </article>
          </section>

          <section className="market-layout" id="market-canvas">
            <article className="panel map-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">POOL LANDSCAPE</span>
                  <h2>Shared-token map</h2>
                  <p>Lines show shared provider tokens, not causation. Larger nodes have higher reported reserves.</p>
                </div>
                <span className="map-count">
                  Showing {graphNodes.length}/{matchingPools.length} pools · {visibleGraphEdges.length}/{graphEdges.length} links
                </span>
              </div>
              <div className="pool-map">
                <div className="map-grid" aria-hidden="true" />
                <svg className="map-edges" viewBox="0 0 1000 500" preserveAspectRatio="none" aria-hidden="true">
                  {visibleGraphEdges.map((edge, index) => (
                    <line
                      key={`${edge.from.pool.id}-${edge.to.pool.id}`}
                      x1={edge.from.x * 10}
                      y1={edge.from.y * 5}
                      x2={edge.to.x * 10}
                      y2={edge.to.y * 5}
                      className={index % 4 === 0 ? "edge featured" : "edge"}
                    />
                  ))}
                </svg>
                {graphNodes.map((node, index) => (
                  <button
                    key={node.pool.id}
                    className={`map-node ${selected?.id === node.pool.id ? "chosen" : ""}`}
                    style={{
                      left: `${node.x}%`,
                      top: `${node.y}%`,
                      width: `${node.size}px`,
                      height: `${node.size}px`,
                      animationDelay: `${index * 34}ms`
                    }}
                    onClick={() => setSelected(node.pool)}
                    aria-label={`Inspect ${node.pool.attributes.name}`}
                    aria-pressed={selected?.id === node.pool.id}
                    title={`${node.pool.attributes.name} · ${formatCurrency(numericValue(node.pool.attributes.reserve_in_usd), true)} reserve`}
                  >
                    <span>{node.pool.attributes.name.split("/")[0].trim().slice(0, 7)}</span>
                  </button>
                ))}
                {!graphNodes.length && (
                  <div className="map-empty">
                    <strong>No matching pools</strong>
                    <span>Try a different search term.</span>
                  </div>
                )}
                <div className="map-legend">
                  <span className="legend-line" aria-hidden="true" /> Shared token
                  <span className="legend-selected" aria-hidden="true" /> Selected pool
                  <span className="legend-size" aria-hidden="true" /> Reserve scale
                </div>
              </div>
              <div className="map-foot">
                <span>{marketRetrievedAt ? `Loaded into this view ${new Date(marketRetrievedAt).toLocaleTimeString()}` : "Waiting for market data"}</span>
                <span>Source: CoinGecko Onchain API</span>
              </div>
            </article>

            <aside className="panel inspector-panel" aria-label="Selected pool details">
              <div className="inspector-top">
                <span className="eyebrow">POOL INSPECTOR</span>
                <span className="inspector-index">{selected ? "SELECTED" : "NO SELECTION"}</span>
              </div>
              {selected ? (
                <>
                  <div className="selected-pool-title">
                    <span className="selected-pool-mark"><Database size={19} weight="regular" aria-hidden="true" /></span>
                    <div><h2>{selected.attributes.name}</h2><span>{selected.attributes.address}</span></div>
                  </div>
                  {hasNonLatinLetters(selected.attributes.name) && (
                    <p className="symbol-warning" role="status">
                      <WarningCircle size={14} weight="regular" aria-hidden="true" />
                      Non-Latin characters in provider ticker; verify token identity before acting.
                    </p>
                  )}
                  <details className="token-identities">
                    <summary>Token identifiers</summary>
                    <div>
                      <span>Base mint</span>
                      <code>{selected.relationships.base_token?.data?.id?.replace(/^solana_/, "") ?? "Not provided"}</code>
                    </div>
                    <div>
                      <span>Quote mint</span>
                      <code>{selected.relationships.quote_token?.data?.id?.replace(/^solana_/, "") ?? "Not provided"}</code>
                    </div>
                  </details>
                  <div className="pool-value">
                    {selected?.attributes.reserve_in_usd == null
                      ? "Not provided"
                      : formatCurrency(selectedReserve, true)}
                  </div>
                  <div className="pool-value-caption">Reserve in USD</div>
                  <div className="detail-list">
                    <div><span>24h volume</span><strong>{hasNumericValue(selected.attributes.volume_usd?.h24)
                      ? formatCurrency(selectedVolume, true)
                      : "Not provided"}</strong></div>
                    <div><span>Pool created</span><strong>{selected.attributes.pool_created_at
                      ? new Date(selected.attributes.pool_created_at).toLocaleDateString()
                      : "Not provided"}</strong></div>
                    <div title="Count within the relationships currently drawn on the map"><span>Visible map links</span><strong>{visibleGraphEdges.filter((edge) =>
                      edge.from.pool.id === selected.id || edge.to.pool.id === selected.id
                    ).length}</strong></div>
                  </div>
                  <div className="hourly-chart">
                    <div className="hourly-chart-heading">
                      <span>HOURLY POOL VOLUME</span>
                      <strong>{hourlyVolumes.length
                        ? formatCurrency(latestHourlyVolume?.volume ?? 0, true)
                        : "No data"}</strong>
                    </div>
                    {volumeHistoryPoints.length ? (
                      <svg
                        className="volume-history"
                        viewBox="0 0 700 126"
                        preserveAspectRatio="none"
                        role="img"
                        aria-label="Hourly trading volume history in US dollars"
                      >
                        <path d="M0 112H700 M0 74H700 M0 37H700" className="chart-gridline" />
                        {volumeHistoryPath && (
                          // pathLength="1" lets the CSS draw-in work for any line length. Keyed by pool so it
                          // redraws when a different pool is chosen, not when the same pool's data refreshes.
                          <path key={selected?.attributes.address ?? "none"} d={volumeHistoryPath}
                            pathLength={1} className="volume-history-line" />
                        )}
                        {volumeHistoryPoints.map((point) => (
                          <circle
                            key={point.timestamp}
                            cx={point.x}
                            cy={point.y}
                            r="3"
                            className="volume-history-point"
                          />
                        ))}
                      </svg>
                    ) : (
                      <div className="chart-empty">{chartEmptyMessage}</div>
                    )}
                    <div className="chart-time-labels">
                      <span>{firstHourlyVolume
                        ? formatHourLabel(firstHourlyVolume.timestamp)
                        : "No earlier point"}</span>
                      <span>{hourlyObservationLabel}</span>
                      <span>{latestHourlyVolume
                        ? formatHourLabel(latestHourlyVolume.timestamp)
                        : "No latest point"}</span>
                    </div>
                    <p className="chart-explainer">The anomaly check is separate: it needs at least 18 of the prior 24 completed hourly buckets.</p>
                  </div>
                  <div className="inspector-actions">
                    <button
                      onClick={() => authenticated ? void createInvestigation() : void signIn()}
                      disabled={researchAction !== null || investigationsLoading}
                    >
                      <FileMagnifyingGlass size={14} weight="regular" aria-hidden="true" />
                      {activeInvestigation ? "Create another investigation" : "Investigate pool"}
                    </button>
                    <button
                      onClick={() => authenticated ? void runExperiment() : void signIn()}
                      disabled={researchAction !== null || investigationsLoading}
                    >
                      <Flask size={14} weight="regular" aria-hidden="true" />
                      {researchAction === "experiment" ? "Running liquidity stress..." : "Run liquidity stress"}
                    </button>
                    <button
                      onClick={() => {
                        if (!authenticated) void signIn();
                        else if (!activeInvestigation) void createInvestigation();
                        else if (!activeEvidence.length) void captureEvidence();
                        else if (!activeAttestationIsCurrent) void prepareAttestation();
                        else if (!activeAttestation?.transactionSignature) void signAttestation();
                      }}
                      disabled={researchAction !== null || investigationsLoading ||
                        Boolean(activeAttestationIsCurrent && activeAttestation?.transactionSignature)}
                    >
                      <ShieldCheck size={14} weight="regular" aria-hidden="true" />
                      {!activeInvestigation
                        ? "Start evidence trail"
                        : !activeEvidence.length
                          ? researchAction === "evidence" ? "Capturing market evidence..." : "Capture market evidence"
                          : !activeAttestationIsCurrent
                            ? researchAction === "attestation" ? "Preparing evidence package..." : "Prepare evidence package"
                            : activeAttestation?.transactionSignature
                              ? "Evidence package submitted"
                              : researchAction === "signing" ? "Waiting for wallet..." : "Sign evidence package"}
                    </button>
                  </div>
                  {!authenticated && <small className="action-hint">Sign in to use research actions.</small>}
                </>
              ) : (
                <div className="inspector-empty">Choose a pool from the map or tracked list.</div>
              )}
            </aside>
          </section>

          <section className="lower-grid">
            <article className="panel volume-panel">
              <div className="panel-heading compact-heading">
                <div><span className="eyebrow">MARKET ACTIVITY</span><h2>Pool volume</h2></div>
                <span className="table-unit">24 HOURS · USD</span>
              </div>
              {volumeRank.map((pool, index) => {
                const volume = numericValue(pool.attributes.volume_usd?.h24);
                const hasVolume = hasNumericValue(pool.attributes.volume_usd?.h24);
                return (
                  <button
                    className={`volume-row ${selected?.id === pool.id ? "current" : ""}`}
                    key={pool.id}
                    onClick={() => setSelected(pool)}
                  >
                    <span className={`pool-glyph tone-${index % 4}`}><Database size={13} weight="regular" aria-hidden="true" /></span>
                    <span className="volume-name">{pool.attributes.name}<small>{pool.attributes.address.slice(0, 6)}…{pool.attributes.address.slice(-4)}</small></span>
                    <span className={`volume-track ${hasVolume ? "" : "unreported"}`}>
                      <span style={{ width: hasVolume ? `${Math.max(3, volume / largestVolume * 100)}%` : "0%" }} />
                    </span>
                    <strong>{hasVolume ? formatCurrency(volume, true) : "—"}</strong>
                  </button>
                );
              })}
              {!volumeRank.length && <p className="empty-copy">Pool volume will appear when market data loads.</p>}
            </article>

            <article className="panel notes-panel" id="research-notes">
              <div className="panel-heading compact-heading">
                <div><span className="eyebrow">SHARED WORKSPACE</span><h2>Research notes</h2></div>
                <span className={`note-status ${syncState === "synchronized" ? "connected" : ""}`}>
                  <UsersThree size={13} weight="regular" aria-hidden="true" />
                  {authenticated ? syncState : "Sign in to sync"}
                </span>
              </div>
              <div className="note-composer">
                <label htmlFor="shared-note">Add an observation</label>
                <div>
                  <input
                    id="shared-note"
                    value={annotation}
                    onChange={(event) => setAnnotation(event.target.value)}
                    placeholder={authenticated ? "What did you notice?" : "Sign in to contribute"}
                    disabled={!authenticated}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") addAnnotation();
                    }}
                  />
                  <button onClick={addAnnotation} disabled={!authenticated || !annotation.trim()}>Add note</button>
                </div>
              </div>
              <p className="note-scope">Notes are shared with this world, not attached to one pool or investigation.</p>
              <div className="notes-list">
                {annotations.slice().reverse().map((text, index) => (
                  <div className="research-note" key={`${index}-${text}`}>
                    <span className="note-avatar">{principalName.slice(0, 1).toUpperCase() || "R"}</span>
                    <div><strong>{principalName || "Researcher"}</strong><p>{text}</p></div>
                  </div>
                ))}
                {!annotations.length && (
                  <div className="notes-empty">
                    <NotePencil className="empty-mark" size={20} weight="regular" aria-hidden="true" />
                    <strong>No shared observations yet</strong>
                    <p>Notes added here sync with members of this world.</p>
                  </div>
                )}
              </div>
            </article>

            <article className="panel members-panel" id="members">
              <div className="panel-heading compact-heading">
                <div><span className="eyebrow">MEMBERSHIP</span><h2>World members</h2></div>
                <span className="member-count">{members.length} member{members.length !== 1 ? "s" : ""}</span>
              </div>
              {membersLoading && <p className="empty-copy">Loading members…</p>}
              {!membersLoading && members.length === 0 && (
                <div className="notes-empty"><strong>No members yet</strong><p>This world has no members.</p></div>
              )}
              {!membersLoading && members.length > 0 && (
                <div className="members-list">
                  {members.map((member) => (
                    <div className="member-row" key={member.userId}>
                      <div className="member-info">
                        <span className="member-subject">{member.subject}</span>
                        <span className="member-name">{member.displayName}</span>
                      </div>
                      <span className="member-role">{member.role}</span>
                      <div className="member-actions">
                        {membershipStatus === "member" && (
                          <>
                            {member.role !== "owner" && (
                              <button
                                className="text-action"
                                onClick={() => changeMemberRole(member.userId, "viewer")}
                                disabled={researchAction !== null || investigationsLoading}
                              >Make viewer</button>
                            )}
                            {member.role !== "editor" && member.role !== "owner" && (
                              <button
                                className="text-action"
                                onClick={() => changeMemberRole(member.userId, "editor")}
                                disabled={researchAction !== null || investigationsLoading}
                              >Make editor</button>
                            )}
                            {member.role !== "experimenter" && member.role !== "owner" && (
                              <button
                                className="text-action"
                                onClick={() => changeMemberRole(member.userId, "experimenter")}
                                disabled={researchAction !== null || investigationsLoading}
                              >Make experimenter</button>
                            )}
                            <button
                              className="text-action danger"
                              onClick={() => removeMember(member.userId)}
                              disabled={researchAction !== null || investigationsLoading}
                            >Remove</button>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {inviteSuccess && <p className="success-banner">{inviteSuccess}</p>}
              {inviteError && <p className="error-banner" role="alert">{inviteError}</p>}
              {membershipStatus === "member" && (
                <div className="invite-form">
                  <label htmlFor="invite-subject">Invite by Cognito subject</label>
                  <input
                    id="invite-subject"
                    value={inviteSubject}
                    onChange={(event) => setInviteSubject(event.target.value)}
                    placeholder="Cognito subject (sub)"
                    disabled={researchAction !== null || investigationsLoading}
                  />
                  <select
                    id="invite-role"
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value)}
                    disabled={researchAction !== null || investigationsLoading}
                  >
                    <option value="viewer">Viewer</option>
                    <option value="editor">Editor</option>
                    <option value="experimenter">Experimenter</option>
                    <option value="agent">Agent</option>
                  </select>
                  <button
                    className="primary-action"
                    onClick={() => void addMember(inviteSubject, inviteRole)}
                    disabled={!inviteSubject.trim() || researchAction !== null || investigationsLoading}
                  >
                    Add member
                  </button>
                </div>
              )}
            </article>
          </section>

          {researchError && <div className="research-error" role="alert">{researchError}</div>}
          <section className="research-grid" id="experiments">
            <article className="research-result panel">
              <span className="eyebrow">INVESTIGATION</span>
              {selectedInvestigations && selectedInvestigations.length > 1 && (
                <label className="saved-investigation-field">
                  Saved investigations
                  <select
                    value={activeInvestigation?.id ?? ""}
                    onChange={(event) => setActiveInvestigationIds((current) => ({
                      ...current,
                      [selected?.attributes.address ?? ""]: event.target.value
                    }))}
                    disabled={researchAction !== null}
                  >
                    {selectedInvestigations.map((investigation) => (
                      <option key={investigation.id} value={investigation.id}>
                        {investigation.question}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <h2>{activeInvestigation
                ? activeInvestigation.status === "published" ? "Published investigation" : "Investigation open"
                : "Start with a question"}</h2>
              <p>{activeInvestigation
                ? activeInvestigation.question
                : selected
                  ? `Write a question about ${selected.attributes.name} to anchor the research trail.`
                  : "Select a pool to begin an investigation."}</p>
              {!activeInvestigation && (
                <label className="question-field" htmlFor="investigation-question">
                  Research question
                  <textarea
                    id="investigation-question"
                    rows={2}
                    maxLength={240}
                    value={investigationQuestion}
                    onChange={(event) => setInvestigationQuestion(event.target.value)}
                    placeholder={selected
                      ? `Why is ${selected.attributes.name} showing unusual volume behavior?`
                      : "Select a pool first"}
                    disabled={!selected || researchAction !== null}
                  />
                </label>
              )}
              <button
                onClick={() => authenticated ? void createInvestigation() : void signIn()}
                disabled={!selected || researchAction !== null || investigationsLoading}
              >
                {investigationsLoading
                  ? "Loading saved investigations..."
                  : researchAction === "investigation"
                  ? "Creating investigation..."
                  : activeInvestigation ? "Create another" : "Create investigation"}
                <ArrowUpRight size={13} weight="bold" aria-hidden="true" />
              </button>
              {activeInvestigation && (
                <>
                  <div className="evidence-status" aria-live="polite">
                    <span>
                      {activeEvidence.length
                        ? `${activeEvidence.length} evidence item${activeEvidence.length === 1 ? "" : "s"} attached`
                        : "No evidence attached"}
                    </span>
                    {activeMarketEvidence && (
                      <small>
                        Snapshot captured {new Date(activeMarketEvidence.createdAt).toLocaleString()}
                        {" · "}{activeMarketEvidence.observationRefs.length} observations
                      </small>
                    )}
                    <button
                      className="text-action"
                      onClick={() => void captureEvidence()}
                      disabled={researchAction !== null || investigationsLoading || activeInvestigation.status === "published"}
                    >
                      {researchAction === "evidence"
                        ? "Capturing snapshot..."
                        : activeMarketEvidence ? "Capture another snapshot" : "Capture market evidence"}
                    </button>
                    {activeExperiment && !activeExperimentAttached && (
                      <button
                        className="text-action"
                        onClick={() => void attachExperimentToInvestigation()}
                        disabled={researchAction !== null || investigationsLoading || activeInvestigation.status === "published"}
                      >
                        Attach stress-test result
                      </button>
                    )}
                  </div>
                  {activeEvidence.length > 0 && (
                    <details className="evidence-details">
                      <summary>Review attached evidence</summary>
                      <div className="evidence-list">
                        {activeEvidence.map((item) => (
                          <article className="evidence-item" key={item.id}>
                            <strong>{item.kind === "market_snapshot" ? "Market snapshot" : item.kind === "experiment_run" ? "Stress-test result" : item.kind}</strong>
                            <small>{item.source} / {item.quality}</small>
                            <p>{item.summary}</p>
                          </article>
                        ))}
                      </div>
                    </details>
                  )}
                  {activeInvestigation.status !== "published" && (
                    <div className="investigation-form">
                      <h3>Test a hypothesis</h3>
                      <label className="question-field" htmlFor="hypothesis-statement">
                        Hypothesis
                        <textarea
                          id="hypothesis-statement"
                          rows={2}
                          maxLength={500}
                          value={hypothesisStatement}
                          onChange={(event) => setHypothesisStatement(event.target.value)}
                          placeholder="State what you think is happening"
                          disabled={researchAction !== null || investigationsLoading}
                        />
                      </label>
                      <label className="question-field" htmlFor="confidence-basis">
                        Why do you think this?
                        <textarea
                          id="confidence-basis"
                          rows={2}
                          maxLength={500}
                          value={confidenceBasis}
                          onChange={(event) => setConfidenceBasis(event.target.value)}
                          placeholder="Describe the supporting evidence or uncertainty"
                          disabled={researchAction !== null || investigationsLoading}
                        />
                      </label>
                      <button
                        className="text-action"
                        onClick={() => void addHypothesis()}
                        disabled={researchAction !== null || investigationsLoading}
                      >
                        {researchAction === "hypothesis" ? "Saving hypothesis..." : "Add hypothesis"}
                      </button>
                    </div>
                  )}
                  {activeInvestigation.hypotheses.length > 0 && (
                    <div className="hypothesis-list">
                      <h3>Hypotheses</h3>
                      {activeInvestigation.hypotheses.map((hypothesis) => (
                        <article className="hypothesis-item" key={hypothesis.id}>
                          <strong>{hypothesis.statement}</strong>
                          <p>{hypothesis.confidenceBasis}</p>
                        </article>
                      ))}
                    </div>
                  )}
                  {activeInvestigation.status === "published" ? (
                    <div className="published-conclusion">
                      <h3>Published conclusion</h3>
                      <p>{activeInvestigation.conclusion || "No conclusion was returned."}</p>
                    </div>
                  ) : (
                    <div className="investigation-form">
                      <h3>Conclusion</h3>
                      <label className="question-field" htmlFor="investigation-conclusion">
                        Summary of findings
                        <textarea
                          id="investigation-conclusion"
                          rows={3}
                          maxLength={2000}
                          value={conclusionDraft}
                          onChange={(event) => setConclusionDraft(event.target.value)}
                          placeholder="Summarize what the evidence supports and what remains uncertain"
                          disabled={researchAction !== null || investigationsLoading}
                        />
                      </label>
                      <button
                        className="text-action"
                        onClick={() => void publishInvestigation()}
                        disabled={
                          researchAction !== null ||
                          investigationsLoading ||
                          conclusionDraft.trim().length < 3 ||
                          activeEvidence.length === 0 ||
                          activeInvestigation.hypotheses.length === 0
                        }
                        title={activeEvidence.length === 0 || activeInvestigation.hypotheses.length === 0
                          ? "Add evidence and at least one hypothesis before publishing"
                          : undefined}
                      >
                        {researchAction === "publish" ? "Publishing..." : "Publish conclusion"}
                      </button>
                    </div>
                  )}
                </>
              )}
            </article>
            <article className="research-result panel" id="attestations">
              <span className="eyebrow">EXPERIMENT &amp; TRUST</span>
              <h2>{activeExperimentResult ? "Stress result ready" : "Test a reserve shock"}</h2>
              <p>{activeExperimentResult
                ? `Adjusted reserve for ${selected?.attributes.name}: ${formatCurrency(activeExperimentResult.outputs.adjustedReserveUsd, true)} after a 25% haircut.`
                : "Capture a fresh provider snapshot, then test a 25% reserve haircut."}</p>
              {activeExperimentResult && (
                <small className="attestation-hash">
                  Snapshot {activeExperiment?.snapshot.id.slice(0, 12)}…
                  {" · "}model {activeExperimentResult.modelVersion}
                  {" · "}input SHA-256 {activeExperimentResult.inputsHash.slice(0, 12)}…
                </small>
              )}
              {authenticated && selected && (runsByPool[selected.attributes.address]?.length ?? 0) > 0 && (
                <RunComparison rows={runsByPool[selected.attributes.address] ?? []} />
              )}
              {authenticated && runsError && <small className="action-hint" role="alert">{runsError}</small>}
              <div className="result-actions">
                <button
                  onClick={() => authenticated ? void runExperiment() : void signIn()}
                  disabled={!selected || researchAction !== null || investigationsLoading}
                >
                  {researchAction === "experiment" ? "Running..." : "Run experiment"}
                </button>
                {activeAttestationIsCurrent && activeAttestation?.transactionSignature
                  ? (confirmationAction(activeAttestation).kind === "verified"
                    ? <span className="submitted-label"><CheckCircle size={13} weight="regular" aria-hidden="true" /> Verified on Devnet</span>
                    : <>
                      <span className="submitted-label"><CheckCircle size={13} weight="regular" aria-hidden="true" /> Devnet memo submitted</span>
                      <button className="text-action" onClick={() => void checkConfirmation()}
                        disabled={!authenticated || researchAction !== null || investigationsLoading}
                      >
                        {researchAction === "confirming" ? "Checking Devnet..." : "Check confirmation"}
                      </button>
                    </>)
                  : <button className="text-action" onClick={() => authenticated
                    ? void (activeAttestationIsCurrent && activeAttestation ? signAttestation() : prepareAttestation())
                    : void signIn()}
                    disabled={!activeEvidence.length || researchAction !== null || investigationsLoading}
                    title={!activeEvidence.length ? "Add evidence before preparing an attestation" : undefined}
                  >
                    {researchAction === "signing"
                      ? "Waiting for wallet..."
                      : researchAction === "attestation"
                        ? "Preparing..."
                        : activeAttestationIsCurrent && activeAttestation
                          ? "Sign evidence package"
                          : activeAttestation ? "Prepare updated package" : "Prepare evidence package"}
                  </button>}
              </div>
              {activeAttestation && (
                <small className="attestation-hash">
                  SHA-256 {activeAttestation.manifestHash.slice(0, 20)}…
                  {" · "}{activeAttestation.network}
                  {!activeAttestationIsCurrent ? " · Outdated" : ""}
                  {activeAttestation.transactionSignature && (
                    <>{" · "}<a className="verifier-link" href={`/verify/${activeAttestation.transactionSignature}`}
                      target="_blank" rel="noreferrer">Open public verifier</a></>
                  )}
                </small>
              )}
              {confirmation && confirmation.attestationId === activeAttestation?.id && (
                <VerificationPanel view={confirmation.view} />
              )}
              {activeExperimentResult && !activeExperimentAttached && activeInvestigation && (
                <small className="action-hint">Attach this result to the investigation before preparing its package.</small>
              )}
              {!activeEvidence.length && (
                <small className="action-hint">Attach evidence to an investigation before preparing its package.</small>
              )}
            </article>
          </section>

          <footer className="dashboard-footer">
            <span>Market Worlds <b>·</b> research environment</span>
            <span>Provider data can be delayed. Confirm timestamps before drawing conclusions.</span>
          </footer>
          </>)}
        </main>
      </div>
    </div>
  );
}

const root = globalThis.__marketWorldsRoot ?? createRoot(document.getElementById("root")!);
globalThis.__marketWorldsRoot = root;
// The public verifier is its own page; everything else is the dashboard.
root.render(<React.StrictMode>{verifierReference(location.pathname) ? <VerifierPage /> : <App />}</React.StrictMode>);
