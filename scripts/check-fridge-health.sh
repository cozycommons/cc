#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

run_tests=0
run_live=0
live_timeout="${FRIDGE_HEALTH_TIMEOUT:-10}"
api_ready_url="${FRIDGE_HEALTH_API_URL:-https://api.cozycommons.dev/ready}"
sprout_health_url="${FRIDGE_HEALTH_SPROUT_URL:-https://sprout.cozycommons.dev/health}"

pass_count=0
fail_count=0
skip_count=0

usage() {
  cat <<'EOF'
Usage: scripts/check-fridge-health.sh [OPTIONS]

Validate the Cozy Fridge stack: migration contracts, schema consistency,
local test suites, and optional live service/node checks.

Default (no flags):
  Runs scripts/check-fridge-migration-contract.sh and verifies
  FRIDGE_SCHEMA_CONTRACT_VERSION consistency across migrations, the
  migration runner, readiness probes, and CI.

Options:
  --tests     Run local Fridge test suites (Go CLI, backend Fridge + MCP
              pytest, Sprout deploy:check, and Commons web Fridge tests).
              Missing toolchains or dependencies are skipped gracefully.
  --live      Check live endpoints (api.cozycommons.dev/ready and
              sprout.cozycommons.dev/health) and local `fridge doctor`
              (if installed) with strict timeouts.
  -h, --help  Show this help message and exit.

Environment overrides:
  FRIDGE_HEALTH_TIMEOUT     Per-check timeout in seconds for --live (default: 10)
  FRIDGE_HEALTH_API_URL     Override API readiness URL
  FRIDGE_HEALTH_SPROUT_URL  Override Sprout health URL

Exit status:
  0  All executed checks passed (skips allowed)
  1  One or more checks failed
  2  Invalid command-line arguments or environment configuration
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --tests)
      run_tests=1
      ;;
    --live)
      run_live=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\nRun with --help for usage.\n' "$1" >&2
      exit 2
      ;;
  esac
  shift
done

if ! [[ "$live_timeout" =~ ^[0-9]+$ ]] || [[ "$live_timeout" -le 0 ]]; then
  printf 'Invalid FRIDGE_HEALTH_TIMEOUT (must be a positive integer): %s\n' "$live_timeout" >&2
  exit 2
fi

section() {
  printf '\n== %s ==\n' "$1"
}

record_pass() {
  pass_count=$((pass_count + 1))
  printf '[PASS] %s\n' "$1"
}

record_fail() {
  fail_count=$((fail_count + 1))
  printf '[FAIL] %s\n' "$1" >&2
}

record_skip() {
  skip_count=$((skip_count + 1))
  printf '[SKIP] %s\n' "$1"
}

run_with_timeout() {
  local secs="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
    return
  fi
  if command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$secs" "$@"
    return
  fi
  "$@" &
  local cmd_pid=$!
  (
    sleep "$secs"
    kill -TERM "$cmd_pid" >/dev/null 2>&1 || true
    sleep 1
    kill -KILL "$cmd_pid" >/dev/null 2>&1 || true
  ) &
  local watcher_pid=$!
  local rc=0
  if wait "$cmd_pid"; then
    rc=0
  else
    rc=$?
  fi
  kill "$watcher_pid" >/dev/null 2>&1 || true
  wait "$watcher_pid" >/dev/null 2>&1 || true
  return "$rc"
}

check_migration_contract() {
  section "Migration contract & schema consistency"

  if bash "$repo_dir/scripts/check-fridge-migration-contract.sh"; then
    record_pass "scripts/check-fridge-migration-contract.sh"
  else
    record_fail "scripts/check-fridge-migration-contract.sh"
  fi

  local migration_dir="$repo_dir/projects/commons/backend/fridge/migrations"
  local version_file="$migration_dir/FRIDGE_SCHEMA_CONTRACT_VERSION"
  local contract_sql="$migration_dir/fridge_schema_contract.sql"
  local contract=""
  local latest=""
  local latest_file=""
  local contract_num=0
  local latest_num=0
  local consistency_ok=1

  if [[ ! -f "$version_file" ]]; then
    record_fail "FRIDGE_SCHEMA_CONTRACT_VERSION file is missing"
    return 0
  fi

  contract="$(tr -d '[:space:]' < "$version_file")"
  if ! [[ "$contract" =~ ^[0-9]+$ ]]; then
    record_fail "FRIDGE_SCHEMA_CONTRACT_VERSION is not a non-negative integer: $contract"
    return 0
  fi

  latest="$(find "$migration_dir" -maxdepth 1 -type f \
    -name '[0-9][0-9][0-9][0-9]_fridge_*.sql' -exec basename {} \; \
    | sed -E 's/^([0-9]{4}).*/\1/' | sort -n | tail -1)"
  if ! [[ "$latest" =~ ^[0-9]{4}$ ]]; then
    record_fail "No numbered Fridge SQL migrations found in $migration_dir"
    return 0
  fi

  contract_num="$((10#$contract))"
  latest_num="$((10#$latest))"
  if [[ "$contract_num" -ne "$latest_num" ]]; then
    printf '  FRIDGE_SCHEMA_CONTRACT_VERSION (%s) != latest migration (%s)\n' "$contract" "$latest" >&2
    consistency_ok=0
  fi

  if [[ ! -f "$contract_sql" ]] || ! grep -qF 'fridge_release_readiness()' "$contract_sql"; then
    printf '  fridge_schema_contract.sql missing or does not call fridge_release_readiness()\n' >&2
    consistency_ok=0
  fi

  if ! grep -qF 'FRIDGE_SCHEMA_CONTRACT_VERSION' "$repo_dir/projects/commons/backend/migration_runner.py"; then
    printf '  projects/commons/backend/migration_runner.py does not reference FRIDGE_SCHEMA_CONTRACT_VERSION\n' >&2
    consistency_ok=0
  fi

  if ! grep -qF 'fridge_release_readiness' "$repo_dir/projects/commons/backend/service_health.py"; then
    printf '  projects/commons/backend/service_health.py does not attest fridge_release_readiness\n' >&2
    consistency_ok=0
  fi

  if ! grep -qF 'FRIDGE_SCHEMA_CONTRACT_VERSION' "$repo_dir/.github/workflows/ci.yml" \
    || ! grep -qF 'scripts/check-fridge-migration-contract.sh' "$repo_dir/.github/workflows/ci.yml"; then
    printf '  .github/workflows/ci.yml does not check FRIDGE_SCHEMA_CONTRACT_VERSION / migration contract\n' >&2
    consistency_ok=0
  fi

  latest_file="$(find "$migration_dir" -maxdepth 1 -type f -name "${latest}_fridge_*.sql" | head -n 1)"
  if [[ -z "$latest_file" ]] || [[ ! -f "$latest_file" ]]; then
    printf '  Could not locate latest migration file for version %s\n' "$latest" >&2
    consistency_ok=0
  else
    local tables=""
    local table=""
    tables="$(sed -nE 's/^CREATE TABLE public\.([a-z0-9_]+).*/\1/p' \
      "$migration_dir"/[0-9][0-9][0-9][0-9]_fridge_*.sql | sort -u)"
    while IFS= read -r table; do
      [[ -n "$table" ]] || continue
      if ! grep -qF "ALTER TABLE public.$table ENABLE ROW LEVEL SECURITY" \
        "$migration_dir"/[0-9][0-9][0-9][0-9]_fridge_*.sql; then
        printf '  Table public.%s is missing ENABLE ROW LEVEL SECURITY\n' "$table" >&2
        consistency_ok=0
      fi
      if ! grep -qF "'$table'" "$latest_file"; then
        printf '  Table public.%s is missing from %s release readiness check\n' "$table" "$(basename "$latest_file")" >&2
        consistency_ok=0
      fi
      if ! grep -qF "$table" "$repo_dir/scripts/check-fridge-migration-contract.sh"; then
        printf '  Table public.%s is missing from scripts/check-fridge-migration-contract.sh\n' "$table" >&2
        consistency_ok=0
      fi
    done <<< "$tables"
  fi

  if [[ "$consistency_ok" -eq 1 ]]; then
    record_pass "FRIDGE_SCHEMA_CONTRACT_VERSION=$contract consistent across migrations, runner, readiness, and CI"
  else
    record_fail "FRIDGE_SCHEMA_CONTRACT_VERSION consistency check failed"
  fi
}

run_go_tests() {
  local fridge_dir="$repo_dir/projects/fridge"
  if ! command -v go >/dev/null 2>&1; then
    record_skip "Go Fridge CLI tests (go not installed)"
    return 0
  fi
  if (cd "$fridge_dir" && go vet ./... && go test -count=1 ./...); then
    record_pass "Go Fridge CLI tests (go vet + go test)"
  else
    record_fail "Go Fridge CLI tests"
  fi
}

run_backend_tests() {
  local backend_dir="$repo_dir/projects/commons/backend"
  local py=""
  if [[ -x "$backend_dir/.venv/bin/python" ]]; then
    py="$backend_dir/.venv/bin/python"
  elif command -v python3 >/dev/null 2>&1; then
    py="$(command -v python3)"
  elif command -v python >/dev/null 2>&1; then
    py="$(command -v python)"
  fi

  if [[ -z "$py" ]]; then
    record_skip "Backend Fridge + MCP pytest (python3 not installed)"
    return 0
  fi
  if ! "$py" -c 'import pytest, fastapi, fastmcp' >/dev/null 2>&1; then
    record_skip "Backend Fridge + MCP pytest (pytest/fastapi/fastmcp not available in $py)"
    return 0
  fi

  local test_files=()
  local candidate=""
  for candidate in \
    tests/test_fridge.py \
    tests/test_fridge_library.py \
    tests/test_fridge_mcp.py \
    tests/test_fridge_metrics.py \
    tests/test_arcade_fridge_maps.py \
    tests/test_sprout_mcp.py; do
    if [[ -f "$backend_dir/$candidate" ]]; then
      test_files+=("$candidate")
    fi
  done

  if [[ "${#test_files[@]}" -eq 0 ]]; then
    record_fail "Backend Fridge + MCP pytest (no Fridge test files found)"
    return 0
  fi

  if (cd "$backend_dir" && PYTHONPATH=. "$py" -m pytest -q "${test_files[@]}"); then
    record_pass "Backend Fridge + MCP pytest (${#test_files[@]} suites)"
  else
    record_fail "Backend Fridge + MCP pytest"
  fi
}

run_sprout_tests() {
  local sprout_dir="$repo_dir/projects/sprout"
  if ! command -v npm >/dev/null 2>&1; then
    record_skip "Sprout deploy:check (npm not installed)"
    return 0
  fi
  if [[ ! -d "$sprout_dir/node_modules" ]]; then
    record_skip "Sprout deploy:check (projects/sprout/node_modules not installed)"
    return 0
  fi
  if (cd "$sprout_dir" && npm run deploy:check); then
    record_pass "Sprout deploy:check"
  else
    record_fail "Sprout deploy:check"
  fi
}

run_web_fridge_tests() {
  local web_dir="$repo_dir/projects/commons/web"
  if ! command -v npm >/dev/null 2>&1; then
    record_skip "Commons web Fridge tests (npm not installed)"
    return 0
  fi
  if [[ ! -d "$web_dir/node_modules" ]]; then
    record_skip "Commons web Fridge tests (projects/commons/web/node_modules not installed)"
    return 0
  fi
  if (cd "$web_dir" && npm test -- --run src/fridge); then
    record_pass "Commons web Fridge tests"
  else
    record_fail "Commons web Fridge tests"
  fi
}

check_http_endpoint() {
  local label="$1"
  local url="$2"
  local expected_substring="$3"
  local body=""
  if ! body="$(curl --silent --show-error --fail --location \
    --connect-timeout "$live_timeout" --max-time "$live_timeout" \
    "$url" 2>&1)"; then
    record_fail "$label ($url): $body"
    return 0
  fi
  if [[ -n "$expected_substring" ]] && ! printf '%s' "$body" | grep -qF "$expected_substring"; then
    record_fail "$label ($url): unexpected response body"
    return 0
  fi
  record_pass "$label ($url)"
}

check_live_stack() {
  section "Live Fridge health checks (timeout: ${live_timeout}s)"

  if ! command -v curl >/dev/null 2>&1; then
    record_fail "Live HTTP checks (curl not installed)"
  else
    check_http_endpoint "Commons API readiness" "$api_ready_url" '"ready"'
    check_http_endpoint "Sprout worker health" "$sprout_health_url" '"ok"'
  fi

  if ! command -v fridge >/dev/null 2>&1; then
    record_skip "Local fridge doctor (fridge binary not installed on PATH)"
  else
    local doctor_out=""
    if doctor_out="$(run_with_timeout "$live_timeout" fridge doctor 2>&1)"; then
      record_pass "Local fridge doctor"
    else
      record_fail "Local fridge doctor (failed or timed out after ${live_timeout}s)"
      printf '%s\n' "$doctor_out" >&2
    fi
  fi
}

check_migration_contract

if [[ "$run_tests" -eq 1 ]]; then
  section "Local Fridge test suites"
  run_go_tests
  run_backend_tests
  run_sprout_tests
  run_web_fridge_tests
fi

if [[ "$run_live" -eq 1 ]]; then
  check_live_stack
fi

printf '\nFridge health summary: %d passed, %d failed, %d skipped.\n' \
  "$pass_count" "$fail_count" "$skip_count"

if [[ "$fail_count" -gt 0 ]]; then
  exit 1
fi
exit 0
