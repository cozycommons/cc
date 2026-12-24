# Cozy Remote (`remote.cozycommons.dev`)

Lightweight authenticated browser console gateway for private Tailscale
machines (starting with KVM/noVNC consoles).

## Architecture

- **Zero external dependencies:** Stdlib-only Python 3.12 `asyncio` HTTP +
  WebSocket reverse proxy designed for the compact `cozy-vps` footprint
  (`docs/vps-resource-defaults.md`).
- **Per-machine allowlists:** Every machine in `REMOTE_MACHINES` requires an
  explicit `allowed_emails` and/or `allowed_user_ids` allowlist. When both are
  set, the signed-in user must match both. Misconfigured or open machines fail
  closed at startup.
- **No service-role key:** Authenticates browsers via Commons Supabase Google
  PKCE (`/login` → `/callback`) using only the public publishable key, verifies
  confirmed non-anonymous identity via `/auth/v1/user`, refreshes expiring
  tokens server-side, and strips Cozy session cookies before proxying upstream.
- **Live revocation:** Active WebSocket console tunnels re-verify session
  validity on an interval (`SESSION_RECHECK_SECONDS`) and terminate immediately
  on sign-out or token rejection.

## Configuration

Set runtime environment variables in Coolify (never commit host IPs, personal
emails, or deployment secrets):

| Variable | Required | Description |
| --- | --- | --- |
| `REMOTE_ORIGIN` | No | Public origin (default `https://remote.cozycommons.dev`). |
| `SUPABASE_URL` | Yes | Commons Supabase project origin. |
| `SUPABASE_PUBLISHABLE_KEY` | Yes | Public Supabase publishable/anon key. |
| `REMOTE_MACHINES` | Yes | JSON array of machine entries (see below). |
| `PORT` | No | Listen port (default `8080`). |
| `SESSION_RECHECK_SECONDS` | No | Live session re-verification interval (default `30`). |

Example `REMOTE_MACHINES` value:

```json
[
  {
    "id": "aside-windows",
    "name": "Aside Windows VM",
    "description": "Windows 11 KVM VM on Home PC",
    "target": "http://<tailscale-ip>:8006",
    "allowed_emails": ["owner@example.com"],
    "allowed_user_ids": ["00000000-0000-0000-0000-000000000000"],
    "query": "autoconnect=true&resize=scale"
  }
]
```

## Deployment notes

1. Add `https://remote.cozycommons.dev/callback` to the Commons Supabase Auth
   redirect allowlist (preserving all existing entries).
2. Deploy from `cozycommons/cc` (`main`) in Coolify using
   `projects/remote/Dockerfile` on `Production VPS`, exposed on port `8080`,
   bound to `https://remote.cozycommons.dev`, with watch path
   `projects/remote/**`.
3. Ensure the target machine's Tailscale port is reachable from `Production VPS`
   and remains unbound on public interfaces.

## Local tests

```bash
python3 -m unittest discover -s projects/remote -p 'test_*.py' -v
```
