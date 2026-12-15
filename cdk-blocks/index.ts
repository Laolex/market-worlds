import { ApiNamespace } from 'aws-cdk-blocks';
import { scope, auth } from './resources.js';
import { marketMethods } from './api/markets.js';
import { investigationMethods } from './api/investigations.js';
import { experimentMethods } from './api/experiments.js';
import { collaborationMethods } from './api/collaboration.js';
import './routes.js';

// Blocks are created in ./resources.js; export only ApiNamespace instances here.

/** The app API (replaces the Express routes in src/server/index.ts). */
export const api = new ApiNamespace(scope, 'api', (context) => ({
  ...marketMethods(context),
  ...investigationMethods(context),
  ...experimentMethods(context),
  ...collaborationMethods(context),
}));

/** The sign-in state machine (getAuthState / setAuthState) for the frontend. */
export const authApi = auth.createApi();
