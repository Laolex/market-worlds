# Market Worlds

Market Worlds is a collaborative market-research workspace for exploring
Solana markets, recording evidence, and testing hypotheses.

## Local development

```sh
npm ci
npm run dev
```

Open the local URL printed by the development server (usually
`http://localhost:3000`). AWS Blocks supplies local backend mocks, so this flow
does not require AWS credentials or a PostgreSQL service. Local mock data is
stored in `.bb-data/`.

The local sign-in uses the built-in `dev-user` stub identity. It is only
configured for local development; sandbox previews and production use Cognito
OIDC.

## Temporary preview

Authenticate to the intended AWS account, then run:

```sh
npm run sandbox:preview
```

This deploys a disposable preview and prints its URL. Add that URL's
`/cdk-blocks/auth/callback` path and the URL itself to the Cognito app client's
allowed callback and sign-out URLs, then set the preview's
`coingecko-api-key` and `bootstrap-owner-sub` secrets as described in
[DEPLOY.md](./DEPLOY.md). When the demo is over, remove the preview with:

```sh
npm run sandbox:destroy
```

The preview uses a new database; existing local investigations and memberships
are not copied automatically.

## Access and collaboration

In deployed environments, Cognito OIDC authenticates users. The configured
`bootstrap-owner-sub` must exactly match the intended owner's Cognito `sub`.
That user becomes owner only when signing in to an empty world; a missing or
invalid setting grants no owner access. Provision other memberships explicitly.

World membership governs access: members can read shared drafts, while owners,
editors, experimenters, and agents can write; viewers are read-only. Other
canonical write routes also require an appropriate non-viewer role.

See [DEPLOY.md](./DEPLOY.md) for the production deployment and migration
details.
