# Cozy Commons Apps

For a new signed-in Cozy App, start with the [Cozy App SDK](SDK.md). The CLI defaults to a singleton SQLite Durable Object per app and scaffolds the Worker, typed client, tests and optional Remote MCP registration.

[apps.cozycommons.dev](https://apps.cozycommons.dev) is the app directory and
sign-in portal. It keeps app memberships, route visibility, and maintenance
settings in SQLite. The Apps edge Worker checks those settings before sending
authorized requests through Cloudflare Service Bindings to private Workers.
[Workout](../../projects/workout/README.md) serves
`workout.cozycommons.dev` this way and keeps each user's workout data in a
SQLite Durable Object.

## App access

Sign in with Google at the portal to see the apps you can access. Each app
host establishes its own session through the Commons sign-in flow. Contributors
and owners can access private routes by default. Owners can also open a route
to viewers or make it public. Owners manage members and routes from their app
entry in the directory. An owner or Commons admin can put a registered app
into maintenance.

The [Cozy Commons connector](../mcp/README.md) serves Workout MCP tools through
the shared Commons API. The tools call Workout through the same Apps edge
authorization path.

Declare new apps in [the manifest](../../infra/apps/edge/apps.json) and
follow [Cozy Apps architecture](COZY-APP.md) to build and ship them.
See [Apps hosting](HOSTING.md) for registry and release operations.
