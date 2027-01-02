#!/usr/bin/env python3
"""Select project suites from a GitHub event's complete git diff."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess


FRONTEND_PROJECTS = ("arcade", "bikes", "chefs", "coach", "crowdset", "dice", "design", "trips", "floor-planner", "fridge", "sousvide")
BACKEND_PROJECTS = ("api_egress", "arcade", "beli", "bikes", "cc_mcp", "chefs", "coach", "commons", "dice", "espn", "floor_planner", "fridge", "maple", "partiful", "resy", "sousvide", "spotify", "trips")
BIKES = "projects/commons/backend/bikes/"
# The offline ingest and evaluation have their own DuckDB lockfile; main:app does not import them.
BIKES_OFFLINE = {BIKES + name for name in (
    "backtest.py", "basemap.py", "benchmark.py", "ingest.py", "metrics.py", "status_history.py", "synthetic.py",
    "weather_history.py",
)} | {"projects/commons/backend/requirements-bikes.in", "projects/commons/backend/requirements-bikes.txt"}
# The API runs these, and the offline suite (bikes/tests) tests them too.
BIKES_SHARED = {BIKES + name for name in (
    "calibration.py", "conditions.py", "features.py", "forecast.py", "gbfs.py", "model.py", "plan.py", "recorder.py", "wait.py",
    "wait_model.json", "day_profiles.json.gz",
)}
# A project whose suites also run when these projects change, because it imports them.
DEPENDENTS = {"sousvide": ("chefs",)}  # chefs.roast runs the sous vide heat model and page parts
BACKEND_DEPENDENTS = {**DEPENDENTS, "fridge": ("arcade", "cc_mcp")}
INTEGRATIONS = {"beli", "espn", "maple", "partiful", "resy", "spotify"}
BACKEND_SHARD_LIMITS = (20, 60, 120)
FRONTEND_SHARD_LIMITS = (30, 100)
FRONTEND_JOBS = ("frontend-tests", "frontend-container", "arcade-pages")
JOBS = (*FRONTEND_JOBS, "backend-tests", "backend-container", "trips", "crowdset", "crowdset-container", "compute", "bikes", "apps", "workout", "cozy-apps", "app-edge", "chat", "clients", "fridge", "arcade-relay", "arcade-rooms")
COZY_APP_MANIFEST = Path("infra/apps/edge/apps.json")
BACKEND_REQUIRED_JOBS = ("supply-chain", "lint")
FRONTEND_REQUIRED_JOBS = ("lint",)  # lint also runs the tests of this script
CONTAINER_SUITES = {
    "frontend-container": "frontend-tests",
    "backend-container": "backend-tests",
    "crowdset-container": "crowdset",
}
CONTAINER_INPUTS = {
    "frontend-container": {"projects/commons/web/Dockerfile", "projects/commons/web/nginx.conf"},
    "backend-container": {"projects/commons/backend/Dockerfile", "projects/commons/backend/release.py"},
    "crowdset-container": {"projects/commons/backend/crowdset/Dockerfile"},
}
MIGRATION_TESTS = {
    "test_migration_convergence.py",
    "test_migration_runner.py",
    "test_migration_upgrades.py",
}
MIGRATION_INPUTS = {
    "projects/commons/backend/migration_runner.py",
    "projects/commons/backend/release.py",
    "projects/commons/backend/schema_catalog_v1.sql",
    "projects/commons/backend/tests/migration_harness.py",
}
SHARED_BACKEND_INPUTS = {
    "package.json", "package-lock.json", "scripts/bootstrap-dice-test-db.sh",
    "scripts/reset-local-dice-db.sh", "scripts/supabase-test-scaffold.sql",
    "scripts/ci-rest-proxy.py", "scripts/lib/supabase-db-url.sh",
    "scripts/test-supabase-db-url.sh",
    "scripts/test-migration-upgrades.sh",
    "scripts/migrations.py", "scripts/test_migrations.py",
}


TRIPS_SHARED_INPUTS = SHARED_BACKEND_INPUTS | {
    "infra/supabase/trips-local.toml", "infra/supabase/dice-local-table-grants.sql",
    "projects/commons/backend/requirements.in", "projects/commons/backend/requirements.txt",
    "projects/commons/backend/migration_runner.py", "projects/commons/backend/schema_catalog_v1.sql",
}
ENV_EXAMPLES = {"projects/commons/backend/.env.example", "projects/commons/web/.env.example"}
LINT_INPUTS = {
    ".hadolint.yaml", ".oxlintrc.json", "pyproject.toml", "requirements-ci.in", "requirements-ci.txt",
    "scripts/check-design-drift.mjs", "scripts/test_check_design_drift.mjs",
}
MCP_PROVIDER_TESTS = {
    "test_arcade_agent_tools.py", "test_beli_agent_tools.py", "test_espn_agent_tools.py",
    "test_floor_planner_agent_integration.py", "test_fridge_mcp.py", "test_maple_mcp.py",
    "test_mcp_validation.py", "test_partiful_agent_tools.py", "test_resy_agent_tools.py",
    "test_spotify_agent_tools.py",
}


WEB = "projects/commons/web/"
ARCADE_WEB = ("src/arcade/", "public/arcade", "e2e/arcade-pages", "src/KidsOpening.", "src/kidsRetry.", "src/perf/useArcadeLoad.")
ARCADE_SHARED_FILES = {
    "src/api.js", "src/components/AccountMenu.jsx", "src/App.jsx", "src/main.jsx", "src/boot.js",
    "src/supabase.js", "e2e/chrome.mjs", "csp.js", "package.json", "package-lock.json", "vite.config.js", "index.html",
}
ARCADE_PLAYER = tuple("projects/commons/backend/arcade/" + path for path in ("bo1_web/", "mw2_web/", "openbf_web/", "game_web/", "frame."))
ARCADE_SMOKE = ["smoke"]
ARCADE_FULL = [
    "desktop-signed-out 1/2", "desktop-signed-out 2/2",
    "desktop-signed-in 1/5", "desktop-signed-in 2/5", "desktop-signed-in 3/5", "desktop-signed-in 4/5", "desktop-signed-in 5/5",
    "phone-signed-out", "phone-signed-in 1/3", "phone-signed-in 2/3", "phone-signed-in 3/3",
]
STANDALONE_PROJECTS = ("projects/cozy-mahjong/", "projects/loop/", "projects/monopoly-deal/", "projects/tetris-engine/", "projects/vpn/")
OPS_SCRIPTS = {
    "arcade-watch.py", "bo1-boot-budget.mjs", "check-dependency-age.py",
    "cozy-env.py", "cozy-firewall-guard.sh", "cozy-hibernate.py", "cozy-qos-apply.sh", "cozy-rollback.py", "cozy-tester.py",
    "deploy-metrics.py", "offsite-backup.py", "prune-ghcr-versions.py", "scan-dependencies.sh",
    "stack-judge.py",
    "test-perf-platform.sh", "test_bo1_boot_budget.mjs", "test_verify_live.mjs", "verify-backups.py",
    "verify-live.mjs", "vps_disk.py",
}
# The page header and styles that Cozy Apps bundle from Commons. deploy-workers.yml repeats these lists.
COMMONS_SHELL = tuple(WEB + name for name in (
    "csp.js", "src/auth/accountsHere.js", "src/auth/googleSignIn.js", "src/base.css", "src/chunkRecovery.js",
    "src/coach/TapeMark.jsx", "src/components/", "src/credentialImages.js", "src/design/shadcn-theme.css",
    "src/dice/anonymous.js", "src/dice/components/PlayerAvatar.jsx", "src/dice/playerIdentity.js",
    "src/lazyWithRecovery.js", "src/projects/",
))
CHEFS_SOURCES = (*COMMONS_SHELL, *(WEB + name for name in (
    "src/analytics/measureApp.js", "src/analytics/visit.js", "src/chefs/", "src/optionalImport.js",
    "src/perf/forensics.js", "src/perf/incident.js", "src/perf/perfClient.js", "src/sousvide/",
)))
SMART_HOME_SOURCES = (*COMMONS_SHELL, "packages/apartment-3d/", *(WEB + name for name in (
    "sandboxConstants.js", "src/auth/authHint.js", "src/auth/sessionSync.js", "src/lib/", "src/runtimeConfig.js", "src/smart-home/",
)))
BUNDLED_SOURCES = {"projects/chefs": CHEFS_SOURCES, "projects/smart-home": SMART_HOME_SOURCES}
TEST_FILE = re.compile(r"\.(test|spec)\.[cm]?[jt]sx?$")
SHARED_WEB_DIRS = ("src/json-render/", "src/components/ui/", "src/lib/")
SHARED_WEB_FILES = {
    "src/design/commons-theme.css", "src/design/shadcn-theme.css",
    "package.json", "package-lock.json", "postcss.config.js",
}


def shard_list(count, limits):
    shards = 1 + sum(count > limit for limit in limits)
    return list(range(1, shards + 1))


def backend_test_project(path):
    name = Path(path).name
    if name.startswith(("test_cc_mcp", "test_chat_mcp", "test_commons_agent_tools", "test_perf_mcp", "test_sprout_mcp", "test_vital_mcp", "test_workout_mcp")):
        return "cc_mcp"
    return next((p for p in BACKEND_PROJECTS if name == f"test_{p}.py" or name.startswith(f"test_{p}_")), None)


def select(paths, test_files, *, event_name="pull_request", previous_apps=None):
    manifest = json.loads((Path(__file__).resolve().parents[1] / COZY_APP_MANIFEST).read_text())
    cozy_apps = set()
    for app in manifest["apps"]:
        slug, directory = app["slug"], app["project_dir"]
        if not re.fullmatch(r"[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}", slug) or directory != f"projects/{slug}":
            raise ValueError(f"Invalid Cozy App project directory: {directory!r}")
        if slug != "workout":
            cozy_apps.add(directory)
    previous = {app["slug"]: app for app in previous_apps or []}
    retired = tuple(f"projects/{slug}/" for slug in previous if f"projects/{slug}" not in cozy_apps and slug != "workout")
    cozy_app_dirs = set()
    merge_group = event_name == "merge_group"
    container_inputs = set()
    full_arcade = event_name == "workflow_dispatch"
    crowdset_build = False
    frontend, backend = set(), set()
    crowdset = False
    compute = False
    bikes = False
    apps = False
    workout = app_edge = False
    clients = trips = mcp_providers = migrations = False
    chat = False
    fridge = False
    arcade_relay = arcade_rooms = False

    for path in paths:
        container_inputs.update(job for job, inputs in CONTAINER_INPUTS.items() if path in inputs)
        app_dirs = {directory for directory in cozy_apps if path.startswith(f"{directory}/")}
        cozy_app_dirs.update(app_dirs)
        if path.startswith(("packages/cozy-app/", "scripts/cozy-app-template/")) or path in {
            "scripts/cozy-sync.mjs", "scripts/create-cozy-app.mjs", "scripts/test_create_cozy_app.mjs",
            "scripts/cozy-publish.mjs", "scripts/test_cozy_publish.mjs",
            "projects/commons/backend/cc_mcp/cozy_apps.json",
        }:
            cozy_app_dirs.update(cozy_apps)
            if path.startswith("packages/cozy-app/"):
                workout = True
            if path.endswith("cozy_apps.json"):
                mcp_providers = True
                backend.add("cc_mcp")
            continue
        if path.startswith("packages/design-system/commons/") or path == "projects/commons/web/src/design/commons-theme.css":
            for directory in cozy_apps:
                pkg = Path(__file__).resolve().parents[1] / directory / "package.json"
                if pkg.exists() and "@cozy/app" in json.loads(pkg.read_text()).get("dependencies", {}):
                    cozy_app_dirs.add(directory)
        if path.startswith("packages/design-system/commons/"):
            cozy_app_dirs.update({"projects/sprout", "projects/vital"} & cozy_apps)
        if not path.endswith(".md") and ".test." not in path:
            cozy_app_dirs.update(app for app, sources in BUNDLED_SOURCES.items() if app in cozy_apps and path.startswith(sources))
        if path in ENV_EXAMPLES | LINT_INPUTS or path.endswith(".md") or path.startswith(("docs/", ".agents/", "factory/")) or path in {"LICENSE", ".gitignore"}:
            continue
        # These standalone projects don't build into Commons. The coach tests use the checked-in web WASM.
        if not app_dirs and path.startswith(STANDALONE_PROJECTS):
            continue
        if path.startswith(".github/workflows/") and path != ".github/workflows/ci.yml":
            if path == ".github/workflows/ci-images.yml":
                crowdset = True
            elif path == ".github/workflows/deploy-workers.yml":
                app_edge = True
            continue
        # The rooms Worker has its own hostname, so the edge has nothing to check about it.
        if (re.fullmatch(r"projects/[^/]+/wrangler\.jsonc", path) and not path.startswith("projects/arcade-rooms/")) or path.startswith("projects/perf/"):
            app_edge = True
        if path in TRIPS_SHARED_INPUTS:
            trips = True
        if (
            path in MIGRATION_INPUTS
            or path in SHARED_BACKEND_INPUTS
            or path.startswith("infra/supabase/")
            or (path.startswith("projects/commons/backend/") and "/migrations/" in path)
            or (path.startswith("projects/commons/backend/tests/") and Path(path).name in MIGRATION_TESTS)
            or (path.startswith("scripts/") and "migration" in Path(path).name)
        ):
            migrations = True
        if path.startswith("projects/fridge/"):
            fridge = True
        elif path.startswith("projects/arcade-relay/"):
            arcade_relay = True
        elif path.startswith("projects/arcade-rooms/"):
            arcade_rooms = True
            if path == "projects/arcade-rooms/tests/vectors.json":
                backend.add("arcade")  # shared signatures, held seats and co-op HTTP exchanges
        elif path.startswith("projects/commons/backend/compute/") or path in {"projects/commons/backend/requirements-compute.in", "projects/commons/backend/requirements-compute.txt"}:
            compute = True
            if not path.startswith("projects/commons/backend/compute/tests/"):
                crowdset = True
        elif path.startswith(BIKES + "tests/") or path in BIKES_OFFLINE:
            bikes = True
        elif path in BIKES_SHARED:
            bikes = True
            backend.add("bikes")
        elif path in CONTAINER_INPUTS["crowdset-container"]:
            crowdset_build = True  # the media tests run in their own image, .github/images/crowdset-tests.Dockerfile
        elif path in {".github/images/crowdset-tests.Dockerfile", "scripts/test_crowdset_ci_image.py"} or path.startswith("projects/commons/backend/crowdset/") or path in {"projects/commons/backend/requirements-crowdset.in", "projects/commons/backend/requirements-crowdset.txt"} or path.startswith(("scripts/crowdset-", "scripts/systemd/crowdset-")):
            crowdset = True
        elif path.startswith("projects/workout/"):
            workout = True
            if path.startswith("projects/workout/frontend/src/"):
                frontend.update(FRONTEND_PROJECTS)
                crowdset_build = True
        elif path.startswith(("infra/apps/perf-ingest/", "packages/cozy-cli/")):
            app_edge = True
        elif path.startswith("infra/apps/edge/"):
            app_edge = True
            if path == COZY_APP_MANIFEST.as_posix():
                apps = True
                for app in manifest["apps"]:
                    if previous.get(app["slug"]) != app:
                        if app["slug"] == "workout":
                            workout = True
                        else:
                            cozy_app_dirs.add(app["project_dir"])
        elif path.startswith("projects/home-bridge/"):
            clients = True
            backend.add("cc_mcp")
        elif path.startswith(("projects/maple-shipper/", "projects/espn-connector/", "projects/coach-client/", "projects/remote/")):
            clients = True
        elif path.startswith("infra/apps/") or path in {"scripts/wait-apps-manifest.py", "scripts/test_wait_apps_manifest.py"}:
            apps = True
        elif path.startswith("projects/chat/"):
            chat = True
        elif path.startswith("projects/commons/web/"):
            relative = path.removeprefix(WEB)
            shared = relative.startswith(SHARED_WEB_DIRS) or relative in SHARED_WEB_FILES
            if shared or relative.startswith("src/chat/") or relative in {"chat.html", "vite.chat.config.js"}:
                chat = True
            if shared or relative.startswith("src/mcp-app/") or relative in {"mcp-view.html", "vite.mcp-app.config.js"}:
                backend.add("cc_mcp")
            project = next((p for p in FRONTEND_PROJECTS if path.startswith((f"projects/commons/web/src/{p}/", f"projects/commons/web/public/{p}/"))), None)
            frontend.update({project, *DEPENDENTS.get(project, ())} if project else FRONTEND_PROJECTS)
            arcade = relative.startswith(ARCADE_WEB)
            # No page imports a test, so the arcade smoke and one frontend build cover a test-only edit.
            if not TEST_FILE.search(relative):
                full_arcade |= arcade or relative.startswith(("src/auth/", "src/contexts/")) or relative in ARCADE_SHARED_FILES
                crowdset_build |= project in {"crowdset", "design"} or (
                    project is None and not arcade and not relative.startswith("e2e/")
                )
        elif path.startswith("packages/apartment-3d/"):
            frontend.add("floor-planner")
        elif path.startswith("packages/design-system/"):
            frontend.update(FRONTEND_PROJECTS)
            crowdset_build = True
            if path.startswith("packages/design-system/commons/"):
                chat = True
                backend.add("cc_mcp")
        elif path.startswith(("infra/api-egress/", "scripts/check-api-egress-", "scripts/test-api-egress", "projects/commons/backend/api_egress_entrypoint.py")):
            backend.add("api_egress")
        elif path.startswith(("projects/commons/backend/perf_mcp/", "projects/commons/backend/sprout_mcp/", "projects/commons/backend/vital_mcp/", "projects/commons/backend/workout_mcp/")):
            backend.add("cc_mcp")
        elif path.startswith("projects/commons/backend/ig_logger/"):
            backend.add("beli")
        elif path.startswith("projects/commons/backend/tests/test_") and backend_test_project(path):
            project = backend_test_project(path)
            backend.add(project)
            trips |= project == "trips"
        elif path.startswith("projects/commons/backend/"):
            project = next((p for p in BACKEND_PROJECTS if path.startswith(f"projects/commons/backend/{p}/")), None)
            if path.startswith("projects/commons/backend/app_runtime/"):
                apps = True
                backend.update({"commons", "cc_mcp"})
            elif path in {"projects/commons/backend/credential_keys.py", "projects/commons/backend/request_validation.py"}:
                apps = True
                backend.update(BACKEND_PROJECTS)
            elif project:
                if path.startswith(ARCADE_PLAYER):
                    frontend.add("arcade")
                    full_arcade = True
                if path == "projects/commons/backend/arcade/launch_contract.json":
                    frontend.add("arcade")
                if path == "projects/commons/backend/fridge/share_games.json":
                    frontend.add("fridge")
                backend.update({project, *BACKEND_DEPENDENTS.get(project, ())})
                if project == "trips" or path in {"projects/commons/backend/dice/routes.py", "projects/commons/backend/dice/repository.py", "projects/commons/backend/dice/schemas.py"}:
                    backend.add("trips")
                    trips = True
                if path in {"projects/commons/backend/cc_mcp/server.py", "projects/commons/backend/cc_mcp/commons_tools.py", "projects/commons/backend/cc_mcp/registry.py"}:
                    mcp_providers = True
            elif path.startswith(("projects/commons/backend/dice_", "projects/commons/backend/jobs/dice_", "projects/commons/backend/scripts/dice_")):
                backend.add("dice")
            elif path.startswith("projects/commons/backend/jobs/espn_"):
                backend.add("espn")
            elif path.startswith("projects/commons/backend/migrations/") and "dice" in path.lower():
                # Trips reads canonical display fields from dice_profiles.
                backend.update({"dice", "trips"})
                migration = f"_{Path(path).stem.lower()}_"
                for owner in BACKEND_PROJECTS:
                    if f"_{owner}_" in migration:
                        backend.update({owner, *BACKEND_DEPENDENTS.get(owner, ())})
                trips = True
            elif path.startswith("projects/commons/backend/migrations/") and "beli" in path.lower():
                backend.update(INTEGRATIONS)
            else:
                backend.update(BACKEND_PROJECTS)
        elif path in SHARED_BACKEND_INPUTS:
            backend.update(BACKEND_PROJECTS)
        elif path in {"scripts/import-arcade-package.py", "scripts/arcade-publish.py"}:
            backend.add("arcade")
        elif path.startswith(("scripts/arcade-staging/", "scripts/systemd/")):
            continue
        elif path.startswith("scripts/") and path != "scripts/test_ci_selection.py" and (
            path.removeprefix("scripts/") in OPS_SCRIPTS
            or re.fullmatch(r"scripts/(?:test_[^/]+\.py|(?:ghcr|vps)-[^/]+\.(?:py|sh)|offsite-backup[^/]*\.sh)", path)
        ):
            continue
        elif path.startswith(("scripts/", "infra/supabase/")):
            name = Path(path).name
            if "floor-planner" in name:
                backend.add("floor_planner")
            elif "fridge" in name:
                backend.add("fridge")
            elif "trips" in name or path == "infra/supabase/dice-local-table-grants.sql":
                backend.add("trips")
                trips = True
            elif "dice" in name:
                backend.add("dice")
            elif "verify_cozy_app" in name or "verify-cozy-app" in name:
                workout = True
                cozy_app_dirs.update(cozy_apps)
            elif "commons" in name:
                backend.add("commons")
            elif path.startswith("infra/supabase/"):
                backend.update(BACKEND_PROJECTS)
            else:
                full_arcade = True
                crowdset_build = True
                frontend.update(FRONTEND_PROJECTS)
                backend.update(BACKEND_PROJECTS)
                migrations = True
                compute = bikes = apps = workout = app_edge = chat = clients = trips = fridge = arcade_relay = arcade_rooms = True
                cozy_app_dirs.update(cozy_apps)
        elif not app_dirs and not path.startswith(retired):
            # Shared checks cover unmapped infrastructure; media tests need a runtime input.
            full_arcade = True
            crowdset_build = True
            frontend.update(FRONTEND_PROJECTS)
            backend.update(BACKEND_PROJECTS)
            migrations = True
            compute = bikes = apps = workout = app_edge = chat = clients = trips = fridge = arcade_relay = arcade_rooms = True
            cozy_app_dirs.update(cozy_apps)

    if event_name == "workflow_dispatch":
        frontend.update(FRONTEND_PROJECTS)
    arcade_shards = []
    if frontend:
        arcade_shards = ARCADE_FULL if full_arcade and not merge_group else ARCADE_SMOKE
    frontend_tests = sorted(
        path.removeprefix("projects/commons/web/") for path in test_files
        if path.startswith("projects/commons/web/") and not path.startswith("projects/commons/web/e2e/")
        and TEST_FILE.search(path)
        and frontend and (
            not any(path.startswith(f"projects/commons/web/src/{p}/") for p in FRONTEND_PROJECTS)
            or any(path.startswith(f"projects/commons/web/src/{p}/") for p in frontend)
        )
    )
    shared_backend_tests = bool(backend - {"api_egress"})
    backend_tests = sorted(
        path for path in test_files
        if path.startswith("projects/commons/backend/tests/") and re.search(r"(^test_.*|.*_test)\.py$", Path(path).name)
        and backend and (
            (shared_backend_tests and backend_test_project(path) is None and (migrations or Path(path).name not in MIGRATION_TESTS))
            or (migrations and Path(path).name in MIGRATION_TESTS)
            or backend_test_project(path) in backend
            or (mcp_providers and Path(path).name in MCP_PROVIDER_TESTS)
        )
    )
    for selected, tests, label in ((frontend, frontend_tests, "frontend"), (backend, backend_tests, "backend")):
        if selected and not tests:
            raise ValueError(f"Selected {label} projects have no test files")
    return {
        "frontend-tests": bool(frontend),
        "frontend-container": bool(frontend),
        "container_inputs": sorted(container_inputs),
        "arcade-pages": bool(arcade_shards),
        "arcade_shards": arcade_shards,
        "backend-tests": bool(backend),
        "backend-container": bool(backend) and (not merge_group or "backend-container" in container_inputs),
        "trips": trips,
        "crowdset": crowdset,
        "compute": compute,
        "bikes": bikes,
        "apps": apps,
        "workout": workout,
        "cozy-apps": bool(cozy_app_dirs),
        "cozy_app_dirs": sorted(cozy_app_dirs),
        "app-edge": app_edge,
        "clients": clients,
        "chat": chat,
        "fridge": fridge,
        "arcade-relay": arcade_relay,
        "arcade-rooms": arcade_rooms,
        "crowdset-container": (crowdset or crowdset_build) and (not merge_group or "crowdset-container" in container_inputs),
        "frontend_files": frontend_tests,
        "frontend_shards": shard_list(len(frontend_tests), FRONTEND_SHARD_LIMITS),
        "backend_files": backend_tests,
        "backend_shards": shard_list(len(backend_tests), BACKEND_SHARD_LIMITS),
        "frontend_projects": sorted(frontend),
        "backend_projects": sorted(backend),
    }


def git_paths(*args):
    return subprocess.check_output(["git", *args]).decode().rstrip("\0").split("\0")


def changed_paths(event_name, event):
    if event_name == "pull_request":
        base, head = event["pull_request"]["base"]["sha"], event["pull_request"]["head"]["sha"]
        base = subprocess.check_output(["git", "merge-base", base, head], text=True).strip()
    elif event_name == "merge_group":
        base, head = event["merge_group"]["base_sha"], event["merge_group"]["head_sha"]
    elif event_name == "push":
        base, head = event["before"], event["after"]
        if base == "0" * 40:
            return git_paths("ls-files", "-z")
    elif event_name == "workflow_dispatch":
        return git_paths("ls-files", "-z")
    else:
        raise ValueError(f"Unsupported CI event: {event_name}")
    # Treat a rename as a deletion plus addition so both project owners run.
    return [p for p in git_paths("diff", "--name-only", "--no-renames", "-z", base, head, "--") if p]


def event_plan(event_name, event):
    paths = changed_paths(event_name, event)
    previous_apps = None
    if COZY_APP_MANIFEST.as_posix() in paths and event_name != "workflow_dispatch":
        # PR checkout is the merge commit, so compare its manifest with the base branch's copy.
        if event_name == "pull_request":
            base = event["pull_request"]["base"]["sha"]
        elif event_name == "merge_group":
            base = event["merge_group"]["base_sha"]
        else:
            base = event["before"]
        try:
            if base != "0" * 40 and subprocess.check_output(["git", "ls-tree", base, "--", str(COZY_APP_MANIFEST)]):
                previous_apps = json.loads(subprocess.check_output(["git", "show", f"{base}:{COZY_APP_MANIFEST}"]))["apps"]
                if not isinstance(previous_apps, list) or not all(isinstance(app["slug"], str) for app in previous_apps):
                    previous_apps = None
        except (subprocess.CalledProcessError, json.JSONDecodeError, KeyError, TypeError):
            previous_apps = None
    return select(paths, git_paths("ls-files", "-z"), event_name=event_name, previous_apps=previous_apps)


def check_arcade_shards(outputs, completed, event_name):
    shards = json.loads(outputs.get("arcade_shards", "null"))
    if event_name == "workflow_dispatch" and shards != ARCADE_FULL:
        raise ValueError("Manual runs require all arcade-pages shards")
    if outputs.get("frontend-tests") == "true" and outputs["arcade-pages"] != "true":
        raise ValueError("Missing arcade-pages coverage for frontend tests")
    if outputs["arcade-pages"] == "false":
        allowed = [[]]
    elif event_name == "merge_group":
        allowed = [ARCADE_SMOKE]
    else:
        allowed = [ARCADE_SMOKE, ARCADE_FULL]
    if shards not in allowed:
        raise ValueError("Invalid arcade-pages matrix")
    completed = {k: v for k, v in completed.items() if v != ""}
    if completed != {f"shard_{i}": label for i, label in enumerate(shards)}:
        raise ValueError("Missing or unexpected arcade-pages shard results")


def check_gate(needs, jobs, required_jobs=(), *, event_name="pull_request"):
    for job in required_jobs:
        if needs.get(job, {}).get("result") != "success":
            raise ValueError(f"{job}: required check did not succeed")
    if needs["changes"]["result"] != "success":
        raise ValueError("Project selection failed")
    outputs = needs["changes"]["outputs"]
    for job in jobs:
        selected = outputs.get(job)
        if selected not in {"true", "false"}:
            raise ValueError(f"Missing selection for {job}")
        expected = "success" if selected == "true" else "skipped"
        actual = needs.get(job, {}).get("result")
        if actual != expected:
            raise ValueError(f"{job}: expected {expected}, got {actual}")
        if job == "arcade-pages":
            check_arcade_shards(outputs, needs[job].get("outputs", {}), event_name)
        if job in CONTAINER_SUITES:
            build = event_name != "merge_group" or job in json.loads(outputs["container_inputs"])
            if job == "frontend-container" and selected == "true":
                smoke = needs[job].get("outputs", {}).get("docker-smoke")
                if smoke != ("success" if build else "skipped"):
                    raise ValueError(f"{job}: unexpected Docker smoke result {smoke}")
            if event_name == "merge_group" and job != "frontend-container":
                if (selected == "true") != build:
                    raise ValueError(f"{job}: inconsistent merge queue build")
            elif outputs.get(CONTAINER_SUITES[job]) == "true" and selected != "true":
                raise ValueError(f"{job}: missing container build")
        print(f"{job}: {actual}")


# The MCP registry walk, thermal solvers and schema replays cost more than their source size suggests.
HEAVY_TEST_WEIGHTS = {
    "test_cc_mcp_tool_safety.py": 500_000,
    "test_migration_convergence.py": 400_000,
    "test_sousvide.py": 350_000,
    "test_migration_upgrades.py": 300_000,
    "test_sousvide_thermal.py": 200_000,
}


def file_weight(root, path):
    size = root.joinpath(path).stat().st_size
    name = Path(path).name
    if name in HEAVY_TEST_WEIGHTS:
        return HEAVY_TEST_WEIGHTS[name]
    if name.endswith("_db.py") or (name.endswith(".py") and any(tag in name for tag in ("database", "migration", "harness"))):
        return size * 4
    return size


def balanced_shard(root, files, shard, shards):
    if not 1 <= shard <= shards:
        raise ValueError(f"Invalid shard {shard} of {shards}")
    weighted_files = [(file_weight(root, path), path) for path in files]
    assignments = [[] for _ in range(shards)]
    loads = [0] * shards
    for size, path in sorted(weighted_files, key=lambda item: (-item[0], item[1])):
        index = min(range(shards), key=lambda i: (loads[i], len(assignments[i]), i))
        assignments[index].append(path)
        loads[index] += size
    if Counter(path for group in assignments for path in group) != Counter(set(files)):
        raise ValueError("Shards must cover each selected test file exactly once")
    return sorted(assignments[shard - 1])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("plan", "run", "gate"))
    parser.add_argument("target", nargs="?", choices=("frontend", "backend"))
    parser.add_argument("--shard", type=int)
    parser.add_argument("--shards", type=int)
    args = parser.parse_args()
    sharding = args.shard is not None or args.shards is not None
    if sharding and (args.shard is None or args.shards is None):
        parser.error("--shard and --shards must be used together")
    if sharding and not (args.command == "run" and args.target in {"frontend", "backend"}):
        parser.error("shard options only apply to frontend or backend tests")
    if args.command == "plan":
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        plan = event_plan(os.environ["GITHUB_EVENT_NAME"], event)
        print(json.dumps(plan, indent=2))
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            for key, value in plan.items():
                output.write(f"{key}={json.dumps(value, separators=(',', ':'))}\n")
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
                summary.write("### Selected CI work\n\n")
                for job in JOBS:
                    summary.write(f"- {job}: {'run' if plan[job] else 'skip'}\n")
                summary.write(f"\nArcade shards: {', '.join(plan['arcade_shards']) or 'none'}\n")
                summary.write(f"\nFrontend projects: {', '.join(plan['frontend_projects']) or 'none'}\n")
                summary.write(f"\nBackend projects: {', '.join(plan['backend_projects']) or 'none'}\n")
    elif args.command == "run":
        files = json.loads(os.environ["CI_TEST_FILES"])
        if not isinstance(files, list) or not files or not all(isinstance(p, str) and not p.startswith("-") for p in files):
            raise ValueError("Expected a nonempty list of selected test paths")
        if args.target == "frontend":
            if sharding:
                files = balanced_shard(Path("projects/commons/web"), files, args.shard, args.shards)
                if not files:
                    print(f"No tests selected for frontend shard {args.shard} of {args.shards}")
                    return
            subprocess.run(["npm", "test", "--", *files], cwd="projects/commons/web", check=True)
        elif args.target == "backend":
            if sharding:
                files = balanced_shard(Path.cwd(), files, args.shard, args.shards)
                if not files:
                    print(f"No tests selected for backend shard {args.shard} of {args.shards}")
                    return
            subprocess.run(["projects/commons/backend/.venv/bin/python", "-m", "pytest", *files, "-q", "--durations=20"], check=True)
        else:
            parser.error("run requires a target")
    elif args.command == "gate":
        if not args.target:
            parser.error("gate requires a target")
        jobs = FRONTEND_JOBS if args.target == "frontend" else JOBS[len(FRONTEND_JOBS):]
        check_gate(json.loads(os.environ["CI_NEEDS"]), jobs,
                   event_name=os.environ.get("GITHUB_EVENT_NAME", "pull_request"),
                   required_jobs=BACKEND_REQUIRED_JOBS if args.target == "backend" else FRONTEND_REQUIRED_JOBS)


if __name__ == "__main__":
    main()
