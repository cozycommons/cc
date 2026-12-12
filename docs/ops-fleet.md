# Agent-Safe Fleet Operations

How developer machines and coding agents inspect, deploy, and publish Cozy Commons services consistently across every workstation — **without** per-laptop admin tokens, extra MCP daemons, or host secrets in git.

> **Public repository rule:** Keep VPS IPs, SSH usernames, Coolify dashboard URLs, service UUIDs, and credentials strictly out of this repository. Discover live service UUIDs dynamically via the CLI.

---

## 1. Standard Sanctioned Interfaces

Every workstation in the fleet uses the same four interfaces:

| Surface | Standard Command | Where Credentials Live |
|---|---|---|
| **VPS Health** | `ssh cozy-vps ~/vps-health.sh --trend` | Per-machine SSH key (`~/.ssh/config` host alias `cozy-vps`) |
| **Coolify Ops** | `ssh cozy-vps coolify ...` | Single `read` + `deploy` token on `cozy-vps` (`~/.config/coolify/config.json`, `chmod 600`, bound to `http://127.0.0.1:8000`) |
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

### Hard Guardrails for Agents & Operators
1. **Least-privilege Coolify token (`read` + `deploy` ONLY):**
   - Never grant `read:sensitive`, `write`, or `root` to the persistent fleet CLI token. With `read` + `deploy`, `coolify app env list` redacts secret values (`********`) so secrets cannot accidentally spill into agent transcripts.
   - Add or rotate application secrets manually in the Coolify UI (or with a short-lived `write` token deleted immediately afterward), and never pass secret values in shell `argv` or chat.
2. **Runtime-only secrets:** Mark application runtime secrets (such as `ARCADE_GITHUB_TOKEN`) as **runtime-only** (`is_buildtime = false`) so they never enter Docker build layers or build logs.
3. **Arcade release publishing is always two-step (`dry_run=true` first):**
   - `coolify-cli` does **not** have a dry-run mode — verify the target UUID with `coolify app list` before restarting or deploying.
   - For Cozy Arcade MCP tools (`arcade_publish_github`, `arcade_prune`, `arcade_activate`), always run `dry_run=true` first and inspect the exact digest, games, or reclaimed bytes before executing with `dry_run=false`.
4. **Never inspect Coolify's internal database or dump container secret values:** Treat Coolify's Postgres DB and `APP_KEY` as off-limits to agents. When checking whether an env var is present on a container, list **key names only**.
5. **Per-machine SSH keys & passwordless SSH hardening:** Prefer one SSH key per workstation in `authorized_keys` (commented with hostname for single-machine revocation) with `PasswordAuthentication no`, 2FA enabled on Coolify admin accounts, and Coolify's raw HTTP port (`8000`) restricted from the public interface.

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
