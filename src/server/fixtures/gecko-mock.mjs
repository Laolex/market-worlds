const originalFetch = globalThis.fetch.bind(globalThis);

function providerCandles(poolAddress) {
  const hour = 3_600;
  const target = Math.floor(Date.now() / (hour * 1_000)) * hour - hour;
  const firstBaselineIndex = poolAddress.startsWith("D") ? 7 : 0;
  const baselineVolume = poolAddress.startsWith("G")
    ? 0
    : poolAddress.startsWith("H")
      ? Number.MAX_VALUE
      : 10;
  const targetVolume = poolAddress.startsWith("G")
    ? 40
    : poolAddress.startsWith("H")
      ? Number.MAX_VALUE
      : 40;
  const candles = [];
  for (let index = firstBaselineIndex; index < 24; index += 1) {
    candles.push([target - (24 - index) * hour, 1, 1, 1, 1, baselineVolume]);
  }
  candles.push([target, 1, 1, 1, 1, targetVolume]);
  if (poolAddress.startsWith("F")) candles[0][0] = String(candles[0][0]);
  return candles;
}

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "pro-api.coingecko.com") return originalFetch(input, init);

  const poolAddress = url.pathname.match(/\/pools\/([^/]+)\//)?.[1] ?? "";
  if (poolAddress.startsWith("C")) throw new TypeError("mock provider network failure");
  if (poolAddress.startsWith("T")) throw new DOMException("mock provider timeout", "TimeoutError");
  if (poolAddress.startsWith("U")) {
    return {
      ok: true,
      json: async () => { throw new DOMException("mock provider body timeout", "TimeoutError"); }
    };
  }
  if (poolAddress.startsWith("V")) {
    return {
      ok: true,
      json: async () => { throw new TypeError("mock provider body transport failure"); }
    };
  }
  if (poolAddress.startsWith("B")) {
    return new Response(JSON.stringify({ error: "quota" }), {
      status: 429,
      headers: { "content-type": "application/json" }
    });
  }
  if (poolAddress.startsWith("X")) {
    return new Response(JSON.stringify({ error: "upstream failure" }), {
      status: 500,
      headers: { "content-type": "application/json" }
    });
  }
  if (poolAddress.startsWith("E")) {
    return new Response(JSON.stringify({ data: { attributes: {} } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }

  return new Response(JSON.stringify({
    data: { attributes: { ohlcv_list: providerCandles(poolAddress) } }
  }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
};
