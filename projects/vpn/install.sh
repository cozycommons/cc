#!/bin/sh
# Public installer for macOS and Linux. Installs only the CLI, never credentials.
set -eu
umask 022
dir=${CCVPN_INSTALL_DIR:-"${HOME:?Set HOME or CCVPN_INSTALL_DIR}/.local/bin"}
case "$dir" in /*) ;; *) echo 'CCVPN_INSTALL_DIR must be an absolute path.' >&2; exit 2 ;; esac
[ ! -d "$dir/ccvpn" ] || { echo 'Destination is a directory.' >&2; exit 1; }
mkdir -p "$dir"
tmp=$(mktemp "$dir/.ccvpn.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
url=https://raw.githubusercontent.com/cozycommons/cc/b4af4d9ff80c1eaeaf96ac2a8dcdcbdb2bea4584/projects/vpn/ccvpn
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 30 --retry 2 "$url" -o "$tmp"
expected=506e674ca2a82d7c45ac664f1ec4cae7f738689db38d84afccf20c4862af49b1
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum < "$tmp")
elif command -v shasum >/dev/null; then
  actual=$(shasum -a 256 < "$tmp")
else
  echo 'Install sha256sum or shasum to verify ccvpn.' >&2
  exit 1
fi
[ "${actual%% *}" = "$expected" ] || { echo 'ccvpn checksum mismatch. Existing installation unchanged.' >&2; exit 1; }
chmod 755 "$tmp"
mv -f "$tmp" "$dir/ccvpn"
"$dir/ccvpn" --version
case ":${PATH:-}:" in
  *":$dir:"*) ;;
  *) printf 'Add %s to PATH or invoke %s/ccvpn directly.\n' "$dir" "$dir" ;;
esac
printf 'Inject CC_VPN_TOKEN or CC_VPN_TOKEN_FILE, then run ccvpn check --json.\n'
