# fridge

The Cozy Fridge CLI. Spec: [PRODUCT](../../docs/cozy-fridge/PRODUCT.md), [TECH](../../docs/cozy-fridge/TECH.md).

```sh
cd projects/fridge
go test ./...
go build -o fridge ./cmd/fridge
./fridge key init
./fridge pack ./photos photos.cold
./fridge unpack photos.cold ./restored

export FRIDGE_FREEZER=/path/to/freezer
./fridge sync
./fridge freeze ./photos --ns photos/2026 --name trip --class irreplaceable
./fridge freeze ./backups/today --ns app/backups --name 2026-12-23 --class cited --ttl 14d --compression better
./fridge verify --sync --full
./fridge prune app/backups           # dry run: list expired objects past --ttl
./fridge prune app/backups --apply   # record expirations, then reclaim unreferenced blobs
./fridge ls photos
./fridge find trip
./fridge thaw photos/2026/trip ./restored --member img/001.jpg
./fridge table put steps.jsonl --table rl/steps --partition 2026-12
./fridge query "SELECT count(*) FROM rl_steps"
./fridge thaw photos/album-1 out --match 'result.json'
./fridge usage photos --unused-days 180
```

`freeze --chunk-profile` accepts `auto` (the default), `video`, `archive`,
`small` or `fixed` and sets how each file is split
([block sizes](../../docs/cozy-fridge/TECH.md#block-sizes)). `--block-size` implies `fixed`.
`freeze --compression` accepts `fast`, `default`, `better` or `best` (the
default). `verify --sync` refreshes the catalog before checking objects.

Only `cited` and `regenerable` objects can set a TTL. Expiring objects cannot
be published. Reusing a name with incompatible retention or class fails.
Prune skips locally published objects. Add `--gc-grace 24h` to delay physical
deletion for new tombstones, or omit it for immediate collection. Repeat
`prune --apply` to retry failures and collect blobs after the grace period.
The JSON reports `expired_bytes`, `reclaimed_bytes`, `pending_bytes` and any
per-object `errors`. Partial failures return a nonzero exit code.

Catalog commands use the Drive freezer from `drive.json`; `FRIDGE_FREEZER`
points them at a local freezer directory instead.
`fridge query` runs the `duckdb` CLI from `PATH` or `FRIDGE_DUCKDB`, and
downloads only the tables the SQL names.

`fridge serve` syncs the catalog every five minutes, so searches need no
`fridge sync` while it runs. `fridge usage` counts retrievals from every
machine; `log_since` is the first one recorded, so an object unread since then
may still have been read earlier.

Every command prints one JSON document and never prompts. Exit codes: 0 ok,
1 failed, 2 not found, 3 integrity or format, 4 identity, 5 would overwrite or
conflict, 6 control plane, Drive or `duckdb` unavailable or invalid, 7 not enrolled or not authorized, 8
upload or rate limit, 9 `doctor` found a failing check, 64 usage.

## Install

Releases come from `fridge-v*` tags. Each line downloads the binary, checks it
against the release's `SHA256SUMS`, installs it and enrolls the machine. Set
`v` to the release you want.

macOS and Linux:

```sh
v=0.1.0; os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m); case $arch in x86_64) arch=amd64;; aarch64) arch=arm64;; esac; f=fridge-$os-$arch; base=https://github.com/cozycommons/cc/releases/download/fridge-v$v; tmp=$(mktemp -d); (cd "$tmp" && curl -fsSLO "$base/$f" && curl -fsSLO "$base/SHA256SUMS" && grep "[ *]$f\$" SHA256SUMS | if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi) && mkdir -p ~/.local/bin && install -m 755 "$tmp/$f" ~/.local/bin/fridge && rm -rf "$tmp" && ~/.local/bin/fridge enroll
```

Windows (PowerShell):

```powershell
$v='0.1.0'; $base="https://github.com/cozycommons/cc/releases/download/fridge-v$v"; $dir="$env:LOCALAPPDATA\Programs\fridge"; New-Item -ItemType Directory -Force $dir | Out-Null; Invoke-WebRequest "$base/fridge-windows-amd64.exe" -OutFile "$dir\fridge.new"; Invoke-WebRequest "$base/SHA256SUMS" -OutFile "$dir\SHA256SUMS"; $want=(Select-String -Path "$dir\SHA256SUMS" -Pattern ' fridge-windows-amd64.exe$').Line.Split(' ')[0]; if ((Get-FileHash "$dir\fridge.new" -Algorithm SHA256).Hash -ne $want) { Remove-Item "$dir\fridge.new"; throw 'fridge: checksum mismatch' }; Move-Item -Force "$dir\fridge.new" "$dir\fridge.exe"; & "$dir\fridge.exe" enroll
```

## Drive and enrollment

```sh
fridge drive adopt --rclone-remote gdrive   # reuse an rclone Drive remote's client and token
fridge drive login                          # or sign in: drive.file scope, PKCE, loopback redirect
fridge drive share                          # send this machine's login to your other enrolled machines again
fridge enroll                               # register, approve in the browser, receive Drive access
fridge handoff serve-once                   # on a machine with Drive: hand access to a new machine
fridge doctor                               # identity, node token, Drive, freezer and clock checks
```

On an enrolled machine, `drive login` also seals the new login to each of your
other machines. Their running `fridge serve` installs it within a minute and
reloads; a machine that is off picks it up if it starts within 24 hours, after
which run `drive share` again. The link stays valid for 30 minutes.

`drive login` needs the Cozy Fridge OAuth client in `drive.json` or in
`FRIDGE_OAUTH_CLIENT_ID` and `FRIDGE_OAUTH_CLIENT_SECRET`; no client secret is
committed. `drive adopt` keeps the rclone remote's own client, since a refresh
token works only with the client that issued it. Neither prints a token.
`FRIDGE_SERVER` overrides the control plane (default
`https://api.cozycommons.dev`); `FRIDGE_NO_BROWSER=1` prints links instead of
opening them.

## Node agent and library

```sh
fridge serve                      # heartbeat, run thaw and handoff tasks, approve own tailnet machines on :7787
fridge service install            # start serve at login: launchd, schtasks ONLOGON (HKCU Run fallback), systemd --user
fridge add mini-box               # over ssh: install the release binary if missing, then enroll it
fridge publish games/arcade/site --kind site --entry index.html
fridge freeze ./clips --ns media --name clips --publish
fridge publish media/clips-v2 --share-like media/clips   # open to the same people as clips
fridge unpublish media/clips      # or a library_id
fridge share list                 # who can open what, and the names to use
fridge share robin kids pokemon   # by username; add --dry-run to only look
fridge unshare robin pokemon      # or --all
```

`share` and `unshare` work for people you have already added on the Sharing page
(`/fridge?view=sharing`). Removing someone there also stops machines from
adding them back.

`serve` thaws at most two members at once: it reads only the member's blocks,
uploads plaintext in chunks of up to 64 MiB to `PUT /fridge/node/cache/{item}`
and resumes at the server's `bytes_ready` after a 409. It listens on this
machine's Tailscale addresses only, and approves an enrollment only for an
untagged, not shared-in caller with the same Tailscale login. Without
Tailscale it runs without the listener. `enroll` asks those same-login peers
first and falls back to the browser link after 10 seconds. `FRIDGE_TAILSCALE`
overrides the `tailscale` binary.

## Secrets

The machine key, owner identity, Drive client, Drive token and node token live
in the OS keychain (service `cozy-fridge`) when the default home can write and
read a probe entry, otherwise in mode-0600 files in `FRIDGE_HOME`.
`FRIDGE_KEYSTORE=os|file` forces a backend; any other `FRIDGE_HOME` uses
files. A secret still in a file is read and updated there until
`fridge keys migrate` copies it into the keychain, reads it back, compares and
removes it from the file; rerunning is safe. `drive.json` and `node.json` keep
only the Drive root and node id. A Drive token over Windows' 2560-byte limit
stays in its file. `fridge doctor` reports the backend and every secret still in
a file.

`testdata/cold` holds archives written by the Python `cold` tool, and the
identity that opens them. `testdata/coldfreezer` is a whole freezer written by
`cold` (plain-era and sealed payloads, a dictionary, a snapshot, a Parquet
part); regenerate it with `uv run --project <playground>/coldstore python
testdata/make-coldfreezer.py testdata/coldfreezer
testdata/cold/TEST-ONLY-identity.txt`. That identity is for tests only and
protects nothing.

Sealed `pack` and `unpack` process blocks (8 MiB from `pack`) across `GOMAXPROCS` workers
(overridable via `archive.Options.Workers`) with at most `2 * workers` blocks in
flight; plain `pack` uses concurrent single-frame zstd blocks. Run
`go test -run '^$' -bench . -benchtime=3x ./internal/archive` for the 256 MiB
mixed-corpus benchmarks.
