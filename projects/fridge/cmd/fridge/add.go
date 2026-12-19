package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/node"
)

var (
	errBadHost    = errors.New("ssh host must match [A-Za-z0-9._@-] and not start with -")
	errRemote     = errors.New("remote fridge command failed")
	errSSH        = errors.New("ssh to the host failed")
	errNoRelease  = errors.New("no fridge release found on GitHub")
	sshHost       = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$`)
	releaseSemver = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$`)
	releasesURL   = "https://api.github.com/repos/cozycommons/cc/releases?per_page=50"
	sshRun        = runSSH
)

type sshResult struct {
	stdout []byte
	exit   int
}

func runSSH(ctx context.Context, host string, stdin string, live io.Writer, args ...string) (sshResult, error) {
	cmd := exec.CommandContext(ctx, "ssh", append([]string{"-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host}, args...)...)
	cmd.Stdin = strings.NewReader(stdin)
	var out bytes.Buffer
	if live != nil {
		cmd.Stdout = io.MultiWriter(&out, live)
		cmd.Stderr = live
	} else {
		cmd.Stdout = &out
	}
	err := cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return sshResult{out.Bytes(), exit.ExitCode()}, nil
	}
	if err != nil {
		return sshResult{}, errSSH
	}
	return sshResult{out.Bytes(), 0}, nil
}

func hostLabel(host string) string {
	if i := strings.LastIndex(host, "@"); i >= 0 {
		host = host[i+1:]
	}
	return node.DefaultLabel(host)
}

func latestRelease(ctx context.Context) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, releasesURL, nil)
	if err != nil {
		return "", errNoRelease
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return "", errNoRelease
	}
	defer resp.Body.Close()
	var list []struct {
		Tag        string `json:"tag_name"`
		Draft      bool   `json:"draft"`
		Prerelease bool   `json:"prerelease"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&list) != nil {
		return "", errNoRelease
	}
	for _, r := range list {
		v, ok := strings.CutPrefix(r.Tag, "fridge-v")
		if ok && !r.Draft && !r.Prerelease && releaseSemver.MatchString(v) {
			return v, nil
		}
	}
	return "", errNoRelease
}

func unixScript(v, name string) string {
	return `set -e
v=` + v + `
bin=$(command -v fridge || true)
if [ -z "$bin" ]; then bin="$HOME/.local/bin/fridge"; fi
if ! [ -x "$bin" ]; then
  os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m)
  case $arch in x86_64) arch=amd64;; aarch64|arm64) arch=arm64;; esac
  f=fridge-$os-$arch; base=https://github.com/cozycommons/cc/releases/download/fridge-v$v; tmp=$(mktemp -d)
  (cd "$tmp" && curl -fsSLO "$base/$f" && curl -fsSLO "$base/SHA256SUMS" && grep "[ *]$f\$" SHA256SUMS | if command -v sha256sum >/dev/null; then sha256sum -c - >&2; else shasum -a 256 -c - >&2; fi)
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$tmp/$f" "$bin"
  rm -rf "$tmp"
  echo "fridge: installed $bin" >&2
fi
FRIDGE_NO_BROWSER=1 exec "$bin" enroll --name ` + name + `
`
}

func windowsScript(v, name string) string {
	return `$ErrorActionPreference='Stop'; $v='` + v + `'; $dir="$env:LOCALAPPDATA\Programs\fridge"; $exe="$dir\fridge.exe"
if (-not (Test-Path $exe)) { $base="https://github.com/cozycommons/cc/releases/download/fridge-v$v"; New-Item -ItemType Directory -Force $dir | Out-Null; Invoke-WebRequest "$base/fridge-windows-amd64.exe" -OutFile "$dir\fridge.new" -UseBasicParsing; Invoke-WebRequest "$base/SHA256SUMS" -OutFile "$dir\SHA256SUMS" -UseBasicParsing; $want=(Select-String -Path "$dir\SHA256SUMS" -Pattern ' fridge-windows-amd64.exe$').Line.Split(' ')[0]; if ((Get-FileHash "$dir\fridge.new" -Algorithm SHA256).Hash -ne $want) { Remove-Item "$dir\fridge.new"; [Console]::Error.WriteLine('fridge: checksum mismatch'); exit 3 }; Move-Item -Force "$dir\fridge.new" $exe; $u=[Environment]::GetEnvironmentVariable('Path','User'); if (($u -split ';') -notcontains $dir) { [Environment]::SetEnvironmentVariable('Path',$(if($u){"$u;$dir"}else{$dir}),'User') }; [Console]::Error.WriteLine("fridge: installed $exe") }
$env:FRIDGE_NO_BROWSER='1'; & $exe enroll --name ` + name + `; exit $LASTEXITCODE
`
}

func addHost(ctx context.Context, host, v string) (any, error) {
	if !sshHost.MatchString(host) {
		return nil, errBadHost
	}
	name := hostLabel(host)
	if v == "" && releaseSemver.MatchString(version) {
		v = version
	}
	if v == "" {
		var err error
		if v, err = latestRelease(ctx); err != nil {
			return nil, err
		}
	}
	if !releaseSemver.MatchString(v) {
		return nil, errUsage
	}
	probe, err := sshRun(ctx, host, "", nil, "uname", "-s")
	if err != nil {
		return nil, err
	}
	kernel := strings.TrimSpace(string(probe.stdout))
	platform := "windows"
	var res sshResult
	switch {
	case probe.exit == 0 && (kernel == "Darwin" || kernel == "Linux"):
		platform = strings.ToLower(kernel)
		res, err = sshRun(ctx, host, unixScript(v, name), stderr, "sh", "-s")
	default:
		res, err = sshRun(ctx, host, windowsScript(v, name), stderr, "powershell", "-NoProfile", "-NonInteractive", "-Command", "-")
	}
	if err != nil {
		return nil, err
	}
	var enroll map[string]any
	json.Unmarshal(lastJSON(res.stdout), &enroll)
	if res.exit != 0 {
		return nil, errRemote
	}
	return map[string]any{"host": host, "name": name, "platform": platform, "version": v, "enroll": enroll}, nil
}

func lastJSON(out []byte) []byte {
	if i := bytes.LastIndex(out, []byte("\n{")); i >= 0 {
		return out[i+1:]
	}
	return out
}
