# Commons app edge ingress

This Worker serves explicitly listed app hosts and sends authorized requests to
private Cloudflare Workers through Service Bindings. The manager still owns the
app registry, published-route visibility, membership, and host-bound sessions.
See [the Cozy Apps architecture guide](../../../docs/apps/COZY-APP.md)
for app development and [Apps hosting](../../../docs/apps/HOSTING.md) for
manager operations.

Declare each app in [`apps.json`](apps.json) and add a matching service binding
and `custom_domain: true` hostname route in [`wrangler.jsonc`](wrangler.jsonc).
The app Worker must have no public routes, workers.dev URL, or preview URLs.
Give its package `build:frontend` and `deploy:check` scripts. [PR CI](../../../.github/workflows/ci.yml)
uses the manifest to select non-Workout apps for `cozy-apps`, which runs
`deploy:check` and a credential-free Wrangler dry run. Workout runs a
dedicated job with Playwright checks. On merge to
`main`, the [deployment workflow](../../../.github/workflows/deploy-workers.yml)
deploys selected app Workers before the ingress Worker. Cloudflare provisions
DNS and TLS for custom domains. Configure `Cozy Commons Apps Pilot` in Coolify to auto-deploy from
`main` and register the app at `apps.cozycommons.dev` from the bundled manifest on startup.
The registry preserves invited members when reconciling visibility.

Set the same random `APPS_EDGE_AUTH_SECRET` on the hosted manager process and
the edge Worker. Set the Worker copy from this directory using
`npx wrangler secret put APPS_EDGE_AUTH_SECRET`. Keep it out of `vars`. The
manager endpoint returns 404 while its copy is unset. The active route in
`wrangler.jsonc` maps `workout.cozycommons.dev/*` to the private `workout`
Worker via the `WORKOUT` binding. The edge returns 404 for `/_admin/*` before
contacting the manager or calling the app binding.

`private` admits explicitly assigned owners, contributors, and members.
`public` allows anonymous visitors with role `public` and no user ID. A verified
same-app browser session or authenticated Remote MCP request receives the
Commons user ID and defaults to `member` unless explicitly assigned a higher role.
Members can use the app and save their own data. Contributors are trusted
builders and editors. Owners have full access and manage roles. Commons admins
manage explicit assignments in `/admin` → **Cozy Apps**, with the manifest owner
retaining ownership.

A session that Supabase refuses can fall back to anonymous
access (one that could not be checked is a 503), and a live session must pass the manager's same-app check, including
for mutations and WebSockets. The edge preserves app cache policy for anonymous
public responses and enforces private, no-store caching and same-origin
isolation for authenticated responses. Remote MCP requests also receive `X-Commons-App-Caller: mcp` only when the
manager validates both the Supabase bearer token and `APPS_MANAGER_CALLER_SECRET`.
The manager receives the browser metadata needed for its existing Origin and
cross-app checks. Only platform login and session cookies travel to the manager,
and app cookies stay on the app Worker path.

Every HTML page leaves with `no-transform` in its `Cache-Control`. Without it Cloudflare
[adds its Web Analytics script](https://developers.cloudflare.com/web-analytics/faq/) to the page.
Scripts, styles and data keep their headers, so Cloudflare still compresses them.

When the manager is briefly unreachable, the edge repeats only the read-only
authorization check, up to twice and only within the first 2 seconds. The whole
check ends within 8 seconds. It never repeats an app or sign-in request. If that fails, a page visit gets a 503 page that reloads itself
every five seconds ([`src/waiting.ts`](src/waiting.ts)), and everything else gets
a plain 503.

Run `npm ci`, `npm run typecheck`, `npm test`, and
`env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npx wrangler deploy --dry-run`
from this directory.
