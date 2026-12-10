/**
 * Live burst probe for unauthenticated collaboration WebSocket connections.
 *
 * Run against a server you own, backed by a DISPOSABLE database:
 *   npx tsx scripts/ws-burst-probe.ts [http://127.0.0.1:3001] [connections] [expectedPerClientCap]
 *
 * The default burst (50) is deliberately below the server's attempt-rate limit
 * (60 a minute) so the burst exercises the pending-connection cap alone, and the
 * later churn phase exercises the attempt-rate limit. A larger burst mixes them.
 * Run it once per minute at most, or restart the server between runs.
 *
 * It opens many connections from this one machine and never authenticates, so
 * it creates no tickets, users or rows. It reports what the server did, then
 * checks that the API stays responsive and that slots free after the
 * authentication timeout. Output lines start with PROBE. Exit code 1 means an
 * expectation failed.
 *
 * It does not prove anything about a multi-instance deployment or about a
 * distributed attacker; limits are per process and per client address.
 */
import { WebSocket } from "ws";

const base = process.argv[2] ?? "http://127.0.0.1:3001";
const burst = Number(process.argv[3] ?? 50);
const expectedCap = Number(process.argv[4] ?? 10);
const wsBase = base.replace(/^http/, "ws");
const target = `${wsBase}/collaboration/solana-main`;
const failures: string[] = [];

function line(label: string, value: unknown): void {
  console.log(`PROBE ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
}
function expect(condition: boolean, message: string): void {
  if (!condition) {
    failures.push(message);
    console.log(`PROBE FAIL: ${message}`);
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Outcome = "opened" | "refused" | "error";

function connect(): Promise<{ outcome: Outcome; socket?: WebSocket; status?: number; closeCode?: number }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(target);
    const result: { outcome: Outcome; socket?: WebSocket; status?: number; closeCode?: number } = { outcome: "error" };
    socket.once("open", () => resolve({ outcome: "opened", socket }));
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve({ outcome: "refused", status: response.statusCode });
    });
    socket.once("error", () => resolve(result));
  });
}

async function healthLatencyMs(): Promise<number> {
  const started = performance.now();
  const response = await fetch(`${base}/api/health`);
  await response.json();
  return Math.round(performance.now() - started);
}

async function main(): Promise<void> {
  line("target", target);
  line("baseline health latency ms", await healthLatencyMs());

  // Phase 1: a burst of unauthenticated connections, all held open.
  const results = await Promise.all(Array.from({ length: burst }, () => connect()));
  const opened = results.filter((r) => r.outcome === "opened");
  const refused = results.filter((r) => r.outcome === "refused");
  const errored = results.filter((r) => r.outcome === "error");
  line("burst size", burst);
  line("opened (held pending)", opened.length);
  line("refused", { count: refused.length, statuses: [...new Set(refused.map((r) => r.status))] });
  line("errored", errored.length);
  expect(opened.length + refused.length + errored.length === burst, "every attempt must have an outcome");
  if (burst > expectedCap) {
    expect(refused.length > 0, "a burst larger than the per-client cap must see refusals");
    expect(refused.every((r) => r.status === 429), "refusals must be HTTP 429");
  }
  if (burst <= 60) {
    expect(opened.length === Math.min(burst, expectedCap), `exactly ${expectedCap} connections may be pending per client`);
  }

  const closes: number[] = [];
  for (const entry of opened) {
    entry.socket!.on("close", (code) => closes.push(code));
  }
  const during = await healthLatencyMs();
  line("health latency ms while connections are held", during);
  expect(during < 1_000, "API must stay responsive while pending connections are held");

  // Phase 2: pending connections are closed by the server after the auth timeout.
  await sleep(6_500);
  line("closed by server after timeout", { count: closes.length, codes: [...new Set(closes)] });
  expect(closes.length === opened.length, "every unauthenticated connection must be closed by the server");
  expect(closes.every((code) => code === 1008), "unauthenticated connections must close with 1008");

  // Phase 3: slots are free again.
  const again = await connect();
  line("connection after slots freed", again.outcome);
  expect(again.outcome === "opened", "a new connection must be accepted once pending slots are released");
  again.socket?.terminate();

  // Phase 4: rapid reconnect churn hits the attempt-rate limit.
  let churnRefused = 0;
  for (let i = 0; i < 80; i += 1) {
    const attempt = await connect();
    if (attempt.outcome === "refused") churnRefused += 1;
    attempt.socket?.terminate();
  }
  line("churn: refused out of 80 rapid reconnects", churnRefused);
  expect(churnRefused > 0, "rapid reconnect churn beyond the attempt-rate limit must see refusals");

  line("final health latency ms", await healthLatencyMs());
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
