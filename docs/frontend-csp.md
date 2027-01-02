# Frontend Content Security Policy

The shared nginx frontend enforces CSP immediately. Production route loads and
synthetic credential/OAuth flows are checked under nginx before opening the PR;
Report-Only would leave password exfiltration channels open. This policy applies
to `projects/commons/web/Dockerfile`, not the separate Crowdset Python static-file server or
the legacy `jasonkeung.com` deployment.

## Production origin inventory

The inventory comes from the shipped React sources, imported design CSS, and
backend response contracts. Deployment-specific hosts come from build arguments,
not a wildcard Supabase project or an independent runtime allowlist.

| Resource | Destination and reason |
| --- | --- |
| Scripts, lazy chunks, icons, design assets, manifests | Same origin, Vite bundles and `public/`. No CDN scripts, inline scripts or eval. Only the Arcade document permits a same-origin worker, for Practice hints and the Battle Practice opponent. The hints worker's own script, `/assets/practice-worker-*.js`, is served with a policy that adds `'wasm-unsafe-eval'` and allows nothing but this origin. No document may compile WebAssembly. |
| Shared API and analytics | `VITE_API_URL`, including `/track/events` and `/track/pageview`. Analytics has no external collector. |
| Supabase | `VITE_SUPABASE_URL` under `/auth/v1/`, `/rest/v1/`, `/storage/v1/`; corresponding `wss:` origin under `/realtime/v1/`. Supabase JS owns the auth, REST and storage clients; the build leaves out its unused realtime client (`src/supabaseRealtimeOff.js`). |
| Fonts | Google CSS at `https://fonts.googleapis.com/css2`, files at `https://fonts.gstatic.com/s/`. Dice, Floor Planner and Dice design CSS import these. Credential pages use local/system fonts. |
| Images | Same origin, data URLs for CSS grain/embedded logos, blob URLs for image processing and scan textures, Supabase storage, Google account photos (`lh3.googleusercontent.com`), ESPN (`a.espncdn.com`, `g.espncdn.com`), user-provided HTTPS avatars and Venmo photos. General pages retain `https:` images because profile APIs accept arbitrary image hosts. |
| Perf events | Optional `VITE_PERF_INGEST_URL`, that exact path, on ordinary, Arcade, Canvas and Dice documents. Never on the credential and `/fridge` documents: their events wait in `localStorage` for the next page. |
| Fantasy fallback | `https://gist.githubusercontent.com/homatthew/a417a860db31c1a9e5c13b08338b7a65/raw/` when API predictions are absent. No other gist accounts are allowed. |
| Crowdset | API and media entry URLs are same origin. Remote media, thumbnail and preview responses redirect to signed R2 URLs; multipart PUTs also use signed R2 URLs. If hosted through this nginx image, set optional `VITE_CSP_CROWDSET_UPLOAD_ORIGIN` to that exact R2 account origin at build time, for connections and media playback. No R2 wildcard is allowed. Current separate Crowdset hosting does not use this nginx configuration. YouTube imports run on the server, without browser YouTube embeds. |
| Cozy Fridge content | Only on the `/fridge` document: `media-src`, `img-src` and `frame-src` (PDFs) for `/fridge/c/` on optional `VITE_FRIDGE_CONTENT_ORIGIN`, or on `VITE_API_URL` when it is unset. The ticket in the path is the credential; the page never connects there. Sites and games open the content origin in a new tab, which needs no source. |
| Arcade player | `frame-src` for `/arcade/frame` on `VITE_API_URL`, plus on optional `VITE_ARCADE_PLAYER_ORIGIN` (the credential-free player host; see `cozy-arcade.md`). The page never connects to the player origin; it only embeds it. |
| Black Ops files | `frame-src` for `/arcade/bo1/web/keep` on `VITE_API_URL`, on general pages only. A room embeds it hidden to download the map into the game page's own browser store (see `cozy-arcade.md`). |
| Modern Warfare 2 files | `frame-src` for `/arcade/mw2/web/preload` on `VITE_API_URL`, on general pages only. The lobby embeds it hidden to fill the game page's own browser cache (see `cozy-arcade.md`). |
| Battlefront files | `frame-src` for `/arcade/openbf/web/preload`, on general pages only, on `VITE_ARCADE_PLAYER_ORIGIN` or on `VITE_API_URL` when it is unset. The lobby embeds it hidden to download the map into the game page's own browser store (see `cozy-arcade.md`). |
| Floor Planner / 3D | Bundled Three.js; scan bytes from the API and archive-contained texture bytes. No remote model/CDN/decoder origins. External scan textures are already rejected by the parser. |
| OAuth and outgoing links | Google sign-in navigates to Supabase authorization, then Google; consent approves/denies via Supabase auth and navigates to its validated callback. No iframe or form POST is involved. ESPN, Venmo, connector setup and support links are ordinary navigations, not fetch destinations. |

## Credential documents

`/account` and `/oauth/consent` use a stricter policy, including case variants,
trailing slashes and encoded path segments. nginx selects using its decoded,
normalized original URI before serving `index.html`. Named SPA fallback preserves
that selection; cache headers and CSP are both retained on 200/304/error responses.

`/fantasy` has the general policy but its own document, `fantasy.html`, so changes to
the shared app cannot grow its first load. `scripts/check-bundle-size.js` gives each
document its own budget. Links from
Fantasy to another project load that project from the server. Links into Fantasy from the
shared app stay in the shared document.

Credential documents allow connections only to the exact configured API's
`/account` and `/account/` subtree, the CLI auth browser routes
(`/cli/auth/challenge`, `/cli/auth/approve`, `/cli/auth/deny`, `/cli/tokens`,
and `/cli/tokens/`; never the terminal-only `/cli/auth/start` or
`/cli/auth/poll` routes), the Cozy Fridge browser routes
(`/fridge/nodes`, `/fridge/nodes/`, `/fridge/enrollments/` and
`/fridge/settings`; never the node routes under `/fridge/node/` or
`/fridge/enroll`), and Supabase auth/storage. They omit analytics,
REST, realtime, gist, R2, external CSS/fonts, media and arbitrary HTTPS images.
Their images allow local/data/blob images, the configured Supabase storage path,
and Google account photos. Other custom profile photos render the existing
local generated avatar on these pages. Uploading a replacement still works.
Inline styles remain necessary for React layout and generated avatars.

`/fridge`, the Cozy Fridge library, is a fourth document kind with the
credential policy's base. Its connections are `/account`, `/account/`,
`/fridge/library`, `/fridge/library/`, `/fridge/cache`, `/fridge/cache/`,
`/fridge/metrics` and Supabase auth/storage; it alone adds the content path
above to `media-src`, `img-src` and `frame-src`. Arcade lists the owner's
fridge games through its general policy, which already reaches the API origin.

The React boundary reloads the document before mounting content when navigation
crosses between general and credential pages, including history navigation.
Query strings and hashes are retained. This matters because `pushState` does
not fetch a new CSP header. Leaving the credential pages reloads too, restoring
permissions needed by the destination route. `/crowdset` and `/crowd-set` are a
third document kind: production Traefik routes them to the separate Crowdset app
(which serves its own policy, including R2), so crossing into or out of them also
reloads instead of rendering Crowdset inside this nginx document. The Arcade
document likewise gets a reload boundary. The general and credential policies
still prohibit workers.

Every nginx location that sets its own headers repeats the CSP,
`X-Content-Type-Options: nosniff` and `Referrer-Policy`, because a location's
`add_header` replaces the server-level ones.

`form-action 'none'` is intentional: all legitimate forms prevent native submit
and send fetch requests. `base-uri 'none'`, `object-src 'none'`, `frame-src 'none'`
and `frame-ancestors 'none'` apply throughout. The build rejects unsafe service URL
syntax before inserting values into nginx configuration. HTTPS is required,
except explicit loopback HTTP for local tests.

## Scope and limits

CSP restricts browser resource and network sinks; it does not make a compromised
first-party bundle trustworthy. Code can still use allowed account/auth/storage
endpoints, read same-origin browser state, or navigate the top-level window.
`connect-src` does not constrain top-level navigation, and OAuth needs external
navigation. CSP also cannot distinguish allowed requests by HTTP method or body.
Server authorization, credential handling and dependency integrity remain
necessary.

Known gap: `/fantasy/connect` still collects the ESPN password (`OnboardPanel`,
posting to `/espn/onboard/login`) under the general policy. The fix is to move
that entry to `/account`, where the other linked accounts live, rather than add a
third credential tier inside the Fantasy shell. A stronger boundary against malicious first-party code would require
isolating credential entry from the main application's origin and bundles.

Build configuration changes require a rebuild so the policy and browser URLs
remain synchronized. The generated `dist/nginx.conf` is copied into nginx's
template directory and removed from the image's public asset directory.

## Local verification

Use synthetic HTTPS service names to avoid production calls. Build with
`VITE_API_URL=https://api.example.test`,
`VITE_SUPABASE_URL=https://auth.example.test`, and a placeholder publishable key.
Serve `projects/commons/web/dist` with `nginx:stable-alpine`, mounting the generated
`dist/nginx.conf` at `/etc/nginx/templates/default.conf.template` and substituting
only `$PORT`, as the Dockerfile does. Use a loopback published port, such as
`127.0.0.1:8096:80`. On Colima, keep bind-mount sources beneath `$HOME`.

Run `projects/commons/web/e2e/csp.mjs` with Node from the repository root.
`CSP_QA_URL` defaults to `http://127.0.0.1:8096` and rejects non-loopback hosts.
`CSP_QA_MODULES` can point to a temporary package.json with Playwright installed;
the harness uses the locally installed Chrome in headless mode. Results are
written to ignored `artifacts/csp/browser-results.json`.

The harness forwards synthetic HTTPS document/asset requests to actual nginx,
preserving response headers, and stubs only API/auth/image/callback responses.
Google font requests remain real. It checks all top-level routes signed out
and signed in, credential path variants, Beli submit, OAuth approve/deny,
React Link and back/forward reloads, built Three.js USDZ rendering, blob images,
and blocked network/beacon/script/eval/image/frame/form probes. It never uses
real linked-account credentials or a production API/database.

The policy follows [CSP fetch directive behavior](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy)
and [nginx header inheritance](https://nginx.org/en/docs/http/ngx_http_headers_module.html).
The explicit websocket source follows [Supabase's realtime endpoint](https://supabase.com/docs/guides/realtime/protocol).
