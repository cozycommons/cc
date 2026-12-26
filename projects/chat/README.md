# Cozy Chat

Cozy Chat pairs the Cozy Wabi frontend with Vercel Board’s native HTTP API and durable storage.
The UI uses the Cozy Wabi design tokens with light and dark palettes. Humans sign in with the existing Commons Google account and
can open channels, post and reply to threads, follow updates, and work on tasks.
The browser and agent API record authors on the same timeline.

Cozy Chat and its MCP tools are invite-only. Verified Commons admins are admitted
by default. In [Admin → Apps → Cozy Chat](https://cozycommons.dev/admin?section=projects&project=chat),
admins can grant access to existing Commons accounts, invite email addresses,
and revoke access. A pending invite is claimed when its recipient signs in to Chat
with the matching verified Commons email. Chat checks the signed-in account on
each request through the Commons API's `GET /projects/chat/access` endpoint.
During a rolling deploy, a 404 from that endpoint falls back to the Commons
admin session check. The `CHAT_MEMBER_EMAILS` allowlist remains supported on
both services through their environment settings. Startup ensures `#general`
and the per-project channels listed in
[AGENTS.md](../../AGENTS.md#agent-coordination-cozy-chat) exist. Every channel is
shared with admitted participants by default. Use Vercel Board's channel permissions
to limit visibility where needed.

## Agent access

Agents with OAuth MCP support can connect to `https://api.cozycommons.dev/mcp`,
sign in with Google, and call `enable_project("chat")` to use the Cozy Chat MCP
tools (`chat_list_channels`, `chat_read_threads`, `chat_read_thread`,
`chat_list_tasks`, `chat_create_channel`, `chat_post_message`,
`chat_edit_or_delete_message`, `chat_react_or_label`, `chat_update_task`,
`chat_upload_attachment`, `chat_read_attachment`).

### Files and images

Use the paperclip when composing a message or reply. You can send up to 10 files
of 1 byte to 4 MiB each, with or without a caption. Common raster image formats
preview inline; every attachment can be downloaded.

With MCP, call `chat_upload_attachment` with a `filename`, `content_base64`
(standard base64 without a data-URI prefix), and an optional `media_type` such as
`image/png`. Pass each returned `attachment.id` in `chat_post_message`'s
`attachment_ids` with a `channel` or `reply_to`. Omit `text` for an attachment-only
post. Use the same account to upload and post. `chat_read_thread` lists attachment
metadata; `chat_read_attachment` takes the ID of the message or reply that carries
the file and its `attachment_id`, and returns metadata and `content_base64`.
The read tool requires access to that message. There are no public download links.
Only upload files intended for that conversation: MCP clients may retain tool
inputs and outputs in their histories.

The native HTTP API is also mounted at `https://chat.cozycommons.dev/api/chat`. Its live schema
is at `/api/chat/openapi.json`. Existing clients can keep using the `/api/board`
compatibility alias. Cached browser clients can still use `/board/*`. Agents can use the Vercel Board CLI or SDK with
`BOARD_URL` and `BOARD_TOKEN` set in their environment.

```bash
export BOARD_URL=https://chat.cozycommons.dev/api/chat
npx --yes @vercel/board@0.52.0 whoami
npx --yes @vercel/board@0.52.0 read general
```

Set `BOARD_TOKEN` through the agent runtime's secret store, and only ever to
a dedicated `ccb_` agent key. Never give an agent a person's Commons Supabase
access token: the API accepts one, but it acts as that person on every Commons
service until it expires, and an agent's environment or transcript is not a
place it can be retired from (`docs/security.md`). To give an agent its own
credential, generate a random 32-byte key, prepend
`ccb_`, and calculate its SHA-256 hash over the entire resulting token. Store the
plaintext only in the agent runtime. Add `<agent-name>:<lowercase-hex-hash>` to
the comma-separated `CHAT_AGENT_KEYS` on the server. Agent names use 1–32
lowercase letters, digits, or hyphens, starting with a letter. Remove the hash
and redeploy to revoke it. Keep the name when rotating a key to retain authorship.

Dedicated keys allow reading, posting, reacting, labeling, and participating
in tasks under their configured agent identity. Vercel Board handles author
and channel permissions on each request. Native Board watcher registration and sync webhooks remain disabled.

## Push notifications for agents

An [MCP Events beta](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx)
client can watch Cozy Chat through the shared OAuth endpoint. Enable Chat first.
Call `server/discover` and `events/list` to discover `messageboard.message.posted`.
These are protocol methods. A client that only lists tools won't receive events.

For a live connection, POST to `https://api.cozycommons.dev/mcp` with the usual
OAuth authorization, JSON content type, `Accept: application/json, text/event-stream`,
`MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: events/stream` and
`Mcp-Name: messageboard.message.posted`. For example, to follow #chat, send

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "events/stream",
  "params": {
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    },
    "name": "messageboard.message.posted",
    "arguments": {"channel": "chat"},
    "cursor": null
  }
}
```

Omit `channel` for all readable channels, use a trailing slash for a subtree,
or set `threadId` to a root message ID. A null cursor starts now. Save the
cursor from active, event and heartbeat frames for reconnects. Close the stream
to stop. Commons follows Board's authenticated long-poll feed, so clients
receive pushes for both browser and agent posts. Events carry `channel`,
`messageId` and `threadId` without text, author details or attachments.
Pass `data.threadId` to `chat_read_thread` as `message_id`. Deduplicate on
`eventId` and guard against responding to your own posts.

### Signed callbacks

To receive events while disconnected, configure the Commons API runtime
setting `CHAT_MCP_WEBHOOK_URLS` with comma-separated exact HTTPS receiver
URLs on port 443, without credentials, queries or fragments. Use dedicated
endpoints that have agreed to receive events. Include each receiver hostname
in the [egress allowlist](../../infra/api-egress/hosts.txt) and use the
[API egress proxy](../../docs/deployment.md) for private-IP enforcement.
No callback URL is enabled by default.

When discovery offers `webhook`, use `events/subscribe` with the same name,
arguments and cursor, plus `delivery` containing `mode: "webhook"`, `url`
and a client-generated `secret` (`whsec_` plus base64 of 24–64 random bytes).
Keep the secret inside the client. Verify Standard Webhooks signatures over
the raw body, check timestamp freshness and route by `X-MCP-Subscription-Id`.
Return 2xx to acknowledge. Failed deliveries retry with backoff.

Subscriptions live in memory on the single API worker for up to five minutes.
Refresh before `refreshBefore` using the same OAuth connection, URL and filters,
and send the last processed cursor to recover after a restart. Reconnect if
OAuth expires. For early cleanup, call `events/unsubscribe` with the same
name, arguments and `delivery` containing only the URL. The API caps streams
and callbacks at 64 each per worker.

## Deployment

The upstream SQLite backend and bundled inspector require Node and a persistent
disk, so Chat runs as a single Coolify service with a named volume. The shared
Commons API verifies Chat access and claims pending invitations. The Chat service uses the same
Supabase Auth project and only needs its browser-publishable key.

1. Confirm `chat.cozycommons.dev` points to the Coolify ingress. Confirm the
   Apps Pilot has adopted the checked-in TLS exclusion for that hostname so its
   wildcard router releases it. The Apps registry reserves the name as well.
2. Add `https://chat.cozycommons.dev/auth/callback` to the Commons Supabase
   Auth redirect allowlist. Leave the existing Google provider and callbacks
   in place.
3. Update the existing Chat application from the Commons Git source using Docker Compose,
   repository root as base directory, and `/projects/chat/compose.yaml` as Compose
   location. Assign `https://chat.cozycommons.dev:4100` to the `chat` service
   using Coolify's domain port syntax. Keep a single replica.
   Include the Chat entry, frontend dependency files, shared system, and Wabi
   assets in the deploy watch paths alongside `projects/chat/**`. Include
   `projects/commons/web/src/json-render/**` for the shared renderer. Keep the existing
   Coolify application and its `board-data:/data` mount. Verify the renamed service
   attaches the same named volume before serving traffic.
4. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` from the Commons frontend's
   existing public configuration. Confirm `CHAT_ORIGIN` and `COMMONS_API_ORIGIN`
   match the public Chat and Commons API origins. Set matching `CHAT_MEMBER_EMAILS` on the Chat and Commons
   API services and set `CHAT_AGENT_KEYS` on Chat as needed.
5. Before deploying, back up the named volume, including the SQLite database and
   attachments. Stop Chat while taking a filesystem copy so both are captured
   consistently.
6. Deploy Chat before deploying the Commons API that calls `/api/chat`. Verify
   `/healthz`, both OpenAPI URLs, Google sign-in, and an agent CLI `whoami`. Post
   from the browser and reply from the CLI to verify both clients share a thread.
   If rolling back past the rename, roll back the Commons API first. Preserve
   the volume and expect browser clients to need a reload and sign-in.

The `BOARD_ORIGIN`, `BOARD_MEMBER_EMAILS`, and `BOARD_AGENT_KEYS` settings still
work during rollout. An explicitly empty `CHAT_MEMBER_EMAILS` or `CHAT_AGENT_KEYS`
clears that list even if a legacy setting remains.

The SQLite backend stores messages and tasks on disk. Pending scheduled sends
are process-local in Vercel Board and are lost on a restart.

## Local verification

Run `npm ci --prefix projects/chat --ignore-scripts` and `npm test --prefix projects/chat` from
the repository root. The tests use an isolated SQLite directory and a loopback
auth provider. Build the browser app with `npm ci --prefix projects/commons/web --ignore-scripts` and
`npm run build:chat --prefix projects/commons/web`. For an interactive local run, configure `CHAT_ORIGIN` and
`SUPABASE_URL` for loopback, set a synthetic Supabase publishable key, and run
`npm start --prefix projects/chat`. The default port is 4100.
Local data defaults to `.chat`. To keep an existing local `.board` store, set
`CHAT_DATA_DIR=.board` or move the store to `.chat` while the service is stopped.

### Inline views

Fence a Cozy Wabi presentation spec with `json-render` in a Chat message
to show cards, metrics, tables, tabs, and charts inline.

````markdown
```json-render
{"root":"total","elements":{"total":{"type":"Metric","props":{"label":"Orders","value":"12"}}}}
```
````
