#!/usr/bin/env python3
"""Select project suites from a GitHub event's complete git diff."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess


FRONTEND_PROJECTS = ("bikes", "chefs", "crowdset", "dice", "design", "trips", "floor-planner", "sousvide", "vital")
BACKEND_PROJECTS = ("beli", "bikes", "chefs", "commons", "dice", "espn", "floor_planner", "partiful", "resy", "sousvide", "trips", "vital")
# A project whose suites also run when these projects change, because it imports them.
DEPENDENTS = {"sousvide": ("chefs",)}  # chefs.roast runs the sous vide heat model and page parts
INTEGRATIONS = {"beli", "espn", "partiful", "resy"}
JOBS = ("frontend-tests", "backend-tests", "trips", "crowdset", "crowdset-container", "compute", "bikes", "apps", "app-workers", "courtside", "board")
SHARED_BACKEND_INPUTS = {
    "package.json", "package-lock.json", "scripts/bootstrap-dice-test-db.sh",
    "scripts/reset-local-dice-db.sh", "scripts/supabase-test-scaffold.sql",
    "scripts/ci-rest-proxy.py", "scripts/lib/supabase-db-url.sh",
    "scripts/test-supabase-db-url.sh",
    "scripts/test-migration-upgrades.sh",
}


def backend_test_project(path):
    name = Path(path).name
    return next((p for p in BACKEND_PROJECTS if name == f"test_{p}.py" or name.startswith(f"test_{p}_")), None)


def select(paths, test_files):
    frontend, backend = set(), set()
    crowdset = False
    compute = False
    bikes = False
    apps = False
    app_workers = False
    courtside = False
    board = False

    for path in paths:
        if path.endswith(".md") or path.startswith(("docs/", ".agents/")) or path in {"LICENSE", ".gitignore"}:
            continue
        if path.startswith("projects/courtside/"):
            # A self-contained app with its own tests and lockfile; nothing else imports it.
            courtside = True
        elif path.startswith("projects/commons/backend/compute/") or path in {"projects/commons/backend/requirements-compute.in", "projects/commons/backend/requirements-compute.txt"}:
            compute = True
            if not path.startswith("projects/commons/backend/compute/tests/"):
                crowdset = True
        elif path.startswith(("projects/commons/backend/bikes/tests/", "projects/commons/backend/bikes/ingest.py", "projects/commons/backend/bikes/basemap.py", "projects/commons/backend/bikes/weather_history.py")) or path in {"projects/commons/backend/requirements-bikes.in", "projects/commons/backend/requirements-bikes.txt"}:
            # The offline ingest has its own DuckDB lockfile; main:app does not import it.
            bikes = True
        elif path == "projects/commons/backend/bikes/model.py":
            # Builds the model offline; the API reads its output path.
            bikes = True
            backend.add("bikes")
        elif path in {".github/images/crowdset-tests.Dockerfile", "scripts/test_crowdset_ci_image.py"} or path.startswith("projects/commons/backend/crowdset/") or path in {"projects/commons/backend/requirements-crowdset.in", "projects/commons/backend/requirements-crowdset.txt"} or path.startswith(("scripts/crowdset-", "scripts/systemd/crowdset-")):
            crowdset = True
        elif path.startswith(("projects/workout/", "infra/apps/edge/")):
            app_workers = True
        elif path.startswith("infra/apps/") or path == "scripts/apps-dev.sh":
            # Only the Apps runtime builds these images or runs this script.
            apps = True
        elif path.startswith("projects/board/"):
            board = True
        elif path.startswith("projects/commons/web/"):
            if path.startswith(("projects/commons/web/src/chat/", "projects/commons/web/src/components/ui/", "projects/commons/web/src/lib/")) or path in {
                "projects/commons/web/src/design/commons-theme.css", "projects/commons/web/src/design/shadcn-theme.css",
                "projects/commons/web/package.json", "projects/commons/web/package-lock.json", "projects/commons/web/chat.html", "projects/commons/web/vite.chat.config.js",
                "projects/commons/web/postcss.config.js",
            }:
                board = True
            project = next((p for p in FRONTEND_PROJECTS if path.startswith((f"projects/commons/web/src/{p}/", f"projects/commons/web/public/{p}/"))), None)
            frontend.update({project, *DEPENDENTS.get(project, ())} if project else FRONTEND_PROJECTS)
        elif path.startswith("packages/design-system/"):
            frontend.update(FRONTEND_PROJECTS)
            if path.startswith("packages/design-system/cozy-wabi/"):
                board = True
        elif path.startswith("projects/commons/backend/ig_logger/"):
            backend.add("beli")
        elif path.startswith("projects/commons/backend/tests/test_") and backend_test_project(path):
            backend.add(backend_test_project(path))
        elif path.startswith("projects/commons/backend/"):
            project = next((p for p in BACKEND_PROJECTS if path.startswith(f"projects/commons/backend/{p}/")), None)
            if path.startswith("projects/commons/backend/app_runtime/"):
                # The shared connector imports its agent tools, so every
                # backend suite runs as well as the Docker runtime checks.
                apps = True
                backend.update(BACKEND_PROJECTS)
            elif project:
                backend.update({project, *DEPENDENTS.get(project, ())})
                if path in {"projects/commons/backend/dice/routes.py", "projects/commons/backend/dice/repository.py", "projects/commons/backend/dice/schemas.py"}:
                    backend.add("trips")
            elif path.startswith(("projects/commons/backend/dice_", "projects/commons/backend/jobs/dice_", "projects/commons/backend/scripts/dice_")):
                backend.add("dice")
            elif path.startswith("projects/commons/backend/jobs/espn_"):
                backend.add("espn")
            elif path.startswith("projects/commons/backend/migrations/") and "dice" in path.lower():
                # Trips reads canonical display fields from dice_profiles.
                backend.update({"dice", "trips"})
            elif path.startswith("projects/commons/backend/migrations/") and "beli" in path.lower():
                backend.update(INTEGRATIONS)
            else:
                backend.update(BACKEND_PROJECTS)
        elif path in SHARED_BACKEND_INPUTS:
            backend.update(BACKEND_PROJECTS)
        elif path.startswith(("scripts/", "infra/supabase/")):
            name = Path(path).name
            if "floor-planner" in name:
                backend.add("floor_planner")
            elif "trips" in name:
                backend.add("trips")
            elif "dice" in name:
                backend.add("dice")
            elif "commons" in name:
                backend.add("commons")
            elif path.startswith("infra/supabase/"):
                backend.update(BACKEND_PROJECTS)
            else:
                frontend.update(FRONTEND_PROJECTS)
                backend.update(BACKEND_PROJECTS)
                compute = bikes = apps = app_workers = courtside = board = True
        else:
            # Shared checks cover unmapped infrastructure; media tests need a runtime input.
            frontend.update(FRONTEND_PROJECTS)
            backend.update(BACKEND_PROJECTS)
            compute = bikes = apps = app_workers = courtside = board = True

    frontend_tests = sorted(
        path.removeprefix("projects/commons/web/") for path in test_files
        if path.startswith("projects/commons/web/") and not path.startswith("projects/commons/web/e2e/")
        and re.search(r"\.(test|spec)\.[cm]?[jt]sx?$", path)
        and frontend and (
            not any(path.startswith(f"projects/commons/web/src/{p}/") for p in FRONTEND_PROJECTS)
            or any(path.startswith(f"projects/commons/web/src/{p}/") for p in frontend)
        )
    )
    backend_tests = sorted(
        path for path in test_files
        if path.startswith("projects/commons/backend/tests/") and re.search(r"(^test_.*|.*_test)\.py$", Path(path).name)
        and backend and (backend_test_project(path) is None or backend_test_project(path) in backend)
    )
    for selected, tests, label in ((frontend, frontend_tests, "frontend"), (backend, backend_tests, "backend")):
        if selected and not tests:
            raise ValueError(f"Selected {label} projects have no test files")
    return {
        "frontend-tests": bool(frontend),
        "backend-tests": bool(backend),
        "trips": "trips" in backend,
        "crowdset": crowdset,
        "compute": compute,
        "bikes": bikes,
        "apps": apps,
        "app-workers": app_workers,
        "courtside": courtside,
        "board": board,
        # Both deployed frontend images compile the whole shared Vite application.
        "crowdset-container": crowdset or bool(frontend),
        "frontend_files": frontend_tests,
        "backend_files": backend_tests,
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
    else:
        raise ValueError(f"Unsupported CI event: {event_name}")
    # Treat a rename as a deletion plus addition so both project owners run.
    return [p for p in git_paths("diff", "--name-only", "--no-renames", "-z", base, head, "--") if p]


def check_gate(needs, jobs, required_jobs=()):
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
        actual = needs[job]["result"]
        if actual != expected:
            raise ValueError(f"{job}: expected {expected}, got {actual}")
        print(f"{job}: {actual}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("plan", "run", "gate"))
    parser.add_argument("target", nargs="?", choices=("frontend", "backend"))
    args = parser.parse_args()
    if args.command == "plan":
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        paths = changed_paths(os.environ["GITHUB_EVENT_NAME"], event)
        plan = select(paths, git_paths("ls-files", "-z"))
        print(json.dumps(plan, indent=2))
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            for key, value in plan.items():
                output.write(f"{key}={json.dumps(value, separators=(',', ':'))}\n")
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
                summary.write("### Selected CI work\n\n")
                for job in JOBS:
                    summary.write(f"- {job}: {'run' if plan[job] else 'skip'}\n")
                summary.write(f"\nFrontend projects: {', '.join(plan['frontend_projects']) or 'none'}\n")
                summary.write(f"\nBackend projects: {', '.join(plan['backend_projects']) or 'none'}\n")
    elif args.command == "run":
        files = json.loads(os.environ["CI_TEST_FILES"])
        if not isinstance(files, list) or not files or not all(isinstance(p, str) and not p.startswith("-") for p in files):
            raise ValueError("Expected a nonempty list of selected test paths")
        if args.target == "frontend":
            subprocess.run(["npm", "test", "--", *files], cwd="projects/commons/web", check=True)
        elif args.target == "backend":
            subprocess.run(["projects/commons/backend/.venv/bin/python", "-m", "pytest", *files, "-q"], check=True)
        else:
            parser.error("run requires a target")
    elif args.command == "gate":
        if not args.target:
            parser.error("gate requires a target")
        jobs = ("frontend-tests",) if args.target == "frontend" else JOBS[1:]
        check_gate(json.loads(os.environ["CI_NEEDS"]), jobs,
                   required_jobs=("supply-chain",) if args.target == "backend" else ())


if __name__ == "__main__":
    main()
