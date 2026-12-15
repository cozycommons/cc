# Cozy VPN

## Agent quickstart

Install on macOS or Linux without a checkout, sudo, or a package manager.
The installer downloads a pinned script, verifies its SHA-256 and atomically
replaces the executable. It does not edit shell startup files.

```sh
curl -qfsSL https://raw.githubusercontent.com/cozycommons/cc/main/projects/vpn/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
ccvpn --version
```

For CI, set `CCVPN_INSTALL_DIR` to an absolute path already on PATH before
installing. Enable pipefail in shells that support it, or download the installer
to a temporary file and run it only if curl succeeds.

## Approve a running job

In an interactive terminal run `ccvpn login`. Follow the printed link on a
trusted device, sign in as a verified CC admin and compare the code before
approving. The job receives an hour of HTTPS proxy access. Only approve a
request you started. A machine with that credential can use your home IP.

For a cloud agent that needs to return a link before it can keep working,
ask it to run the following in the job's own environment.

```sh
ccvpn login --start --json
```

Show the user only the returned verification URL and code. After approval,
run these commands in the same job with the same HOME or XDG_CONFIG_HOME.

```sh
ccvpn login --finish --json
ccvpn check --json
ccvpn run -- curl -qfsS https://example.com
```

The link expires in ten minutes. Only the requesting job has the separate
private proof needed to redeem approval. A new start replaces local pending
state. Finish waits for approval, so it can run while the user opens the link.
An interrupted polling command can resume with `--finish`. If the job or
gateway restarted and lost its state, request a fresh code. The dashboard
lists issued credentials as CLI followed by the code. Revoke one there to
disconnect it early. Do not share the private configuration directory, cache
it in a job artifact or commit it. Isolate concurrent jobs with separate
private XDG_CONFIG_HOME directories. Run `ccvpn logout` when done.

The job must already have permission to reach the installer, dashboard
and HTTPS proxy. Cloud environments can restrict outbound access or require
an existing proxy. Check the environment policy before use. This flow does
not reuse MCP bearer tokens or grant Commons API access to the job.

For unattended jobs, a verified Commons admin can still create a token at
https://vpn.cozycommons.dev. Inject CC_VPN_TOKEN or CC_VPN_TOKEN_FILE
through the secret manager. Unset both before device login.

`status` validates local configuration only. `check` ignores NO_PROXY and curlrc,
requires a successful CONNECT and HTTPS response, and returns the exit IPv4
from api.ipify.org. JSON output is either `{"ok":true,"ip":"192.0.2.1"}`
or an error such as `{"ok":false,"error":"rejected"}`. Check exits 2 for
configuration errors, 3 for denied credentials and 4 for connectivity or response
errors. `run` preserves the child’s arguments and exit status.

Only HTTPS-proxy-aware clients route through the Pi. Plain HTTP, UDP, NO_PROXY
matches and programs that ignore proxy variables may connect directly.
The child receives the credential in HTTPS_PROXY and https_proxy. Treat
both as secrets. Avoid environment dumps, debug tracing and verbose proxy logs.
Keep certificate verification enabled.

## Optional local login

For a persistent user account, stream a credential from a secret manager or
file. The CLI checks format and stores it in a private, unencrypted file under
`$XDG_CONFIG_HOME/ccvpn` (default `~/.config/ccvpn`). Verify it separately.

```sh
ccvpn login --token-stdin < /run/secrets/ccvpn
ccvpn check
ccvpn logout
```

The mounted file takes precedence over the environment token, then saved
login. Logout removes the local file only. Revoke old tokens in the dashboard.
To upgrade, rerun the installer. To uninstall, log out and remove the executable.

## Releasing the CLI

Commit the executable first. Pin that commit and its executable SHA-256 in
install.sh, then test the installer in a clean home. Run
`python3 -B -m unittest test_cli test_vpn` from this directory.

## Boundaries

Traefik terminates HTTPS at two hostnames. The dashboard is an HTTP service.
The proxy is an HTTP/1.1 CONNECT protocol behind a TLS TCP router using SNI.
Only the Traefik container should be able to reach the private, plaintext
backend ports. Never publish them on a public interface. Do not log callback
query strings, cookies or proxy authorization headers.

The dashboard uses the Commons Supabase Google PKCE flow and verifies each
management request via /admin/session. A signed, HttpOnly cookie holds the
PKCE verifier and optional device code for ten minutes. The gateway keeps
the signing key, completed login signatures and bearer tokens in memory.
It keeps up to 16 device requests per client IP and 512 overall. A new
request replaces the oldest one at the applicable limit. The client IP
comes from the last address Traefik appends to X-Forwarded-For.
The SQLite database contains credential hashes and metadata.
The role check service runs under a separate UID. Only it can read role.env.
It calls commons_get_role with the verified account ID. New connections
require an active token and a current admin result. Open connections recheck
within 30 seconds plus the lookup timeout. A credential revoke cancels the
associated streams in the single gateway process. Do not run multiple workers.
Signing out does not revoke independently issued machine credentials.
Demotion blocks use while the account is a member. Revoke credentials before
reassigning an account. Restarting the gateway disconnects streams and signs
browsers out. Persist /var/lib/cc-vpn on the VPS.

Only the CC gateway's Tailscale address may reach the Pi relay. An additional
random secret authenticates it. The relay resolves the target on the Pi,
requires public IPv4 addresses and connects to a checked numeric IP on port
443. It cannot route to private home devices. TLS to the destination is
end-to-end between the client and destination. The tunnel can carry any TCP
protocol on that port. This is not a device-wide WireGuard or SOCKS service.

## Deployment

Use Python 3.11+ and one process per service. No pip packages are needed.

1. On the Pi install relay.py under /etc/cc-vpn and cc-relay.service under
   /etc/systemd/system. Set GATEWAY_IP, RELAY_IP and a random 32-byte hex
   RELAY_KEY in root-only /etc/cc-vpn/relay.env. Allow only that Tailscale
   source to reach the relay address on TCP 18742 before the personal VPN gate.
   Enable cc-relay. Do not authorize the entire VPS as an exit node client.
2. Add https://vpn.cozycommons.dev/callback to the Commons Supabase redirect
   allowlist. Preserve all previous entries.
3. On the CC VPS, install gateway.py, relay.py, role_check.py and page.html
   under /opt/cc-vpn, root-owned and read-only to services. Create distinct
   system users cc-vpn and cc-vpn-role, with group cc-vpn shared for the
   role socket. Install the two corresponding systemd units. In root-only
   /etc/cc-vpn/gateway.env set BIND to the private proxy bridge address,
   CC_PUBLISHABLE_KEY to the public project key and RELAY_IP and RELAY_KEY
   to the matching Pi settings. Supply SUPABASE_SERVICE_KEY only in the
   separate root-only role.env. Neither the gateway nor Pi gets this key.
4. Restrict bridge ports 18743 and 18744 to Traefik. Render traefik.yaml.in
   with the private bridge address, matching entry point and ACME resolver.
   Before activation confirm the CC server has an active Tailscale route
   to the Pi and DNS for both public hosts resolves to the CC server.
5. Run `python3 -B -m unittest -v test_vpn` and `python3 -B smoke.py` here.
   The latter uses a temporary in-memory token, a fake admin check and a
   real TLS request to example.com via loopback. Verify public endpoints
   separately, including 407 without a token, live admin sign-in, egress,
   revocation and private-address rejection.
6. To roll back remove only the new Traefik configuration and stop
   cc-gateway, cc-vpn-role and cc-relay. Preserve the credential database
   unless a complete reset is intended. Leave personal Tailscale routes intact.

## Production installation notes

The supplied install-gateway.sh targets the current CC VPS bridge and checks
the Tailscale address before installing. Use a private, root-only staging
directory with the files here and a gateway.env provisioned separately.
The installer copies the existing CC API's service credential into the
isolated role checker environment. Re-run provisioning when rotating it.
Do not put environment files or credential databases in source control.

The gateway's startup guard resolves the current coolify-proxy IP and denies
other sources at the bridge. The host also uses UFW with a single inbound
exception on the Coolify bridge from the proxy container IP to the bridge
gateway TCP ports 18743–18744. A change of proxy address requires updating
that exception and restarting cc-gateway. Remove the exception when rolling
back. The gateway does not redirect normal VPS traffic through the Pi.
