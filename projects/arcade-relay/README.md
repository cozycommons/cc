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
- `ARCADE_RELAY_ADMIN_ADDR`, `ARCADE_RELAY_ADMIN_SECRET` *(private network only, e.g. `:9443` on Docker bridge)*: Enables `POST /internal/rooms/{code}/{close,kick,start}`, `GET /internal/rooms/{code}/peers`, `GET /internal/stats` (aggregate JSON metrics with zero PII/secrets), and `GET /internal/health`.
- `ARCADE_RELAY_VERIFY_URL` *(recommended in prod, with `ARCADE_RELAY_ADMIN_SECRET`)*: FastAPI `POST /arcade/internal/relay/authorize` endpoint checked on join so bans, kicks, and closed rooms survive relay restarts.
- `ARCADE_RELAY_STATE_FILE` *(optional)*: Local JSON file persisting room/ban revocations across restarts when running standalone.
- `ARCADE_RELAY_IDLE_EXIT_SECONDS` *(default `0`)*: Leave `0` (always-on) unless fronted by a socket-activation wake unit.

## Running Tests & Benchmarks Locally

```bash
cd projects/arcade-relay
go test -race -v -count=1 ./...

# Reproducible 300-frame (5 s @ 60 Hz) WT-vs-WS Head-of-Line benchmark:
RELAY_BENCH_FRAMES=300 go test -v -count=1 -run TestWTvsWSHeadOfLineBenchmark .
```

## Benchmarks & Resource Guards

### Connection Memory Guards (UDP/QUIC & TCP/HTTP) & Rate Limits

Incoming QUIC and TCP connections are guarded before TLS/HTTP state is allocated:

- **UDP / QUIC (`quic_guard.go`):** `64` global bare/unauthenticated QUIC connections, `8` per IP, `1216` total QUIC connections (`64 * 18 + 64`), `3 s` `HandshakeIdleTimeout`, `10 s` bare-session eviction (even with QUIC PINGs), and stateless QUIC `Retry` at `16` bare global (`4` per IP).
- **TCP / HTTP (`tcp_guard.go`):** Listener-level `tcpLimitListener` caps bare TCP connections (`64` global, `8` per IP) and total TCP connections (`1216` global, `32` per IP) before TLS/HTTP parsing; authenticated WebSockets release their bare slot while keeping their total slot. `http.Server` sets `ReadHeaderTimeout = 5 s`, `ReadTimeout = 10 s`, `WriteTimeout = 10 s`, `IdleTimeout = 15 s`, and `MaxHeaderBytes = 8 KiB`, while `handleWebSocket` clears HTTP request deadlines before hijacking so open WebSockets stay alive indefinitely.
- **Reconnect storms & 9+ players behind one IP:** Players 1–8 behind one NAT address fill the `8`/IP bare cap and authenticate in ~50–150 ms, releasing all 8 bare slots while keeping their active total slots (`MaxTotalPerIP = 32`); player 9 is refused initially and connects cleanly over WebTransport on a short jittered retry (~100–300 ms) so all 9 play simultaneously.
- **Slow receivers:** a frame too large for the receiver's path is dropped and counted on `peer16`, and the receiver stays connected. On `ipv4_12` it goes over a stream instead. A stream blocked for `2 s` drops the rest of that batch, so control messages still go out between tries, and the receiver is closed with `4408` after `6 s` of blocked tries in a row.
- **Close codes:** `4409` is reserved exclusively for session replacement (`replaced by a newer connection`); `4411` = `room is full`, `4412` = `seat already in use`, `4414` = `room profile mismatch`. An open WebTransport session gets the code twice: first as a last control line (`{"t":"closed","code":4409,"reason":"..."}`, `type` in `ipv4_12`), then, when the page has hung up or after `500 ms`, as the session's close code. Chrome often loses the second one.
- **External authorize timeout:** `newAPIAuthorizer` enforces an `800 ms` HTTP timeout and a 16-slot concurrency cap (giving the browser's `1.5 s` WebTransport handshake clear headroom), and local revocations (`closedRooms`, `bannedUsers`, `kickedUsers`) reject before calling the external authorizer.
- **Per-peer datagram rate limits (`hub.go`):** Guests stay at `500 frames/s` (`burst 1000`). Hosts scale with `room.maxPlayers` at `150 frames/s` (`burst 300`) per guest (`1,050/s` at 8p, `2,250/s` at 16p, `2,550/s` at 18p) — giving ~5× headroom over Battlefront's `30 Hz × (N-1)` steady rate (`210/s` at 8p, `450/s` at 16p, plus `MAX_EXTRA_PACKETS = 8` reliable catchup bursts) and ~2.5× headroom for 60 Hz 18p Black Ops hosts. Drop counters (`rateDrops`, `ctrlRateDrops`) use a `30 s` sliding window so isolated bursts over a long match never accumulate to a kick.
- **Measured under stress** (`TestBareQUICConnectionMemoryGuardStress`, 440 concurrent bare QUIC attempts across 1 + 220 loopback IPs with 200 ms QUIC PINGs): capped at `64/64` active bare (`8` single-IP), **`55.1 MiB` peak combined RSS** (server + 220 in-process client QUIC stacks — well below the `96 MiB` container cap), active matches continue exchanging datagrams while all `64/64` slots are full, `0` active bare connections after timeout eviction, and new peers connect cleanly after recovery.

### WebTransport (UDP) vs WebSocket (TCP) at 60 Hz (30 ms RTT)

Measured via `TestWTvsWSHeadOfLineBenchmark` (`RELAY_BENCH_FRAMES=300`, 15 ms one-way / 30 ms RTT local packet proxy: real UDP packet drops on `quic-go`, conservative RFC 8985 RACK / RFC 6298 RTO segment-loss + FIFO head-of-line model on `coder/websocket`):

| Workload | Loss | Transport | Delivery | p50 | p95 | p99 | Jitter |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `peer16` 200 B | 0% | WebTransport (UDP) | 100.0% | 16.1 ms | 20.0 ms | 39.8 ms | 2.1 ms |
| `peer16` 200 B | 0% | WebSocket (TCP) | 100.0% | 15.9 ms | 35.6 ms | 128.4 ms | 9.6 ms |
| `peer16` 200 B | 2% | WebTransport (UDP) | 95.3% | 16.1 ms | 39.4 ms | 165.1 ms | 9.7 ms |
| `peer16` 200 B | 2% | WebSocket (TCP) | 100.0% | 15.9 ms | 61.3 ms | 153.3 ms | 9.1 ms |
| `peer16` 200 B | 5% | WebTransport (UDP) | 93.3% | 16.0 ms | 34.1 ms | 172.2 ms | 7.9 ms |
| `peer16` 200 B | 5% | WebSocket (TCP) | 100.0% | 16.1 ms | 201.7 ms | 284.6 ms | 18.9 ms |
| `peer16` 1202 B | 0% | WebTransport (UDP) | 100.0% | 16.2 ms | 22.2 ms | 33.3 ms | 2.0 ms |
| `peer16` 1202 B | 0% | WebSocket (TCP) | 100.0% | 16.1 ms | 25.7 ms | 41.2 ms | 2.3 ms |
| `peer16` 1202 B | 2% | WebTransport (UDP) | 96.3% | 16.2 ms | 36.4 ms | 119.9 ms | 2.7 ms |
| `peer16` 1202 B | 2% | WebSocket (TCP) | 100.0% | 16.0 ms | 60.6 ms | 61.5 ms | 4.7 ms |
| `peer16` 1202 B | 5% | WebTransport (UDP) | 96.7% | 16.2 ms | 16.9 ms | 30.4 ms | 1.0 ms |
| `peer16` 1202 B | 5% | WebSocket (TCP) | 100.0% | 16.1 ms | 61.2 ms | 80.9 ms | 6.5 ms |
| `ipv4_12` 3200 B (uni-spill) | 0% | WebTransport (UDP) | 100.0% | 16.3 ms | 28.7 ms | 46.7 ms | 3.0 ms |
| `ipv4_12` 3200 B (uni-spill) | 0% | WebSocket (TCP) | 100.0% | 16.0 ms | 21.2 ms | 79.1 ms | 4.0 ms |
| `ipv4_12` 3200 B (uni-spill) | 2% | WebTransport (UDP) | 100.0% | 16.4 ms | 52.8 ms | 87.6 ms | 7.3 ms |
| `ipv4_12` 3200 B (uni-spill) | 2% | WebSocket (TCP) | 100.0% | 16.0 ms | 44.5 ms | 61.5 ms | 4.0 ms |
| `ipv4_12` 3200 B (uni-spill) | 5% | WebTransport (UDP) | 100.0% | 16.8 ms | 102.8 ms | 212.3 ms | 15.0 ms |
| `ipv4_12` 3200 B (uni-spill) | 5% | WebSocket (TCP) | 100.0% | 16.2 ms | 61.3 ms | 61.7 ms | 9.2 ms |

On regular 60 Hz gameplay frames (`<= 1202 B`), unreliable WebTransport datagrams drop lost packets cleanly instead of stalling subsequent frames — cutting 5%-loss p95 latency from `61–202 ms` (TCP HoL) down to `16.9–34.1 ms` and jitter down to `1.0–7.9 ms`. Oversized `ipv4_12` 3200 B frames reliably spill onto independent QUIC uni-streams (`100%` delivery, unblocked `16.8 ms` median).

## Pre-Launch Checklist (Before Enabling in Production)

1. **Fresh ticket before connect & reconnect:** Because `wt2.` tickets expire after `90 s` while a game load can take minutes, game pages adopting `cozy-relay.mjs` must request a fresh ticket from the lobby right before connecting and before every reconnect (backed by `/arcade/internal/relay/authorize`).
2. **Forwarded client IPs behind a TCP/443 proxy:** If `/ws/` is fronted by an existing TCP/443 reverse proxy, every browser shares the proxy's peer IP, turning the `8` pending-unauth-per-IP cap into a global cap of 8. Configure trusted proxy forwarding or adjust the unauth per-IP cap for the proxy before enabling proxied WebSockets.
3. **Require restart-safe revocation in production:** Require either `ARCADE_RELAY_VERIFY_URL` (recommended) or `ARCADE_RELAY_STATE_FILE` at startup in production so bans, kicks, and closed rooms always survive restarts.
4. **Bare QUIC connection memory guard (Done):** Enforced via `quicConnGuard` (`64` global / `8` per-IP bare QUIC cap, `3 s` handshake timeout, `10 s` bare-session eviction, stateless QUIC Retry under load) and verified at `55.1 MiB` peak combined RSS under 440 concurrent bare QUIC attempts (well below the `96 MiB` container cap).
5. **Provisioning & real-room gate:** Before provisioning on `cozy-vps`, present ports, DNS, TLS certificate, current TCP/443 owner, container-to-container route, and a two-browser room test (covering kick, ban, and large Black Ops frames) for sign-off.
