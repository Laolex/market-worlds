// Replaces the Yjs WebSocket server in src/server/index.ts
// (POST /api/collaboration/:worldId/ticket + ws /collaboration/:worldId).
// Lambda cannot hold WebSockets or in-memory rooms, so updates are persisted
// in Postgres (the unchanged y_updates table) and broadcast through the
// `realtime` block's `draft` namespace on channel encodeURIComponent(worldId).
//
// Yjs updates are commutative and idempotent, so the old per-document update
// queue is not needed: concurrent inserts replay to the same document state.
//
// Membership is re-checked on every loadDraftState / submitDraftUpdate call
// and on every getDraftChannel call (which is also the subscription's refresh
// endpoint). An already-open subscription of a removed member ends when
// realtime.revokeAccess(subject) is called (done here whenever a non-member
// asks for a channel or submits an update) or when its channel token expires
// (about 1 hour), instead of the old server's 5 s membership poll.
import { ApiError, sql, type BlocksContext } from 'aws-cdk-blocks';
import * as Y from 'yjs';
import { auth, db, realtime } from '../resources.js';
import { principalOf, requireWorldAccess, worldRoleForPrincipal, worldRoleForSubject } from '../world-access.js';
import {
  createSlidingWindowRateLimiter,
  isValidYjsUpdate,
  isYjsUpdateWithinLimit,
  replayYjsUpdates,
  roleCanReadDraft,
  roleCanWriteDraft,
} from '../../src/server/collaboration-security.ts';

const MAX_UPDATE_BYTES = 65_536;

// Sliding-window limiters, same limits as the old server. They are held per
// Lambda execution environment, so the effective limit is per warm instance.
const allowChannelBySubject = createSlidingWindowRateLimiter(10, 60_000);
const allowUpdate = createSlidingWindowRateLimiter(20, 1_000);

function documentIdFor(worldId: string): string {
  return `world/${worldId}/draft/shared`;
}

function channelFor(worldId: string): string {
  return encodeURIComponent(worldId);
}

async function loadDoc(worldId: string): Promise<Y.Doc> {
  const rows = await db.query<{ update_base64: string }>(
    sql`SELECT update_base64 FROM y_updates
        WHERE world_id = ${worldId} AND document_id = ${documentIdFor(worldId)}
        ORDER BY id ASC`,
  );
  const doc = new Y.Doc();
  try {
    replayYjsUpdates(
      doc,
      rows.map((row) => new Uint8Array(Buffer.from(row.update_base64, 'base64'))),
    );
    return doc;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

export function collaborationMethods(context: BlocksContext) {
  return {
    /**
     * Replaces POST /api/collaboration/:worldId/ticket. Returns a subscribe-only
     * handle for the world's draft channel, bound to the caller's subject.
     * Call it again from the subscription's `refresh` to re-check membership.
     */
    async getDraftChannel(worldId: string) {
      worldId = String(worldId);
      const user = await auth.requireAuth(context);
      const principal = principalOf(user);
      if (!allowChannelBySubject(principal.subject)) {
        throw new ApiError('rate_limited', 429);
      }
      const role = await worldRoleForPrincipal(principal, worldId);
      if (!role || !roleCanReadDraft(role)) {
        await realtime.revokeAccess(principal.subject);
        throw new ApiError('world_membership_required', 403);
      }
      return realtime.getChannel('draft', channelFor(worldId), {
        scope: 'exact',
        principal: principal.subject,
      });
    },

    /** The current draft state (replaces the initial sync over the WebSocket). */
    async loadDraftState(worldId: string) {
      worldId = String(worldId);
      await requireWorldAccess(context, worldId, 'read');
      const documentId = documentIdFor(worldId);
      const doc = await loadDoc(worldId);
      try {
        const state = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
        return { worldId, documentId, state };
      } finally {
        doc.destroy();
      }
    },

    /** Validates, persists and broadcasts one binary Yjs update (base64). */
    async submitDraftUpdate(worldId: string, updateBase64: string) {
      worldId = String(worldId);
      const user = await auth.requireAuth(context);
      const { subject } = principalOf(user);
      if (typeof updateBase64 !== 'string' || updateBase64 === '') {
        throw new ApiError('malformed_yjs_update', 400);
      }
      const bytes = new Uint8Array(Buffer.from(updateBase64, 'base64'));
      if (!isYjsUpdateWithinLimit(bytes, MAX_UPDATE_BYTES)) {
        throw new ApiError('update_too_large', 413);
      }
      if (!allowUpdate(`${worldId}:${subject}`)) {
        throw new ApiError('rate_limited', 429);
      }
      const role = await worldRoleForSubject(subject, worldId);
      if (!role || !roleCanReadDraft(role)) {
        await realtime.revokeAccess(subject);
        throw new ApiError('world_membership_required', 403);
      }
      if (!roleCanWriteDraft(role)) {
        throw new ApiError('world_write_permission_required', 403);
      }
      const doc = await loadDoc(worldId);
      try {
        if (bytes.byteLength === 0 || !isValidYjsUpdate(doc, bytes)) {
          throw new ApiError('malformed_yjs_update', 400);
        }
      } finally {
        doc.destroy();
      }
      // Re-encode so the stored and broadcast value is canonical base64.
      const canonical = Buffer.from(bytes).toString('base64');
      await db.execute(
        sql`INSERT INTO y_updates (world_id, document_id, actor_id, update_base64)
            VALUES (${worldId}, ${documentIdFor(worldId)}, ${subject}, ${canonical})`,
      );
      await realtime.publish('draft', channelFor(worldId), { update: canonical, actor: subject });
      return { ok: true as const };
    },
  };
}
