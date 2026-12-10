/**
 * One way to call the market-data provider, so every route reports provider
 * trouble the same way instead of throwing (product.md section 9: surface
 * provider failures clearly).
 *
 * Outcomes:
 *  - ok: the provider answered 2xx with a JSON body.
 *  - provider_error (502): the provider answered non-2xx, or its body was not JSON.
 *  - provider_unreachable (502): the request failed before an answer (DNS, refused, reset).
 *  - provider_timeout (504): no answer within the time limit.
 */
export const PROVIDER_TIMEOUT_MS = 10_000;

export type ProviderResult =
  | { ok: true; payload: unknown }
  | { ok: false; httpStatus: 502 | 504; body: { error: string; providerStatus?: number } };

export async function fetchProviderJson(
  url: string,
  headers: Record<string, string>,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<ProviderResult> {
  const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return timedOut
      ? { ok: false, httpStatus: 504, body: { error: "provider_timeout" } }
      : { ok: false, httpStatus: 502, body: { error: "provider_unreachable" } };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, httpStatus: 502, body: { error: "provider_error", providerStatus: response.status } };
  }
  try {
    return { ok: true, payload: await response.json() };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return timedOut
      ? { ok: false, httpStatus: 504, body: { error: "provider_timeout" } }
      : { ok: false, httpStatus: 502, body: { error: "provider_error", providerStatus: response.status } };
  }
}
