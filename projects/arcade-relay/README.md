# Cozy Arcade WebTransport + WebSocket Relay (`projects/arcade-relay/`)

Single static Go sidecar serving unreliable **WebTransport datagrams** (HTTP/3 over UDP/443) and **WebSocket** fallback (TCP/443) inside the **same room map**, so mixed-browser lobbies (e.g., Chrome on WebTransport + Safari or UDP-blocked networks on WebSocket) play in the same room seamlessly.

## Placement & Resource Tradeoffs (`docs/deployment.md`, `docs/vps-resource-defaults.md`)

- **Why a separate Go sidecar instead of the shared FastAPI API or a Cloudflare Worker:**
  - Cloudflare Workers cannot act as a raw stateful UDP/WebTransport game room router across mixed QUIC datagram + WebSocket clients without paying per-message Durable Object costs at 60 Hz.
  - Python/FastAPI (`uvicorn`) only serves TCP WebSockets (no HTTP/3 unreliable datagrams), causing TCP head-of-line blocking on packet loss.
  - One stripped Go binary (`FROM scratch`, ~9 MB image) using `quic-go/webtransport-go` (MIT) and `coder/websocket` (ISC) serves **BO1 (`ipv4_12`)**, **OpenBF (`peer16`)**, and **MW3 (`peer16`)** with ~6–10 MiB idle RSS and ~14–22 MiB active RSS.
  - **Halo CE stays on its native OpenCE WebRTC DataChannel** (already unreliable UDP over dedicated server) — do not route Halo through this relay.
- **VPS footprint & lifecycle:** Default is always-on (`ARCADE_RELAY_IDLE_EXIT_SECONDS=0`, ~6–10 MiB idle RSS) so there is no unbacked idle exit; if a `systemd.socket` wake unit is later provisioned, set `ARCADE_RELAY_IDLE_EXIT_SECONDS=600` to scale to 0 MiB idle. Active Tier 0 cgroup budget: `CPUWeight=2048`, `memory.low=16M`, `memory.high=64M`, `memory.max=96M`, `pids-limit=128`, read-only rootfs, non-root UID `65532`, `cap_drop=ALL`.
- **Container-to-container route:** FastAPI runs in its own Coolify container, so `127.0.0.1` inside the API container does not reach the relay. Connect the API and relay over a shared private Docker network (e.g. `ARCADE_RELAY_ADMIN_URL=http://cozy-arcade-relay:9443`, `ARCADE_RELAY_VERIFY_URL=http://cozy-commons-api:8000/arcade/internal/relay/authorize`) authenticated with `ARCADE_RELAY_ADMIN_SECRET`.
- **DNS, TLS, and Ports:** Point a **DNS-only** (unproxied) hostname such as `relay.cozycommons.dev` at the VPS with a real Let's Encrypt certificate. Verify what already owns TCP/443 on `cozy-vps` (e.g. Coolify's reverse proxy) before provisioning: either front `/ws/` through the existing TCP/443 proxy while keeping UDP/443 direct for HTTP/3 WebTransport, or bind a dedicated port/IP.

## Framing Profiles

| Profile | Games | Wire Header | Topology & Server Stamping | Oversized Handling |
| --- | --- | --- | --- | --- |
| `peer16` | OpenBF, MW3 | 2-byte BE `peer_id` + payload (`<= 1200 B`) | Star (`guests -> host 0` only; server stamps sender `peer_id`) | Fragmented <= MTU |
| `ipv4_12` | BO1 Zombies / MP | 12-byte BE `[src_ip:u32, dst_ip:u32, src_port:u16, dst_port:u16]` + payload (`<= 4096 B`) | Mesh + `255.255.255.255` / `10.36.0.255` broadcast; server stamps `src_ip` (`10.36.0.x`) | Frames > QUIC `maxDatagramSize` spill onto fire-and-forget uni-streams (`[u16 BE len][frame]`) |

## Environment Variables

- `ARCADE_RELAY_TICKET_SECRET` *(required, >=16 chars)*: Dedicated HMAC secret shared ONLY with FastAPI room minting. Never pass `SUPABASE_SERVICE_KEY` or `*_CREDENTIALS_KEY` to this container. Tickets are short-lived (`90 s` default, `5 min` max).
- `ARCADE_RELAY_ALLOWED_ORIGINS` *(required CSV)*: Explicit `Origin` allowlist (e.g. `https://play.cozycommons.dev,https://cozycommons.dev`). The relay fails closed on startup if empty.
- `ARCADE_RELAY_TLS_CERT`, `ARCADE_RELAY_TLS_KEY` *(required)*: PEM cert and private key paths.
- `ARCADE_RELAY_ADDR` *(default `:443`)*: Bind address for both UDP/HTTP3 WebTransport and TCP WebSocket.
- `ARCADE_RELAY_ADMIN_ADDR`, `ARCADE_RELAY_ADMIN_SECRET` *(private network only, e.g. `:9443` on Docker bridge)*: Enables `POST /internal/rooms/{code}/{close,kick,start}`, `GET /internal/rooms/{code}/peers`, and `GET /internal/health`.
- `ARCADE_RELAY_VERIFY_URL` *(recommended in prod, with `ARCADE_RELAY_ADMIN_SECRET`)*: FastAPI `POST /arcade/internal/relay/authorize` endpoint checked on join so bans, kicks, and closed rooms survive relay restarts.
- `ARCADE_RELAY_STATE_FILE` *(optional)*: Local JSON file persisting room/ban revocations across restarts when running standalone.
- `ARCADE_RELAY_IDLE_EXIT_SECONDS` *(default `0`)*: Leave `0` (always-on) unless fronted by a socket-activation wake unit.

## Running Tests Locally

```bash
cd projects/arcade-relay
go test -race -v -count=1 ./...
```

## Pre-Launch Checklist (Before Enabling in Production)

1. **Fresh ticket before connect & reconnect:** Because `wt2.` tickets expire after `90 s` while a game load can take minutes, game pages adopting `cozy-relay.mjs` must request a fresh ticket from the lobby right before connecting and before every reconnect (backed by `/arcade/internal/relay/authorize`).
2. **Forwarded client IPs behind a TCP/443 proxy:** If `/ws/` is fronted by an existing TCP/443 reverse proxy, every browser shares the proxy's peer IP, turning the `8` pending-unauth-per-IP cap into a global cap of 8. Configure trusted proxy forwarding or adjust the unauth per-IP cap for the proxy before enabling proxied WebSockets.
3. **Require restart-safe revocation in production:** Require either `ARCADE_RELAY_VERIFY_URL` (recommended) or `ARCADE_RELAY_STATE_FILE` at startup in production so bans, kicks, and closed rooms always survive restarts.
4. **Measure bare QUIC connection memory:** The unauth limiter caps WebTransport/WebSocket sessions, not bare QUIC connections that never open an HTTP/3 WebTransport session. Benchmark RSS with several hundred idle QUIC connections against the 96 MiB container cap before turning the service on.
5. **Provisioning & real-room gate:** Before provisioning on `cozy-vps`, present ports, DNS, TLS certificate, current TCP/443 owner, container-to-container route, and a two-browser room test (covering kick, ban, and large Black Ops frames) for sign-off.
