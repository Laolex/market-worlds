// CoinGecko (GeckoTerminal on-chain) market-data provider helpers.
// The key is read at request time only: the synth-time AppSetting's get()
// throws, so never call coingeckoKey() at module scope.
import { AppSettingErrors, isBlocksError } from 'aws-cdk-blocks';
import { coingeckoApiKey } from './resources.js';

const COINGECKO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';

/**
 * Returns the CoinGecko API key, or null when it is unset (missing parameter
 * or empty secret). Callers answer `new ApiError('provider_key_unavailable', 503)`.
 */
export async function coingeckoKey(): Promise<string | null> {
  try {
    const value = await coingeckoApiKey.get();
    if (value === undefined || value === null) return null;
    const key = String(value).trim();
    return key.length > 0 ? key : null;
  } catch (e) {
    if (isBlocksError(e, AppSettingErrors.ParameterNotFound)) return null;
    throw e;
  }
}

/** Fetches `https://pro-api.coingecko.com/api/v3${path}` with the Pro API key header. */
export function coingeckoFetch(path: string, key: string): Promise<Response> {
  return fetch(`${COINGECKO_BASE_URL}${path}`, {
    headers: { 'x-cg-pro-api-key': key, Accept: 'application/json' },
  });
}
