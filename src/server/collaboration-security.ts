import crypto from "node:crypto";
import * as Y from "yjs";

export type CollaborationPrincipal = {
  subject: string;
  displayName: string;
};

export type WorldRole =
  | "owner"
  | "editor"
  | "experimenter"
  | "viewer"
  | "agent";

export type DocumentPermission = "read" | "write" | "publish";

const DRAFT_READ_ROLES: readonly WorldRole[] = [
  "owner",
  "editor",
  "experimenter",
  "viewer",
  "agent"
];
const DRAFT_WRITE_ROLES: readonly WorldRole[] = [
  "owner",
  "editor",
  "experimenter",
  "agent"
];

export function roleCanReadDraft(role: WorldRole | null): boolean {
  return role !== null && DRAFT_READ_ROLES.includes(role);
}

export function roleCanWriteDraft(role: WorldRole | null): boolean {
  return role !== null && DRAFT_WRITE_ROLES.includes(role);
}

const TICKET_SWEEP_THRESHOLD = 1_000;
export class WebSocketTicketStore {
  private readonly tickets = new Map<string, {
    subject: string;
    worldId: string;
    documentId: string;
    expiresAt: number;
  }>();

  issue(
    principal: CollaborationPrincipal,
    worldId: string,
    documentId: string,
    ttlMs = 30_000,
    nowMs = Date.now()
  ): { ticket: string; expiresAt: number } {
    // Tickets are otherwise only removed when presented, so unused ones would
    // accumulate. Sweep expired entries once the store is large.
    if (this.tickets.size > TICKET_SWEEP_THRESHOLD) this.sweepExpired(nowMs);
    const ticket = crypto.randomBytes(32).toString("base64url");
    const hash = crypto.createHash("sha256").update(ticket).digest("hex");
    const expiresAt = nowMs + ttlMs;
    this.tickets.set(hash, {
      subject: principal.subject,
      worldId,
      documentId,
      expiresAt
    });
    return { ticket, expiresAt };
  }

  consume(
    ticket: string,
    worldId: string,
    documentId: string,
    nowMs = Date.now()
  ):
    | { subject: string }
    | null {
    const hash = crypto.createHash("sha256").update(ticket).digest("hex");
    const stored = this.tickets.get(hash);
    if (!stored) return null;
    if (nowMs >= stored.expiresAt) {
      this.tickets.delete(hash);
      return null;
    }
    if (stored.worldId !== worldId || stored.documentId !== documentId) return null;
    this.tickets.delete(hash);
    return { subject: stored.subject };
  }

  sweepExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [hash, stored] of this.tickets) {
      if (nowMs >= stored.expiresAt) {
        this.tickets.delete(hash);
        removed += 1;
      }
    }
    return removed;
  }
  size(): number {
    return this.tickets.size;
  }
}

export function consumeWebSocketTicketMessage(
  message: string,
  ticketStore: WebSocketTicketStore,
  worldId: string,
  documentId: string,
  nowMs = Date.now()
): { subject: string } | null {
  try {
    const parsed: unknown = JSON.parse(message);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("type" in parsed) ||
      parsed.type !== "authenticate" ||
      !("ticket" in parsed) ||
      typeof parsed.ticket !== "string"
    ) return null;
    return ticketStore.consume(parsed.ticket, worldId, documentId, nowMs);
  } catch {
    return null;
  }
}

export function createDocumentUpdateQueue() {
  const queues = new Map<string, Promise<void>>();
  return function enqueue<T>(documentId: string, processUpdate: () => Promise<T>): Promise<T> {
    const previous = queues.get(documentId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(processUpdate);
    const settled = result.then(() => undefined, () => undefined);
    queues.set(documentId, settled);
    void settled.then(() => {
      if (queues.get(documentId) === settled) queues.delete(documentId);
    });
    return result;
  };
}

export async function persistApplyBroadcast<T>(
  update: T,
  persist: (update: T) => Promise<void>,
  apply: (update: T) => void,
  broadcast: (update: T) => void
): Promise<void> {
  await persist(update);
  apply(update);
  broadcast(update);
}

export function replayYjsUpdates(
  doc: Y.Doc,
  updates: readonly Uint8Array[]
): void {
  for (const update of updates) Y.applyUpdate(doc, update);
}

export function isValidYjsUpdate(doc: Y.Doc, update: Uint8Array): boolean {
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(candidate, update);
    return true;
  } catch {
    return false;
  } finally {
    candidate.destroy();
  }
}

export function isYjsUpdateWithinLimit(update: Uint8Array, maxBytes = 65_536): boolean {
  return update.byteLength <= maxBytes;
}

// Above this many tracked keys, expired entries are swept so a flood of distinct
// keys (for example many client addresses) cannot grow the map without bound.
const LIMITER_SWEEP_THRESHOLD = 5_000;
export function createSlidingWindowRateLimiter(limit: number, windowMs: number) {
  const windows = new Map<string, number[]>();
  return function allow(key: string, nowMs = Date.now()): boolean {
    if (windows.size > LIMITER_SWEEP_THRESHOLD) {
      for (const [existingKey, stamps] of windows) {
        if (!stamps.some((timestamp) => nowMs - timestamp < windowMs)) windows.delete(existingKey);
      }
    }
    const recent = (windows.get(key) ?? []).filter((timestamp) => nowMs - timestamp < windowMs);
    if (recent.length >= limit) {
      windows.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    windows.set(key, recent);
    return true;
  };
}
