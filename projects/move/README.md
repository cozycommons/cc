# Move

Hands-free sprint sessions with the Cozy Chefs characters: pick a distance and a goal, and the app calls each start, times it until the runner taps anywhere, counts down the rest and starts the next one. Times are hand timed.

Before sprints it asks how the runner's body feels and builds a warm-up from that ([rules](src/warmup.ts)). Pain and bone soreness rule out sprinting. Limits that are only coaching practice can be overruled by the runner. Keep each "why" note to what its linked source shows.

It is a private Cozy App with `singleton` storage, so every query must be scoped by `user.id`. Times wait in `localStorage` until the server has them, because tracks often have poor signal. The start sequence, sounds and characters come from Sprint Start and Cozy Chefs in `projects/commons/web/src`.

Edit [the actions](src/app.ts) and [the React client](frontend/main.tsx) together. After shipping, append SQL to `migrations` and preserve existing schema text. Only actions marked with `mcp` are available through Commons Remote MCP.

Run `npm run deploy:check` here to check types, run the disposable SQLite test, and build the frontend. The Worker expects its authenticated identity from the Apps edge.

From the repository root, register a local-only project once with `npm run cozy:create -- move --register --owner <UUID>`. For a registered project, refresh Remote MCP metadata after changes with `npm run cozy:sync -- move`. Before or after registration, exercise browser flows with `node scripts/verify-cozy-app.mjs move`.

See the [Cozy Apps guide](../../docs/apps/SDK.md) for deployment and access policy.
