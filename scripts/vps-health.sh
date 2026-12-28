#!/usr/bin/env bash
# Show a live VPS health snapshot, or usage trends with --trend.
# --trend lists live containers and the largest past ones. Add --all for every logged container.
set -euo pipefail

log="${VPS_METRICS_LOG:-/var/log/vps-metrics.csv}"
fridge="/var/lib/cozy-fridge-cache"

show_trend() {
  local show_all="$1"
  if [ ! -f "$log" ]; then
    echo "No metrics logged yet ($log)."
    return
  fi
  python3 - "$log" "$show_all" <<'PY'
import csv
import re
import sys
from collections import defaultdict

# Host samples hold key=value pairs. Older rows have no disk keys.
HOST = (
    ("avail", "Memory available", "M", min),
    ("swap", "Swap used", "M", max),
    ("root", "Root disk used", "%", max),
    ("root_avail", "Root disk available", "M", min),
    ("fridge", "Fridge used", "%", max),
    ("fridge_avail", "Fridge available", "M", min),
)
PAIR = re.compile(r"(\w+)=(-?\d+(?:\.\d+)?)(?:M|%)?(?=;|$)")

TOP_BY_PEAK = 15
show_all = sys.argv[2] == "1"

containers, host = defaultdict(list), defaultdict(list)
last_seen = {}
first_ts = last_ts = None
with open(sys.argv[1], newline="", errors="replace") as handle:
    for row in csv.DictReader(handle):
        kind = row.get("kind")
        if kind == "host":
            for field in ("cpu_pct", "mem_mib", "pids"):
                for key, value in PAIR.findall(row.get(field) or ""):
                    host[key].append(float(value))
        elif kind == "ctr":
            try:
                sample = float(row["mem_mib"]), int(row["pids"])
            except (TypeError, ValueError):
                continue
            containers[row["name"]].append(sample)
            last_seen[row["name"]] = row["ts"]
        else:
            continue
        first_ts, last_ts = first_ts or row["ts"], row["ts"]

print(f"=== TRENDS {first_ts or '-'} -> {last_ts or '-'} ({sys.argv[1]}) ===")
print("\n--- HOST MEMORY, DISK & FRIDGE ---")
print(f"{'METRIC':<20} {'SAMPLES':>7} {'FIRST':>9} {'NOW':>9} {'DELTA':>9} {'WORST':>9}")
for key, label, unit, worst in HOST:
    values = host.get(key)
    if not values:
        print(f"{label:<20} {0:>7} {'no data':>9}")
        continue
    first, now = values[0], values[-1]
    print(
        f"{label:<20} {len(values):>7} {f'{first:.0f}{unit}':>9} {f'{now:.0f}{unit}':>9} "
        f"{f'{now - first:+.0f}{unit}':>9} {f'{worst(values):.0f}{unit}':>9}"
    )

def peak_memory(name):
    return max(value[0] for value in containers[name])


shown = set(containers)
if not show_all:
    # Compare with the newest container sample, because a host row can be logged without any containers.
    newest = max(last_seen.values(), default=None)
    shown = {name for name in containers if last_seen[name] == newest}
    shown.update(sorted(containers, key=peak_memory, reverse=True)[:TOP_BY_PEAK])

print("\n--- CONTAINER MEMORY ---")
print(f"{'CONTAINER':<46} {'SAMPLES':>7} {'FIRST':>7} {'NOW':>7} {'DELTA':>8} {'MAX':>7} {'PIDS':>5}")
for name in sorted(shown, key=lambda name: containers[name][-1][0], reverse=True):
    values = containers[name]
    first, now, peak = values[0][0], values[-1][0], peak_memory(name)
    print(
        f"{name[:46]:<46} {len(values):>7} {first:>6.1f}M {now:>6.1f}M "
        f"{now - first:>+7.1f}M {peak:>6.1f}M {values[-1][1]:>5}"
    )
if len(shown) < len(containers):
    print(f"\n{len(containers) - len(shown)} past containers hidden. Add --all to list them.")
PY
}

show_live() {
  local cpus kills
  cpus="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)"

  echo "=== VPS HEALTH ($(date -u +%Y-%m-%dT%H:%M:%SZ)) ==="
  uptime

  echo
  echo "--- CPU & PRESSURE ($cpus vCPU; watch load>$cpus, wa>10, st>5) ---"
  vmstat 1 2 | awk 'NR == 2 || NR == 4'
  for resource in cpu memory io; do
    if [ -r "/proc/pressure/$resource" ]; then
      printf '%-7s %s\n' "$resource" "$(head -n 1 "/proc/pressure/$resource")"
    fi
  done

  echo
  echo "--- MEMORY & SWAP (watch available < 2 GiB) ---"
  free -h

  echo
  echo "--- DISK (watch root > 70%, Fridge > 85%) ---"
  if mountpoint -q "$fridge"; then
    df -h / "$fridge"
  else
    df -h /
    echo "Fridge cache is not mounted"
  fi

  echo
  echo "--- BUILDKIT CACHE ---"
  sudo -n timeout 60 docker buildx du 2>/dev/null |
    grep -E '^(Shared|Private|Reclaimable|Total):' || echo "Unavailable"

  echo
  echo "--- TOP CONTAINERS BY MEMORY ---"
  sudo -n timeout 60 docker stats --no-stream \
    --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.PIDs}}' |
    { read -r heading; echo "$heading"; sort -k3 -hr | awk 'NR <= 15'; } || echo "Unavailable"

  echo
  echo "--- RECENT OOM KILLS (30d) ---"
  # --grep exits 1 when nothing matches, so check access separately. A lowercase pattern ignores case.
  if sudo -n journalctl -k -n 0 >/dev/null 2>&1; then
    kills="$(sudo -n journalctl -q -k --since "30 days ago" --grep="oom-killer|killed process" 2>&1 |
      tail -n 5)" || true
    echo "${kills:-None}"
  else
    echo "Unavailable"
  fi
}

case "$*" in
  "") show_live ;;
  --trend) show_trend 0 ;;
  "--trend --all") show_trend 1 ;;
  *)
    echo "Usage: vps-health.sh [--trend [--all]]" >&2
    exit 2
    ;;
esac
