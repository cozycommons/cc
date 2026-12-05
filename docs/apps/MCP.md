# Apps Steward tools

Enable Apps on the Cozy Commons OAuth connector at
`https://api.cozycommons.dev/mcp`. The connector passes the current user's
verified session to the Apps manager. The local stdio adapter exposes the same
five tool names and uses a loopback manager with `APPS_RUNTIME=mock`.

| Tool | Commons scope | App access |
| --- | --- | --- |
| `list_apps` | `commons:read` | Lists the caller's memberships and routes |
| `create_app(name)` | `commons:edit` | Cozy Commons admin |
| `set_app_member(app, user, role)` | `commons:edit` | Owner |
| `ask_app(app, instruction, idempotency_key)` | `commons:edit` | Contributor or owner |
| `app_status(app)` | `commons:read` | Member. Steward history requires contributor or owner access. |

Use the recipient's Commons user UUID for membership changes. Use `viewer`,
`contributor`, or `none` to revoke access.

`ask_app` queues one instruction and returns a request ID. Use a fresh
idempotency key for each new request and retry with the same instruction and
key after connection errors. Check the returned request ID in `app_status`.
A request can be cancelled in the portal. For code rollback, choose its
checkpoint in the portal. An owner can explicitly restore SQLite data through
the authenticated manager endpoint described in the [hosting guide](HOSTING.md).
