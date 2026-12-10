import test from "node:test";
import assert from "node:assert/strict";
import { buildMarketInputs, runLiquidityStress } from "./market-state.ts";

const validInput = {
  poolAddress: "So11111111111111111111111111111111111111112",
  reserve: "100000",
  volume24h: "25000",
  observationId: "obs-1",
  observationSequence: 7,
  source: "coingecko-geckoterminal",
  retrievedAt: "2026-12-05T00:00:00.000Z",
  providerObservedAt: null
};

test("builds frozen experiment inputs", () => {
  const market = buildMarketInputs(validInput);
  assert.ok(market);
  assert.equal(market.reserveUsd, 100000);
  assert.equal(market.volume24hUsd, 25000);
});

test("fails closed when reserve or volume is missing", () => {
  assert.equal(buildMarketInputs({ ...validInput, reserve: null }), null);
  assert.equal(buildMarketInputs({ ...validInput, volume24h: "NaN" }), null);
  assert.equal(buildMarketInputs({ ...validInput, reserve: 0 }), null);
});

test("liquidity stress is deterministic", () => {
  const market = buildMarketInputs(validInput);
  assert.ok(market);
  const result = runLiquidityStress(market, 20);
  assert.equal(result.adjustedReserveUsd, 80000);
  assert.equal(result.stressedReserveTo24hVolumeRatio, 3.2);
  assert.deepEqual(runLiquidityStress(market, 20), result);
});

test("rejects invalid haircut assumptions", () => {
  const market = buildMarketInputs(validInput);
  assert.ok(market);
  assert.throws(() => runLiquidityStress(market, -1), /reserve_haircut_out_of_range/);
  assert.throws(() => runLiquidityStress(market, 91), /reserve_haircut_out_of_range/);
});
