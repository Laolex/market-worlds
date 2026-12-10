/**
 * Resource limits for connections that have not authenticated yet.
 *
 * A WebSocket that has not sent a valid ticket still holds a socket and a
 * timer for up to the authentication timeout. Without a cap, any client can
 * open them faster than they expire. The gate bounds how many such connections
 * one client, and the whole process, may hold at once.
 *
 * State is process-local, which matches the documented single-instance
 * deployment. It does not coordinate across instances.
 */
export type ConnectionGate = {
  /** Returns a release function, or null when the client or the process is at its cap. */
  tryAcquire(clientKey: string): (() => void) | null;
  pendingFor(clientKey: string): number;
  pendingTotal(): number;
};

export function createConnectionGate(limits: { perClient: number; total: number }): ConnectionGate {
  const perClient = new Map<string, number>();
  let total = 0;
  return {
    tryAcquire(clientKey) {
      const current = perClient.get(clientKey) ?? 0;
      if (current >= limits.perClient || total >= limits.total) return null;
      perClient.set(clientKey, current + 1);
      total += 1;
      let released = false;
      // Idempotent: callers release on success, on close, or both.
      return () => {
        if (released) return;
        released = true;
        total -= 1;
        const remaining = (perClient.get(clientKey) ?? 1) - 1;
        if (remaining <= 0) perClient.delete(clientKey);
        else perClient.set(clientKey, remaining);
      };
    },
    pendingFor: (clientKey) => perClient.get(clientKey) ?? 0,
    pendingTotal: () => total
  };
}

/**
 * Chooses the key that identifies a client for limiting.
 *
 * Behind a reverse proxy every connection arrives from the proxy's address, so
 * keying on the socket address would make one client's flood count against
 * everyone. When `trustedProxyHops` is set (the number of trusted proxies in
 * front of this process), the client is the entry that many positions from the
 * right of X-Forwarded-For, which a client cannot forge because each trusted
 * proxy appends the peer address it saw. With no proxy configured the header is
 * ignored entirely.
 */
export function clientKeyFor(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxyHops: number
): string {
  const fallback = remoteAddress || "unknown";
  if (!Number.isInteger(trustedProxyHops) || trustedProxyHops < 1) return fallback;
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  if (!header) return fallback;
  const entries = header.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length < trustedProxyHops) return fallback;
  return entries[entries.length - trustedProxyHops] ?? fallback;
}

export function parseTrustedProxyHops(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) {
    throw new Error("MW_TRUSTED_PROXY_HOPS must be an integer from 0 to 5");
  }
  return parsed;
}
