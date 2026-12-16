# fridge

The Cozy Fridge CLI. Spec: [PRODUCT](../../docs/cozy-fridge/PRODUCT.md), [TECH](../../docs/cozy-fridge/TECH.md).

```sh
cd projects/fridge
go test ./...
go build -o fridge ./cmd/fridge
./fridge key init
./fridge pack ./photos photos.cold
./fridge unpack photos.cold ./restored
```

Every command prints one JSON document and never prompts. Exit codes: 0 ok,
2 not found, 3 integrity or format, 4 identity, 5 would overwrite, 6 control
plane or Drive unavailable or invalid, 7 not enrolled or not authorized, 8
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
fridge enroll                               # register, approve in the browser, receive Drive access
fridge handoff serve-once                   # on a machine with Drive: hand access to a new machine
fridge doctor                               # identity, node token, Drive, freezer and clock checks
```

`drive login` needs the Cozy Fridge OAuth client in `drive.json` or in
`FRIDGE_OAUTH_CLIENT_ID` and `FRIDGE_OAUTH_CLIENT_SECRET`; no client secret is
committed. `drive adopt` keeps the rclone remote's own client, since a refresh
token works only with the client that issued it. Neither prints a token.
`FRIDGE_SERVER` overrides the control plane (default
`https://api.cozycommons.dev`); `FRIDGE_NO_BROWSER=1` prints links instead of
opening them.

`testdata/cold` holds archives written by the Python `cold` tool, and the
identity that opens them. That identity is for tests only and protects nothing.

Sealed `pack` and `unpack` process 8 MiB blocks across `GOMAXPROCS` workers
(overridable via `archive.Options.Workers`) with at most `2 * workers` blocks in
flight; plain `pack` uses concurrent single-frame zstd blocks. Run
`go test -run '^$' -bench . -benchtime=3x ./internal/archive` for the 256 MiB
mixed-corpus benchmarks.
