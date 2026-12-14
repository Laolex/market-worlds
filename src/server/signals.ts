export type HourlyCandle = { timestamp: number; volume: number; unit: string };

export type HourlyVolumeSignal = {
  status: "signal" | "no_signal" | "insufficient_data";
  ruleVersion: "volume-hourly-3x-median-v2";
  targetBucketStart: string;
  targetVolumeUsd?: number;
  baselineValidObservations: number;
  requiredValidBaselineObservations: 18;
  baselineExpectedBuckets: 24;
  baselineBucketStarts: string[];
  inputBucketTimestamps: string[];
  missingBaselineBuckets: string[];
  medianVolumeUsd?: number;
  thresholdVolumeUsd?: number;
  quoteCurrency: "USD";
  reason?: string;
};

export class SignalCalculationError extends Error {
  constructor() {
    super("calculation_failed");
    this.name = "SignalCalculationError";
  }
}

const HOUR_SECONDS = 3600;

function isoBucket(timestamp: number): string {
  return new Date(timestamp * 1000).toISOString();
}

export function evaluateHourlyVolumeSignal(
  candles: HourlyCandle[],
  nowMs: number
): HourlyVolumeSignal {
  const currentHourStart = Math.floor(nowMs / 3_600_000) * HOUR_SECONDS;
  const targetTimestamp = currentHourStart - HOUR_SECONDS;
  const baselineTimestamps = Array.from(
    { length: 24 },
    (_, index) => targetTimestamp - (24 - index) * HOUR_SECONDS
  );
  const expected = new Set([...baselineTimestamps, targetTimestamp]);
  const byTimestamp = new Map<number, HourlyCandle>();

  for (const candle of candles) {
    if (!Number.isFinite(candle.timestamp) || !expected.has(candle.timestamp)) continue;
    if (byTimestamp.has(candle.timestamp)) {
      return insufficient(targetTimestamp, baselineTimestamps, "duplicate_bucket_timestamp");
    }
    byTimestamp.set(candle.timestamp, candle);
  }

  const target = byTimestamp.get(targetTimestamp);
  if (!target) {
    return insufficient(targetTimestamp, baselineTimestamps, "target_completed_bucket_missing");
  }
  if (target.unit !== "USD" || !Number.isFinite(target.volume) || target.volume < 0) {
    return insufficient(targetTimestamp, baselineTimestamps, "invalid_target_volume_or_unit");
  }

  const valid: number[] = [];
  const missing: string[] = [];
  for (const timestamp of baselineTimestamps) {
    const candle = byTimestamp.get(timestamp);
    if (!candle || candle.unit !== "USD" || !Number.isFinite(candle.volume) || candle.volume < 0) {
      missing.push(isoBucket(timestamp));
    } else {
      valid.push(candle.volume);
    }
  }

  if (valid.length < 18) {
    return {
      status: "insufficient_data",
      ruleVersion: "volume-hourly-3x-median-v2",
      targetBucketStart: isoBucket(targetTimestamp),
      targetVolumeUsd: target.volume,
      baselineValidObservations: valid.length,
      requiredValidBaselineObservations: 18,
      baselineExpectedBuckets: 24,
      baselineBucketStarts: baselineTimestamps.map(isoBucket),
      inputBucketTimestamps: baselineTimestamps.filter((timestamp) => byTimestamp.has(timestamp)).map(isoBucket),
      missingBaselineBuckets: missing,
      quoteCurrency: "USD",
      reason: "fewer_than_18_valid_baseline_buckets"
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2
    ? sorted[middle]
    : sorted[middle - 1] + (sorted[middle] - sorted[middle - 1]) / 2;
  if (median === 0) {
    return {
      status: "insufficient_data",
      ruleVersion: "volume-hourly-3x-median-v2",
      targetBucketStart: isoBucket(targetTimestamp),
      targetVolumeUsd: target.volume,
      baselineValidObservations: valid.length,
      requiredValidBaselineObservations: 18,
      baselineExpectedBuckets: 24,
      baselineBucketStarts: baselineTimestamps.map(isoBucket),
      inputBucketTimestamps: [...baselineTimestamps, targetTimestamp]
        .filter((timestamp) => byTimestamp.has(timestamp))
        .map(isoBucket),
      missingBaselineBuckets: missing,
      medianVolumeUsd: 0,
      quoteCurrency: "USD",
      reason: "zero_median_baseline"
    };
  }
  const threshold = 3 * median;
  if (!Number.isFinite(threshold)) throw new SignalCalculationError();
  return {
    status: target.volume > threshold ? "signal" : "no_signal",
    ruleVersion: "volume-hourly-3x-median-v2",
    targetBucketStart: isoBucket(targetTimestamp),
    targetVolumeUsd: target.volume,
    baselineValidObservations: valid.length,
    requiredValidBaselineObservations: 18,
    baselineExpectedBuckets: 24,
    baselineBucketStarts: baselineTimestamps.map(isoBucket),
    inputBucketTimestamps: [...baselineTimestamps, targetTimestamp].filter((timestamp) => byTimestamp.has(timestamp)).map(isoBucket),
    missingBaselineBuckets: missing,
    medianVolumeUsd: median,
    thresholdVolumeUsd: threshold,
    quoteCurrency: "USD"
  };
}

function insufficient(
  targetTimestamp: number,
  baselineTimestamps: number[],
  reason: string
): HourlyVolumeSignal {
  return {
    status: "insufficient_data",
    ruleVersion: "volume-hourly-3x-median-v2",
    targetBucketStart: isoBucket(targetTimestamp),
    baselineValidObservations: 0,
    requiredValidBaselineObservations: 18,
    baselineExpectedBuckets: 24,
    baselineBucketStarts: baselineTimestamps.map(isoBucket),
    inputBucketTimestamps: [],
    missingBaselineBuckets: baselineTimestamps.map(isoBucket),
    quoteCurrency: "USD",
    reason
  };
}
