# Commons app edge ingress

This Worker serves explicitly listed app hosts and sends authorized requests to
private Cloudflare Workers through Service Bindings. The manager still owns the
app registry, published-route visibility, membership, and host-bound sessions.
See [the Cloudflare apps architecture guide](../../../docs/apps/CLOUDFLARE.md)
for when and how to add a new app behind this ingress.

Each app needs one Service Binding in `wrangler.jsonc` and one exact hostname
entry in `src/index.ts`. Before enabling the corresponding exact Cloudflare
route, publish the hostname in the manager registry and ensure the destination
Worker has no public routes, workers.dev URL, or preview URLs.

Set the same random `APPS_EDGE_AUTH_SECRET` on the hosted manager process and
the edge Worker. Set the Worker copy from this directory using
`npx wrangler secret put APPS_EDGE_AUTH_SECRET`. Keep it out of `vars`. The
manager endpoint returns 404 while its copy is unset. The active route in
`wrangler.jsonc` maps `workout.cozycommons.dev/*` to the private `workout`
Worker via the `WORKOUT` binding. The edge returns 404 for `/_admin/*` before
contacting the manager or calling the app binding.

Private routes forward the authorized membership role and Commons user ID.
Public routes forward role `public` and omit the user ID. Authenticated Commons
Remote MCP requests also receive `X-Commons-App-Caller: mcp` only when the
manager validates both the Supabase bearer token and `APPS_MANAGER_CALLER_SECRET`.
The manager receives the browser metadata needed for its existing Origin and
cross-app checks. Only platform login and session cookies travel to the manager,
and app cookies stay on the app Worker path.

Run `npm ci`, `npm run typecheck`, `npm test`, and
`env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy --dry-run`
from this directory.
