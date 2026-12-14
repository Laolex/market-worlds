import test from "node:test";
import assert from "node:assert/strict";
import {
  InvalidProviderResponseError,
  parseGeckoTerminalHourlyCandles
} from "./signal-provider.ts";

test("parses only consumed OHLCV values as strict finite JSON numbers", () => {
  assert.deepEqual(
    parseGeckoTerminalHourlyCandles({
      data: { attributes: { ohlcv_list: [[1_765_000_000, "open", null, {}, false, 12.5]] } }
    }),
    [{ timestamp: 1_765_000_000, volume: 12.5, unit: "USD" }]
  );
});

test("rejects malformed envelopes and rows", () => {
  for (const payload of [
    null,
    {},
    { data: { attributes: {} } },
    { data: { attributes: { ohlcv_list: [null] } } },
    { data: { attributes: { ohlcv_list: [[1, 2, 3, 4, 5]] } } }
  ]) {
    assert.throws(() => parseGeckoTerminalHourlyCandles(payload), InvalidProviderResponseError);
  }
});

test("rejects coercible, fractional, and out-of-domain consumed values", () => {
  for (const row of [
    ["1765000000", 1, 2, 3, 4, 10],
    [1_765_000_000.5, 1, 2, 3, 4, 10],
    [-1, 1, 2, 3, 4, 10],
    [1_765_000_000, 1, 2, 3, 4, "10"],
    [1_765_000_000, 1, 2, 3, 4, -1],
    [1_765_000_000, 1, 2, 3, 4, Number.POSITIVE_INFINITY],
    [1_765_000_000, 1, 2, 3, 4, null]
  ]) {
    assert.throws(
      () => parseGeckoTerminalHourlyCandles({ data: { attributes: { ohlcv_list: [row] } } }),
      InvalidProviderResponseError
    );
  }
});
