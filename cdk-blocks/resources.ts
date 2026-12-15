// Shared blocks. Route modules import from here, never from index.ts.
//
// Query rules (db): import `sql` from 'aws-cdk-blocks' and use
// db.query / db.queryOne / db.execute / db.transaction. Every `${}` inside
// `sql` is a bind parameter; `sql` fragments do not compose (write each query
// inline). Results: bigint -> number, numeric -> string, timestamptz -> Date.
// Tables live in schema `app`; write names unqualified.
import {
  Scope,
  Database,
  DatabaseCluster,
  Auth,
  AppSetting,
  getDeploymentType,
  Realtime,
} from 'aws-cdk-blocks';
import { z } from 'zod';
import { authProviderForDeployment } from './deployment-auth.js';

export const scope = new Scope('market-world');

const cluster = new DatabaseCluster(scope, 'main', { type: 'aurora' });

export const db = new Database(scope, 'app', { cluster });

// Sign-in is solely through the existing Cognito issuer (OIDC, public PKCE
// client) in deployed environments. The stub IdP is local-development only.
export const auth = new Auth(scope, 'auth', {
  store: 'builtin',
  providers: { cognito: authProviderForDeployment(getDeploymentType()) },
  // Keeps external callers that send a Cognito access token working.
  allowBearerAuth: true,
});

// Replaces MW_BOOTSTRAP_OWNER_SUB: the Cognito `sub` allowed to become the
// first owner of an empty world (production only).
export const bootstrapOwnerSub = new AppSetting(scope, 'bootstrap-owner-sub', { secret: true });

// Replaces COINGECKO_API_KEY: the CoinGecko Pro API key (market-data
// provider). Read only at request time via providers.ts.
export const coingeckoApiKey = new AppSetting(scope, 'coingecko-api-key', { secret: true });

// Replaces the Yjs WebSocket server (ws /collaboration/:worldId): draft
// updates are persisted in y_updates and broadcast on `draft/<worldId>`.
// `update` is a base64-encoded binary Yjs update; `actor` is the author's subject.
export const realtime = new Realtime(scope, 'collab', {
  namespaces: {
    draft: Realtime.namespace(z.object({ update: z.string(), actor: z.string() })),
  },
});
