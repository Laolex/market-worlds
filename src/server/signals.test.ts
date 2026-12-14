import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateHourlyVolumeSignal,
  SignalCalculationError,
  type HourlyCandle
} from "./signals.ts";

const NOW = Date.UTC(2026, 11, 5, 12, 30, 0);
const TARGET = Date.UTC(2026, 11, 5, 11, 0, 0) / 1000;

function candles(overrides: Record<number, Partial<HourlyCandle>> = {}): HourlyCandle[] {
  const rows: HourlyCandle[] = [];
  for (let index = 24; index >= 0; index--) {
    const timestamp = TARGET - index * 3600;
    rows.push({ timestamp, volume: index === 0 ? 40 : 10, unit: "USD", ...overrides[timestamp] });
  }
  return rows;
}

test("detects 3x median signal", () => {
  const result = evaluateHourlyVolumeSignal(candles(), NOW);
  assert.equal(result.status, "signal");
  assert.equal(result.thresholdVolumeUsd, 30);
});

test("does not signal at exactly threshold", () => {
  const rows = candles();
  rows.at(-1)!.volume = 30;
  assert.equal(evaluateHourlyVolumeSignal(rows, NOW).status, "no_signal");
});

test("zero median baseline is insufficient data, not a signal", () => {
  const rows = candles();
  for (const row of rows.slice(0, -1)) row.volume = 0;
  const result = evaluateHourlyVolumeSignal(rows, NOW);
  assert.equal(result.status, "insufficient_data");
  assert.equal(result.reason, "zero_median_baseline");
  assert.equal(result.medianVolumeUsd, 0);
  assert.equal(result.thresholdVolumeUsd, undefined);
});

test("positive subnormal median remains positive", () => {
  const rows = candles();
  for (const row of rows) row.volume = Number.MIN_VALUE;
  const result = evaluateHourlyVolumeSignal(rows, NOW);
  assert.equal(result.status, "no_signal");
  assert.equal(result.medianVolumeUsd, Number.MIN_VALUE);
});

test("non-finite threshold overflow is a calculation failure", () => {
  const rows = candles();
  for (const row of rows.slice(0, -1)) row.volume = Number.MAX_VALUE;
  rows.at(-1)!.volume = Number.MAX_VALUE;
  assert.throws(() => evaluateHourlyVolumeSignal(rows, NOW), SignalCalculationError);
});

test("accepts exactly 18 valid baseline buckets", () => {
  const rows = candles().filter((_, index) => ![1, 2, 3, 4, 5, 6].includes(index));
  const result = evaluateHourlyVolumeSignal(rows, NOW);
  assert.equal(result.status, "signal");
  assert.equal(result.baselineValidObservations, 18);
});

test("returns insufficient with more than six missing buckets", () => {
  const rows = candles().filter((_, index) => ![1, 2, 3, 4, 5, 6, 7].includes(index));
  assert.equal(evaluateHourlyVolumeSignal(rows, NOW).status, "insufficient_data");
});

test("ignores currently forming bucket", () => {
  const rows = candles();
  rows.push({ timestamp: TARGET + 3600, volume: 9999, unit: "USD" });
  assert.equal(evaluateHourlyVolumeSignal(rows, NOW).status, "signal");
});

test("rejects duplicate timestamps", () => {
  const rows = candles();
  rows.push({ ...rows[0] });
  const result = evaluateHourlyVolumeSignal(rows, NOW);
  assert.equal(result.reason, "duplicate_bucket_timestamp");
});

test("rejects invalid units and volumes", () => {
  const rows = candles();
  rows[0].unit = "SOL";
  assert.equal(evaluateHourlyVolumeSignal(rows, NOW).baselineValidObservations, 23);
});

test("fails when target bucket is missing or invalid", () => {
  const noTarget = candles().slice(0, -1);
  assert.equal(evaluateHourlyVolumeSignal(noTarget, NOW).reason, "target_completed_bucket_missing");
  const invalid = candles();
  invalid.at(-1)!.volume = Number.POSITIVE_INFINITY;
  assert.equal(evaluateHourlyVolumeSignal(invalid, NOW).reason, "invalid_target_volume_or_unit");
});

test("equivalent candles produce identical output regardless of provider order", () => {
  const rows = candles();
  assert.deepEqual(
    evaluateHourlyVolumeSignal(rows, NOW),
    evaluateHourlyVolumeSignal([...rows].reverse(), NOW)
  );
});

test("invalid baseline values are counted as missing observations", () => {
  const rows = candles();
  rows[0].volume = Number.NaN;
  rows[1].volume = -1;
  rows[2].unit = "SOL";
  const result = evaluateHourlyVolumeSignal(rows, NOW);
  assert.equal(result.status, "signal");
  assert.equal(result.baselineValidObservations, 21);
  assert.deepEqual(result.missingBaselineBuckets, [
    new Date((TARGET - 24 * 3600) * 1000).toISOString(),
    new Date((TARGET - 23 * 3600) * 1000).toISOString(),
    new Date((TARGET - 22 * 3600) * 1000).toISOString()
  ]);
});

test("signal result exposes its established rule, window and threshold fields", () => {
  const result = evaluateHourlyVolumeSignal(candles(), NOW);
  assert.deepEqual(
    {
      status: result.status,
      ruleVersion: result.ruleVersion,
      baselineExpectedBuckets: result.baselineExpectedBuckets,
      baselineValidObservations: result.baselineValidObservations,
      targetBucketStart: result.targetBucketStart,
      medianVolumeUsd: result.medianVolumeUsd,
      thresholdVolumeUsd: result.thresholdVolumeUsd,
      targetVolumeUsd: result.targetVolumeUsd
    },
    {
      status: "signal",
      ruleVersion: "volume-hourly-3x-median-v2",
      baselineExpectedBuckets: 24,
      baselineValidObservations: 24,
      targetBucketStart: new Date(TARGET * 1000).toISOString(),
      medianVolumeUsd: 10,
      thresholdVolumeUsd: 30,
      targetVolumeUsd: 40
    }
  );
});
