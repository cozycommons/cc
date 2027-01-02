# Cozy VPS & Container Resource Defaults

`cozy-vps` runs on a compact host shared across Cozy Commons, Coolify, and game/compute services. Every new Cozy App, shared backend module, or VPS container should adopt these defaults from day one so features stay fast, elastic, and low-footprint without requiring later cleanup.

## 1. Choose the lowest-footprint runtime first

Follow the placement order before adding any new container on `cozy-vps`:

1. **Zero-VPS Cozy App (default for standalone apps):** Cloudflare Worker + SQLite Durable Object behind `infra/apps/edge/` (`0 MB` VPS RAM, `0 MB` VPS disk). See `docs/apps/COZY-APP.md`.
2. **Shared Commons API module (`projects/commons/backend/`):** For cross-user Postgres/OAuth features, reuse the shared FastAPI process instead of spinning up a separate container. Lazy-import heavy optional packages inside the route/helper that uses them, and reuse the shared service-role Supabase client pool in `main.py`.
3. **Scale-to-zero VPS container (default for game servers & sporadic services):** When a workload needs native binaries, UDP/custom protocols, or dedicated state, keep the container stopped by default (`--restart=no`, `0%` CPU / `0 MiB` RAM idle) and wake it on demand via a zero-RAM `systemd.socket` helper + idle-stop timer (see `projects/commons/backend/arcade/halo_rooms.py` and `cozy-halo-wake.socket`, ~4s cold wake). Web apps behind Traefik, with or without a database, use [`cozy-hibernate`](scale-to-zero.md) instead of writing their own.
4. **Always-on VPS container (last resort):** Only when traffic is continuous and cold-start latency is unacceptable. Document the concrete justification in the project's docs.

## 2. Container image defaults (keep disk lean)

- **Multi-stage builds always:** Never ship compilers, Node build toolchains, `git`, or package caches in the runtime image.
- **Minimal runtime bases:**
  - **Go / Rust / C / C++:** Strip binaries (`strip --strip-unneeded`) and ship `FROM scratch` (distroless) copying only required shared libraries and CA certs (e.g., `opence-server` dropped from `254 MB` → `60.5 MB`).
  - **Node.js (pure JS/ESM):** Use `node:24-alpine` instead of `bookworm-slim` (`~200 MB` smaller) and run `npm ci --omit=dev --ignore-scripts && npm cache clean --force`.
  - **Python:** Use `python:3.12-slim`, set `PIP_NO_CACHE_DIR=1` and `PYTHONDONTWRITEBYTECODE=1`, and strip runtime bloat in the same install layer (`pip`, `pytest`, `_pytest`, `site-packages/*/tests`, `__pycache__`, `/usr/share/doc/*`, `/usr/share/man/*`, and `/app/tests`).
- **Build heavy images off-VPS:** Never compile C/C++/Rust/ML toolchains directly on `cozy-vps` (builds leave multi-GB BuildKit caches and spike swap). Build in GitHub Actions and publish slim runtime images to GHCR (`ghcr.io/cozycommons/<name>`).

## 3. Runtime memory & allocator defaults

- **Python containers:**
  ```dockerfile
  ENV PYTHONUNBUFFERED=1 \
      PYTHONDONTWRITEBYTECODE=1 \
      PIP_NO_CACHE_DIR=1 \
      MALLOC_ARENA_MAX=2 \
      MALLOC_TRIM_THRESHOLD_=65536
  ```
  - `MALLOC_ARENA_MAX=2` prevents glibc multi-thread arena bloat in FastAPI/uvicorn threadpools.
  - `MALLOC_TRIM_THRESHOLD_=65536` returns freed pages at the top of the heap to the OS. Pages freed below a live block need `malloc_trim(0)`, and httpx response bodies wait for a garbage collection: the shared API does both every 5 minutes (`memory_upkeep.py`).
  - Lazy-import heavy optional dependencies (`pglast`, `psycopg`, `PIL`, `scipy`, etc.) inside the functions that use them rather than at module import time.
  - Share one underlying HTTP/DB client pool per role instead of instantiating duplicate clients per feature module.
- **Node.js containers:** Set `NODE_OPTIONS="--max-old-space-size=96"` (or `128` for heavier apps) so V8 collects garbage proactively instead of retaining oversized idle heaps.
- **PHP/FPM control-plane services:** Use `pm = ondemand` with low spare caps (`PHP_FPM_PM_MAX_SPARE_SERVERS=2`) rather than static/large dynamic pools.

## 4. Elasticity & cgroup v2 QoS prioritization

On `cozy-vps`, containers should burst freely when the host is idle while strictly protecting interactive latency under load ([`cozy-qos-apply.sh`](../scripts/cozy-qos-apply.sh), installed in `/usr/local/sbin`):

| Tier | Workload examples | CPU shares | Memory policy |
| --- | --- | ---: | --- |
| **Tier 0 — Real-Time / Interactive** | `coolify-proxy`, `backend`, `frontend`, `cozy-halo-server` and `cozy-mcbeta-server` (when awake), `cc-apps-hosted-proxy` | `2048` | Protected `memory.low` floor (`16–64 MiB`) + elastic burst |
| **Tier 1 — Elastic Batch / Secondary** | `Crowdset`, `Compute`, `chat-*`, `cc-apps-hosted-manager` | `256` | Soft throttle `memory.high` (`128 MiB–1 GiB`) so cold pages smoothly compress into `zram0` before hitting hard limits |
| **Tier 2 — Control Plane & Builders** | `coolify`, `coolify-db`, `coolify-redis`, `coolify-sentinel`, `coolify-log-drain` | `256` | Soft throttle `memory.high` (`64–384 MiB`) so background jobs never add latency to live traffic |

The script matches container names and the `coolify.resourceName` or `coolify.name` label,
so a redeploy or a new app UUID keeps its tier. It lists containers without a tier and leaves
them alone. It also raises `memory.low` on the parent slice to the sum of the container floors,
because the kernel ignores a child's floor above its parent's. To add or move a workload, edit the two
`profile_for_` functions, then preview with `sudo cozy-qos-apply.sh --dry-run`.

A new container starts without its tier. `cozy-ghcr-deploy` runs the script after each healthy
deploy, and only warns if that fails. To cover restarts and every other kind of deploy, keep
this entry in the maintenance cron file. A host that already runs `cozy-qos.timer` does not need it.

```cron
*/5 * * * * root /usr/local/sbin/cozy-qos-apply.sh --apply
```

Update the installed script together with `cozy-ghcr-deploy`: copies from before `--apply` was
added reject the flag with exit code 2.

Hard limits are separate. `cozy-env configure-limits <app>` sets them from the Dockerfile
path, or from the image name for GHCR apps:

| GHCR image | Memory | CPUs | Images kept |
| --- | ---: | ---: | ---: |
| `commons-web` | `256m` | `1` | 2 |
| `commons-compute` | `512m` | `1` | 2 |
| `commons-crowdset` | `2g` | `2` | 2 |
| `commons-backend` | unchanged | unchanged | 2 |

## 5. Disk, storage & host hygiene defaults

- **Never duplicate large media into container layers:** Do not `docker cp` large assets into writable container layers. Use read-only/shared host bind mounts (`/var/tmp/cozy-arcade-ephemeral`) or [Cozy Fridge](cozy-fridge/PRODUCT.md) with bounded TTL + LRU eviction (`projects/commons/backend/arcade/ephemeral_cache.py`).
- **Cozy Fridge before any bucket:** Large files live in the owner's Fridge, not in R2, S3 or on this disk. The rule and its exceptions are in `AGENTS.md` under "Storage: Cozy Fridge first".
- **Bound local backups and uploads:** Any volume storing backups or user media on `cozy-vps` must define a retention count or byte cap and offload cold data off-VPS.
- **Host guardrails enforced on `cozy-vps`:**
  - Global Docker log rotation (`/etc/docker/daemon.json`: `max-size: 10m`, `max-file: 2`).
  - Systemd journald cap (`SystemMaxUse=50M`, `MaxRetentionSec=7day`).
  - `zstd` `zram0` (`1.5 GiB`, priority `100`) ahead of a minimal `512 MB` emergency `/swapfile` (priority `-1`).
  - Hourly [release cleanup](../scripts/vps_disk.py) keeps container references,
    one prior release per managed repository, and newer builds in flight.
    It covers source-built Coolify images and the `sha-` tags of the four
    `ghcr.io/cozycommons/commons-*` images. It counts distinct image IDs, so
    several tags on one image never use up the rollback slot. It never removes
    `main` or any other tag.
    BuildKit targets 8 GiB of private cache. Shared and busy layers can
    push the reported total higher. Never combine this with an unconditional
    weekly image prune, which deletes rollback releases.
  - Every five minutes `--guard` logs root and Fridge filesystem usage, host
    available memory, and unhealthy containers. Root warns at 70% and alerts at
    80%. Fridge warns at 85% and alerts at 95% or on a missing mount. Memory
    warns below 2 GiB and alerts below 1 GiB. When `/etc/cozy-alerts/ntfy-topic`
    (root-only mode `0600`) is present, critical conditions and recoveries also
    dispatch external alerts with a one-hour re-alert cooldown. An alert clears
    after two healthy checks in a row, so a value near its limit does not flap.
    Coolify service UUIDs are removed from container names in external alerts.
  - Hourly `--apply` also caps local Coolify database dumps to the newest 14
    files without inspecting their contents, and daily `cozy-verify-backups`
    (06:40 UTC) verifies backup freshness and runs non-destructive SQLite/volume
    restore drills while keeping 7 rolling Compute snapshots.
  - Keep Coolify's server `force_docker_cleanup` set to `false` (threshold 80%)
    so Coolify does not wipe BuildKit's 8 GiB warm cache at midnight.
  - Below 20 GiB free or at 80% root usage, both jobs lower the BuildKit
    target to 2 GiB. The guard only trims disposable build cache. If the
    alert persists, inspect volumes and logs before taking further action.
    The target cannot guarantee free space when busy layers or persistent
    data account for the pressure.

Install the script as root-owned `/usr/local/sbin/cozy-disk` and run it with
`python3` without flags for a preview. The maintenance cron file uses these
entries alongside existing host metrics and journal maintenance.

```cron
*/5 * * * * root flock -n /run/cozy-disk.lock timeout 4m python3 /usr/local/sbin/cozy-disk --guard
12 * * * * root flock -n /run/cozy-disk.lock timeout 40m python3 /usr/local/sbin/cozy-disk --apply 2>&1 | logger -t cozy-disk-cleanup
```

#### Small hosts: `--profile nano`

The limits above are the `standard` profile, which is the default. On a host with about 2 GiB
of RAM and a 25 GiB disk they alert all the time, so use `nano` there:

| Limit | `standard` | `nano` | Override |
| --- | ---: | ---: | --- |
| Free root space that counts as pressure | 20 GiB | 4 GiB | `VPS_DISK_PRESSURE_GB` |
| Root usage: warn / alert and pressure | 70% / 80% | 75% / 85% | none |
| Available memory: warn | 2 GiB | 512 MiB | `VPS_MEM_WARN_MB` |
| Available memory: alert | 1 GiB | 256 MiB | `VPS_MEM_CRIT_MB` |
| BuildKit cache kept by `--apply` | 8 GiB | 1 GiB | `VPS_BUILDKIT_KEEP_GB` |
| BuildKit cache kept under pressure | 2 GiB | 1 GiB | never above the row before |

Pass `--profile nano`, or set `VPS_PROFILE=nano`. The flag wins over the variable, and the
override variables win over both. Values are whole numbers of at least 1, and an empty variable
counts as unset. A bad value stops the run with exit code 2. Fridge limits do not change.

Cron does not read your shell profile, so set the variable at the top of the maintenance cron
file, or add the flag to both `cozy-disk` entries:

```cron
VPS_PROFILE=nano
```

`vps-health.sh` prints these limits in its live headings. It reads `VPS_PROFILE`,
`VPS_MEM_WARN_MB` and `VPS_DISK_PRESSURE_GB`, for example `VPS_PROFILE=nano ./vps-health.sh`.

Inspect `journalctl -t cozy-disk -t cozy-disk-cleanup`, `df -h /` and
`docker system df` together. Cache and images can share bytes.

### Usage samples

Install [`vps-metrics-log.sh`](../scripts/vps-metrics-log.sh) as root-owned
`/usr/local/sbin/vps-metrics-log`, and replace the existing metrics cron entry so
only one logger writes the file:

```cron
*/5 * * * * root flock -n /run/vps-metrics.lock timeout 2m /usr/local/sbin/vps-metrics-log
```

It appends to `/var/log/vps-metrics.csv` with the columns
`ts,kind,name,cpu_pct,mem_mib,pids`. Container rows use kind `ctr`. The
`host,system` row holds `avail`, `swap`, `root`, `root_avail`, `fridge` and
`fridge_avail` in `mem_mib` as `key=value` pairs, and leaves out the Fridge pairs
when the cache is not mounted. At 42,000 lines it keeps the newest 40,000. Read the
trends with `vps-health.sh --trend`, which hides small past containers unless you add `--all`.
