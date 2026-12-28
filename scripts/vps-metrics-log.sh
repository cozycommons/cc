#!/usr/bin/env bash
# Append one sample of host and container usage to the VPS metrics CSV.
# Runs as root from cron every five minutes; vps-health.sh --trend reads it.
set -euo pipefail

log="${VPS_METRICS_LOG:-/var/log/vps-metrics.csv}"
proc="${VPS_METRICS_PROC:-/proc}"
fridge="${VPS_METRICS_FRIDGE:-/var/lib/cozy-fridge-cache}"
max_lines=42000
keep_lines=40000
header="ts,kind,name,cpu_pct,mem_mib,pids"

# Root appends to this path, so a planted link must not redirect the write.
if [ -L "$log" ]; then
  echo "vps-metrics-log: refusing to write through a symlink" >&2
  exit 1
fi

cpu_ticks() {
  awk '/^cpu / { total = 0; for (i = 2; i <= 9; i++) total += $i; print total, $5 + $6; exit }' "$proc/stat"
}

# Prints "<used percent> <available MiB>".
disk_usage() {
  df -Pm "$1" | awk 'NR == 2 { sub(/%/, "", $5); print $5, $4 }'
}

ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# The docker stats call takes about two seconds, which is also the CPU sample window.
before="$(cpu_ticks)"
containers="$(timeout 60 docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.PIDs}}' |
  awk -F, -v ts="$ts" '
    BEGIN {
      mib["B"] = 1 / 1048576; mib["KiB"] = 1 / 1024; mib["MiB"] = 1
      mib["GiB"] = 1024; mib["TiB"] = 1048576
    }
    NF == 4 {
      sub(/%/, "", $2)
      split($3, usage, " ")
      unit = usage[1]
      gsub(/[0-9.]/, "", unit)
      if (unit in mib && $4 ~ /^[0-9]+$/)
        printf "%s,ctr,%s,%s,%.1f,%s\n", ts, $1, $2, (usage[1] + 0) * mib[unit], $4
    }')" || {
  echo "vps-metrics-log: docker stats failed, logging the host only" >&2
  containers=""
}
after="$(cpu_ticks)"
cpu="$(echo "$before $after" | awk '{
  total = $3 - $1
  busy = total - ($4 - $2)
  printf "%.1f", (total > 0 ? 100 * busy / total : 0)
}')"

read -r mem_used memory < <(awk '
  /^MemTotal:/ { mem_total = $2 }
  /^MemAvailable:/ { avail = $2 }
  /^SwapTotal:/ { swap_total = $2 }
  /^SwapFree:/ { swap_free = $2 }
  END {
    used = (mem_total > avail ? mem_total - avail : 0)
    printf "%d avail=%dM;swap=%dM\n", used / 1024, avail / 1024, (swap_total - swap_free) / 1024
  }' "$proc/meminfo")

read -r pct avail < <(disk_usage /)
detail="$memory;root=${pct}%;root_avail=${avail}M"
if mountpoint -q "$fridge"; then
  read -r pct avail < <(disk_usage "$fridge")
  detail="$detail;fridge=${pct}%;fridge_avail=${avail}M"
fi

[ -s "$log" ] || echo "$header" >"$log"
printf '%s\n' "$ts,host,system,$cpu,$mem_used,$detail" ${containers:+"$containers"} >>"$log"

if [ "$(wc -l <"$log")" -gt "$max_lines" ]; then
  trimmed="$(mktemp "$log.XXXXXX")"
  trap 'rm -f "$trimmed"' EXIT
  {
    echo "$header"
    tail -n "$((keep_lines - 1))" "$log"
  } >"$trimmed"
  chmod 0644 "$trimmed"
  mv "$trimmed" "$log"
fi
