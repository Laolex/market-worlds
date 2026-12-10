/**
 * Browser check of the client's sign-in lifecycle against a CONTROLLED issuer.
 *
 * It starts, on loopback only: a fake OIDC issuer (authorize, token, logout and
 * JWKS endpoints; it verifies PKCE and signs real RS256 tokens), the real API
 * with production-style OIDC validation pointed at that issuer, the real Vite
 * client, and headless Chrome driven over the DevTools protocol.
 *
 * It needs a DISPOSABLE database (the API runs against it):
 *   MW_DISPOSABLE_DATABASE_URL=postgres://... npx tsx scripts/oidc-browser-check.ts
 *
 * What this proves: the client's callback, state, nonce, storage, refresh,
 * expiry and sign-out handling, and that the API accepts the resulting bearer
 * token. What it does NOT prove: anything about the real Cognito pool, its
 * hosted UI, its token lifetimes or its key rotation. Those need a real login.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";

const ISSUER_PORT = 9111;
const APP_PORT = 5199;
const API_PORT = 3001; // fixed: vite.config.ts proxies /api to it
const CDP_PORT = 9333;
const CLIENT_ID = "browser-check-client";
const ISSUER = `http://127.0.0.1:${ISSUER_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const databaseUrl = process.env.MW_DISPOSABLE_DATABASE_URL;

const failures: string[] = [];
const line = (label: string, value: unknown) =>
  console.log(`PROBE ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
function check(condition: boolean, message: string): void {
  console.log(`PROBE ${condition ? "ok  " : "FAIL"}: ${message}`);
  if (!condition) failures.push(message);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(what: string, probe: () => Promise<T | null | false | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => null);
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

// ---------------------------------------------------------------------------
// Fake issuer
// ---------------------------------------------------------------------------

type IssuerMode = {
  nonce: "good" | "wrong" | "missing-id-token";
  refresh: "ok" | "invalid_grant" | "server_error";
  expiresIn: number | string;
};
async function startIssuer() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "fake-1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { challenge: string; nonce: string; redirectUri: string }>();
  const mode: IssuerMode = { nonce: "good", refresh: "ok", expiresIn: 3600 };
  const stats = { authorize: 0, tokenCode: 0, tokenRefresh: 0, logout: 0, lastCallback: "" };

  async function tokens(nonce: string, includeRefresh: boolean) {
    const lifetime = typeof mode.expiresIn === "number" ? mode.expiresIn : 3600;
    const now = Math.floor(Date.now() / 1000);
    const access = await new SignJWT({ token_use: "access", client_id: CLIENT_ID, username: "browser-user" })
      .setProtectedHeader({ alg: "RS256", kid: "fake-1" }).setIssuer(ISSUER).setSubject("browser-user-1")
      .setIssuedAt(now).setExpirationTime(now + Math.max(lifetime, 3600)).sign(privateKey);
    const body: Record<string, unknown> = { access_token: access, expires_in: mode.expiresIn, token_type: "Bearer" };
    if (includeRefresh) {
      if (mode.nonce !== "missing-id-token") {
        body.id_token = await new SignJWT({
          token_use: "id", nonce: mode.nonce === "wrong" ? "attacker-nonce" : nonce
        }).setProtectedHeader({ alg: "RS256", kid: "fake-1" }).setIssuer(ISSUER).setAudience(CLIENT_ID)
          .setSubject("browser-user-1").setExpirationTime(now + 3600).sign(privateKey);
      }
      body.refresh_token = `refresh-${crypto.randomBytes(8).toString("hex")}`;
    }
    return body;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", ISSUER);
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "content-type");
    }
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
    const json = (status: number, value: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/.well-known/jwks.json") return json(200, { keys: [jwk] });
    if (url.pathname === "/oauth2/authorize") {
      const q = url.searchParams;
      const valid = q.get("response_type") === "code" && q.get("client_id") === CLIENT_ID &&
        q.get("redirect_uri") === `${APP}/auth/callback` && q.get("code_challenge_method") === "S256" &&
        Boolean(q.get("code_challenge")) && Boolean(q.get("state")) && Boolean(q.get("nonce")) &&
        (q.get("scope") ?? "").split(" ").includes("openid");
      if (!valid) { res.statusCode = 400; res.end("invalid authorization request"); return; }
      stats.authorize += 1;
      const code = crypto.randomBytes(12).toString("hex");
      codes.set(code, { challenge: q.get("code_challenge")!, nonce: q.get("nonce")!, redirectUri: q.get("redirect_uri")! });
      stats.lastCallback = `${q.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(q.get("state")!)}`;
      res.statusCode = 302;
      res.setHeader("Location", stats.lastCallback);
      res.end();
      return;
    }
    if (url.pathname === "/oauth2/token" && req.method === "POST") {
      const raw = await new Promise<string>((resolve) => {
        let data = ""; req.on("data", (c) => { data += c; }); req.on("end", () => resolve(data));
      });
      const form = new URLSearchParams(raw);
      if (form.get("client_id") !== CLIENT_ID) return json(400, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        stats.tokenCode += 1;
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? ""); // single use
        const verifier = form.get("code_verifier") ?? "";
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!entry || entry.redirectUri !== form.get("redirect_uri") || entry.challenge !== challenge) {
          return json(400, { error: "invalid_grant" });
        }
        return json(200, await tokens(entry.nonce, true));
      }
      if (form.get("grant_type") === "refresh_token") {
        stats.tokenRefresh += 1;
        if (mode.refresh === "invalid_grant") return json(400, { error: "invalid_grant" });
        if (mode.refresh === "server_error") return json(500, { error: "server_error" });
        return json(200, await tokens("", false));
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/logout") {
      stats.logout += 1;
      const back = url.searchParams.get("logout_uri");
      if (url.searchParams.get("client_id") === CLIENT_ID && back === `${APP}/`) {
        res.statusCode = 302; res.setHeader("Location", back); res.end(); return;
      }
      res.statusCode = 400; res.end("unregistered logout_uri"); return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((resolve) => server.listen(ISSUER_PORT, "127.0.0.1", resolve));
  return { mode, stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}

// ---------------------------------------------------------------------------
// Chrome DevTools protocol (minimal)
// ---------------------------------------------------------------------------

class Page {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private waiters: Array<{ method: string; resolve: () => void }> = [];
  private constructor(private ws: WebSocket) {
    ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.waiters = this.waiters.filter((w) => (w.method === message.method ? (w.resolve(), false) : true));
      }
    });
  }
  static async connect(): Promise<Page> {
    const targets = await waitFor("Chrome DevTools", async () => {
      const list = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      return list.find((t) => t.type === "page") ?? null;
    }, 20_000);
    const ws = new WebSocket(targets.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    const page = new Page(ws);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    return page;
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  private once(method: string): Promise<void> {
    return new Promise((resolve) => this.waiters.push({ method, resolve }));
  }
  async goto(url: string): Promise<void> {
    const loaded = this.once("Page.loadEventFired");
    await this.send("Page.navigate", { url });
    await Promise.race([loaded, sleep(15_000)]);
  }
  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "evaluation failed");
    return result.result.value as T;
  }
  close(): void { this.ws.close(); }
}

const buttonText = (page: Page) => page.eval<string | null>(`document.querySelector('.account-button')?.textContent ?? null`);
const authBanner = (page: Page) => page.eval<string | null>(`document.querySelector('#auth-error')?.textContent ?? null`);
const stored = (page: Page, key: string) => page.eval<string | null>(`sessionStorage.getItem(${JSON.stringify(key)})`);
const SESSION_KEYS = ["mw_oidc_access_token", "mw_oidc_id_token", "mw_oidc_refresh_token", "mw_oidc_expires_at"];
const ATTEMPT_KEYS = ["mw_oidc_code_verifier", "mw_oidc_state", "mw_oidc_nonce"];
async function storedKeys(page: Page, keys: string[]): Promise<string[]> {
  const present: string[] = [];
  for (const key of keys) if (await stored(page, key)) present.push(key);
  return present;
}
async function settled(page: Page): Promise<string> {
  // The auth effect has finished once the header shows a sign-in or sign-out button.
  return waitFor("the account button", async () => await buttonText(page), 20_000);
}
async function signIn(page: Page): Promise<void> {
  await page.eval(`document.querySelector('.account-button.sign-in').click()`);
}

// ---------------------------------------------------------------------------

function start(command: string, args: string[], env: Record<string, string>, cwd: string): ChildProcess {
  return spawn(command, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: "ignore" });
}
function stop(child: ChildProcess | undefined): void {
  if (child?.pid) { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ } }
}

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error("Set MW_DISPOSABLE_DATABASE_URL to a disposable database.");
  if (/55434/.test(databaseUrl)) throw new Error("Refusing to run against the shared development database port.");
  const root = path.resolve(import.meta.dirname, "..");
  const issuer = await startIssuer();
  const children: ChildProcess[] = [];
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mw-chrome-"));
  let page: Page | undefined;
  // If this process is interrupted (Ctrl-C, timeout), still stop what it started.
  const onSignal = () => {
    for (const child of children) stop(child);
    fs.rmSync(profile, { recursive: true, force: true });
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    children.push(start("npx", ["tsx", "src/server/index.ts"], {
      DATABASE_URL: databaseUrl, NODE_ENV: "production", PORT: String(API_PORT), COINGECKO_API_KEY: "",
      OIDC_ISSUER: ISSUER, OIDC_AUDIENCE: CLIENT_ID, MW_ALLOW_DEV_AUTH: "false"
    }, root));
    children.push(start("npx", ["vite", "--port", String(APP_PORT), "--strictPort", "--host", "127.0.0.1"], {
      VITE_COGNITO_ISSUER: ISSUER, VITE_COGNITO_DOMAIN: ISSUER, VITE_COGNITO_CLIENT_ID: CLIENT_ID,
      VITE_COGNITO_REDIRECT_URI: `${APP}/auth/callback`, VITE_COGNITO_LOGOUT_URI: `${APP}/`
    }, root));
    await waitFor("the API", async () => (await fetch(`http://127.0.0.1:${API_PORT}/api/health`)).ok, 40_000);
    await waitFor("the client", async () => (await fetch(`${APP}/`)).ok, 40_000);
    children.push(start("google-chrome", [
      "--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
      "--no-first-run", "--disable-gpu", "--no-default-browser-check", "about:blank"
    ], {}, root));
    page = await Page.connect();
    const p = page;
    const fresh = async () => { await p.goto(`${APP}/`); await p.eval(`sessionStorage.clear()`); };

    // 1. Signed out on first load.
    await p.goto(`${APP}/`);
    await p.eval(`sessionStorage.clear()`);
    await p.goto(`${APP}/`);
    check((await settled(p)) === "Sign in", "first visit shows Sign in");
    check((await storedKeys(p, [...SESSION_KEYS, ...ATTEMPT_KEYS])).length === 0, "nothing is stored before sign-in");

    // 2. Full login.
    await signIn(p);
    await waitFor("sign-in to complete", async () => (await buttonText(p)) === "Sign out", 25_000);
    check(issuer.stats.authorize === 1 && issuer.stats.tokenCode === 1, "one authorization and one code exchange happened");
    check((await p.eval<string>(`location.pathname + location.search`)) === "/", "code and state are gone from the address bar");
    check((await storedKeys(p, SESSION_KEYS)).length === 4, "access, id and refresh tokens and expiry are stored");
    check((await storedKeys(p, ATTEMPT_KEYS)).length === 0, "the login attempt (verifier, state, nonce) is cleared");
    const session = await p.eval<{ status: number; subject: string }>(
      `fetch('/api/auth/session',{headers:{Authorization:'Bearer '+sessionStorage.getItem('mw_oidc_access_token')}}).then(async r=>({status:r.status,subject:(await r.json()).principal?.subject}))`);
    check(session.status === 200 && session.subject === "browser-user-1", "the API validated the issued access token and named the subject");
    check(await p.eval<boolean>(`document.querySelector('.principal') !== null`), "the signed-in name is shown");

    // 3. Reload keeps the session without another login.
    await p.goto(`${APP}/`);
    check((await settled(p)) === "Sign out", "a reload stays signed in");
    check(issuer.stats.authorize === 1 && issuer.stats.tokenRefresh === 0, "a reload with a fresh token neither re-authorizes nor refreshes");

    // 4. Forged callback does not end a valid session, and is reported.
    const before = issuer.stats.tokenCode;
    await p.goto(`${APP}/auth/callback?code=forged&state=forged`);
    await settled(p);
    check((await authBanner(p))?.includes("Invalid Cognito callback state") === true, "a forged callback is reported as an invalid state");
    check(issuer.stats.tokenCode === before, "a forged callback never reaches the token endpoint");
    check((await buttonText(p)) === "Sign out", "a forged callback does not sign out a valid session");
    check((await p.eval<string>(`location.pathname + location.search`)) === "/", "the forged code and state are removed from the address bar");

    // 5. Replaying the real callback URL after it was used.
    const replayUrl = issuer.stats.lastCallback;
    await p.goto(replayUrl);
    await settled(p);
    check((await authBanner(p))?.includes("Invalid Cognito callback state") === true, "replaying an already-used callback is refused");
    check(issuer.stats.tokenCode === before, "a replayed callback never reaches the token endpoint");

    // 6. Nonce checks.
    for (const [nonceMode, label] of [["wrong", "an id token with a different nonce"], ["missing-id-token", "a response with no id token"]] as const) {
      issuer.mode.nonce = nonceMode;
      await fresh();
      await p.goto(`${APP}/`);
      await settled(p);
      await signIn(p);
      await waitFor("the failed login to settle", async () => (await authBanner(p)) !== null, 25_000);
      check((await authBanner(p))?.includes("nonce") === true, `${label} is rejected as a nonce failure`);
      check((await buttonText(p)) === "Sign in", `${label}: the user is left signed out`);
      check((await storedKeys(p, [...SESSION_KEYS, ...ATTEMPT_KEYS])).length === 0, `${label}: no token is kept`);
    }
    issuer.mode.nonce = "good";

    // 7. Unusable expires_in.
    issuer.mode.expiresIn = "soon";
    await fresh(); await p.goto(`${APP}/`); await settled(p); await signIn(p);
    await waitFor("the failed login to settle", async () => (await authBanner(p)) !== null, 25_000);
    check((await authBanner(p))?.includes("usable access token") === true, "an unreadable expires_in is rejected");
    check((await storedKeys(p, SESSION_KEYS)).length === 0, "an unreadable expires_in stores nothing");
    issuer.mode.expiresIn = 3600;

    // 8. A short-lived token is refreshed straight away.
    issuer.mode.expiresIn = 20; // inside the 30 s refresh margin
    await fresh(); await p.goto(`${APP}/`); await settled(p);
    const refreshesBefore = issuer.stats.tokenRefresh;
    await signIn(p);
    await waitFor("login with immediate refresh", async () => (await buttonText(p)) === "Sign out", 25_000);
    check(issuer.stats.tokenRefresh === refreshesBefore + 1, "a token inside the refresh margin is refreshed before use");
    issuer.mode.expiresIn = 3600;

    // 9. Expired session, refresh token rejected: signed out and cleared.
    await p.eval(`sessionStorage.setItem('mw_oidc_expires_at', String(Date.now() - 1000))`);
    issuer.mode.refresh = "invalid_grant";
    await p.goto(`${APP}/`);
    check((await settled(p)) === "Sign in", "an expired session with a rejected refresh token is signed out");
    check((await storedKeys(p, SESSION_KEYS)).length === 0, "a rejected refresh token clears the stored session");

    // 10. Expired session, issuer unavailable: signed out for now, but the session is kept and recovers.
    issuer.mode.refresh = "ok";
    await fresh(); await p.goto(`${APP}/`); await settled(p); await signIn(p);
    await waitFor("login", async () => (await buttonText(p)) === "Sign out", 25_000);
    await p.eval(`sessionStorage.setItem('mw_oidc_expires_at', String(Date.now() - 1000))`);
    issuer.mode.refresh = "server_error";
    await p.goto(`${APP}/`);
    check((await settled(p)) === "Sign in", "with the issuer failing, the expired session is not treated as signed in");
    check(Boolean(await stored(p, "mw_oidc_refresh_token")), "an issuer outage does not discard the refresh token");
    issuer.mode.refresh = "ok";
    await p.goto(`${APP}/`);
    check((await settled(p)) === "Sign out", "the session recovers once the issuer is back");

    // 11. Mid-session refresh rejected: the UI says the session ended.
    await p.eval(`sessionStorage.setItem('mw_oidc_expires_at', String(Date.now() + 5000))`);
    issuer.mode.refresh = "invalid_grant";
    line("waiting for the 60 s refresh timer", "up to 75 s");
    await waitFor("the session-ended state", async () => (await buttonText(p)) === "Sign in", 75_000);
    check((await authBanner(p))?.includes("session has ended") === true, "a refresh rejected mid-session tells the user their session ended");
    check((await storedKeys(p, SESSION_KEYS)).length === 0, "ending the session clears the stored tokens");
    issuer.mode.refresh = "ok";

    // 12. Sign out.
    await fresh(); await p.goto(`${APP}/`); await settled(p); await signIn(p);
    await waitFor("login", async () => (await buttonText(p)) === "Sign out", 25_000);
    await p.eval(`document.querySelector('.account-button').click()`);
    await waitFor("sign-out to finish", async () => issuer.stats.logout === 1 && (await buttonText(p)) === "Sign in", 25_000);
    check((await storedKeys(p, [...SESSION_KEYS, ...ATTEMPT_KEYS])).length === 0, "sign-out clears every stored token");
    check((await p.eval<string>(`location.origin + location.pathname`)) === `${APP}/`, "sign-out returns to the registered address");
    await p.goto(`${APP}/`);
    check((await settled(p)) === "Sign in", "after sign-out a reload stays signed out");
  } catch (error) {
    if (page) {
      const info = await page.eval<Record<string, unknown>>(`({
        href: location.href,
        button: document.querySelector('.account-button')?.textContent ?? null,
        authError: document.querySelector('#auth-error')?.textContent ?? null,
        otherErrors: [...document.querySelectorAll('.error-banner')].map((e) => e.textContent),
        storageKeys: Object.keys(sessionStorage)
      })`).catch((e) => ({ unreadable: String(e) }));
      line("DEBUG page", info);
      line("DEBUG issuer", issuer.stats);
    }
    throw error;
  } finally {
    page?.close();
    for (const child of children) stop(child);
    await issuer.close();
    // Chrome keeps writing its profile while it shuts down; retry until it has exited.
    await sleep(1_000);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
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
