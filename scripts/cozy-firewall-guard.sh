#!/usr/bin/env bash
# Block Coolify's raw ports on the public interface, for IPv4 and IPv6.
#
# Docker's published ports skip UFW: they are forwarded through DOCKER-USER, not INPUT.
# Previews by default; --apply changes the firewall and is safe to repeat.
set -euo pipefail

chain="COZY-FW-GUARD"
ports="8000 6001 6002"
trusted="lo tailscale0 docker0 br-+"
mode="--dry-run"
interfaces=""

usage() {
  cat >&2 <<'TEXT'
Usage: cozy-firewall-guard.sh [--dry-run | --apply] [--iface NAME]...
  --dry-run     show the rules and what would change (default)
  --apply       install the rules, needs root
  --iface NAME  public interface, repeatable (default: every default-route interface)
TEXT
  exit 2
}

fail() {
  echo "cozy-firewall-guard: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run | --apply) mode="$1" ;;
    --iface)
      [ "$#" -ge 2 ] || usage
      interfaces="$interfaces $2"
      shift
      ;;
    *) usage ;;
  esac
  shift
done

default_interfaces() {
  {
    ip route show default
    ip -6 route show default 2>/dev/null || true
  } | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") print $(i + 1) }' | sort -u
}

if [ -z "$interfaces" ]; then
  interfaces="$(default_interfaces)" || fail "could not read the default route, pass --iface"
fi
[ -n "${interfaces//[[:space:]]/}" ] || fail "no default route found, pass --iface"

public=""
for name in $interfaces; do
  # A trailing "+" is an iptables wildcard, so only plain names are accepted.
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_.@-]{0,14}$ ]] || fail "invalid interface name"
  case "$name" in
    lo | tailscale* | docker* | br-* | veth*) fail "$name is a private interface, refusing to block it" ;;
  esac
  case " $public " in
    *" $name "*) ;;
    *) public="${public:+$public }$name" ;;
  esac
done

# One rule per line, without the "-A CHAIN" prefix.
# - RETURN, not ACCEPT, so UFW and Docker's own rules still judge trusted traffic.
# - Docker rewrites the port before DOCKER-USER sees the packet (8000 becomes 8080), so
#   --dport would miss it. --ctorigdstport is the port the client asked for.
# - --ctdir ORIGINAL spares replies to connections this host or a container opened.
rules() {
  local name port
  for name in $trusted; do
    echo "-i $name -j RETURN"
  done
  for name in $public; do
    for port in $ports; do
      echo "-i $name -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j DROP"
    done
  done
}

chain_is_current() {
  local tool="$1" listed rule count=0
  local -a args
  listed="$("$tool" -w 10 -S "$chain" 2>/dev/null)" || return 1
  while read -r rule; do
    read -r -a args <<<"$rule"
    "$tool" -w 10 -C "$chain" "${args[@]}" 2>/dev/null </dev/null || return 1
    count=$((count + 1))
  done < <(rules)
  [ "$(printf '%s\n' "$listed" | grep -c '^-A ')" -eq "$count" ]
}

# Rule numbers of our jump in a built-in or Docker chain, highest first.
jump_positions() {
  "$1" -w 10 -S "$2" | awk -v jump="-A $2 -j $chain" '/^-A / { n++; if ($0 == jump) print n }' | sort -rn
}

guard_parent() {
  local tool="$1" parent="$2" positions position
  positions="$(jump_positions "$tool" "$parent")" || return 1
  if [ "$positions" = 1 ]; then
    echo "$tool $parent: jump already first"
    return
  fi
  echo "$tool $parent: put the jump first"
  [ "$mode" = --apply ] || return 0
  # Insert before deleting, so the ports are never open in between.
  "$tool" -w 10 -I "$parent" 1 -j "$chain" || return 1
  for position in $positions; do
    "$tool" -w 10 -D "$parent" "$((position + 1))" || return 1
  done
}

guard() {
  local tool="$1"
  if ! "$tool" -w 10 -S INPUT >/dev/null 2>&1; then
    echo "$tool: cannot read the firewall, run as root" >&2
    [ "$mode" = --dry-run ]
    return
  fi

  if chain_is_current "$tool"; then
    echo "$tool $chain: rules already current"
  else
    echo "$tool $chain: replace the rules"
    if [ "$mode" = --apply ]; then
      # The restore swaps the whole chain in one step and leaves other chains alone.
      { echo "*filter"; echo ":$chain - [0:0]"; rules | sed "s/^/-A $chain /"; echo COMMIT; } |
        "$tool-restore" -w 10 --noflush || return 1
    fi
  fi

  # INPUT covers docker-proxy, which accepts connections that Docker does not forward.
  guard_parent "$tool" INPUT || return 1
  if "$tool" -w 10 -S DOCKER-USER >/dev/null 2>&1; then
    guard_parent "$tool" DOCKER-USER || return 1
  elif [ "$tool" = ip6tables ]; then
    echo "ip6tables DOCKER-USER: not present, Docker is not forwarding IPv6. INPUT covers it."
  else
    echo "iptables DOCKER-USER: missing, published ports are NOT protected. Is Docker running?" >&2
    return 1
  fi
}

echo "Public interfaces: $public. Blocked TCP ports: $ports."
rules | sed "s/^/  -A $chain /"

status=0
for tool in iptables ip6tables; do
  # Bash ignores set -e inside a tested function, so guard returns its failures itself.
  guard "$tool" || status=1
done
[ "$mode" = --apply ] || echo "Dry run, nothing changed. Use --apply to install the rules."
[ "$status" -eq 0 ] || fail "the guard is incomplete, see the messages above"
