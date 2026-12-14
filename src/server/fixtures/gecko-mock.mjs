const originalFetch = globalThis.fetch.bind(globalThis);

function providerCandles(poolAddress) {
  const hour = 3_600;
  const target = Math.floor(Date.now() / (hour * 1_000)) * hour - hour;
  const firstBaselineIndex = poolAddress.startsWith("D") ? 7 : 0;
  const candles = [];
  for (let index = firstBaselineIndex; index < 24; index += 1) {
    candles.push([target - (24 - index) * hour, 1, 1, 1, 1, 10]);
  }
  candles.push([target, 1, 1, 1, 1, 40]);
  return candles;
}

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "pro-api.coingecko.com") return originalFetch(input, init);

  const poolAddress = url.pathname.match(/\/pools\/([^/]+)\//)?.[1] ?? "";
  if (poolAddress.startsWith("C")) throw new TypeError("mock provider network failure");
  if (poolAddress.startsWith("B")) {
    return new Response(JSON.stringify({ error: "quota" }), {
      status: 429,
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
