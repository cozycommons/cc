# Cozy Arcade WebTransport + WebSocket Relay (`projects/arcade-relay/`)

Single static Go sidecar serving unreliable **WebTransport datagrams** (HTTP/3 over UDP/443) and **WebSocket** fallback (TCP/443) inside the **same room map**, so mixed-browser lobbies (e.g., Chrome on WebTransport + Safari or UDP-blocked networks on WebSocket) play in the same room seamlessly.

## Placement & Resource Tradeoffs (`docs/deployment.md`, `docs/vps-resource-defaults.md`)

- **Why a separate Go sidecar instead of the shared FastAPI API or a Cloudflare Worker:**
  - Cloudflare Workers cannot act as a raw stateful UDP/WebTransport game room router across mixed QUIC datagram + WebSocket clients without paying per-message Durable Object costs at 60 Hz.
  - Python/FastAPI (`uvicorn`) only serves TCP WebSockets (no HTTP/3 unreliable datagrams), causing TCP head-of-line blocking on packet loss.
  - One stripped Go binary (`FROM scratch`, ~12 MB image) using `quic-go/webtransport-go` (MIT) and `coder/websocket` (ISC) serves **BO1 (`ipv4_12`)**, **OpenBF (`peer16`)**, and **MW3 (`peer16`)** with ~14–22 MiB active RSS.
  - **Halo CE stays on its native OpenCE WebRTC DataChannel** (already unreliable UDP over dedicated server) — do not route Halo through this relay.
- **Scale-to-zero VPS defaults:** Run stopped (`--restart=no`, `0 MiB` RAM / `0%` CPU idle), wake on demand when a room opens, and set `ARCADE_RELAY_IDLE_EXIT_SECONDS=600` so the container exits cleanly 10 minutes after the last peer leaves. Active Tier 0 cgroup budget: `CPUWeight=2048`, `memory.low=16M`, `memory.high=64M`, `memory.max=96M`, `pids-limit=128`, read-only rootfs, non-root UID `65532`, `cap_drop=ALL`.
- **DNS, TLS, and Ports:** Point a **DNS-only** (unproxied) hostname such as `relay.cozycommons.dev` at the VPS with a real Let's Encrypt certificate. Check what already owns TCP/443 on `cozy-vps` (e.g. Coolify's reverse proxy) before provisioning: either bind `ARCADE_RELAY_ADDR` on a dedicated port/IP or front the WebSocket path via the existing TCP/443 proxy while keeping UDP/443 direct for HTTP/3 WebTransport.

## Framing Profiles

| Profile | Games | Wire Header | Topology & Server Stamping | Oversized Handling |
| --- | --- | --- | --- | --- |
| `peer16` | OpenBF, MW3 | 2-byte BE `peer_id` + payload (`<= 1200 B`) | Star (`guests -> host 0` only; server stamps sender `peer_id`) | Fragmented <= MTU |
| `ipv4_12` | BO1 Zombies / MP | 12-byte BE `[src_ip:u32, dst_ip:u32, src_port:u16, dst_port:u16]` + payload (`<= 4096 B`) | Mesh + `255.255.255.255` / `10.36.0.255` broadcast; server stamps `src_ip` (`10.36.0.x`) | Frames > QUIC `maxDatagramSize` spill onto fire-and-forget uni-streams (`[u16 BE len][frame]`) |

## Environment Variables

- `ARCADE_RELAY_TICKET_SECRET` *(required, >=16 chars)*: Dedicated HMAC secret shared ONLY with FastAPI room minting. Never pass `SUPABASE_SERVICE_KEY` or `*_CREDENTIALS_KEY` to this container.
- `ARCADE_RELAY_ALLOWED_ORIGINS` *(required CSV)*: Explicit `Origin` allowlist (e.g. `https://play.cozycommons.dev,https://cozycommons.dev`). The relay fails closed on startup if empty.
- `ARCADE_RELAY_TLS_CERT`, `ARCADE_RELAY_TLS_KEY` *(required)*: PEM cert and private key paths.
- `ARCADE_RELAY_ADDR` *(default `:443`)*: Bind address for both UDP/HTTP3 WebTransport and TCP WebSocket.
- `ARCADE_RELAY_ADMIN_ADDR`, `ARCADE_RELAY_ADMIN_SECRET` *(optional, loopback only e.g. `127.0.0.1:9443`)*: Enables `POST /internal/rooms/{code}/{close,kick,start}`, `GET /internal/rooms/{code}/peers`, and `GET /internal/health` for the FastAPI lobby bridge (`ARCADE_RELAY_ADMIN_URL` on the API side).
- `ARCADE_RELAY_IDLE_EXIT_SECONDS` *(default `0`)*: Seconds with 0 active peers before exiting cleanly for scale-to-zero operation.

## Running Tests Locally

```bash
cd projects/arcade-relay
go test -race -v ./...
```
