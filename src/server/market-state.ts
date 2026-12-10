export type MarketInputs = {
  poolAddress: string;
  reserveUsd: number;
  volume24hUsd: number;
  currency: "USD";
  observationId: string;
  observationSequence: number;
  source: string;
  retrievedAt: string;
  providerObservedAt: string | null;
};

export type LiquidityStressResult = {
  baselineReserveUsd: number;
  adjustedReserveUsd: number;
  baselineReserveTo24hVolumeRatio: number;
  stressedReserveTo24hVolumeRatio: number;
  percentageChangeFromBaseline: number;
  warning: string;
};

export function buildMarketInputs(input: {
  poolAddress: string;
  reserve: unknown;
  volume24h: unknown;
  observationId: string;
  observationSequence: number;
  source: string;
  retrievedAt: string;
  providerObservedAt: string | null;
}): MarketInputs | null {
  const reserveUsd = Number(input.reserve);
  const volume24hUsd = Number(input.volume24h);
  if (!Number.isFinite(reserveUsd) || reserveUsd <= 0 ||
      !Number.isFinite(volume24hUsd) || volume24hUsd <= 0) return null;
  return {
    poolAddress: input.poolAddress,
    reserveUsd,
    volume24hUsd,
    currency: "USD",
    observationId: input.observationId,
    observationSequence: input.observationSequence,
    source: input.source,
    retrievedAt: input.retrievedAt,
    providerObservedAt: input.providerObservedAt
  };
}

export function runLiquidityStress(
  market: MarketInputs,
  reserveHaircutPercent: number
): LiquidityStressResult {
  if (!Number.isFinite(reserveHaircutPercent) ||
      reserveHaircutPercent < 0 || reserveHaircutPercent > 90) {
    throw new RangeError("reserve_haircut_out_of_range");
  }
  const adjustedReserveUsd = market.reserveUsd * (1 - reserveHaircutPercent / 100);
  return {
    baselineReserveUsd: market.reserveUsd,
    adjustedReserveUsd,
    baselineReserveTo24hVolumeRatio: market.reserveUsd / market.volume24hUsd,
    stressedReserveTo24hVolumeRatio: adjustedReserveUsd / market.volume24hUsd,
    percentageChangeFromBaseline: -reserveHaircutPercent,
    warning: "Descriptive liquidity stress only; not slippage or price impact"
  };
}
