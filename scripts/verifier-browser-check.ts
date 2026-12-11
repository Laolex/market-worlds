/**
 * Browser check of the public verifier page (/verify), in headless Chrome.
 *
 * Starts its own API (development auth) and Vite client on loopback ports
 * that do not collide with a normal stack, against a DISPOSABLE database
 * migrated with development auth:
 *   MW_DISPOSABLE_DATABASE_URL=postgres://... npx tsx scripts/verifier-browser-check.ts
 *
 * It needs no provider key and submits nothing to Devnet. It reads one public
 * finalized Devnet transaction (recorded on 2026-12-07 for a synthetic package).
 * The "verified" presentation itself is covered by unit tests: producing it in
 * a browser needs a new matching Devnet memo.
 */
import crypto from "node:crypto";
import path from "node:path";
import pg from "pg";
import { Page, removeProfile, sleep, startChrome, startDetached, stopDetached, waitFor } from "./cdp.ts";
import type { ChildProcess } from "node:child_process";

const API_PORT = 3502;
const APP_PORT = 5299;
const CDP_PORT = 9334;
const APP = `http://127.0.0.1:${APP_PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
const KNOWN_DEVNET_MEMO_TX = "SWnGtxhqYyagFSRQrYjiT4xBaS67MjyVtm64EptMeN47cT5huGdLx3LCBLq1T2JLFBUU8Ue72GaDySokCrHY63j";
const KNOWN_SIGNER = "G4eDrAvtk2x8mczWYf5Z9veQdGRh8FjHGj9ybbiMod62";
const databaseUrl = process.env.MW_DISPOSABLE_DATABASE_URL;

const failures: string[] = [];
function check(condition: boolean, message: string): void {
  console.log(`PROBE ${condition ? "ok  " : "FAIL"}: ${message}`);
  if (!condition) failures.push(message);
}

async function api(method: string, route: string, body?: unknown): Promise<any> {
  const response = await fetch(`${API}${route}`, {
    method, headers: { "content-type": "application/json", "x-mw-dev-user": "dev-user" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`${method} ${route} -> ${response.status}`);
  return response.json();
}

/** Prepares an attestation with evidence and a hypothesis; optionally registers a transaction. */
async function attestation(register: boolean): Promise<string> {
  const investigation = await api("POST", "/api/worlds/solana-main/investigations",
    { poolAddress: "So11111111111111111111111111111111111111112", question: "SYNTHETIC verifier page check" });
  await api("POST", `/api/investigations/${investigation.id}/evidence`, { summary: "SYNTHETIC evidence", source: "synthetic-source" });
  await api("POST", `/api/investigations/${investigation.id}/hypotheses`, { statement: "SYNTHETIC hypothesis", confidenceBasis: "synthetic" });
  const prepared = await api("POST", "/api/worlds/solana-main/attestations", { investigationId: investigation.id });
  if (register) await api("POST", `/api/attestations/${prepared.id}/register`, { signer: KNOWN_SIGNER, signature: KNOWN_DEVNET_MEMO_TX });
  return prepared.id as string;
}

type Shown = { title: string | null; tone: string | null; limitation: string | null; facts: Record<string, string>; inputError: string | null };
async function shown(page: Page): Promise<Shown> {
  return page.eval<Shown>(`(() => {
    const box = document.querySelector('.verification');
    const facts = {};
    for (const row of document.querySelectorAll('.verification-facts div')) {
      facts[row.querySelector('dt')?.textContent ?? ''] = row.querySelector('dd')?.textContent ?? '';
    }
    return {
      title: box?.querySelector('.verification-title')?.textContent ?? null,
      tone: box ? [...box.classList].find((c) => c.startsWith('verification-') ) ?? null : null,
      limitation: box?.querySelector('.verification-limitation')?.textContent ?? null,
      facts,
      inputError: document.querySelector('.verifier-input-error')?.textContent ?? null
    };
  })()`);
}
async function resultFor(page: Page, url: string): Promise<Shown> {
  await page.goto(url);
  return waitFor(`a verifier result on ${url}`, async () => {
    const view = await shown(page);
    return view.title ? view : null;
  }, 30_000);
}

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error("Set MW_DISPOSABLE_DATABASE_URL to a disposable database migrated with development auth.");
  if (/55434/.test(databaseUrl)) throw new Error("Refusing to run against the shared development database port.");
  const root = path.resolve(import.meta.dirname, "..");
  const children: ChildProcess[] = [];
  let page: Page | undefined;
  let profile = "";
  const db = new pg.Client({ connectionString: databaseUrl });
  const stopAll = () => { for (const child of children) stopDetached(child); };
  process.once("SIGINT", () => { stopAll(); process.exit(130); });
  process.once("SIGTERM", () => { stopAll(); process.exit(130); });
  try {
    await db.connect();
    children.push(startDetached("npx", ["tsx", "src/server/index.ts"], {
      DATABASE_URL: databaseUrl, NODE_ENV: "development", MW_ALLOW_DEV_AUTH: "true", PORT: String(API_PORT), COINGECKO_API_KEY: ""
    }, root));
    children.push(startDetached("npx", ["vite", "--port", String(APP_PORT), "--strictPort", "--host", "127.0.0.1"], {
      MW_API_PROXY_TARGET: API
    }, root));
    await waitFor("the API", async () => (await fetch(`${API}/api/health`)).ok, 40_000);
    await waitFor("the client", async () => (await fetch(`${APP}/verify`)).ok, 40_000);
    const chrome = startChrome(CDP_PORT, root);
    children.push(chrome.child);
    profile = chrome.profile;
    page = await Page.connect(CDP_PORT);
    const p = page;

    // 1. The empty page offers the form, and rejects input that is not a reference.
    await p.goto(`${APP}/verify`);
    await waitFor("the verifier form", async () => p.eval<boolean>(`!!document.querySelector('#verify-reference')`));
    check((await p.eval<string>(`document.querySelector('h1')?.textContent ?? ''`)) === "Check an evidence package", "/verify shows the verifier, not the dashboard");
    check(!(await p.eval<boolean>(`!!document.querySelector('.verification')`)), "no result is shown before anything is checked");
    check(await p.eval<boolean>(`!!document.querySelector('label[for="verify-reference"]')`), "the input has a label");
    await p.eval(`document.querySelector('#verify-reference').focus()`);
    await p.type("not a reference");
    await p.press("Enter");
    await waitFor("the input error", async () => (await shown(p)).inputError);
    check((await shown(p)).inputError?.includes("signature or an attestation id") === true, "an invalid reference is refused with a message, from the keyboard");
    check(await p.eval<boolean>(`document.querySelector('#verify-reference').getAttribute('aria-invalid') === 'true'`), "the invalid input is marked for assistive technology");

    // 2. Attestation id lookups (no chain access).
    const unsubmitted = await attestation(false);
    const registered = await attestation(true);
    let view = await resultFor(p, `${APP}/verify/${unsubmitted}`);
    check(view.title === "Not submitted to Devnet" && view.tone === "verification-pending", "an unsubmitted package reads as not submitted");
    view = await resultFor(p, `${APP}/verify/${registered}`);
    check(view.title === "Not finalized yet" && view.tone === "verification-pending",
      "an id lookup of a registered package never claims verification");

    // 3. A real finalized Devnet memo whose package is not registered here.
    view = await resultFor(p, `${APP}/verify/${KNOWN_DEVNET_MEMO_TX}`);
    check(view.title === "No package registered for this memo" && view.tone === "verification-problem",
      "a real finalized memo with no stored package reads as a problem");
    check(view.facts["Confirmation"] === "finalized", "the finalized status read from Devnet is shown");
    check((view.facts["Signer (fee payer)"] ?? "").startsWith(KNOWN_SIGNER.slice(0, 12)), "the on-chain fee payer is shown");

    // 4. A well-formed signature that does not exist.
    const unknownSig = crypto.randomBytes(64).toString("base64").replace(/[^1-9A-HJ-NP-Za-km-z]/g, "").padEnd(88, "2").slice(0, 88);
    view = await resultFor(p, `${APP}/verify/${unknownSig}`);
    check(view.tone !== "verification-verified" && !/verified/i.test(view.title ?? ""),
      `an unknown signature is never shown as verified (shown: "${view.title}")`);

    // 5. Tampering with the stored package.
    await db.query("UPDATE attestations SET canonical_manifest = jsonb_set(canonical_manifest,'{worldId}','\"tampered\"') WHERE id=$1", [registered]);
    view = await resultFor(p, `${APP}/verify/${registered}`);
    check(view.title === "Package does not match its record" && view.tone === "verification-problem", "a tampered package reads as altered");

    // 6. Typing a reference into the form runs the check and updates the address.
    await p.goto(`${APP}/verify`);
    await waitFor("the verifier form", async () => p.eval<boolean>(`!!document.querySelector('#verify-reference')`));
    await p.eval(`document.querySelector('#verify-reference').focus()`);
    await p.type(unsubmitted);
    await p.press("Enter");
    view = await waitFor("a typed lookup", async () => { const v = await shown(p); return v.title ? v : null; }, 30_000);
    check(view.title === "Not submitted to Devnet", "a reference typed into the form is checked");
    check((await p.eval<string>(`location.pathname`)) === `/verify/${unsubmitted}`, "the address reflects the checked reference");

    // 7. The limitation is on every result, including "not submitted".
    check(/does not prove/i.test(view.limitation ?? ""), "the integrity-only limitation is shown with the result");

    // 8. Narrow screens: no horizontal overflow at the smallest breakpoint.
    for (const width of [450, 360]) {
      await p.viewport(width);
      await sleep(300);
      const overflow = await p.eval<number>(`document.documentElement.scrollWidth - window.innerWidth`);
      check(overflow <= 0, `no horizontal overflow at ${width}px (overflow ${overflow}px)`);
    }

    // 9. The dashboard still loads at / (the verifier route does not replace it).
    await p.viewport(1280);
    await p.goto(`${APP}/`);
    await waitFor("the dashboard", async () => p.eval<boolean>(`!!document.querySelector('.account-button, .sidebar, #attestations')`), 30_000);
    check(!(await p.eval<boolean>(`!!document.querySelector('.verifier-page')`)), "/ still shows the dashboard");
  } finally {
    page?.close();
    stopAll();
    await db.end().catch(() => undefined);
    if (profile) await removeProfile(profile);
  }
  if (failures.length) {
    console.log(`PROBE RESULT: FAIL (${failures.length})`);
    process.exit(1);
  }
  console.log("PROBE RESULT: PASS");
}

main().catch((error) => {
  console.error("PROBE ERROR", error instanceof Error ? error.message : error);
  process.exit(1);
});
