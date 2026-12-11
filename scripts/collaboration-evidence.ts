/**
 * Repeatable collaboration evidence run (product.md 6.8 and V1 gate 5).
 *
 * Starts its own API (development auth) against a DISPOSABLE database migrated
 * with development auth, drives real WebSocket clients with real Yjs
 * documents, checks the database after each step, restarts the API to prove
 * replay from persistence, and writes a JSON report:
 *
 *   MW_DISPOSABLE_DATABASE_URL=postgres://... npx tsx scripts/collaboration-evidence.ts [report.json]
 *
 * It adds SYNTHETIC members to the disposable database. It never touches the
 * shared database (port 55434 is refused) and never deletes collaboration
 * history.
 *
 * Covered: ticket issuance and binding, first-frame authentication (no URL
 * credentials, single use, timeout, binary-before-auth), per-document
 * serialization across connections, persist-before-broadcast, replay before
 * admission and after a restart, viewer write refusal, live revocation,
 * malformed and oversized frames, and the authenticated update rate limit.
 */
import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { sleep, startDetached, stopDetached, waitFor } from "./cdp.ts";

const API_PORT = 3504;
const API = `http://127.0.0.1:${API_PORT}`;
const WS_URL = `ws://127.0.0.1:${API_PORT}/collaboration/solana-main`;
const DOCUMENT = "world/solana-main/draft/shared";
const databaseUrl = process.env.MW_DISPOSABLE_DATABASE_URL;
const reportPath = process.argv[2] ?? null;
// Keys written by this run are prefixed, so the run is repeatable on a document that already has history.
const RUN = `r${Date.now().toString(36)}`;

type Check = { name: string; ok: boolean; detail?: unknown };
const checks: Check[] = [];
function check(ok: boolean, name: string, detail?: unknown): void {
  checks.push({ name, ok, detail });
  console.log(`PROBE ${ok ? "ok  " : "FAIL"}: ${name}${detail !== undefined && !ok ? `  ${JSON.stringify(detail)}` : ""}`);
}

async function ticketFor(subject: string): Promise<{ status: number; ticket?: string; cacheControl: string | null }> {
  const response = await fetch(`${API}/api/collaboration/solana-main/ticket`, { method: "POST", headers: { "x-mw-dev-user": subject } });
  const body = await response.json().catch(() => ({})) as { ticket?: string };
  return { status: response.status, ticket: body.ticket, cacheControl: response.headers.get("cache-control") };
}

/** One collaboration client: a WebSocket plus a Yjs document kept in step with the server. */
class Client {
  readonly doc = new Y.Doc();
  readonly ws: WebSocket;
  closed: { code: number; reason: string } | null = null;
  ready = false;
  opened = false;
  failedToOpen = false;
  private constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = "nodebuffer";
    this.ws.on("open", () => { this.opened = true; });
    this.ws.on("error", () => { if (!this.opened) this.failedToOpen = true; });
    this.ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      Y.applyUpdate(this.doc, new Uint8Array(data as Buffer), "server");
      this.ready = true;
    });
    this.ws.on("close", (code, reason) => { this.closed = { code, reason: reason.toString() }; });
  }
  static open(url = WS_URL): Client { return new Client(url); }
  async waitOpen(): Promise<boolean> {
    await waitFor("socket open or failure", async () => this.opened || this.failedToOpen || this.closed, 10_000);
    return this.opened;
  }
  async authenticate(ticket: string): Promise<void> {
    await this.waitOpen();
    this.ws.send(JSON.stringify({ type: "authenticate", ticket }));
  }
  async waitReady(): Promise<boolean> {
    return waitFor("initial state", async () => this.ready || this.closed, 10_000).then(() => this.ready).catch(() => false);
  }
  async waitClosed(timeoutMs = 10_000): Promise<{ code: number; reason: string } | null> {
    return waitFor("socket close", async () => this.closed, timeoutMs).catch(() => null);
  }
  /** Makes a real Yjs change locally and returns the encoded update without sending it. */
  change(key: string, value: string): Uint8Array {
    let captured: Uint8Array | null = null;
    const listener = (update: Uint8Array, origin: unknown) => { if (origin !== "server") captured = update; };
    this.doc.on("update", listener);
    this.doc.getMap("evidence").set(key, value);
    this.doc.off("update", listener);
    return captured!;
  }
  sendBinary(bytes: Uint8Array): void { this.ws.send(bytes, { binary: true }); }
  keys(): string[] { return [...this.doc.getMap("evidence").keys()].sort(); }
  close(): void { try { this.ws.close(); } catch { /* already closed */ } }
}

async function connected(subject: string): Promise<Client> {
  const issued = await ticketFor(subject);
  if (!issued.ticket) throw new Error(`no ticket for ${subject} (HTTP ${issued.status})`);
  const client = Client.open();
  await client.authenticate(issued.ticket);
  if (!(await client.waitReady())) throw new Error(`${subject} was not admitted: ${JSON.stringify(client.closed)}`);
  return client;
}

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error("Set MW_DISPOSABLE_DATABASE_URL to a disposable database migrated with development auth.");
  if (/55434/.test(databaseUrl)) throw new Error("Refusing to run against the shared development database port.");
  const root = path.resolve(import.meta.dirname, "..");
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  let api: ChildProcess | undefined;
  const clients: Client[] = [];
  const startApi = async () => {
    api = startDetached("npx", ["tsx", "src/server/index.ts"], {
      DATABASE_URL: databaseUrl, NODE_ENV: "development", MW_ALLOW_DEV_AUTH: "true", PORT: String(API_PORT), COINGECKO_API_KEY: ""
    }, root);
    await waitFor("the API", async () => (await fetch(`${API}/api/health`)).ok, 40_000);
  };
  const stopApi = async () => {
    stopDetached(api);
    await waitFor("the API to stop", async () => { try { await fetch(`${API}/api/health`); return false; } catch { return true; } }, 20_000);
  };
  process.once("SIGINT", () => { stopDetached(api); process.exit(130); });
  process.once("SIGTERM", () => { stopDetached(api); process.exit(130); });
  const persisted = async () => Number((await db.query(
    "SELECT count(*) FROM y_updates WHERE world_id='solana-main' AND document_id=$1", [DOCUMENT])).rows[0].count);
  let commit = "unknown";
  try { commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
  const startedAt = new Date().toISOString();

  try {
    // SYNTHETIC members for this run.
    const members: Array<[string, string]> = [
      ["collab-editor-a", "editor"], ["collab-editor-b", "editor"], ["collab-editor-c", "editor"],
      ["collab-editor-d", "editor"], ["collab-revoked", "editor"], ["collab-viewer", "viewer"]
    ];
    for (const [id, role] of members) {
      await db.query("INSERT INTO users (id, subject, display_name) VALUES ($1,$1,'SYNTHETIC') ON CONFLICT DO NOTHING", [id]);
      await db.query("INSERT INTO world_members (world_id, user_id, role) VALUES ('solana-main',$1,$2) ON CONFLICT DO NOTHING", [id, role]);
    }
    await startApi();
    const baseline = await persisted();

    // --- Tickets ---------------------------------------------------------------
    const stranger = await ticketFor("collab-stranger");
    check(stranger.status === 403, "a non-member cannot obtain a collaboration ticket", stranger.status);
    const issued = await ticketFor("dev-user");
    check(issued.status === 200 && typeof issued.ticket === "string", "a member obtains a ticket over authenticated HTTP");
    check(issued.cacheControl === "no-store", "the ticket response is marked no-store", issued.cacheControl);

    // --- First-frame authentication ----------------------------------------------
    const inUrl = Client.open(`${WS_URL}?ticket=${issued.ticket}`);
    check(!(await inUrl.waitOpen()), "a ticket in the URL is refused before the socket opens");
    const owner = Client.open(); clients.push(owner);
    await owner.authenticate(issued.ticket!);
    check(await owner.waitReady(), "authenticating with the ticket in the first frame admits the client");
    const replay = Client.open(); clients.push(replay);
    await replay.authenticate(issued.ticket!);
    const replayClose = await replay.waitClosed();
    check(replayClose?.code === 1008 && /Invalid or expired ticket/.test(replayClose.reason), "a used ticket cannot be replayed", replayClose);
    const wrongWorldTicket = await ticketFor("collab-editor-b");
    const wrongWorld = Client.open(`ws://127.0.0.1:${API_PORT}/collaboration/another-world`); clients.push(wrongWorld);
    await wrongWorld.authenticate(wrongWorldTicket.ticket!);
    const wrongWorldClose = await wrongWorld.waitClosed();
    check(wrongWorldClose?.code === 1008, "a ticket is bound to its world", wrongWorldClose);
    const binaryFirst = Client.open(); clients.push(binaryFirst);
    await binaryFirst.waitOpen();
    binaryFirst.sendBinary(new Uint8Array([0, 0]));
    const binaryFirstClose = await binaryFirst.waitClosed();
    check(binaryFirstClose?.code === 1008 && /first message/.test(binaryFirstClose.reason), "a binary frame before authentication is refused", binaryFirstClose);
    const silent = Client.open(); clients.push(silent);
    await silent.waitOpen();
    const silentStarted = Date.now();
    const silentClose = await silent.waitClosed(9_000);
    check(silentClose?.code === 1008 && Date.now() - silentStarted < 8_000, "an unauthenticated connection is closed after the authentication timeout", silentClose);

    // --- Serialization, persistence and broadcast across two writers ----------------
    const writerB = await connected("collab-editor-a"); clients.push(writerB);
    const before = await persisted();
    for (let i = 0; i < 10; i += 1) {
      owner.sendBinary(owner.change(`${RUN}-owner-${i}`, "SYNTHETIC"));
      writerB.sendBinary(writerB.change(`${RUN}-editor-${i}`, "SYNTHETIC"));
    }
    const expectedKeys = [...Array.from({ length: 10 }, (_, i) => `${RUN}-owner-${i}`), ...Array.from({ length: 10 }, (_, i) => `${RUN}-editor-${i}`)].sort();
    const runKeys = (client: Client) => client.keys().filter((key) => key.startsWith(`${RUN}-`) && !key.includes("-flood-"));
    await waitFor("both writers to converge", async () =>
      JSON.stringify(runKeys(owner)) === JSON.stringify(expectedKeys) && JSON.stringify(runKeys(writerB)) === JSON.stringify(expectedKeys), 15_000).catch(() => null);
    check(JSON.stringify(runKeys(owner)) === JSON.stringify(expectedKeys) && JSON.stringify(runKeys(writerB)) === JSON.stringify(expectedKeys)
      && JSON.stringify(owner.keys()) === JSON.stringify(writerB.keys()),
      "two concurrent writers converge on all 20 changes and on the same full document",
      { owner: runKeys(owner).length, editor: runKeys(writerB).length });
    const afterWrites = await persisted();
    check(afterWrites - before === 20, "every accepted change was persisted, once", { persisted: afterWrites - before });
    check(owner.closed === null && writerB.closed === null, "neither writer was disconnected by normal traffic");

    // --- Replay before admission (late joiner) ----------------------------------
    const late = await connected("collab-editor-c"); clients.push(late);
    check(expectedKeys.every((key) => late.keys().includes(key)), "a client joining later receives every persisted change before it can write");

    // --- Viewer -------------------------------------------------------------------
    const viewer = await connected("collab-viewer"); clients.push(viewer);
    check(expectedKeys.every((key) => viewer.keys().includes(key)), "a viewer can read the shared notes");
    const beforeViewer = await persisted();
    viewer.sendBinary(viewer.change(`${RUN}-viewer-write`, "SYNTHETIC"));
    const viewerClose = await viewer.waitClosed();
    check(viewerClose?.code === 1008 && /write permission/.test(viewerClose.reason), "a viewer's write is refused and the viewer disconnected", viewerClose);
    await sleep(300);
    check((await persisted()) === beforeViewer, "the viewer's change was not persisted");
    check(!owner.keys().includes(`${RUN}-viewer-write`), "the viewer's change was not broadcast");

    // --- Revocation while connected -----------------------------------------------
    const revoked = await connected("collab-revoked"); clients.push(revoked);
    await db.query("DELETE FROM world_members WHERE world_id='solana-main' AND user_id='collab-revoked'");
    const revokedStarted = Date.now();
    const beforeRevokedWrite = await persisted();
    revoked.sendBinary(revoked.change(`${RUN}-revoked-write`, "SYNTHETIC"));
    const revokedClose = await revoked.waitClosed(8_000);
    check(revokedClose?.code === 1008 && /revoked/.test(revokedClose.reason), "a revoked member is disconnected", { ...revokedClose, afterMs: Date.now() - revokedStarted });
    await sleep(300);
    check((await persisted()) === beforeRevokedWrite && !owner.keys().includes(`${RUN}-revoked-write`), "a write sent after revocation is neither persisted nor broadcast");
    const idleRevoked = await connected("collab-editor-d"); clients.push(idleRevoked);
    await db.query("DELETE FROM world_members WHERE world_id='solana-main' AND user_id='collab-editor-d'");
    const idleClose = await idleRevoked.waitClosed(8_000);
    check(idleClose?.code === 1008 && /revoked/.test(idleClose.reason), "an idle revoked member is disconnected by the periodic recheck", idleClose);
    await db.query("INSERT INTO world_members (world_id, user_id, role) VALUES ('solana-main','collab-editor-d','editor') ON CONFLICT DO NOTHING");

    // --- Malformed and oversized frames ------------------------------------------
    const malformed = await connected("collab-editor-b"); clients.push(malformed);
    const beforeMalformed = await persisted();
    malformed.sendBinary(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const malformedClose = await malformed.waitClosed();
    check(malformedClose?.code === 1007, "a malformed Yjs update closes the connection with 1007", malformedClose);
    await sleep(300);
    check((await persisted()) === beforeMalformed, "the malformed update was not persisted");
    const oversized = await connected("collab-editor-c"); clients.push(oversized);
    oversized.sendBinary(new Uint8Array(70_000));
    const oversizedClose = await oversized.waitClosed();
    check(oversizedClose?.code === 1009, "a frame over 64 KiB closes the connection with 1009", oversizedClose);
    await sleep(300);
    check((await fetch(`${API}/api/health`)).ok, "the API keeps serving after an oversized frame");

    // --- Rate limit ----------------------------------------------------------------
    await sleep(1_100); // a fresh one-second window for this subject
    const flooder = await connected("collab-editor-d"); clients.push(flooder);
    const beforeFlood = await persisted();
    for (let i = 0; i < 30; i += 1) flooder.sendBinary(flooder.change(`${RUN}-flood-${i}`, "SYNTHETIC"));
    const floodClose = await flooder.waitClosed();
    check(floodClose?.code === 1013, "30 updates in a burst trip the 20-per-second limit (1013)", floodClose);
    await sleep(500);
    const floodPersisted = (await persisted()) - beforeFlood;
    check(floodPersisted <= 20, "no more than 20 of the burst were persisted", { persisted: floodPersisted });

    // --- Restart: state comes back from persistence ----------------------------------
    const expectedAfterRun = owner.keys();
    for (const client of clients) client.close();
    await stopApi();
    await startApi();
    const restored = await connected("dev-user"); clients.push(restored);
    check(JSON.stringify(restored.keys()) === JSON.stringify(expectedAfterRun),
      "after an API restart, a new client receives the same state, rebuilt from persisted updates",
      { expected: expectedAfterRun.length, restored: restored.keys().length });
    check((await persisted()) >= baseline + 20, "collaboration history was only appended to, never removed");
    restored.close();
  } finally {
    for (const client of clients) client.close();
    stopDetached(api);
    await db.end().catch(() => undefined);
  }

  const failed = checks.filter((c) => !c.ok);
  const report = {
    kind: "market-worlds collaboration evidence",
    synthetic: true,
    commit,
    run: RUN,
    startedAt,
    finishedAt: new Date().toISOString(),
    database: "disposable (development auth)",
    result: failed.length ? "FAIL" : "PASS",
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
    limits: "Single API process. Tickets, queues and rate limits are process-local; this run says nothing about more than one instance."
  };
  if (reportPath) {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
    console.log(`PROBE report: ${path.resolve(reportPath)}`);
  }
  console.log(`PROBE RESULT: ${report.result} (${report.passed}/${checks.length})`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error("PROBE ERROR", error instanceof Error ? error.message : error);
  process.exit(1);
});
