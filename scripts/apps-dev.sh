#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [ -n "${DOCKER_CONTEXT:-}" ]; then
  DOCKER_ENDPOINT="$(docker context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}')"
else
  DOCKER_ENDPOINT="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}"
fi
case "$DOCKER_ENDPOINT" in
  unix://*) ;;
  *) echo 'The apps prototype requires a local Unix-socket Docker endpoint.' >&2; exit 1 ;;
esac
case "${1:-help}" in
  setup)
    python3 -c 'import sys; sys.exit(0 if (3, 12) <= sys.version_info[:2] < (3, 14) else "Apps requires Python 3.12 or 3.13")'
    mkdir -p .apps-dev
    python3 - <<'PY'
import json, pathlib, secrets
p=pathlib.Path('.apps-dev')
dest=p/'users.json'
if not dest.exists():
    dest.write_text(json.dumps({user:secrets.token_urlsafe(32) for user in ['owner','friend','viewer','outsider']},indent=2)+'\n')
    dest.chmod(0o600)
PY
    python3 -m venv .apps-dev/venv
    .apps-dev/venv/bin/pip install --require-hashes --only-binary=:all: -r projects/commons/backend/app_runtime/requirements.txt
    .apps-dev/venv/bin/pip download --require-hashes --only-binary=:all: --no-deps \
      --platform any --implementation py --abi none \
      -r projects/commons/backend/app_runtime/tests/requirements.txt -d .apps-dev/wheels
    if [ "${APPS_DOCKER_GHA_CACHE:-0}" = 1 ]; then
      docker buildx build --load \
        --cache-from=type=gha,scope=apps-manager \
        --cache-to=type=gha,scope=apps-manager,mode=max \
        -t cc-apps-local-manager -f infra/apps/Dockerfile .
      docker buildx build --load \
        --cache-from=type=gha,scope=apps-runtime \
        --cache-to=type=gha,scope=apps-runtime,mode=max \
        -t cc-apps-runtime:local -f infra/apps/runtime/Dockerfile .
    else
      docker compose --env-file /dev/null -f infra/apps/compose.yaml --profile build build
    fi
    ;;
  start)
    docker compose --env-file /dev/null -f infra/apps/compose.yaml up -d manager proxy
    attempts=0
    until curl --noproxy '*' --fail --silent http://127.0.0.1:8091/health >/dev/null 2>&1; do
      attempts=$((attempts + 1))
      if [ "$attempts" -ge 30 ]; then
        echo 'Apps manager did not become ready within 30 seconds.' >&2
        exit 1
      fi
      sleep 1
    done
    ;;
  stop)
    # Quiesce scheduled backups before stopping app containers.
    docker compose --env-file /dev/null -f infra/apps/compose.yaml stop manager
    # Stop only containers labelled as this prototype's apps.
    docker ps -q --filter label=cc.apps | while IFS= read -r container; do
      if [ -n "$container" ]; then
        instance="$(docker inspect --format '{{index .Config.Labels "cc.apps.instance"}}' "$container")"
        # Unlabelled instances are pre-hosted local prototypes. Never stop a
        # hosted app merely because it shares this Docker daemon.
        case "$instance" in
          ''|'<no value>'|cc-apps-local-) docker stop "$container" ;;
        esac
      fi
    done
    docker compose --env-file /dev/null -f infra/apps/compose.yaml stop
    ;;
  status)
    docker compose --env-file /dev/null -f infra/apps/compose.yaml ps
    ;;
  cli|mcp|smoke)
    action="$1"
    shift
    export PYTHONPATH="$ROOT/projects/commons/backend"
    export COMMONS_TOKEN
    COMMONS_TOKEN="$(.apps-dev/venv/bin/python -c 'import json,os; print(json.load(open(".apps-dev/users.json"))[os.environ.get("COMMONS_USER","owner")])')"
    case "$action" in
      cli) exec .apps-dev/venv/bin/python -m app_runtime.cli "$@" ;;
      mcp) exec .apps-dev/venv/bin/python -m app_runtime.mcp_server ;;
      smoke) exec .apps-dev/venv/bin/python -m app_runtime.tests.smoke ;;
    esac
    ;;
  *) echo 'Usage: scripts/apps-dev.sh setup|start|stop|status|cli|mcp|smoke' ;;
esac
