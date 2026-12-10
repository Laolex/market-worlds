import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetchProviderJson } from "./provider.ts";

/** A local stand-in for the provider whose behavior each test chooses. */
async function provider(handler: http.RequestListener) {
  const server = http.createServer(handler);
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/pools`;
  return {
    url,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    })
  };
}

test("a 2xx JSON answer is returned as the payload, and the key header is sent", async () => {
  let seenKey: string | undefined;
  const p = await provider((req, res) => {
    seenKey = req.headers["x-cg-pro-api-key"] as string;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [1, 2] }));
  });
  try {
    const result = await fetchProviderJson(p.url, { "x-cg-pro-api-key": "k" });
    assert.deepEqual(result, { ok: true, payload: { data: [1, 2] } });
    assert.equal(seenKey, "k");
  } finally {
    await p.close();
  }
});

test("a non-2xx answer is provider_error with the provider's status", async () => {
  for (const status of [401, 429, 500, 503]) {
    const p = await provider((_req, res) => { res.statusCode = status; res.end("nope"); });
    try {
      assert.deepEqual(await fetchProviderJson(p.url, {}),
        { ok: false, httpStatus: 502, body: { error: "provider_error", providerStatus: status } });
    } finally {
      await p.close();
    }
  }
});

test("a 2xx answer that is not JSON is provider_error, not a crash", async () => {
  const p = await provider((_req, res) => { res.end("<html>maintenance</html>"); });
  try {
    assert.deepEqual(await fetchProviderJson(p.url, {}),
      { ok: false, httpStatus: 502, body: { error: "provider_error", providerStatus: 200 } });
  } finally {
    await p.close();
  }
});

test("no answer within the limit is provider_timeout (504) and returns promptly", async () => {
  const p = await provider(() => { /* never answers */ });
  try {
    const started = Date.now();
    const result = await fetchProviderJson(p.url, {}, { timeoutMs: 300 });
    assert.deepEqual(result, { ok: false, httpStatus: 504, body: { error: "provider_timeout" } });
    assert.ok(Date.now() - started < 3_000, "the timeout must bound the wait");
  } finally {
    await p.close();
  }
});

test("a body that stalls after the headers is also a timeout", async () => {
  const p = await provider((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.write('{"data":');
    // never finishes the body
  });
  try {
    assert.deepEqual(await fetchProviderJson(p.url, {}, { timeoutMs: 300 }),
      { ok: false, httpStatus: 504, body: { error: "provider_timeout" } });
  } finally {
    await p.close();
  }
});

test("a refused connection is provider_unreachable (502)", async () => {
  const p = await provider((_req, res) => res.end("{}"));
  const url = p.url;
  await p.close(); // nothing listens on that port any more
  assert.deepEqual(await fetchProviderJson(url, {}, { timeoutMs: 2_000 }),
    { ok: false, httpStatus: 502, body: { error: "provider_unreachable" } });
});

test("index.ts has no direct provider fetch left; every provider call goes through the helper", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.equal((source.match(/await fetch\(/g) ?? []).length, 0);
  assert.equal((source.match(/fetchProviderJson\(/g) ?? []).length, 3, "pools, sync and the volume signal");
});
