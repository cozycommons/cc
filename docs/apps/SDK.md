# Build a Cozy App with @cozy/app

Use Node 24. From the repository root, create a private local starter and run its checks.

```bash
npm run cozy:create -- books
npm --prefix projects/books run deploy:check
node scripts/verify-cozy-app.mjs books
```

The starter installs its dependencies and includes a React counter, a typed client, a SQLite Worker, tests, and WebMCP controls. The [browser harness](../../.agents/skills/verify-cozy-app/SKILL.md) needs Chrome or Chromium and Playwright installed in the app, the repo root, or Workout. It uses a disposable database and a synthetic member even before registration. A plain Wrangler session lacks identity from the edge.

Use `singleton` (default) for one SQLite database per app—scope personal rows by `user.id` in action handlers and use normal SQL joins for any shared/family features. Pass `--scope user` selectively only for strongly personal or sensitive apps (journals, health/medical logs, personal finances) that genuinely want a separate database per signed-in Commons UUID. Changing scope changes which database receives requests; plan a data migration before changing it on an existing app. For anonymous writes, custom WebSocket protocols, dedicated realtime resource DOs, or existing databases with their own lifecycle, follow the [custom Worker guide](COZY-APP.md).

## Define an action

Replace the counter in `projects/books/src/app.ts`, then update the React page and test to match.

```ts
import { action, defineApp } from '@cozy/app'
import { z } from 'zod'

export default defineApp({
  name: 'books',
  scope: 'singleton',
  schema: 'CREATE TABLE books (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL)',
  actions: {
    addBook: action({
      input: z.strictObject({ title: z.string().trim().min(1).max(300) }),
      mcp: { description: 'Add a book to my reading list', example: { title: 'Dune' } },
      run({ db, user }, { title }) {
        return db.query<{ id: string, title: string }>(
          'INSERT INTO books (id, user_id, title) VALUES (?, ?, ?) RETURNING id, title',
          crypto.randomUUID(), user.id, title,
        ).one()
      },
    }),
  },
})
```

Use a type-only import in the browser so the server implementation stays out of the frontend bundle.

```ts
import { createClient } from '@cozy/app/client'
import type app from '../src/app.ts'

const api = createClient<typeof app>()
const book = await api.addBook({ title: 'Dune' })
```

- The client posts JSON to `/api/actions/addBook`. Return JSON data. Convert cursors with `.one()` or `.toArray()`. HTTP errors become `ActionError` with a numeric `status`. Requests over 1 MiB return 413.
- The private Worker trusts identity supplied by the Apps edge. Keep direct URLs disabled. `GET /health` checks liveness and `GET /api/books/health` returns the authenticated user ID and role. All actions require a valid identity. Add `roles: ['owner', 'contributor']` to an action to restrict it to those roles, for both browser and Remote MCP calls.
- Each handler receives `user` (id and role), `caller` (browser or mcp), `db`, and the underlying Durable Object `state`. Use bound SQL parameters and `db.transaction(() => ...)` for grouped synchronous writes. An entire async handler has no implicit rollback.
- Keep the initial schema stable once used. Append ordered SQL strings to `migrations`. Each database applies pending statements in a transaction on activation. Editing or removing recorded SQL, including whitespace, fails closed. Keep the Durable Object KV key `_cozy_migrations` reserved. This keeps the migration ledger outside app SQL, including Workout’s direct SQL tools.
- The generated `src/worker.ts` exports the Worker and `AppDO`. Keep the `APP` and `ASSETS` bindings. Add custom routes around the Worker entry point when necessary and enforce access on each custom route.

## Register and expose tools

To register an existing local app, use the actual Commons owner's UUID.

```bash
npm run cozy:create -- books --register --owner "$OWNER_UUID"
```

For a new app you can instead supply `--owner "$OWNER_UUID"` on the initial create command. Registration edits the local manifest, private service binding, custom domain route and MCP files. Review and commit these changes with the project. Deployment still follows the [normal release process](HOSTING.md).

Only actions with `mcp` metadata become Remote MCP tools. Use Zod 4 object inputs with JSON Schema support. Supply a valid synthetic `example` when `{}` is invalid. Examples, names, descriptions and schemas are checked into the shared backend and may be discovered outside the app membership. Never put secrets or personal data in them. Keep the definition importable in Node 24 without bindings, credentials or side effects. Use explicit file extensions in its relative imports.

After editing exposed actions, regenerate the catalog and exact-host egress inventory.

```bash
npm run cozy:sync -- books
npm run cozy:sync -- books --check
```

Enable the project by slug on Commons MCP. Tool names use the slug with hyphens replaced by underscores followed by an underscore and the action name, e.g. `books_addBook`. All generated tools require `commons:edit`, including reads. The bridge validates the input, rejects unknown top-level properties and forwards the OAuth caller through the edge. The Worker validates again. MCP limits JSON requests and responses to 256 KiB and wraps non-object results under `result`. Check state before retrying a failed write.

## Test locally

The starter test uses `startApp()` from `@cozy/app/testing` with the app's esbuild and Miniflare installations. Use `await runtime.action('addBook', { title: 'Dune' }, user)` for a Fetch response. Pass a synthetic `{ id, role }`, omit the user for the default member, or pass `null` for anonymous. Use `runtime.request(path, init, user)` for raw HTTP and always call `await runtime.close()`.

To test the SDK itself, run `npm --prefix projects/ping ci --ignore-scripts` then `npm run cozy:test` from the repository root. This exercises the real SQLite runtime and builds a temporary registered starter.

## Keep an existing HTTP API

Ping, VITAL and Workout use the SDK with their existing URLs and object classes. Their package files declare `"cozy": { "api": "http" }` so catalog generation skips their custom APIs. VITAL and Workout retain their existing Remote MCP providers.

- Extend `sqliteObject<Env>({ schema, migrations })` from `@cozy/app/worker` for the same database, transaction and migration helpers used by actions. When adopting an existing schema, make the first migration safe to run on populated data.
- Use `publicRoutes` from `@cozy/app/http` only for intentionally public handlers. Ping and VITAL share the singleton lookup and return assets for non-API paths. These handlers do not enforce roles.
- For a private custom API, check the edge identity with `userId`, apply app-specific checks, then call `userObject(namespace, id)`. Workout additionally checks the active browser account, gates direct SQL and handles token-protected imports separately.
- Keep the original Durable Object class export, binding, namespace and object key. Changing any of these can disconnect existing data.
