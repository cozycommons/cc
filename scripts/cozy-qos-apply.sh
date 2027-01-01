#!/usr/bin/env bash
# Apply the CPU and memory tiers in docs/vps-resource-defaults.md to running containers.
# Containers are matched by name and Coolify label, so a redeploy or a recreated app
# keeps its tier. Runs as root from cozy-qos.timer or cron, and after each GHCR deploy;
# safe to repeat. --apply is the default.
set -euo pipefail

cgroup_root="${COZY_QOS_CGROUP_ROOT:-/sys/fs/cgroup}"
dry_run=0
failures=0
floors=""

usage() {
  echo "Usage: cozy-qos-apply.sh [--apply | --dry-run]" >&2
  exit 2
}

case "${1:-}" in
  "" | --apply) ;;
  --dry-run) dry_run=1 ;;
  *) usage ;;
esac
[ "$#" -le 1 ] || usage

# Prints "<tier> <cpu shares> <memory file> <MiB>". "-" leaves memory alone.
profile_for_name() {
  case "$1" in
    coolify-proxy) echo "0 2048 memory.low 32" ;;
    cozy-halo-server | cozy-mcbeta-server | cc-apps-hosted-proxy) echo "0 2048 memory.low 32" ;;
    cc-apps-hosted-manager) echo "1 256 memory.high 256" ;;
    chat-*) echo "1 256 memory.high 128" ;;
    coolify) echo "2 256 memory.high 384" ;;
    coolify-db) echo "2 256 memory.high 128" ;;
    coolify-redis | coolify-sentinel | coolify-log-drain) echo "2 256 memory.high 64" ;;
    coolify-*) echo "2 256 - 0" ;;
  esac
}

# Label values are slugs of the Coolify app name. "-ghcr" is the name an image-based
# app has until its first deploy after the domain cutover.
profile_for_label() {
  case "$1" in
    backend | backend-ghcr) echo "0 2048 memory.low 64" ;;
    frontend | frontend-ghcr) echo "0 2048 memory.low 16" ;;
    crowdset | crowdset-ghcr) echo "1 256 memory.high 1024" ;;
    compute | compute-ghcr) echo "1 256 memory.high 256" ;;
    chat | chat-*) echo "1 256 memory.high 128" ;;
  esac
}

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

warn() {
  echo "cozy-qos: $*" >&2
  failures=$((failures + 1))
}

# The systemd and cgroupfs Docker drivers use different paths.
container_cgroup() {
  local dir
  for dir in "$cgroup_root/system.slice/docker-$1.scope" "$cgroup_root/docker/$1"; do
    if [ -d "$dir" ]; then
      echo "$dir"
      return
    fi
  done
  return 1
}

write_value() {
  local file="$1" value="$2"
  [ "$(cat "$file" 2>/dev/null)" != "$value" ] || return 0
  [ "$dry_run" -eq 0 ] || return 0
  { printf '%s\n' "$value" >"$file"; } 2>/dev/null
}

apply_container() {
  local id="$1" name="$2" tier="$3" shares="$4" knob="$5" mib="$6" dir current memory="unchanged"
  [ "$knob" = "-" ] || memory="$knob=${mib}M"
  printf 'tier %s  %-46s cpu-shares=%s %s\n' "$tier" "$name" "$shares" "$memory"

  if ! current="$(docker inspect --format '{{.HostConfig.CpuShares}}' "$id" 2>/dev/null)"; then
    warn "$name stopped before it could be updated"
    return
  fi
  # docker update makes the runtime rewrite the cgroup, so it comes before the memory write.
  if [ "$current" != "$shares" ] && [ "$dry_run" -eq 0 ]; then
    docker update --cpu-shares "$shares" "$id" >/dev/null || warn "could not set CPU shares on $name"
  fi
  [ "$knob" != "-" ] || return 0

  if ! dir="$(container_cgroup "$id")"; then
    warn "no cgroup found for $name"
    return
  fi
  write_value "$dir/$knob" "$((mib * 1048576))" || warn "could not write $knob for $name"
  if [ "$knob" = memory.low ]; then
    floors="$floors$(dirname "$dir") $((mib * 1048576))
"
  fi
}

# The kernel caps a child's memory.low at its parent's, and the parent defaults to 0.
# Without this the container floors would protect nothing.
raise_parent_floors() {
  local parent total current
  while read -r parent total; do
    [ -n "$parent" ] || continue
    current="$(cat "$parent/memory.low" 2>/dev/null || echo 0)"
    if [ "$current" = max ] || [ "$current" -ge "$total" ]; then
      continue
    fi
    echo "parent  $(basename "$parent") memory.low=$((total / 1048576))M"
    write_value "$parent/memory.low" "$total" || warn "could not write memory.low for $(basename "$parent")"
  done < <(printf '%s' "$floors" | awk '{ sum[$1] += $2 } END { for (dir in sum) printf "%s %.0f\n", dir, sum[dir] }')
}

if [ ! -f "$cgroup_root/cgroup.controllers" ]; then
  echo "cozy-qos: cgroup v2 is not mounted at $cgroup_root" >&2
  exit 1
fi

# coolify.name holds the app UUID on current Coolify releases, so the app name comes from
# coolify.resourceName. "|" keeps empty labels in place.
containers="$(docker ps --no-trunc \
  --format '{{.ID}}|{{.Names}}|{{.Label "coolify.name"}}|{{.Label "coolify.resourceName"}}')"

while IFS='|' read -r id name label resource; do
  [ -n "$id" ] || continue
  profile="$(profile_for_name "$name")"
  [ -n "$profile" ] || profile="$(profile_for_label "$(lower "$resource")")"
  [ -n "$profile" ] || profile="$(profile_for_label "$(lower "$label")")"
  if [ -z "$profile" ]; then
    printf 'no tier %-46s left alone\n' "$name"
    continue
  fi
  read -r tier shares knob mib <<<"$profile"
  # stdin is the container list, so docker must not read it.
  apply_container "$id" "$name" "$tier" "$shares" "$knob" "$mib" </dev/null
done <<<"$containers"

raise_parent_floors

[ "$dry_run" -eq 0 ] || echo "Dry run, nothing changed."
[ "$failures" -eq 0 ]
