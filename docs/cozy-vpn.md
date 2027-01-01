# Cozy VPN (`vpn.cozycommons.dev`)

Design spec for exposing a home Tailscale exit node as a shared residential-IP
VPN and proxy service for Cozy Commons members and remote cloud agents, hosted
on the existing Cozy Commons OVH VPS.

Status: **HTTPS proxy implementation in [projects/vpn](../projects/vpn/README.md)**.
The sections below are the original design proposal, including future features.
The first implementation uses the dedicated dashboard at `vpn.cozycommons.dev`,
a CONNECT endpoint at `proxy.cozycommons.dev:443`, and a private Tailscale
relay on the Pi. Only verified global Commons admins can issue and use tokens.
It does not grant members access, expose the LAN, or offer SOCKS or WireGuard.

## Goals

- Provide verified Cozy Commons members with a shared residential-IP egress
  backed by an existing home Tailscale exit node.
- Support **two access modes** from a single Cozy Commons portal (`/vpn`, with
  `vpn.cozycommons.dev` redirecting or routing to it):
  1. **Cloud agents & browsers (zero-install):** Authenticated HTTPS/HTTP
     `CONNECT` and SOCKS5 proxy (`proxy.cozycommons.dev`) using revocable,
     per-device/per-agent tokens. Works in containers, serverless runners,
     Playwright/Puppeteer, `curl`, and browser proxy extensions without root,
     `NET_ADMIN`, or a local VPN client.
  2. **Personal devices (full-device VPN):** Standard WireGuard client
     (macOS, iOS, Windows, Linux, Android) provisioned via one-click `.conf`
     download and QR code from `/vpn`.
- Reuse the existing OVH VPS without routing any other VPS, Coolify, or Cozy
  Commons API traffic through the home exit node.
- Keep the home LAN and personal Tailscale devices completely unreachable from
  VPN and proxy users.

## Non-goals (v1)

- Public or anonymous access.
- Multi-region exit-node selection (the schema leaves room for an
  `exit_node_id` later, but v1 targets a single home exit node).
- Browser-in-a-browser / remote desktop (e.g., Kasm/Neko).
- TLS MITM inspection or payload logging.

## Architecture and project placement

Per [`docs/deployment.md#project-placement-policy`](deployment.md#project-placement-policy),
the control plane belongs in the shared frontend and FastAPI API, while the
data-plane gateway warrants a **separate runtime** on the existing OVH VPS.

### Component split

| Component | Placement | Responsibility |
| --- | --- | --- |
| Portal UI (`/vpn`) | Shared React frontend (`projects/commons/web/`) | Sign in via Supabase Auth, view exit-node status, mint/revoke proxy tokens, generate WireGuard configs/QR codes, copy `HTTPS_PROXY` snippets. |
| Control API (`/vpn/*`) | Shared FastAPI backend (`projects/commons/backend/vpn/`) | Enforce Commons auth & VPN grants, store hashed proxy tokens and WireGuard public keys in Supabase PostgreSQL, expose a narrow internal verification/sync endpoint for the gateway. |
| Data-plane gateway (`cozy-vpn-gateway`) | Separate container on the existing OVH VPS (Coolify service) | Terminate TLS proxy connections (`proxy.cozycommons.dev`) and WireGuard UDP tunnels, validate credentials, enforce private-IP/port/rate limits, and forward egress strictly through the home Tailscale exit node. |
| Home exit node | Existing home machine on Tailscale | Advertises exit-node capability (`autogroup:internet` only) with host firewall rules dropping LAN-bound forwarded traffic. |

### Why the data plane is a separate runtime

- **Credential & blast-radius isolation:** The shared FastAPI API holds
  `SUPABASE_SERVICE_KEY` and third-party user credentials (`docs/security.md`).
  The gateway handles untrusted proxy/tunnel traffic and must never share a
  process, environment, or privileged database key with the API.
- **Networking & lifecycle:** The gateway requires a Tailscale/`tsnet` identity,
  an optional `NET_ADMIN` / WireGuard UDP listener (Phase 2), and independent
  restart/resource limits so heavy egress traffic cannot starve the shared API.
- **No host-wide exit node on the VPS:** Setting `tailscale up --exit-node=...`
  on the OVH VPS host itself would route Coolify, the shared API, Supabase DB
  connections, and SSH through the home internet connection. Isolating the
  Tailscale tunnel inside `cozy-vpn-gateway` keeps host and Coolify networking
  untouched.

### Traffic flow

```text
Cloud Agents / Browsers (HTTPS/SOCKS5) ──┐
                                         ├──► OVH VPS: cozy-vpn-gateway ──(Tailscale)──► Home Exit Node ──► Public Internet
Personal Devices (WireGuard UDP)       ──┘          │                                                      (Residential IP)
                                                    │ internal auth/config check
                                                    ▼
                                            Shared FastAPI API (/vpn/internal/*)
                                                    │
                                                    ▼
                                            Supabase PostgreSQL (grants, token_hash, wg peers)
```

## Authentication, authorization, and credentials

### User access (`vpn_grants`)

- Authentication uses existing Supabase Auth; roles use
  `public.commons_user_roles` (`docs/commons-roles/README.md`).
- Because residential IP reputation and home upload bandwidth are shared
  resources, VPN access defaults to **opt-in / admin-granted** for `member`
  accounts (admins have access by default, and can grant/revoke member access
  from `/admin` or `/vpn`). Revoking a user's grant immediately invalidates
  their proxy tokens and WireGuard peers.

### Proxy tokens (for cloud agents and browsers)

- Users create named tokens on `/vpn` (e.g., `"modal-agent"`, `"chrome-ext"`),
  with an optional TTL (`expires_at`).
- Format: opaque random secret (`ccvpn_<random>`), displayed **once** at
  creation. Only `SHA-256(token)` (`token_hash`) and a short non-secret prefix
  for display are stored in PostgreSQL.
- Clients authenticate via standard proxy auth over TLS:
  `HTTPS_PROXY=https://cc:<token>@proxy.cozycommons.dev:8443`
  (or `socks5h://` over TLS).
- **Agent hygiene (`docs/security.md`):** Proxy tokens are scoped solely to
  residential egress—they cannot access Cozy Commons APIs or user accounts—and
  each agent/environment should receive its own short-lived, revocable token.
  Never paste a Supabase session JWT into a cloud agent.

### WireGuard peers (for personal devices)

- The `/vpn` frontend generates the Curve25519 keypair **in the browser**
  (WebCrypto / client-side JS) so the server never receives or stores the
  device's private key.
- The frontend submits only `public_key` and a device label to
  `POST /vpn/wg-peers`. The backend allocates a unique tunnel IP (e.g., from
  `10.66.0.0/24`), records the peer, and returns the gateway endpoint, server
  public key, and DNS settings so the browser can render the `.conf` download
  and QR code locally.

### Control-plane to data-plane auth

- `cozy-vpn-gateway` does **not** hold `SUPABASE_SERVICE_KEY`.
- Instead, it authenticates to a narrow internal backend endpoint (or a
  dedicated least-privilege Postgres role) using a single shared secret
  (`VPN_GATEWAY_AUTH_KEY`) to validate `token_hash` and fetch active WireGuard
  peers.
- Do not route token/grant reads through `CachedSupabaseClient` on the backend
  (`docs/security.md`); gateway-side caching should be short (e.g., 15–30 s)
  with an immediate revocation push/invalidate webhook from the backend.

## Data model (proposed)

All tables live in a dedicated migration family (or the next Commons migration
sequence) with `enable row level security` and
`revoke all ... from public, anon, authenticated` (`docs/security.md`):

- `vpn_grants`: `user_id` (PK, references `auth.users`), `enabled`, `max_tokens`,
  `max_wg_peers`, `bandwidth_limit_mbps`, `granted_by`, `updated_at`.
- `vpn_proxy_tokens`: `id`, `user_id`, `label`, `token_prefix`, `token_hash`
  (unique), `expires_at`, `revoked_at`, `last_used_at`, `created_at`.
- `vpn_wg_peers`: `id`, `user_id`, `label`, `public_key` (unique),
  `assigned_ip` (unique `inet`), `revoked_at`, `last_handshake_at`,
  `created_at`.
- `vpn_audit_events`: `id`, `actor_user_id`, `target_user_id`, `event_type`
  (`grant_enabled`, `grant_revoked`, `token_created`, `token_revoked`,
  `peer_created`, `peer_revoked`), `metadata_json`, `created_at`.

## Security and isolation guardrails

1. **Private-IP & DNS-rebinding blocklist (mandatory in gateway):**
   Before dialing any destination, `cozy-vpn-gateway` resolves the hostname and
   verifies the resolved IP is globally routable. It must reject:
   - RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`)
   - Loopback (`127.0.0.0/8`, `::1/128`)
   - Link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`)
   - Tailscale CGNAT (`100.64.0.0/10`) and IPv6 ULA (`fc00::/7`)
   - Unspecified / multicast / reserved ranges
   The dialer must connect to the already-validated IP (preventing DNS
   rebinding between check and connect).
2. **Defense-in-depth on the home exit node:**
   - Tailscale ACLs restrict the `cozy-vpn-gateway` tag (`tag:cozy-vpn-gateway`)
     to `autogroup:internet:*` only—no access to any other tailnet node or
     advertised subnet route.
   - Host firewall (`nftables`/`iptables`) on the home exit node drops
     forwarded packets from the Tailscale interface destined for local LAN
     subnets.
3. **Transport encryption & port policy:**
   - Proxy authentication is accepted **only** over TLS (never plaintext HTTP
     proxy on the public internet).
   - Proxy `CONNECT` allows `443` and `80` by default; block SMTP (`25`, `465`,
     `587`) and common abuse/P2P ports on both proxy and WireGuard paths.
4. **Abuse & bandwidth controls:**
   - Per-user concurrent connection cap, connection rate limit, and throughput
     cap to protect home upload bandwidth.
   - Metadata-only logs (token/peer ID, timestamp, bytes transferred, blocked
     reason); never log `Proxy-Authorization` headers, URL paths, or request
     bodies (`docs/security.md`).
5. **Frontend CSP & domain routing:**
   - Redirecting `vpn.cozycommons.dev` → `cozycommons.dev/vpn` avoids adding a
     new frontend origin to `CORS_EXTRA_ORIGINS` or `projects/commons/web/csp.js`
     (`docs/frontend-csp.md`). `proxy.cozycommons.dev` is a proxy endpoint only,
     not a browser origin.

## Phased delivery plan

### Phase 1 — Cloud-agent & browser proxy (MVP)

- Build `cozy-vpn-gateway` as a small Go service using `tailscale.com/tsnet`
  (embedded Tailscale client configured with the home exit node) + TLS
  HTTP `CONNECT` / SOCKS5 proxy + private-IP/DNS-rebinding dialer guard.
- Add `projects/commons/backend/vpn/` routes and migrations (`vpn_grants`, `vpn_proxy_tokens`,
  `vpn_audit_events`).
- Add `/vpn` UI in `projects/commons/web/` to mint/revoke tokens, display live exit-node
  reachability, and show copy-paste snippets for `curl`, Python/Node
  (`HTTPS_PROXY`), Playwright, and browser proxy setup.
- Deploy `cozy-vpn-gateway` as a separate Coolify service on the existing OVH
  VPS with `proxy.cozycommons.dev` DNS and Tailscale ACLs locked down to
  `autogroup:internet`.
- Verify with automated tests: revoked token rejection, private-IP / CGNAT /
  DNS-rebinding denial, blocked port denial, and residential egress IP check.

### Phase 2 — Personal devices (WireGuard)

- Add a WireGuard server inside the isolated `cozy-vpn-gateway` container (or
  sidecar network namespace) with policy routing directing WireGuard client
  traffic out through the Tailscale exit node while keeping VPS ingress/control
  traffic on the default interface.
- Add `vpn_wg_peers` table, `/vpn/wg-peers` endpoints, and in-browser
  Curve25519 keygen + QR code / `.conf` download on `/vpn`.
- Verify split/full tunnel configs on macOS and iOS WireGuard clients and confirm
  home LAN isolation from a connected WireGuard peer.

### Phase 3 — Quotas, observability, and multi-exit readiness

- Track per-user daily/monthly egress bytes and surface usage on `/vpn` and
  `/admin`.
- Add soft/hard bandwidth quotas and automatic alerts when the home exit node
  goes offline.
- Optionally support multiple community-contributed exit nodes (`exit_node_id`).

## Open questions before implementation

1. **Home ISP upload capacity:** What is the available upload bandwidth on the
   home connection, and what per-user Mbps cap makes sense by default?
2. **OVH VPS firewall / Coolify ports:** Confirm whether a dedicated UDP port
   (e.g., `51820/udp` for Phase 2 WireGuard) and TCP port (e.g., `8443/tcp` for
   TLS proxy on `proxy.cozycommons.dev`) can be exposed cleanly alongside
   Coolify's Traefik/Caddy proxy.
3. **Domain UX:** Prefer `vpn.cozycommons.dev` redirecting to
   `cozycommons.dev/vpn` (simplest auth/CSP setup) or serving the SPA directly
   on `vpn.cozycommons.dev`?
4. **Default membership policy:** Start with admin-approved allowlist
   (`vpn_grants`), or allow all verified Cozy Commons members automatically?
5. **Gateway language & packaging:** Go (`tsnet` makes Phase 1 a single static
   binary with zero kernel `NET_ADMIN` requirement) vs. a sidecar `tailscaled`
   container + off-the-shelf proxy (`gost` / `3proxy`).
