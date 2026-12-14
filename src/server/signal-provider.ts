import type { HourlyCandle } from "./signals.ts";

export class InvalidProviderResponseError extends Error {
  constructor() {
    super("provider_invalid_response");
    this.name = "InvalidProviderResponseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGeckoTerminalHourlyCandles(payload: unknown): HourlyCandle[] {
  if (!isRecord(payload) || !isRecord(payload.data) || !isRecord(payload.data.attributes)) {
    throw new InvalidProviderResponseError();
  }

  const rows = payload.data.attributes.ohlcv_list;
  if (!Array.isArray(rows)) throw new InvalidProviderResponseError();

  return rows.map((row: unknown) => {
    if (!Array.isArray(row) || row.length < 6) throw new InvalidProviderResponseError();

    const timestamp = row[0];
    const volume = row[5];
    if (
      typeof timestamp !== "number" ||
      !Number.isSafeInteger(timestamp) ||
      timestamp < 0 ||
      typeof volume !== "number" ||
      !Number.isFinite(volume) ||
      volume < 0
    ) {
      throw new InvalidProviderResponseError();
    }

    return { timestamp, volume, unit: "USD" };
  });
}
