# Market Worlds

Greenfield implementation of the approved Market Worlds V1 architecture.

## Development

1. Copy `.env.example` to `.env` and keep `.env` private.
2. Start PostgreSQL: `docker compose up -d postgres`.
3. Run migrations: `npm run migrate`.
4. Start the app: `npm run dev`.

The frontend is served on `http://127.0.0.1:5173`. The API and collaboration
WebSocket run on `http://127.0.0.1:3001`.

## Authentication

Production mode requires OIDC:

```
OIDC_ISSUER=https://cognito-idp.us-east-1.amazonaws.com/us-east-1_JS5cNgdMH
OIDC_AUDIENCE=6jhpd9cq1diuheep4dq2vc9h3b
NODE_ENV=production
```

Local development may use an explicitly enabled header identity:

```
NODE_ENV=development
MW_ALLOW_DEV_AUTH=true
```

Run `npm run migrate` after enabling development auth to seed the `dev-user`
owner membership for the local world. Production/Cognito users are stored after
their first authenticated request. If a world has no members, the first Cognito
subject that authenticates is bootstrapped as the world owner. This bootstrap
requires no pre-existing membership and must be removed or replaced before public
self-registration is enabled.
Membership is checked from PostgreSQL on every collaboration update and periodically
for active connections; the server does not recreate a removed membership during requests.

The shared draft uses an explicit inherited ACL: world members may read;
owner, editor, experimenter, and agent members may write; viewers are read-only.
There is no per-document permission-row default or implicit grant. Other
canonical write routes continue to require a non-viewer world role.

The browser obtains a short-lived, single-use ticket over authenticated HTTP,
then sends it as the first WebSocket message; it is not placed in the URL.
Tickets and update rate limits are currently process-local, so run one server
instance for collaboration.

## Cognito browser login

The Vite app uses the Cognito authorization code flow with PKCE. Configure
`VITE_COGNITO_*` values from the public app-client details, while keeping
`OIDC_ISSUER` and `OIDC_AUDIENCE` on the API server. The audience is the Cognito
app client ID. `MW_ALLOW_DEV_AUTH=true` remains available only for local development.
