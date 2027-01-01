# Agent-Safe Fleet Operations

How developer machines and coding agents inspect, deploy, and publish Cozy Commons services consistently across every workstation — **without** per-laptop admin tokens, extra MCP daemons, or host secrets in git.

> **Public repository rule:** Keep VPS IPs, SSH usernames, Coolify dashboard URLs, service UUIDs, and credentials strictly out of this repository. Discover live service UUIDs dynamically via the CLI.

---

## 1. Standard Sanctioned Interfaces

Every workstation in the fleet uses the same five interfaces:

| Surface | Standard Command | Where Credentials Live |
|---|---|---|
| **VPS Health** | `ssh cozy-vps ~/vps-health.sh --trend` | Per-machine SSH key (`~/.ssh/config` host alias `cozy-vps`) |
| **Coolify Ops** | `ssh cozy-vps coolify ...` | Single `read` + `deploy` token on `cozy-vps` (`~/.config/coolify/config.json`, `chmod 600`, bound to `http://127.0.0.1:8000`) |
| **Coolify Settings** | `ssh -t cozy-vps sudo cozy-env set <app> <KEY>` | Separate `read` + `write` token on `cozy-vps` (`/etc/cozy-env/token`, root-only) |
| **GitHub / Releases** | `gh ...` / `sdk/commons_package.py --gh-release TAG` | Local `gh` auth on each workstation |
| **Arcade Publish / Prune** | Cozy Commons MCP (`arcade_publish_github`, `arcade_prune`, `arcade_activate`) | Verified admin OAuth session |

### Why `coolify-cli` lives once on the VPS (instead of MCP or per-laptop tokens)
- **Zero laptop token sprawl:** One config file (`chmod 600`) on the VPS serves every fleet machine that already has SSH access — no per-laptop Coolify setup and one place to rotate.
- **No extra listener or daemon:** Avoids maintaining another always-on MCP process or exposing another network service.
- **Works even when reverse proxy / DNS is degraded:** The CLI talks directly to `http://127.0.0.1:8000`.

---

## 2. Coolify CLI Commands & Guardrails

```bash
# Discover live service UUIDs (never hardcode them in public docs)
ssh cozy-vps coolify app list

# Inspect application status, deployments, and logs (read-only)
ssh cozy-vps coolify app get <uuid>
ssh cozy-vps coolify app deployments list <uuid>
ssh cozy-vps coolify app logs <uuid>

# Inspect env var names only (secret values stay redacted with read+deploy token)
ssh cozy-vps coolify app env list <uuid>

# Trigger a restart or redeploy after env changes
ssh cozy-vps coolify app restart <uuid>
ssh cozy-vps coolify deploy uuid <uuid>
```

### Add or replace an application setting

`cozy-env` ([`scripts/cozy-env.py`](../scripts/cozy-env.py)) is the approved way to change a setting over SSH. Agents use it only when the owner asked for that setting to change.

```bash
ssh -t cozy-vps sudo cozy-env set backend EXAMPLE_KEY   # prompts for the value without showing it
ssh cozy-vps 'sudo cat /path/on/the/server | sudo cozy-env set backend EXAMPLE_KEY'
ssh cozy-vps sudo cozy-env list backend                 # names only
ssh cozy-vps 'sudo journalctl -t cozy-env'              # who changed which name, and when
```

- Always use `ssh -t` when typing a value. Without it your own terminal shows what you type.
- An existing setting is replaced only after a yes at the prompt, or with `--replace`.
- New settings are runtime-only and literal. Add `--build-time` only for public values that a build needs, such as `VITE_*`.
- Coolify copies a new setting to preview deployments. Replacing a setting leaves the preview copy unchanged.
- The running app keeps its old settings until it restarts. The command prints the restart to run and never runs it.
- It cannot show values, delete settings or restart apps.

### Blind migration to Coolify `shared-env` (zero UI copy/paste)
When migrating an existing Dockerfile app to a `dockerimage` app, keep `/etc/cozy-env/token`
write-only (`read` + `write`, no `read:sensitive`) and promote its runtime vars once with a
short-lived `read:sensitive` token prompted interactively over `ssh -t` (no temp file needed;
revoke the token in Coolify immediately afterward):

```bash
ssh cozy-vps 'sudo cozy-env promote-shared Compute --project "Cozy Commons" --target-app Compute-ghcr'
ssh -t cozy-vps 'sudo cozy-env promote-shared Compute --project "Cozy Commons" --target-app Compute-ghcr --apply'
```

`promote-shared` reads values in memory only, never prints or logs any value, stores them
literally in Coolify's environment `shared-env`, verifies `--target-app` lives in that
environment, and wires `KEY={{environment.KEY}}` pointers (`is_literal=true` so Docker Compose
preserves `$` in secrets) onto the target app. Use `--prefix` if two apps share a key name with
different values, and `--replace` only when intentionally overwriting an existing shared or
target key. Restart or deploy the target app after wiring so it picks up the new settings. For
all future rebuilds or cutovers, `cozy-env wire-shared` wires those pointers using only the
standing write-only token (`copy-envs` is also available for direct blind app-to-app copies).

Setup, once per server: copy the reviewed script from `main` and install it with `sudo install -m 0755 cozy-env.py /usr/local/sbin/cozy-env`. Create a Coolify API token with only `read` and `write`, then run `ssh -t cozy-vps sudo cozy-env login`. It refuses a token that can read secret values. To rotate, run `login` with a new token and delete the old one in Coolify.

The token itself can change more in Coolify than this command does, and anyone with `sudo` on the VPS can read it. The command prevents mistakes; it does not contain a stolen SSH key.

### Hard Guardrails for Agents & Operators
1. **Least-privilege Coolify token (`read` + `deploy` ONLY):**
   - Never grant `read:sensitive`, `write`, or `root` to the persistent fleet CLI token. With `read` + `deploy`, `coolify app env list` redacts secret values (`********`) so secrets cannot accidentally spill into agent transcripts.
   - Add or rotate application secrets with `cozy-env` or in the Coolify UI, and never pass secret values in shell `argv` or chat. The `cozy-env` token is for that command only: never read it, copy it or call the API with it directly.
2. **Runtime-only secrets:** Mark application runtime secrets (such as `ARCADE_GITHUB_TOKEN`) as **runtime-only** (`is_buildtime = false`) so they never enter Docker build layers or build logs.
3. **Arcade release publishing is always two-step (`dry_run=true` first):**
   - `coolify-cli` does **not** have a dry-run mode — verify the target UUID with `coolify app list` before restarting or deploying.
   - For Cozy Arcade MCP tools (`arcade_publish_github`, `arcade_prune`, `arcade_activate`), always run `dry_run=true` first and inspect the exact digest, games, or reclaimed bytes before executing with `dry_run=false`.
4. **Never inspect Coolify's internal database or dump container secret values:** Treat Coolify's Postgres DB and `APP_KEY` as off-limits to agents. When checking whether an env var is present on a container, list **key names only**.
5. **Per-machine SSH keys & passwordless SSH hardening:** Prefer one SSH key per workstation in `authorized_keys` (commented with hostname for single-machine revocation) with `PasswordAuthentication no`, 2FA enabled on Coolify admin accounts, and Coolify's raw ports (`8000`, `6001`, `6002`) blocked on the public interface by the [firewall guard](#firewall-guard-for-coolifys-raw-ports).

---

## 3. Zero-Supabase Arcade Release Flow

1. **Build and upload the verified `.tar.gz` to a GitHub Release** (from the private `cozycommons/arcade-games` repo):
   ```bash
   python sdk/commons_package.py <out-dir> ... --tar-out <archive.tar.gz> --gh-release vYYYY.MM.DD
   ```
2. **Preview and activate via Cozy Commons MCP:**
   - Preview: `arcade_publish_github(tag="vYYYY.MM.DD", asset_name="<archive.tar.gz>", sha256="<64-hex>", dry_run=True)`
   - Activate: `arcade_publish_github(..., dry_run=False)`
   - Stores only a ~250-byte `cozy-github-v1` pointer in Supabase Storage; the Commons API fetches and SHA-256-verifies the asset from GitHub on demand into its bounded local cache (`ARCADE_CACHE_DIR` if mounted, else `/tmp`, capped at `CACHED_VERSIONS = 3`).
3. **Token hygiene:** `ARCADE_GITHUB_TOKEN` is a fine-grained GitHub PAT scoped strictly to `Contents: Read` on `cozycommons/arcade-games`. Record its expiration date on a calendar so rotation happens cleanly before expiry.

## Keep release metadata out of dependency layers

Use the reviewed `cozy-env` from main after the frontend with startup version
stamping has deployed. Check the active release first. For each of `frontend`,
`backend`, `Crowdset` and `Compute`, preview the profile and review the variable
names and watch paths before applying it.

```bash
ssh cozy-vps sudo cozy-env configure-build frontend
ssh cozy-vps sudo cozy-env configure-build frontend --apply
```

The profile recognizes the four root-context Dockerfiles. It adds missing
build inputs to watch paths, preserves custom paths, disables automatic ARG
injection and supplies the commit at runtime. It clears build access on
live runtime settings except `VITE_*` and `BUILD_MODE`. It leaves preview
settings alone and never sends a replacement value. Review preview settings
separately before enabling previews. A partial update can be retried.

Check the next automatic release against its commit at the web `/version.json`,
both HTML `cozy-build` tags and the API health endpoint. Compare each service
with its own deployment. An unrelated merge need not advance every service.
Check for cached dependency installs on the next source-only change. A rollback
to the old frontend needs the build-time commit setting restored first.

### Deploy a published image

[`scripts/ghcr-deploy.py`](../scripts/ghcr-deploy.py) deploys `backend`, `frontend`,
`Compute` or `Crowdset` from GHCR. Install it on the VPS as `/usr/local/bin/cozy-ghcr-deploy`,
the name `cozy-ghcr-sync` calls, next to `cozy-env` and `cozy-rollback`. Run it as your normal
SSH user, which holds the Coolify CLI login. It uses `sudo` for Docker and `cozy-env`. It also
needs the GitHub CLI (`gh`), signed in for that user with a token that has no extra permissions.

```bash
ssh cozy-vps cozy-ghcr-deploy backend --tag sha-<12-hex>                      # preview
ssh cozy-vps cozy-ghcr-deploy backend --tag sha-<12-hex> --digest sha256:<64-hex> --apply
```

- Before touching Coolify it confirms that root on the VPS can read the image and resolves
  its digest. `--digest` refuses any other digest. Copy it from the publish summary.
- It then runs `gh attestation verify` to prove that the publish workflow built that digest from
  `main`. Images published before attestations were added fail this check. `--skip-attestation`
  turns it off for an emergency manual deploy only, and `cozy-ghcr-sync` never passes it.
- It sets the tag, waits for the Coolify deployment to finish, runs the 90-second health
  gate with automatic rollback, and checks the pulled digest. It prints elapsed seconds
  and the change in free disk. A rollback counts as a failed deploy, even if it recovers.
- After any failed deploy it points Coolify back at the previous image and tag. If the pulled
  digest is wrong, it rolls the running release back first.
- It exits 1 when a deploy failed after it started, and 3 when a check failed before anything changed.
- It deploys the `sha-` tag, not a digest pin. Coolify cannot list a digest-pinned image
  as a rollback target. Avoid `main` for the same reason: the tag moves.
- `--apply` refuses an app whose Coolify build pack is not `dockerimage`, because Coolify
  would build it from source. GHCR pull access and that cutover are separate changes.
- The first GHCR release has no local GHCR predecessor, so automatic rollback cannot
  work. The preview says so. Keep the previous source-built app ready for that release.

The GHCR workflow selects `backend`, `web`, `compute`, and `crowdset` images independently over the push
range. If the shallow checkout lacks the base, all matching images build. Separate
concurrency groups let a web change queue without displacing a pending API
build. Each job pushes the `sha-` tag, attests its digest, and only then moves `:main`, so the
sync never sees a release without provenance. `:main` moves only when the job's commit is still
the tip of `main`, so rerunning an old job cannot downgrade production. If another commit
merges during a build, that build leaves `:main` alone and says so in its summary. When the later
commit does not rebuild the same image, run the workflow by hand on `main` to publish it.
Each summary records build seconds and the published digest. The job then prunes
old GHCR package versions beyond the latest 10 tagged releases via
[`scripts/prune-ghcr-versions.py`](../scripts/prune-ghcr-versions.py). Use
the digest associated with the intended release when testing candidates. Before switching a
service to pull by digest, match production browser configuration, verify
the candidate digest and its predecessor, and preserve release commands,
health probes and mounts. A registry cutover is a separate deployment change.

## Usage trends and deploy scorecard

- **Usage:** [`scripts/vps-health.sh`](../scripts/vps-health.sh) shows a live snapshot. With
  `--trend` it shows container memory plus host memory, swap, root disk and Fridge over time.
  The container table lists live containers and the 15 largest peaks. Add `--all` for every
  logged container.
  [`scripts/vps-metrics-log.sh`](../scripts/vps-metrics-log.sh) records the samples
  ([install](vps-resource-defaults.md#usage-samples)).
- **Deploys:** [`scripts/deploy-metrics.py`](../scripts/deploy-metrics.py) scores each core
  app's recent deployment time (90 s target) and the layers it shares with its previous
  release, plus root disk (60% target, 20 GiB free floor), Fridge (85% target) and BuildKit
  cache size. Install it as `/usr/local/bin/deploy-metrics` and run it as your SSH user.
  Add `--json` for machine-readable output. It exits 1 when something could not be
  measured, not when a target is missed. Times include queueing and count restarts,
  which can lower the median.

  ```bash
  ssh cozy-vps deploy-metrics
  ```

## Cleanup reconciliation, alerting, rollback, and backup drills

- **Reconcile Coolify cleanup and container limits:** Use `cozy-env` to disable Coolify's
  unconditional midnight BuildKit wipe (`force_docker_cleanup: false`, keeping the 80% fallback
  threshold) and enforce container guardrails (such as Compute's `512m` memory / `1` CPU cap):
  ```bash
  ssh cozy-vps sudo cozy-env configure-cleanup "Production VPS" --apply
  ssh cozy-vps sudo cozy-env configure-limits Compute --apply
  ```
- **External alerting and off-VPS uptime monitoring:** `cozy-disk --guard` checks root disk,
  Fridge cache, available memory (<1 GiB critical), and unhealthy Docker containers every 5
  minutes and dispatches deduplicated alerts (plus recovery notices) when a root-only mode `0600`
  ntfy topic file exists at `/etc/cozy-alerts/ntfy-topic`. Off-VPS monitoring runs via
  [`scripts/vps-watch.py`](../scripts/vps-watch.py) and
  [`.github/workflows/uptime-monitor.yml`](../.github/workflows/uptime-monitor.yml) every 15
  minutes using `VPS_ALERT_NTFY_TOPIC`.
- **Automated GHCR sync (`scripts/ghcr-sync.py`):** Installed on `cozy-vps` as
  `/usr/local/bin/cozy-ghcr-sync` and scheduled every minute via cron. For any
  `dockerimage`-backed app (`frontend`, etc.), it checks GHCR’s public `:main`
  manifest digest and 4 KB OCI image config to resolve the immutable `sha-<12>`
  tag without pulling layers, and automatically calls `cozy-ghcr-deploy --apply`
  whenever a new release is published. It never deploys the moving `main` tag: if the
  `sha-` tag is missing or has another digest, it stops with an error. A release that fails
  after its deploy started is recorded as `failed_digest` in
  `~/.local/state/cozy-ghcr-sync/<app>.json` and skipped until `:main` moves. To try the same
  release again, run `cozy-ghcr-deploy` by hand. A second run exits while the first holds the lock.
  - **Other build packs are skipped on purpose.** Coolify uses the registry image and tag only for the
    `dockerimage` build pack. An app with the `dockerfile` build pack is built from source, by
    Coolify's own deploy on push, so setting a tag would deploy nothing new. `cozy-ghcr-deploy` refuses
    it for the same reason. To move an app to the sync, cut it over to `dockerimage` first.
  - **Open tabs:** `frontend` keeps earlier releases' hashed files in
    [a volume](deployment.md#files-of-earlier-releases). The container does this when it starts, so
    neither script has a step for it, and a rollback keeps them too.
  - **Alerts:** a failed release sends one ntfy alert, and the next release that deploys sends
    one recovery notice. Each is tried once, so check the cron log if ntfy was unreachable.
  - **Topic file:** `--alert-topic-file` or `COZY_ALERT_TOPIC_FILE`, by default
    `/etc/cozy-alerts/ntfy-topic`. It must be a mode `0600` regular file owned by the user that
    runs the sync. If that user is not root, it cannot read the root-only default, so give it
    its own copy and point the sync at that. A missing file turns alerts off silently, and any
    other problem prints a warning. Neither affects a deploy.
- **Health-gated verification and automated rollback:** [`scripts/cozy-rollback.py`](../scripts/cozy-rollback.py)
  (installed on `cozy-vps` as `/usr/local/bin/cozy-rollback`) checks all four core services and
  their local rollback candidates (`cozy-rollback --check`), previews or executes rollbacks
  (`cozy-rollback --rollback <app> [--apply]`), and supports automatic rollback after a failed
  deploy (`cozy-rollback --guard <app> --auto-rollback`). `--commit` takes the full image tag that
  `--check` prints. Apps without a registered health endpoint are refused.
- **Automated backup freshness and restore drills:** [`scripts/verify-backups.py`](../scripts/verify-backups.py)
  (installed as `/usr/local/sbin/cozy-verify-backups`, run daily at 06:40 UTC) checks Coolify
  database dump freshness/size without inspecting Coolify's DB contents, runs an online SQLite
  backup + `PRAGMA integrity_check` restore drill on Compute's `jobs.sqlite3` (retaining 7
  rolling snapshots), and verifies Cozy Chat volume backup archives in an isolated temporary
  directory. It unpacks regular files only, up to 50,000 members and 2 GiB, and fails when the
  newest archive is older than 8 days (`--max-volume-age-hours`).

## Firewall guard for Coolify's raw ports

UFW does not filter ports that Docker publishes.
[`scripts/cozy-firewall-guard.sh`](../scripts/cozy-firewall-guard.sh) drops new TCP connections
to `8000`, `6001` and `6002` that arrive on the public interface, for IPv4 and IPv6. HTTPS
through Traefik, loopback, Tailscale and Docker bridges are unaffected.

Before installing it, confirm that the Coolify dashboard, its live updates and its terminal work
through their HTTPS domain. Then, on the server, from a checkout of `main`:

```bash
sudo install -m 0755 scripts/cozy-firewall-guard.sh /usr/local/sbin/cozy-firewall-guard
sudo install -m 0644 scripts/systemd/cozy-firewall-guard.service /etc/systemd/system/
sudo cozy-firewall-guard                 # preview, check the interface it found
sudo systemctl daemon-reload
sudo systemctl enable --now cozy-firewall-guard
```

- The unit runs again after a reboot or a Docker restart. On boot, the ports are open for the few
  seconds between Docker starting its containers and the unit finishing.
- Confirm from a machine outside Tailscale that the ports time out, and on the server that
  `curl -I http://127.0.0.1:8000` still answers.
- Pass `--iface NAME` if the public interface does not hold the default route.
- To undo it, disable the unit and run `sudo iptables -F COZY-FW-GUARD` and
  `sudo ip6tables -F COZY-FW-GUARD`.

## Encrypted off-host backups

[`scripts/offsite-backup.py`](../scripts/offsite-backup.py) bundles a fresh, checked snapshot of
Compute's database and the newest Cozy Chat volume archive into one encrypted file. It never
reads Coolify's database or its dumps. Install it as `/usr/local/sbin/cozy-offsite-backup` next to
`cozy-verify-backups`, and create the passphrase once:

```bash
sudo install -d -m 0700 /etc/cozy-backups
sudo sh -c 'umask 077; set -C; openssl rand -hex 32 > /etc/cozy-backups/passphrase'
sudo cozy-offsite-backup --verify-decrypt
```

- **Store the passphrase in a password manager.** Without a copy off the server, the bundles
  cannot be read after the server is lost.
- Bundles go to `/var/backups/cozy-offsite`, and the newest 7 are kept. A missing source, a failed
  check or a Chat archive older than 8 days (`--max-chat-age-hours`) fails the run.
- `--fridge-cmd 'COMMAND {bundle}'` uploads the new bundle. It runs without a shell, and a failed
  upload exits 1 and keeps the bundle. Without this option nothing leaves the server.
- Check a downloaded bundle with `--verify-decrypt BUNDLE`. It compares the HMAC and every
  file's SHA-256 without writing the decrypted files to disk.

To restore without the script, unpack the bundle with `tar`, then:

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
  -in payload.tar.gz.enc -out payload.tar.gz -pass file:passphrase
```
