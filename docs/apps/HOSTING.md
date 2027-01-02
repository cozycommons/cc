# Apps hosting

The Coolify manager at `apps.cozycommons.dev` owns the registry and
authentication. The [Apps edge Worker](../../infra/apps/edge/README.md) owns
app-host ingress and relays `/_commons/*` to the manager with a shared edge
secret and the app hostname. For other paths it asks
`POST /api/internal/edge/authorize` for a decision, then sends permitted
requests to the private app Worker. Each app owns its SQLite Durable Object
data. See [Cozy Apps architecture](COZY-APP.md) for app development.

## Coolify and TLS

Use [hosted Compose](../../infra/apps/hosted/compose.yaml) in Coolify raw
Compose mode with the repository root as the project directory. Build
`manager` and `proxy`. Keep one manager process and its disabled access log
because a sign-in in progress lives in that process. The proxy waits for the manager's
loopback health check.

Set `APPS_DOMAIN=cozycommons.dev` plus the hosted Supabase origin
(`APPS_SUPABASE_URL`), its publishable key
(`APPS_SUPABASE_PUBLISHABLE_KEY`), and the official Commons OAuth client UUID
(`APPS_MCP_OAUTH_CLIENT_ID`). Allow
`https://apps.cozycommons.dev/_commons/callback` as a Supabase OAuth redirect.
Set `APPS_MANAGER_CALLER_SECRET` on both the manager and shared Commons API.
Set `APPS_EDGE_AUTH_SECRET` on both the manager and `cc-app-edge`. Store both
secrets in their deployment environments.

Only Caddy joins `APPS_PROXY_NETWORK`, which defaults to `coolify`. Traefik
passes TLS through to Caddy for the exact `apps.cozycommons.dev` SNI. Caddy
uses TLS-ALPN-01, so Traefik must pass the ACME handshake through. Keep the
proxy and manager ports unpublished. If the deployment uses Traefik's file
provider, apply the exact portal match in
[traefik-dynamic.yaml](../../infra/apps/hosted/traefik-dynamic.yaml) in place of
the equivalent Docker router definition.

Finished sign-ins are in `/state/sessions.sqlite3` and survive a restart. A sign-in
ends 14 days after its last use and 30 days after it started at the latest. The manager renews its Supabase tokens
before they expire. The tokens are sealed with a key derived from
`APPS_MANAGER_CALLER_SECRET`, so changing that secret signs everyone out of the apps.
Do not back this file up. Deleting it while the manager is stopped also signs everyone out.

The manager answers 401 or `public` only when Supabase refuses a sign-in. When Supabase
is slow or down it answers 503 within 5 seconds, and the sign-in is kept.

### One sign-in with Cozy Commons

With `APPS_PORTAL_OAUTH_CLIENT_ID` set, someone signed in on cozycommons.dev opens an app without
signing in again. The portal asks Supabase's OAuth server (PKCE, no client secret), which sends the
browser to `/oauth/consent` on cozycommons.dev. That page approves the portal by itself, and only when
the code will go to `https://apps.cozycommons.dev/_commons/callback`. Every other application still
asks. Someone who is signed out there signs in with Google on that page. The page and the manager both
refuse test accounts, which keep using their own [sign-in links](../test-accounts.md#sign-in).

- **Turn on:** in Supabase, under Authentication > OAuth Apps, add a **public** client with exactly that redirect
  address. Set its ID in the manager's environment and restart the manager. Deploy the API and the frontend first.
- **Turn off:** clear the variable and restart. The portal goes back to its own Google sign-in.
- Turning it on keeps everyone signed in. Turning it off signs out the people who came in this way, because
  the manager then refuses their tokens.
- To switch accounts, sign out on cozycommons.dev. Signing out of the portal alone signs the same person in again.
- Keep the OAuth client in Supabase while it is in use. Without it, Supabase refuses each renewal and the
  manager ends those sign-ins.
- The manager checks these tokens with Supabase's `GET /auth/v1/user`. Supabase's source calls that temporary
  for OAuth clients. If it starts answering 403, everyone who came in this way is signed out: turn the setting off.

### Native app sign-in

A native iOS shell signs in through the system's sign-in sheet, because Google refuses
web views. It uses the browser flow with one difference:

1. The app requests `/_commons/login?client=ios` (or `client=cozy-ios` for the shared iOS shell)
   on its app host and keeps the login cookie. The answer redirects to the portal, and the app
   opens that address in the sheet.
2. After sign-in the portal redirects to `sprout-signin://complete?code=<ticket>` (or
   `cozycommons-signin://complete?code=<ticket>` for `client=cozy-ios`). The ticket is random,
   works once and lasts 60 seconds.
3. The app requests `/_commons/complete?code=<ticket>` on its app host with the login cookie and
   gets the session cookie. Without the cookie that started the sign-in, the ticket is refused.

`NATIVE_CALLBACKS` and `SHELL_NATIVE_CALLBACKS` in `hosted_auth.py` list the only apps, clients
and callback addresses. Any other `client` (or any `client` on the portal host) gets a 400. The
client is stored with the server's sign-in state, so changing the portal address cannot send a
ticket anywhere else.

Preserve the named volumes `cc-apps-hosted-state`,
`cc-apps-hosted-caddy-data`, and `cc-apps-hosted-caddy-config`. Keep a
consistent SQLite backup of `/state/registry.sqlite3` before deployment.
Existing registry JSON fields and historical tables remain available for
rollback. Preserve the prior image and deployment definition until the
release is verified. For a Workout data backup, use its
[private export endpoint](../../projects/workout/README.md#import-and-backup).

## Registry operations

On startup the manager loads [the Cozy App manifest](../../infra/apps/edge/apps.json)
bundled at `/app/edge_apps.json`. It validates all entries before writing, applies
updates in one SQLite transaction, and preserves existing memberships. The
manifest sets the default route's visibility at each manager startup. Owners can
change visibility immediately from [Manage Cozy Apps](https://apps.cozycommons.dev/manage), and a lasting change to a declared
default route belongs in the manifest.

Manager API requests require a Supabase bearer token and the
`X-Commons-Apps-Caller` header. The manager validates the bearer and checks
current Commons admin access before registration. Browser portal writes use
the portal's host-bound session cookie, exact Origin, and CSRF token.

| Method and path | Access and request |
| --- | --- |
| `GET /api/apps` | Lists apps the caller belongs to. |
| `POST /api/apps` | Commons admin. Supply `name` and optional boolean `public` and `maintenance`. Registers the default route and makes the caller its owner. |
| `PATCH /api/apps/{name}` | Owner or Commons admin. Supply a boolean `maintenance`. |
| `PUT /api/apps/{name}/members/{user_id}` | Owner. Supply `role` as `owner`, `contributor`, `member`, or `none`. Use a canonical UUID. |
| `DELETE /api/apps/{name}/members/{user_id}` | Owner. Removes access. Ownership cannot be transferred through the membership endpoint. |
| `PUT /api/apps/{name}/routes/{service}` | Owner. Set `public` to allow anonymous access. It defaults to false. Omit the port for Worker routes. |
| `DELETE /api/apps/{name}/routes/{service}` | Owner. Removes the route from the registry. |

The default service for an app named `workout` maps to
`workout.cozycommons.dev`. A named service maps to
`{app}--{service}.cozycommons.dev`. The app host also requires an exact
Cloudflare route and a Service Binding configured on the edge Worker.

## Release checks

Render Compose from the repository root with
`docker compose --project-directory . -f infra/apps/hosted/compose.yaml config --quiet`.
Build both images and validate the static Caddyfile with `APPS_DOMAIN` set in
the proxy image. On release, check portal health, Google sign-in, host-bound
Workout sign-in, and Workout tools through the Commons connector. Confirm
Workout's app hostname still routes through Cloudflare and that existing
registry memberships and routes are present.

## Directory reconciliation

On startup the manager reconciles the complete bundled manifest in one SQLite transaction. Previously managed edge apps missing from that manifest are archived. Their records, membership and routes stay in the registry with an `archived_at` timestamp, excluded from active lookups. A later valid declaration restores the record after the same ownership checks. Archiving leaves Worker storage and backups intact. The legacy entries `jason-health`, `shell-eval` and `one-more` are also retired. Other independently registered entries are preserved.

The Apps root redirects to the Cozy Commons home page. The Account page links to the owner dashboard at `/manage`, which shows only apps the signed-in user owns. The dashboard checks for changes when the tab regains focus and every 90 seconds while visible, without closing open forms or discarding edits. The `/connect` agent setup remains available.
