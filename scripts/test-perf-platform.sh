#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
backend_dir="$repo_dir/projects/commons/backend"
web_dir="$repo_dir/projects/commons/web"
RUFF_VERSION="$(sed -n 's/^ruff==\([0-9.]*\).*/\1/p' "$repo_dir/requirements-ci.txt")"
PERF_PACKAGES='packages/cozy-perf packages/cozy-cli infra/apps/perf-ingest projects/perf'

usage() {
  cat <<'USAGE'
Usage: scripts/test-perf-platform.sh [backend] [web] [e2e] [node] [packages]

Runs every check of the perf and reliability platform, or only the named groups:

  backend   Load telemetry, compression, route usage, Fridge and readiness tests, and ruff
  web       Kids Arcade, Arcade, lobby and chunk-recovery tests, and eslint
  e2e       Production build, then the Kids Arcade speed run in headless Chrome
  node      The `fridge serve` Go tests (skipped without Go)
  packages  npm test in the perf packages, after npm ci in those that have a lockfile and no node_modules,
            and the built perf page in headless Chrome on the real Worker

It works from any worktree. A worktree without its own virtualenv or node_modules
borrows those of the main checkout. Only the installs of the packages group stay, and Git ignores those.

Environment:
  BACKEND_VENV_DIR      Backend virtualenv to use
  WEB_NODE_MODULES_DIR  Commons web node_modules to use
  CHROME_PATH           Chrome for the e2e and packages groups
  GO                    Go command for the node group

Exit status: 0 when every check passed, 1 when one failed, 2 for a wrong argument.
USAGE
}

groups=''
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    backend|web|e2e|node|packages) groups="$groups $1" ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown argument: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done
groups="${groups:- backend web e2e node packages}"

wanted() {
  case "$groups " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/perf-platform.XXXXXX")"
borrowed_link=''
names=()
pids=()
failed=0

cleanup() {
  local pid
  for pid in ${pids[@]+"${pids[@]}"}; do
    kill "$pid" 2>/dev/null || true
  done
  if [[ -n "$borrowed_link" && -L "$borrowed_link" ]]; then rm -f "$borrowed_link"; fi
  rm -rf "$work_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

main_checkout() {
  local common
  common="$(cd "$repo_dir" && cd "$(git rev-parse --git-common-dir)" && pwd)"
  dirname "$common"
}

fail_setup() {
  printf 'FAIL  %s\n' "$1" >&2
  failed=1
}

start() {
  local name="$1"
  shift
  names+=("$name")
  "$@" >"$work_dir/$name.log" 2>&1 &
  pids+=("$!")
}

in_dir() {
  cd "$1"
  shift
  "$@"
}

find_python() {
  local dir
  for dir in ${BACKEND_VENV_DIR:+"$BACKEND_VENV_DIR"} "$backend_dir/.venv" "$(main_checkout)/projects/commons/backend/.venv"; do
    if [[ -x "$dir/bin/python" ]]; then
      printf '%s\n' "$dir/bin/python"
      return 0
    fi
  done
  return 1
}

run_ruff() {
  cd "$repo_dir"
  if command -v ruff >/dev/null 2>&1 && [[ "$(ruff --version)" == "ruff $RUFF_VERSION" ]]; then
    ruff check .
  else
    uvx "ruff@$RUFF_VERSION" check .
  fi
}

run_pytest() {
  cd "$backend_dir"
  PYTHONPATH=. "$python" -m pytest -q -p no:cacheprovider "$@"
}

run_fridge_pytest() {
  cd "$backend_dir"
  run_pytest tests/test_fridge*.py tests/test_arcade_fridge_maps.py tests/test_bo1_fridge.py
}

start_backend() {
  start ruff run_ruff
  if ! python="$(find_python)"; then
    fail_setup 'backend: no virtualenv. Run scripts/dice-dev.sh setup, or set BACKEND_VENV_DIR.'
    return 0
  fi
  start backend-telemetry run_pytest \
    tests/test_arcade_performance.py tests/test_arcade_performance_summary.py tests/test_arcade_performance_db.py \
    tests/test_arcade_kids.py tests/test_arcade_agent_tools.py tests/test_cozy_perf.py tests/test_perf_mcp.py \
    tests/test_route_usage.py tests/test_route_usage_db.py tests/test_espn_public_compression.py \
    tests/test_service_health.py tests/test_arcade_package.py tests/test_api_egress.py tests/test_arcade_vault.py tests/test_arcade_handheld.py tests/test_supabase_jwt.py
  start backend-fridge run_fridge_pytest
  # The slowest file, in three parts. The last runs whatever the others leave, so a new test is never missed.
  start backend-mcp-safety-1 run_pytest tests/test_cc_mcp_tool_safety.py -k 'no_token or missing_scope'
  start backend-mcp-safety-2 run_pytest tests/test_cc_mcp_tool_safety.py -k 'pre_commons or read_only_token'
  start backend-mcp-safety-3 run_pytest tests/test_cc_mcp_tool_safety.py \
    -k 'not (no_token or missing_scope or pre_commons or read_only_token)'
}

find_node_modules() {
  local dir
  [[ -d "$web_dir/node_modules" ]] && return 0
  dir="${WEB_NODE_MODULES_DIR:-$(main_checkout)/projects/commons/web/node_modules}"
  if [[ ! -d "$dir" ]]; then
    fail_setup "web: no node_modules. Run npm ci in projects/commons/web, or set WEB_NODE_MODULES_DIR."
    return 1
  fi
  if ! cmp -s "$web_dir/package-lock.json" "$(dirname "$dir")/package-lock.json"; then
    fail_setup "web: $dir was installed from another package-lock.json. Run npm ci in projects/commons/web."
    return 1
  fi
  # A dangling link from a killed run would make ln fail.
  if [[ -L "$web_dir/node_modules" ]]; then rm -f "$web_dir/node_modules"; fi
  borrowed_link="$web_dir/node_modules"
  ln -s "$dir" "$borrowed_link"
}

run_e2e() {
  cd "$web_dir"
  VITE_API_URL=http://127.0.0.1:8000 VITE_SUPABASE_URL=http://127.0.0.1:54321 \
    VITE_SUPABASE_ANON_KEY=sb_publishable_ci_placeholder \
    npm run build -- --outDir "$work_dir/dist" --emptyOutDir
  npm run test:arcade-kids -- --dist "$work_dir/dist"
}

start_web() {
  start web-tests-kids in_dir "$web_dir" npm test -- src/arcade/KidsArcade.test.jsx src/lazyWithRecovery.test.jsx src/chunkRecovery.test.js \
    src/perf nginx.test.js src/arcade/policy.test.js src/CspBoundary.test.jsx
  start web-tests-arcade in_dir "$web_dir" npm test -- src/arcade/Arcade.test.jsx
  start web-tests-lobbies in_dir "$web_dir" npm test -- src/arcade/Bo1Lobby.test.jsx src/arcade/OpenbfLobby.test.jsx
  start web-lint in_dir "$web_dir" npm run lint
}

start_node() {
  local go_command="${GO:-go}"
  if ! command -v "$go_command" >/dev/null 2>&1; then
    printf 'SKIP  fridge-node: Go is not installed. CI runs these tests.\n'
    return 0
  fi
  start fridge-node in_dir "$repo_dir/projects/fridge" "$go_command" test ./internal/node/
}

run_perf_browser() {
  cd "$repo_dir/projects/perf"
  npm run typecheck
  npm run build:frontend -- --outDir "$work_dir/perf-dist" --emptyOutDir
  npm run test:e2e -- --dist "$work_dir/perf-dist"
}

start_packages() {
  local package
  # One at a time and before any test, because the ingest tests also use the install of projects/perf.
  for package in $PERF_PACKAGES; do
    if [[ -f "$repo_dir/$package/package-lock.json" && ! -d "$repo_dir/$package/node_modules" ]]; then
      if ! (cd "$repo_dir/$package" && npm ci --ignore-scripts --no-audit --no-fund) >"$work_dir/install.log" 2>&1; then
        tail -20 "$work_dir/install.log" >&2
        fail_setup "$package: npm ci failed."
        return 0
      fi
    fi
  done
  for package in $PERF_PACKAGES; do
    if [[ "$package" != packages/cozy-cli ]]; then start "$(basename "$package")" in_dir "$repo_dir/$package" npm test; fi
  done
  start perf-browser run_perf_browser
}

report() {
  local index=0 name
  while [[ "$index" -lt "${#pids[@]}" ]]; do
    name="${names[$index]}"
    if wait "${pids[$index]}"; then
      printf 'PASS  %s\n' "$name"
      grep -E '(passed|Tests +|"p99Ms"|^ℹ pass)' "$work_dir/$name.log" | tail -1 | sed 's/^ */      /' || true
    else
      failed=1
      printf 'FAIL  %s\n' "$name"
      tail -60 "$work_dir/$name.log" | sed 's/^/      /'
    fi
    index=$((index + 1))
  done
  names=()
  pids=()
}

if wanted backend; then start_backend; fi
if wanted web || wanted e2e; then
  if find_node_modules; then
    if wanted web; then start_web; fi
    if wanted e2e; then start e2e-arcade-kids run_e2e; fi
  fi
fi
if wanted node; then start_node; fi
if wanted packages; then start_packages; fi

report
# Its live tests time a real Chrome, which starves next to everything above.
if wanted packages; then start cozy-cli in_dir "$repo_dir/packages/cozy-cli" npm test; fi
report

if [[ "$failed" -ne 0 ]]; then
  printf '\nPerf platform checks failed.\n' >&2
  exit 1
fi
printf '\nPerf platform checks passed.\n'
