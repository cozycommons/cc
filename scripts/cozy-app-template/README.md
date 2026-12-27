# __TITLE__

This private Cozy App uses `__SCOPE__` storage. With `singleton` (the default) the app stores all state in one SQLite Durable Object, scoping personal rows by `user.id` in action handlers. With `user` each signed-in person gets a separate SQLite Durable Object.

Edit [the actions](src/app.ts) and [the React client](frontend/main.tsx) together. After shipping, append SQL to `migrations` and preserve existing schema text. Only actions marked with `mcp` are available through Commons Remote MCP.

Run `npm run deploy:check` here to check types, run the disposable SQLite test, and build the frontend. The Worker expects its authenticated identity from the Apps edge.

From the repository root, register a local-only project once with `npm run cozy:create -- __SLUG__ --register --owner <UUID>`. For a registered project, refresh Remote MCP metadata after changes with `npm run cozy:sync -- __SLUG__`. Before or after registration, exercise browser flows with `node scripts/verify-cozy-app.mjs __SLUG__`.

See the [Cozy Apps guide](../../docs/apps/SDK.md) for deployment and access policy.
