import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch
from urllib.parse import urlparse


spec = importlib.util.spec_from_file_location("ci_selection", Path(__file__).with_name("ci-selection.py"))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)

ROOT = Path(__file__).resolve().parents[1]
APP_DIRS = sorted(app["project_dir"] for app in json.loads((ROOT / ci.COZY_APP_MANIFEST).read_text())["apps"]
                  if app["slug"] != "workout")
BUNDLED = sorted({source for sources in ci.BUNDLED_SOURCES.values() for source in sources})
TEST_FILES = [
    *(f"projects/commons/web/src/{p}/App.test.jsx" for p in ci.FRONTEND_PROJECTS),
    "projects/commons/web/src/App.test.jsx",
    "projects/commons/web/src/contexts/Auth.test.jsx",
    "projects/commons/web/nginx.test.js",
    "projects/commons/web/e2e/dice-regressions.spec.js",
    *(f"projects/commons/backend/tests/test_{p}.py" for p in ci.BACKEND_PROJECTS),
    "projects/commons/backend/tests/test_api_egress_entrypoint.py",
    "projects/commons/backend/tests/test_perf_mcp.py",
    "projects/commons/backend/tests/test_sprout_mcp.py",
    "projects/commons/backend/tests/test_vital_mcp.py",
    "projects/commons/backend/tests/test_workout_mcp.py",
    "projects/commons/backend/tests/test_floor_planner_integration.py",
    "projects/commons/backend/tests/test_migration_runner.py",
    "projects/commons/backend/tests/test_service_health.py",
]


class SelectionTests(unittest.TestCase):
    def test_ops_and_standalone_projects_only_need_always_on_jobs(self):
        for path in [
            "scripts/ghcr-deploy.py", "scripts/ghcr-sync.py", "scripts/vps-watch.py", "scripts/vps_disk.py",
            "scripts/vps-metrics-log.sh", "scripts/cozy-env.py", "scripts/cozy-rollback.py", "scripts/cozy-tester.py",
            "scripts/arcade-watch.py", "scripts/arcade-staging/deploy.py",
            "scripts/deploy-metrics.py", "scripts/prune-ghcr-versions.py", "scripts/verify-backups.py",
            "scripts/offsite-backup.py", "scripts/offsite-backup-run.sh", "scripts/test_new_ops.py",
            "scripts/test_ghcr_deploy.py", "scripts/test_vps_watch.py", "scripts/scan-dependencies.sh",
            "projects/tetris-engine/src/lib.rs", "projects/monopoly-deal/Cargo.toml", "projects/loop/main.js",
            "projects/vpn/gateway.py", "projects/cozy-mahjong/src/lib.rs",
        ]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([job for job in ci.JOBS if plan[job]], [])

    # Every file the VPS runs, with its suite. All of them must exist, so a rename updates this list.
    VPS_OPS_FILES = (
        *(f"scripts/{name}" for name in (
            "cozy-env.py", "cozy-firewall-guard.sh", "cozy-qos-apply.sh", "cozy-rollback.py", "deploy-metrics.py",
            "ghcr-deploy.py", "ghcr-sync.py", "offsite-backup.py", "prune-ghcr-versions.py", "verify-backups.py",
            "vps-health.sh", "vps-metrics-log.sh", "vps-watch.py", "vps_disk.py",
        )),
        *(f"scripts/test_{name}.py" for name in (
            "cozy_env", "cozy_firewall_guard", "cozy_qos", "cozy_rollback", "deploy_metrics", "ghcr_deploy",
            "ghcr_sync", "offsite_backup", "prune_ghcr_versions", "verify_backups", "vps_disk", "vps_health_trend",
            "vps_watch",
        )),
        "scripts/systemd/cozy-firewall-guard.service",
    )

    def test_vps_ops_changes_select_no_project_suites(self):
        for path in self.VPS_OPS_FILES:
            self.assertTrue((ROOT / path).is_file(), path)
        for event in ("pull_request", "merge_group"):
            for paths in (*([path] for path in self.VPS_OPS_FILES), self.VPS_OPS_FILES,
                          ["scripts/systemd/cozy-new.timer", "docs/ops-fleet.md"]):
                with self.subTest(paths=paths, event=event):
                    plan = ci.select(paths, TEST_FILES, event_name=event)
                    self.assertEqual([job for job in ci.JOBS if plan[job]], [])

    def test_vps_ops_changes_do_not_hide_other_changes(self):
        for path in ("projects/commons/web/src/dice/App.jsx", "projects/commons/backend/dice/routes.py",
                     "projects/workout/src/worker.ts", "scripts/arcade-publish.py", "scripts/migrations.py",
                     "scripts/ci-selection.py", "scripts/test_ci_selection.py", ".github/workflows/ci.yml",
                     "scripts/systemd/crowdset-gpu-worker.service", "scripts/wait-apps-manifest.py"):
            with self.subTest(path=path):
                alone = ci.select([path], TEST_FILES)
                self.assertTrue(any(alone[job] for job in ci.JOBS))
                self.assertEqual(ci.select([*self.VPS_OPS_FILES, path], TEST_FILES), alone)
                self.assertEqual(ci.select([path, *self.VPS_OPS_FILES], TEST_FILES), alone)
        for path in ("scripts/ci-selection.py", "scripts/test_ci_selection.py"):
            plan = ci.select([*self.VPS_OPS_FILES, path], TEST_FILES)
            self.assertEqual([job for job in ci.JOBS if not plan[job]], ["crowdset"])
        plan = ci.select([*self.VPS_OPS_FILES, "scripts/migrations.py"], TEST_FILES)
        self.assertEqual(plan["backend_projects"], sorted(ci.BACKEND_PROJECTS))

    def test_always_on_jobs_cover_the_vps_ops_scripts(self):
        """No project suite runs for these scripts, so these two unconditional jobs must keep testing them."""
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        jobs = dict(re.findall(r"(?ms)^  ([a-z-]+):\n(.*?)(?=^  [a-z-]+:\n|\Z)", workflow.split("\njobs:\n", 1)[1]))
        for name in ("changes", "lint"):
            self.assertNotRegex(jobs[name], r"(?m)^    (?:if|needs):")
        steps = {line.strip().removeprefix("- ") for name in ("changes", "lint") for line in jobs[name].splitlines()}
        self.assertLessEqual({
            "set -- test_*.py",
            r"""printf '%s\n' "$@" | xargs -P 4 -I{} python3 -m unittest discover -s scripts -p {} -v""",
            "run: ruff check .",
            "git ls-files -z '*.sh' | xargs -0 shellcheck",
        }, steps)

    def test_scripts_with_runtime_consumers_keep_their_suites(self):
        for name in ("arcade-publish.py", "import-arcade-package.py"):
            plan = ci.select(["scripts/" + name], TEST_FILES)
            self.assertEqual(plan["backend_projects"], ["arcade"])
        for name in ("migrations.py", "test_migrations.py", "ci-rest-proxy.py"):
            plan = ci.select(["scripts/" + name], TEST_FILES)
            self.assertTrue(plan["trips"] and plan["backend-container"])
            self.assertIn("projects/commons/backend/tests/test_migration_runner.py", plan["backend_files"])

    def test_arcade_matrix_distinguishes_direct_shared_and_unrelated_edits(self):
        full = ci.ARCADE_FULL
        for path in [
            ci.WEB + "src/arcade/Arcade.jsx", ci.WEB + "public/arcade.webmanifest",
            ci.WEB + "e2e/arcade-pages.mjs", ci.WEB + "e2e/arcade-pages-api.mjs",
            "projects/commons/backend/arcade/frame.js", "projects/commons/backend/arcade/bo1_web/controls.mjs",
            "projects/commons/backend/arcade/mw2_web/cozy_mw2_shell.html",
            "projects/commons/backend/arcade/openbf_web/cozy_openbf_preload.html",
            "projects/commons/backend/arcade/game_web/cozy-load.js",
            ".github/workflows/ci.yml", "scripts/ci-selection.py", "scripts/test_ci_selection.py",
            *(ci.WEB + name for name in (
                "e2e/chrome.mjs", "src/perf/useArcadeLoad.jsx", "src/auth/sessionSync.js", "src/contexts/Auth.jsx",
                "src/api.js", "src/components/AccountMenu.jsx", "src/App.jsx", "src/main.jsx", "src/boot.js",
                "csp.js", "package.json", "package-lock.json", "vite.config.js", "index.html", "src/supabase.js",
            )),
        ]:
            with self.subTest(path=path):
                self.assertEqual(ci.select([path], TEST_FILES)["arcade_shards"], full)
                queue = ci.select([path], TEST_FILES, event_name="merge_group")
                self.assertEqual(queue["arcade_shards"], ["smoke"])
        for relative in ("src/account/App.jsx", "src/components/Header.jsx", "src/design/commons-theme.css",
                         "src/fridge/App.jsx", "src/dice/App.jsx", "src/bikes/App.jsx"):
            for event in ("pull_request", "merge_group"):
                with self.subTest(path=relative, event=event):
                    plan = ci.select([ci.WEB + relative], TEST_FILES, event_name=event)
                    self.assertEqual(plan["arcade_shards"], ["smoke"])
                    self.assertTrue(plan["frontend-container"])
        self.assertEqual(ci.select([], TEST_FILES, event_name="workflow_dispatch")["arcade_shards"], full)

    def test_test_only_edits_keep_the_smoke_but_skip_the_full_arcade_and_crowdset_builds(self):
        for relative in ("src/arcade/Arcade", "src/auth/sessionSync", "src/components/Header", "src/crowdset/uploads"):
            for suffix in (".test.js", ".test.jsx", ".spec.ts"):
                with self.subTest(path=relative + suffix):
                    plan = ci.select([ci.WEB + relative + suffix], TEST_FILES)
                    self.assertEqual(plan["arcade_shards"], ci.ARCADE_SMOKE)
                    self.assertTrue(plan["frontend-tests"] and plan["frontend-container"])
                    self.assertFalse(plan["crowdset-container"])
        # Fixtures and test setup are not test files, and a source edit beside a test still counts.
        for paths in (["src/arcade/gen3Save.fixture.js"], ["src/arcade/Arcade.test.jsx", "src/arcade/Arcade.jsx"]):
            self.assertEqual(ci.select([ci.WEB + p for p in paths], TEST_FILES)["arcade_shards"], ci.ARCADE_FULL)
        for paths in (["src/setupTests.js"], ["src/crowdset/uploads.test.js", "src/crowdset/uploads.js"]):
            self.assertTrue(ci.select([ci.WEB + p for p in paths], TEST_FILES)["crowdset-container"])

    def test_full_arcade_matrix_covers_every_shard_of_every_visitor(self):
        shards = {}
        for label in ci.ARCADE_FULL:
            visitor, _, shard = label.partition(" ")
            shards.setdefault(visitor, []).append(shard or "1/1")
        self.assertEqual(set(shards), {"desktop-signed-out", "desktop-signed-in", "phone-signed-out", "phone-signed-in"})
        for visitor, labels in shards.items():
            with self.subTest(visitor=visitor):
                self.assertEqual(labels, [f"{i}/{len(labels)}" for i in range(1, len(labels) + 1)])

    def test_crowdset_image_edits_build_it_without_the_media_tests(self):
        dockerfile = "projects/commons/backend/crowdset/Dockerfile"
        arcade_pr_921 = [
            dockerfile, ".github/workflows/publish-commons-images.yml", ci.WEB + "Dockerfile", ci.WEB + "vite.config.js",
            ci.WEB + "src/arcade/WaitingRoomGame.jsx", ci.WEB + "src/bikes/BikesApp.test.jsx",
            "projects/commons/backend/arcade/matches.py", "projects/commons/backend/arcade/game_web/cozy-toy.mjs",
            "scripts/cozy-env.py",
        ]
        for paths in ([dockerfile], arcade_pr_921):
            for event in ("pull_request", "merge_group"):
                with self.subTest(paths=len(paths), event=event):
                    plan = ci.select(paths, TEST_FILES, event_name=event)
                    self.assertFalse(plan["crowdset"])
                    self.assertTrue(plan["crowdset-container"])
        for path in (".github/images/crowdset-tests.Dockerfile", "scripts/crowdset-ci-image.sh", "projects/commons/backend/crowdset/video.py",
                     "projects/commons/backend/crowdset/tests/test_video.py", "projects/commons/backend/requirements-crowdset.txt"):
            with self.subTest(path=path):
                self.assertTrue(ci.select([dockerfile, path], TEST_FILES)["crowdset"])

    def test_crowdset_build_follows_shared_inputs_and_combines_changes(self):
        for path in [ci.WEB + "Dockerfile", ci.WEB + "vite.config.js", "packages/design-system/commons/tokens.css",
                     ci.WEB + "csp.js", ci.WEB + "src/account/App.jsx", ci.WEB + "src/components/Header.jsx",
                     ci.WEB + "src/crowdset/App.jsx", "projects/commons/backend/crowdset/Dockerfile"]:
            with self.subTest(path=path):
                self.assertTrue(ci.select([path, ci.WEB + "src/arcade/App.jsx"], TEST_FILES)["crowdset-container"])
        for path in [ci.WEB + "e2e/arcade-pages.mjs", "projects/commons/backend/arcade/frame.html"]:
            self.assertFalse(ci.select([path], TEST_FILES)["crowdset-container"])

    def test_chat_paths_select_the_chat_suite(self):
        for path in ["projects/chat/Dockerfile", "projects/chat/compose.yaml", "projects/chat/server.mjs", "projects/chat/package-lock.json"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["chat"])

    def test_arcade_launch_contract_selects_both_consumers(self):
        selection = ci.select(["projects/commons/backend/arcade/launch_contract.json"], TEST_FILES)
        self.assertEqual(selection["frontend_projects"], ["arcade"])
        self.assertEqual(selection["backend_projects"], ["arcade"])

    def test_arcade_page_clicks_run_only_when_arcade_pages_can_change(self):
        for path, selected in [
            ("projects/commons/web/src/arcade/Arcade.jsx", True), ("projects/commons/web/e2e/arcade-pages.mjs", True),
            ("projects/commons/web/src/components/ui/button.jsx", True), ("projects/commons/backend/arcade/game_web/frame.js", True),
            ("projects/commons/web/src/dice/App.jsx", True), ("projects/commons/backend/arcade/routes.py", False),
        ]:
            with self.subTest(path=path):
                self.assertEqual(ci.select([path], TEST_FILES)["arcade-pages"], selected)

    def test_cross_tab_auth_check_runs_when_auth_or_its_harness_changes(self):
        for path in ("src/auth/sessionSync.js", "src/supabase.js", "src/fridge/FridgeLibrary.jsx",
                     "e2e/cross-tab-auth.mjs", "e2e/cross-tab-auth-api.mjs", "e2e/chrome.mjs"):
            with self.subTest(path=path):
                plan = ci.select([ci.WEB + path], [*TEST_FILES, ci.WEB + "src/auth/accountSwitch.test.jsx"])
                self.assertTrue(plan["frontend-tests"])
                self.assertIn("src/auth/accountSwitch.test.jsx", plan["frontend_files"])

    def test_chat_rebuilds_when_shared_browser_inputs_change(self):
        for path in [
            "projects/commons/web/src/chat/Chat.jsx", "projects/commons/web/src/components/ui/button.jsx",
            "projects/commons/web/src/lib/utils.js", "projects/commons/web/src/design/commons-theme.css", "projects/commons/web/src/design/shadcn-theme.css",
            "projects/commons/web/postcss.config.js", "projects/commons/web/chat.html",
            "projects/commons/web/vite.chat.config.js", "projects/commons/web/package-lock.json",
            "packages/design-system/commons/tokens.css",
        ]:
            with self.subTest(path=path):
                self.assertTrue(ci.select([path], TEST_FILES)["chat"])

    def test_mcp_app_inputs_select_backend_and_container(self):
        for relative in (
            "src/mcp-app/main.jsx", "mcp-view.html", "vite.mcp-app.config.js",
            "src/json-render/registry.jsx", "src/components/ui/tabs.jsx", "src/lib/utils.js",
            "src/design/commons-theme.css", "src/design/shadcn-theme.css",
            "package.json", "package-lock.json", "postcss.config.js",
        ):
            with self.subTest(relative=relative):
                plan = ci.select(["projects/commons/web/" + relative], TEST_FILES)
                self.assertTrue(plan["frontend-tests"] and plan["backend-tests"] and plan["backend-container"])
                self.assertEqual(plan["backend_projects"], ["cc_mcp"])
                self.assertIn("projects/commons/backend/tests/test_cc_mcp.py", plan["backend_files"])
                if relative.startswith("src/json-render/"):
                    self.assertTrue(plan["chat"])

    def test_commons_design_selects_frontend_chat_and_vital(self):
        plan = ci.select(["packages/design-system/commons/tokens.css"], TEST_FILES)
        self.assertTrue(plan["frontend-tests"] and plan["chat"] and plan["backend-container"])
        self.assertTrue(plan["cozy-apps"])
        themed = [directory for directory in APP_DIRS if directory in {"projects/sprout", "projects/vital"}
                  or "@cozy/app" in json.loads((ROOT / directory / "package.json").read_text())["dependencies"]]
        self.assertEqual(plan["cozy_app_dirs"], themed)
        self.assertEqual(plan["backend_projects"], ["cc_mcp"])
        self.assertEqual(plan["frontend_projects"], sorted(ci.FRONTEND_PROJECTS))

    def test_apps_control_plane_paths_select_the_apps_job(self):
        for path in [
            "infra/apps/Dockerfile",
            "infra/apps/hosted/Caddyfile",
            "infra/apps/hosted/compose.yaml",
            "scripts/wait-apps-manifest.py",
            "scripts/test_wait_apps_manifest.py",
        ]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["apps"])
        for name in ("credential_keys.py", "request_validation.py"):
            with self.subTest(name=name):
                plan = ci.select([f"projects/commons/backend/{name}"], TEST_FILES)
                self.assertTrue(plan["apps"] and plan["backend-tests"])
                self.assertEqual(plan["backend_projects"], sorted(ci.BACKEND_PROJECTS))
        self.assertFalse(ci.select(["projects/commons/backend/bikes/wait.py"], TEST_FILES)["apps"])

    def test_app_runtime_runs_connector_guardrails_on_pr_and_merge_group(self):
        guard = "projects/commons/backend/tests/test_connector_guardrails.py"
        self.assertTrue((ROOT / guard).is_file())
        for event in ("pull_request", "merge_group"):
            plan = ci.select(["projects/commons/backend/app_runtime/sessions.py"], [*TEST_FILES, guard], event_name=event)
            self.assertTrue(plan["apps"] and plan["backend-tests"])
            self.assertEqual(plan["backend_projects"], ["cc_mcp", "commons"])
            self.assertIn("projects/commons/backend/tests/test_cc_mcp.py", plan["backend_files"])
            self.assertIn(guard, plan["backend_files"])
            self.assertEqual(plan["backend-container"], event == "pull_request")

    def test_edge_manifest_selects_manager_and_edge_jobs(self):
        plan = ci.select(["infra/apps/edge/apps.json"], TEST_FILES)
        self.assertEqual([j for j in ci.JOBS if plan[j]], ["apps", "workout", "cozy-apps", "app-edge"])
        self.assertEqual(plan["cozy_app_dirs"], APP_DIRS)

    def test_manifest_diff_handles_reordering_removal_workout_and_shared_inputs(self):
        current = json.loads((ROOT / ci.COZY_APP_MANIFEST).read_text())["apps"]
        manifest = ci.COZY_APP_MANIFEST.as_posix()
        previous = [*reversed(current), {"slug": "retired", "project_dir": "projects/retired"}]
        plan = ci.select([manifest, "projects/retired/src/index.ts"], TEST_FILES, previous_apps=previous)
        self.assertEqual([job for job in ci.JOBS if plan[job]], ["apps", "app-edge"])
        previous = [app for app in current if app["slug"] not in {"workout", "ping"}]
        plan = ci.select([manifest, "projects/vital/src/app.ts"], TEST_FILES, previous_apps=previous)
        self.assertEqual(plan["cozy_app_dirs"], ["projects/ping", "projects/vital"])
        self.assertTrue(plan["workout"])
        for path in ("packages/cozy-app/src/worker.ts", "scripts/cozy-sync.mjs", "scripts/verify-cozy-app.mjs"):
            plan = ci.select([manifest, path], TEST_FILES, previous_apps=previous)
            self.assertEqual(plan["cozy_app_dirs"], APP_DIRS)

    def test_cozy_app_changes_select_only_that_app_and_wrangler_parity(self):
        for project in ("projects/ping", "projects/sprout", "projects/vital"):
            for path, jobs in [
                ("src/worker.ts", ["cozy-apps"]),
                ("wrangler.jsonc", ["cozy-apps", "app-edge"]),
            ]:
                with self.subTest(project=project, path=path):
                    plan = ci.select([f"{project}/{path}"], TEST_FILES)
                    self.assertEqual([j for j in ci.JOBS if plan[j]], jobs)
                    self.assertEqual(plan["cozy_app_dirs"], [project])

    def test_smart_home_app_is_checked_with_the_shared_source_it_bundles(self):
        for path, frontend in {
            "packages/apartment-3d/runtime.js": ["floor-planner"],
            "projects/commons/web/src/smart-home/smartHomeApi.js": sorted(ci.FRONTEND_PROJECTS),
        }.items():
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual(plan["cozy_app_dirs"], ["projects/smart-home"])
                self.assertEqual(plan["frontend_projects"], frontend)
                self.assertFalse(plan["backend-tests"])

    def test_cozy_apps_are_checked_with_the_commons_sources_they_bundle(self):
        for source in BUNDLED:
            self.assertTrue((ROOT / source).exists(), source)
            with self.subTest(source=source):
                path = source + "example.js" if source.endswith("/") else source
                expected = [app for app, sources in ci.BUNDLED_SOURCES.items() if source in sources]
                self.assertEqual(ci.select([path], TEST_FILES)["cozy_app_dirs"], expected)
        for path in ("packages/apartment-3d/README.md", *(ci.WEB + name for name in (
            "src/smart-home/SmartHomeApp.test.jsx", "src/chefs/FishApp.test.jsx", "src/components/SiteHeader.test.jsx", "src/projects/README.md",
            "src/dice/App.jsx", "src/auth/OAuthConsent.jsx",
        ))):
            with self.subTest(path=path):
                self.assertEqual(ci.select([path], TEST_FILES)["cozy_app_dirs"], [])

    def test_worker_deploy_follows_the_bundled_commons_sources(self):
        workflow = (ROOT / ".github/workflows/deploy-workers.yml").read_text(encoding="utf-8")
        filters = [line.strip()[2:].strip("'") for line in workflow.split("    paths:\n", 1)[1].split("  workflow_dispatch:", 1)[0].splitlines()]
        commons = filters.index("!projects/commons/**")
        excluded = [filters.index(f"!{root}/**/*.{kind}") for root in ("projects/commons/web", "packages/apartment-3d") for kind in ("md", "test.*")]
        for source in BUNDLED:
            position = filters.index(source + "**" if source.endswith("/") else source)
            self.assertTrue(commons < position < min(excluded), source)

        script = textwrap.dedent(workflow.split("python3 - <<'PYTHON'\n", 1)[1].split("\n          PYTHON\n", 1)[0])
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            for app in ("infra/apps/edge/apps.json", *(f"{app}/package.json" for app in [*APP_DIRS, "projects/workout"])):
                (repo / app).parent.mkdir(parents=True, exist_ok=True)
                (repo / app).write_bytes((ROOT / app).read_bytes())

            # One stand-in for `git diff`, so that no commit is needed for each path.
            def deployed(*changed):
                def run(command, **_):
                    self.assertEqual(command[:2], ["git", "diff"])
                    return subprocess.CompletedProcess(command, 0, os.fsencode("\0".join(changed) + "\0"))
                output = repo / "output"
                output.write_text("")
                env = {"EVENT_NAME": "push", "BEFORE_SHA": "a", "HEAD_SHA": "b", "GITHUB_OUTPUT": str(output)}
                with patch.dict(os.environ, env), patch.object(subprocess, "run", run), contextlib.chdir(repo):
                    exec(compile(script, "deploy-workers.yml", "exec"), {"__name__": "__main__"})
                return json.loads(dict(line.split("=", 1) for line in output.read_text().splitlines())["projects"])

            for source in BUNDLED:
                path = source + "example.js" if source.endswith("/") else source
                with self.subTest(path=path):
                    self.assertEqual(sorted(deployed(path)), ci.select([path], TEST_FILES)["cozy_app_dirs"])
            for path in ("packages/apartment-3d/README.md", ci.WEB + "src/smart-home/smartHomeApi.test.js",
                         ci.WEB + "src/components/SiteHeader.test.jsx", ci.WEB + "src/dice/App.jsx"):
                with self.subTest(path=path):
                    self.assertEqual(deployed(path), [])
            self.assertEqual(deployed(ci.WEB + "src/smart-home/smartHomeApi.test.js", "projects/ping/src/worker.ts"), ["projects/ping"])

    def test_cozy_sdk_and_scaffold_select_app_checks(self):
        for path in ("packages/cozy-app/src/worker.ts", "scripts/cozy-app-template/src/app.ts",
                     "scripts/create-cozy-app.mjs", "scripts/cozy-sync.mjs"):
            plan = ci.select([path], TEST_FILES)
            jobs = ["workout", "cozy-apps"] if path.startswith("packages/cozy-app/") else ["cozy-apps"]
            self.assertEqual([j for j in ci.JOBS if plan[j]], jobs)
            self.assertIn("projects/ping", plan["cozy_app_dirs"])

    def test_cozy_app_selection_reads_new_manifest_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "apps.json"
            manifest.write_text(json.dumps({"apps": [
                {"slug": slug, "project_dir": f"projects/{slug}"}
                for slug in ("workout", "ping", "vital", "new-app")
            ]}))
            with patch.object(ci, "COZY_APP_MANIFEST", manifest):
                plan = ci.select(["projects/new-app/src/worker.ts"], TEST_FILES)
                self.assertEqual(plan["cozy_app_dirs"], ["projects/new-app"])
                for path in (".github/workflows/ci.yml", "unmapped-config"):
                    plan = ci.select([path], TEST_FILES)
                    self.assertEqual(plan["cozy_app_dirs"], ["projects/new-app", "projects/ping", "projects/vital"])

    def test_registered_standalone_project_still_checks_edge_parity(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "apps.json"
            manifest.write_text(json.dumps({"apps": [{"slug": "loop", "project_dir": "projects/loop"}]}))
            with patch.object(ci, "COZY_APP_MANIFEST", manifest):
                plan = ci.select(["projects/loop/wrangler.jsonc"], TEST_FILES)
        self.assertEqual(plan["cozy_app_dirs"], ["projects/loop"])
        self.assertEqual([job for job in ci.JOBS if plan[job]], ["cozy-apps", "app-edge"])

    def test_project_wrangler_config_selects_edge_parity(self):
        plan = ci.select(["projects/workout/wrangler.jsonc"], TEST_FILES)
        self.assertEqual([j for j in ci.JOBS if plan[j]], ["workout", "app-edge"])
        plan = ci.select(["projects/chat/wrangler.jsonc"], TEST_FILES)
        self.assertEqual([j for j in ci.JOBS if plan[j]], ["app-edge", "chat"])

    def test_worker_deploy_checks_edge_parity_before_deploy(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/deploy-workers.yml").read_text()
        steps = workflow.split("\n      - name: ")
        parity = next(step for step in steps if step.startswith("Build and verify cc-app-edge Worker\n"))
        self.assertIn("if: steps.select.outputs.projects != '[]' || steps.select.outputs.edge == 'true'", parity)
        self.assertIn("working-directory: infra/apps/edge", parity)
        self.assertIn("npm run typecheck", parity)
        self.assertIn("npm test", parity)
        for name in ("Deploy Cozy App Workers", "Deploy cc-app-edge Worker"):
            deploy = next(step for step in steps if step.startswith(name + "\n"))
            self.assertLess(steps.index(parity), steps.index(deploy))

    def test_perf_ingest_is_checked_with_the_app_it_is_bound_to(self):
        for path, jobs in {
            "infra/apps/perf-ingest/src/index.ts": ["app-edge"],
            "infra/apps/perf-ingest/wrangler.jsonc": ["app-edge"],
            "packages/cozy-cli/src/archive.mjs": ["app-edge"],
            "projects/perf/src/contract.ts": ["cozy-apps", "app-edge"],
        }.items():
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], jobs)
        self.assertTrue(ci.select(["packages/cozy-perf/schema.json"], TEST_FILES)["app-edge"])

    def test_perf_ingest_deploys_after_the_perf_app_and_without_the_vps(self):
        workflow = (ROOT / ".github/workflows/deploy-workers.yml").read_text()
        names = [step.split("\n", 1)[0] for step in workflow.split("\n      - name: ")[1:]]
        order = [names.index(name) for name in (
            "Build and verify cc-perf-ingest Worker", "Deploy Cozy App Workers", "Deploy cc-perf-ingest Worker",
            "Wait for Apps Pilot manifest reconciliation")]
        self.assertEqual(order, sorted(order))
        for path in ("infra/apps/perf-ingest/**", "packages/cozy-perf/schema.json"):
            self.assertIn(f"      - {path}\n", workflow)

    def test_worker_deploy_targets(self):
        workflow = (ROOT / ".github/workflows/deploy-workers.yml").read_text()
        script = textwrap.dedent(workflow.split("python3 - <<'PYTHON'\n", 1)[1].split("\n          PYTHON\n", 1)[0])

        def outputs(target):
            with tempfile.TemporaryDirectory() as directory:
                output = Path(directory) / "output"
                env = {**os.environ, "EVENT_NAME": "workflow_dispatch", "INPUT_TARGET": target, "GITHUB_OUTPUT": str(output)}
                subprocess.run([sys.executable, "-c", script], cwd=ROOT, env=env, check=True, capture_output=True)
                return dict(line.split("=", 1) for line in output.read_text().splitlines())

        self.assertEqual(outputs("perf-ingest"), {"projects": "[]", "edge": "false", "perf_ingest": "true", "arcade_rooms": "false"})
        self.assertEqual(outputs("perf"), {"projects": '["projects/perf"]', "edge": "false", "perf_ingest": "false", "arcade_rooms": "false"})
        self.assertEqual(outputs("edge"), {"projects": "[]", "edge": "true", "perf_ingest": "false", "arcade_rooms": "false"})
        self.assertEqual(outputs("arcade-rooms"), {"projects": "[]", "edge": "false", "perf_ingest": "false", "arcade_rooms": "true"})
        everything = outputs("all")
        self.assertIn("projects/perf", json.loads(everything["projects"]))
        self.assertEqual([everything[name] for name in ("edge", "perf_ingest", "arcade_rooms")], ["true"] * 3)
        with self.assertRaises(subprocess.CalledProcessError):
            outputs("nothing-like-it")

        def pushed(path):
            # Only the diff is made up. Everything else reads the real repository.
            with tempfile.TemporaryDirectory() as directory:
                output = Path(directory) / "output"
                env = {**os.environ, "EVENT_NAME": "push", "BEFORE_SHA": "a", "HEAD_SHA": "b", "GITHUB_OUTPUT": str(output)}
                diff = ("import subprocess\nsubprocess.run = lambda *_, **__: "
                        f"subprocess.CompletedProcess([], 0, stdout={(path + chr(0)).encode()!r})\n")
                subprocess.run([sys.executable, "-c", diff + script], cwd=ROOT, env=env, check=True, capture_output=True)
                return dict(line.split("=", 1) for line in output.read_text().splitlines())

        for name in ("src/hub.ts", "wrangler.jsonc", "package.json", "package-lock.json", "tsconfig.json"):
            with self.subTest(name=name):
                self.assertEqual(pushed(f"projects/arcade-rooms/{name}"), {"projects": "[]", "edge": "false", "perf_ingest": "false", "arcade_rooms": "true"})
        for name in ("README.md", "tests/rooms.test.ts", "vitest.config.ts", ".gitignore"):
            with self.subTest(name=name):
                self.assertEqual(pushed(f"projects/arcade-rooms/{name}")["arcade_rooms"], "false")

    def test_worker_deploy_waits_for_the_manager_manifest(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/deploy-workers.yml").read_text()
        steps = workflow.split("\n      - name: ")
        deploy = next(step for step in steps if step.startswith("Deploy cc-app-edge Worker\n"))
        wait = steps[steps.index(deploy) - 1]
        self.assertTrue(wait.startswith("Wait for Apps Pilot manifest reconciliation\n"))
        condition = "if: steps.select.outputs.edge == 'true'"
        self.assertIn(condition, wait)
        self.assertIn(condition, deploy)
        self.assertIn("python3 scripts/wait-apps-manifest.py --manifest infra/apps/edge/apps.json", wait)

    def test_worker_and_client_paths_select_only_their_own_jobs(self):
        for path, job in [
            ("projects/workout/src/worker.ts", "workout"),
            ("infra/apps/edge/wrangler.jsonc", "app-edge"),
            ("projects/maple-shipper/test_shipper.py", "clients"),
            ("projects/espn-connector/popup.js", "clients"),
            ("projects/remote/server.py", "clients"),
        ]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], [job])

    def test_home_bridge_runs_client_and_backend_contract_tests(self):
        contracts = {f"projects/commons/backend/tests/test_smart_home_{suite}.py" for suite in ("agent_tools", "commands")}
        for path in ("projects/home-bridge/bridge.py", "projects/home-bridge/test_bridge.py"):
            with self.subTest(path=path):
                plan = ci.select([path], [*TEST_FILES, *contracts])
                self.assertTrue(plan["clients"] and plan["backend-tests"])
                self.assertEqual(plan["backend_projects"], ["cc_mcp"])
                self.assertTrue(contracts <= set(plan["backend_files"]))

    def test_compute_dependencies_and_test_only_changes(self):
        for path in ["projects/commons/backend/compute/worker.py", "projects/commons/backend/requirements-compute.in", "projects/commons/backend/requirements-compute.txt"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["crowdset", "crowdset-container", "compute"])
        for path in ["projects/commons/backend/compute/tests/test_compute.py", "projects/commons/backend/compute/tests/requirements.in", "projects/commons/backend/compute/tests/requirements.txt"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["compute"])

    def test_fridge_changes_select_only_the_fridge_suite(self):
        for path in ["projects/fridge/internal/archive/archive.go", "projects/fridge/go.mod", "projects/fridge/testdata/cold/sealed.cold"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["fridge"])

    def test_arcade_relay_changes_select_only_the_arcade_relay_suite(self):
        for path in ["projects/arcade-relay/hub.go", "projects/arcade-relay/go.mod", "projects/arcade-relay/Dockerfile"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["arcade-relay"])

    def test_arcade_rooms_changes_select_only_the_arcade_rooms_suite(self):
        for path in ["projects/arcade-rooms/src/hub.ts", "projects/arcade-rooms/wrangler.jsonc", "projects/arcade-rooms/package-lock.json", "projects/arcade-rooms/tests/rooms.test.ts"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["arcade-rooms"])
        for path in ["projects/arcade-rooms/README.md", "projects/arcade-relay/hub.go", "projects/commons/backend/arcade/rooms_worker.py", "projects/perf/wrangler.jsonc", "infra/apps/perf-ingest/src/index.ts"]:
            with self.subTest(path=path):
                self.assertFalse(ci.select([path], TEST_FILES)["arcade-rooms"])

    def test_the_arcade_frame_runs_the_page_tests_that_load_it(self):
        plan = ci.select(["projects/commons/backend/arcade/frame.js"], TEST_FILES)
        self.assertEqual(plan["frontend_projects"], ["arcade"])
        self.assertEqual(plan["backend_projects"], ["arcade"])
        self.assertTrue(plan["frontend-tests"] and plan["backend-tests"])
        self.assertNotIn("arcade", ci.select(["projects/commons/backend/arcade/rooms.py"], TEST_FILES)["frontend_projects"])

    def test_the_signatures_that_arcade_rooms_and_the_api_share_are_checked_on_both_sides(self):
        plan = ci.select(["projects/arcade-rooms/tests/vectors.json"], TEST_FILES)
        self.assertEqual([j for j in ci.JOBS if plan[j]], ["backend-tests", "backend-container", "arcade-rooms"])
        self.assertEqual(plan["backend_projects"], ["arcade"])

    def test_arcade_rooms_deploys_before_the_wait_for_the_vps(self):
        workflow = (ROOT / ".github/workflows/deploy-workers.yml").read_text()
        steps = workflow.split("\n      - name: ")[1:]
        names = [step.split("\n", 1)[0] for step in steps]
        order = [names.index(name) for name in (
            "Build and verify cc-arcade-rooms Worker", "Deploy Cozy App Workers", "Deploy cc-arcade-rooms Worker",
            "Wait for Apps Pilot manifest reconciliation")]
        self.assertEqual(order, sorted(order))
        for index in (order[0], order[2]):
            self.assertIn("if: steps.select.outputs.arcade_rooms == 'true'\n", steps[index])
        # Setting the secret deploys the Worker again, which drops every socket a second time.
        deploy = steps[order[2]]
        self.assertLess(deploy.index("wrangler secret list"), deploy.index("wrangler secret put"))
        self.assertIn('! jq -e \'any(.[]; .name == "ARCADE_ROOMS_SECRET")\'', deploy)

    def test_bikes_offline_and_api_suites(self):
        for path in ["projects/commons/backend/bikes/ingest.py", "projects/commons/backend/bikes/basemap.py", "projects/commons/backend/bikes/weather_history.py", *(f"projects/commons/backend/bikes/{name}.py" for name in ("status_history", "backtest", "metrics", "synthetic", "benchmark")), "projects/commons/backend/bikes/tests/test_ingest.py", "projects/commons/backend/requirements-bikes.txt"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["bikes"])
        shared = ["backend-tests", "backend-container", "bikes"]
        for path, jobs in [("projects/commons/backend/bikes/routes.py", ["backend-tests", "backend-container"]), *((f"projects/commons/backend/bikes/{name}.py", shared) for name in ("features", "forecast", "calibration", "conditions", "gbfs", "model", "plan", "recorder", "wait")), *((f"projects/commons/backend/bikes/{name}", shared) for name in ("wait_model.json", "day_profiles.json.gz"))]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], jobs)
                self.assertEqual(plan["backend_projects"], ["bikes"])

    def test_docs_only_skips_every_expensive_job(self):
        plan = ci.select(["README.md", "AGENTS.md", "docs/deployment.md", "projects/commons/backend/dice/TECH.md"], TEST_FILES)
        self.assertFalse(any(plan[job] for job in ci.JOBS))

    def test_each_frontend_project_runs_its_own_and_shared_tests(self):
        for project in ci.FRONTEND_PROJECTS:
            with self.subTest(project=project):
                plan = ci.select([f"projects/commons/web/src/{project}/App.jsx"], TEST_FILES)
                selected = sorted([project, *ci.DEPENDENTS.get(project, ())])
                self.assertEqual(plan["frontend_projects"], selected)
                self.assertEqual(plan["frontend_files"], sorted([
                    "nginx.test.js", "src/App.test.jsx", "src/contexts/Auth.test.jsx",
                    *(f"src/{p}/App.test.jsx" for p in selected),
                ]))
                self.assertEqual(plan["crowdset-container"], project in {"crowdset", "design"})
                self.assertFalse(plan["crowdset"])
                self.assertFalse(plan["backend-tests"])

    def test_each_backend_project_runs_its_own_and_shared_tests(self):
        for project in ci.BACKEND_PROJECTS:
            directory = "ig_logger/sinks/beli" if project == "beli" else project
            with self.subTest(project=project):
                plan = ci.select([f"projects/commons/backend/{directory}/logic.py"], TEST_FILES)
                selected = sorted([project, *ci.BACKEND_DEPENDENTS.get(project, ())])
                self.assertEqual(plan["backend_projects"], selected)
                expected = [
                    *(f"projects/commons/backend/tests/test_{p}.py" for p in selected),
                    "projects/commons/backend/tests/test_service_health.py",
                ]
                if project == "api_egress":
                    expected = [
                        "projects/commons/backend/tests/test_api_egress.py",
                        "projects/commons/backend/tests/test_api_egress_entrypoint.py",
                    ]
                if "cc_mcp" in selected:
                    expected.extend([
                        "projects/commons/backend/tests/test_perf_mcp.py",
                        "projects/commons/backend/tests/test_sprout_mcp.py",
                        "projects/commons/backend/tests/test_vital_mcp.py",
                        "projects/commons/backend/tests/test_workout_mcp.py",
                    ])
                if project == "floor_planner":
                    expected.append("projects/commons/backend/tests/test_floor_planner_integration.py")
                self.assertEqual(plan["backend_files"], sorted(expected))
                self.assertEqual(plan["trips"], project == "trips")
                self.assertFalse(plan["frontend-tests"])
                self.assertFalse(plan["crowdset"])

    def test_crowdset_backend_is_isolated(self):
        for path in ["scripts/test_crowdset_ci_image.py", ".github/images/crowdset-tests.Dockerfile", "scripts/crowdset-ci-image.sh", "projects/commons/backend/crowdset/video.py", "projects/commons/backend/crowdset/tests/test_video.py", "projects/commons/backend/crowdset/tests/requirements.txt", "projects/commons/backend/requirements-crowdset.txt", "projects/commons/backend/requirements-crowdset.in", "scripts/crowdset-dev.sh"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["crowdset", "crowdset-container"])

    def test_test_only_edits_select_the_project(self):
        plan = ci.select(["projects/commons/backend/tests/test_espn_lineup.py", "projects/commons/web/src/trips/ui.test.jsx"], TEST_FILES)
        self.assertEqual(plan["backend_projects"], ["espn"])
        self.assertEqual(plan["frontend_projects"], ["trips"])
        self.assertFalse(plan["trips"])

    def test_shared_frontend_dependencies_run_all_frontend_tests(self):
        for path in ["projects/commons/web/src/contexts/SupabaseContext.jsx", "projects/commons/web/vite.config.js", "projects/commons/web/src/App.jsx", "projects/commons/web/src/new-project/App.jsx", "packages/design-system/dice/App.jsx"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual(plan["frontend_projects"], sorted(ci.FRONTEND_PROJECTS))
                self.assertFalse(plan["backend-tests"])

    def test_shared_db_and_dependency_inputs_run_real_trips_integration(self):
        for path in sorted(ci.TRIPS_SHARED_INPUTS):
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertTrue(plan["backend-tests"])
                self.assertTrue(plan["trips"])
                self.assertFalse(plan["crowdset"])

    def test_generic_backend_inputs_skip_real_trips_integration(self):
        for path in ["projects/commons/backend/main.py", "projects/commons/backend/tests/conftest.py", "infra/supabase/config.toml"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual(plan["backend_projects"], sorted(ci.BACKEND_PROJECTS))
                self.assertFalse(plan["trips"])

    def test_environment_examples_and_lint_config_skip_project_suites(self):
        for path in [
            "projects/commons/backend/.env.example", "projects/commons/web/.env.example",
            ".oxlintrc.json", ".hadolint.yaml", "pyproject.toml", "requirements-ci.in", "requirements-ci.txt",
            "scripts/check-design-drift.mjs", "scripts/test_check_design_drift.mjs",
        ]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertFalse(any(plan[j] for j in ci.JOBS))

    def test_chat_mcp_pr_366_selects_chat_and_mcp_tests_only(self):
        paths = [
            "AGENTS.md",
            "projects/commons/backend/.env.example",
            "projects/commons/backend/cc_mcp/chat_tools.py",
            "projects/commons/backend/cc_mcp/commons_tools.py",
            "projects/commons/backend/cc_mcp/server.py",
            "projects/commons/backend/tests/test_cc_mcp_tool_safety.py",
            "projects/commons/backend/tests/test_chat_mcp.py",
            "projects/commons/backend/tests/test_commons_agent_tools.py",
            "projects/chat/README.md",
            "projects/chat/auth.mjs",
            "projects/chat/server.mjs",
            "projects/chat/server.test.mjs",
            "docs/mcp/README.md",
        ]
        root = Path(__file__).resolve().parents[1]
        plan = ci.select(paths, subprocess.check_output(["git", "-C", str(root), "ls-files", "-z"], text=True).split("\0"))
        self.assertEqual([j for j in ci.JOBS if plan[j]], ["backend-tests", "backend-container", "chat"])
        self.assertEqual(plan["backend_projects"], ["cc_mcp"])
        names = {Path(path).name for path in plan["backend_files"]}
        self.assertTrue(ci.MCP_PROVIDER_TESTS | {"test_chat_mcp.py", "test_commons_agent_tools.py", "test_cc_mcp.py"} <= names)
        self.assertTrue({"test_dice.py", "test_trips.py", "test_resy.py", "test_bikes.py"}.isdisjoint(names))

    def test_workout_mcp_and_api_egress_pr_369_select_only_affected_jobs(self):
        paths = [
            "docs/api-egress.md",
            "infra/api-egress/hosts.txt",
            "infra/apps/edge/src/index.test.ts",
            "infra/apps/edge/src/index.ts",
            "projects/commons/backend/app_runtime/api.py",
            "projects/commons/backend/app_runtime/tests/test_hosted.py",
            "projects/commons/backend/cc_mcp/registry.py",
            "projects/commons/backend/tests/test_cc_mcp_tool_safety.py",
            "projects/commons/backend/tests/test_commons_agent_tools.py",
            "projects/commons/backend/tests/test_workout_mcp.py",
            "projects/commons/backend/workout_mcp/__init__.py",
            "projects/commons/backend/workout_mcp/agent_tools.py",
            "projects/workout/frontend/src/main.jsx",
            "projects/workout/frontend/src/workout/components/ActiveWorkoutScreen.jsx",
            "projects/workout/frontend/src/workout/webmcp.js",
            "projects/workout/frontend/tests/browser/harness.jsx",
            "projects/workout/frontend/tests/browser/webmcp.spec.js",
            "projects/workout/package.json",
            "projects/workout/src/activity.ts",
            "projects/workout/src/app.ts",
            "projects/workout/src/direct-sql.ts",
            "projects/workout/src/routing.ts",
            "projects/workout/src/worker.ts",
            "projects/workout/tests/direct-sql.test.ts",
        ]
        root = Path(__file__).resolve().parents[1]
        files = subprocess.check_output(["git", "-C", str(root), "ls-files", "-z"], text=True).split("\0")
        plan = ci.select(paths, files)
        self.assertEqual(
            [job for job in ci.JOBS if plan[job]],
            ["frontend-tests", "frontend-container", "arcade-pages", "backend-tests", "backend-container",
             "crowdset-container", "apps", "workout", "app-edge"],
        )

    def test_workout_canvas_source_checks_both_frontend_builds(self):
        plan = ci.select(["projects/workout/frontend/src/workout/App.jsx"], TEST_FILES)
        self.assertTrue(plan["workout"])
        self.assertTrue(plan["frontend-container"])
        self.assertTrue(plan["crowdset-container"])
        self.assertFalse(plan["backend-tests"])

    def test_api_egress_changes_run_only_egress_tests(self):
        plan = ci.select(["infra/api-egress/hosts.txt"], TEST_FILES)
        self.assertEqual([job for job in ci.JOBS if plan[job]], ["backend-tests", "backend-container"])
        self.assertEqual(plan["backend_files"], [
            "projects/commons/backend/tests/test_api_egress.py",
            "projects/commons/backend/tests/test_api_egress_entrypoint.py",
        ])

    def test_workout_mcp_changes_run_mcp_tests(self):
        for path in ["workout_mcp/agent_tools.py", "tests/test_workout_mcp.py", "cc_mcp/apps_auth.py"]:
            with self.subTest(path=path):
                plan = ci.select(["projects/commons/backend/" + path], TEST_FILES)
                self.assertEqual(plan["backend_projects"], ["cc_mcp"])
                self.assertIn("projects/commons/backend/tests/test_workout_mcp.py", plan["backend_files"])
                self.assertNotIn("projects/commons/backend/tests/test_dice.py", plan["backend_files"])

    def test_vital_mcp_changes_run_mcp_tests(self):
        for path in ["vital_mcp/agent_tools.py", "vital_mcp/__init__.py", "tests/test_vital_mcp.py", "perf_mcp/agent_tools.py", "tests/test_perf_mcp.py"]:
            with self.subTest(path=path):
                plan = ci.select(["projects/commons/backend/" + path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["backend-tests", "backend-container"])
                self.assertEqual(plan["backend_projects"], ["cc_mcp"])
                self.assertIn("projects/commons/backend/tests/test_vital_mcp.py", plan["backend_files"])

    def test_dice_profile_contract_changes_also_run_trips(self):
        for path in ["projects/commons/backend/dice/routes.py", "projects/commons/backend/dice/repository.py", "projects/commons/backend/dice/schemas.py"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual(plan["backend_projects"], ["dice", "trips"])
                self.assertTrue(plan["trips"])

    def test_migrations_jobs_and_scripts_select_their_owners(self):
        cases = {
            "projects/commons/backend/migrations/0081_dice_example.sql": ["dice", "trips"],
            "projects/commons/backend/migrations/0108_dice_coach_core.sql": ["coach", "dice", "trips"],
            "projects/commons/backend/migrations/0109_dice_commons_profile_username.sql": ["commons", "dice", "trips"],
            "projects/commons/backend/migrations/0099_dice_chefs.sql": ["chefs", "dice", "trips"],
            "projects/commons/backend/migrations/dice_schema_contract.sql": ["dice", "trips"],
            "projects/commons/backend/commons/migrations/0013_commons_example.sql": ["commons"],
            "projects/commons/backend/trips/migrations/0003_trips_example.sql": ["trips"],
            "projects/commons/backend/floor_planner/migrations/0001_floor_planner_documents.sql": ["floor_planner"],
            "projects/commons/backend/fridge/migrations/0001_fridge_control_plane.sql": ["arcade", "cc_mcp", "fridge"],
            "projects/commons/backend/migrations/0008_beli_espn_lineup.sql": sorted(ci.INTEGRATIONS),
            "projects/commons/backend/jobs/dice_rating_rebuild.py": ["dice"],
            "projects/commons/backend/jobs/espn_lineup.py": ["espn"],
            "scripts/trips-dev.py": ["trips"],
            "scripts/migrations.py": sorted(ci.BACKEND_PROJECTS),
            "scripts/check-fridge-health.sh": ["fridge"],
            "scripts/start-local-dice-backend.sh": ["dice"],
            "scripts/verify-commons-schema.sh": ["commons"],
        }
        for path, expected in cases.items():
            with self.subTest(path=path):
                self.assertEqual(ci.select([path], TEST_FILES)["backend_projects"], expected)

    def test_non_ci_workflows_do_not_trigger_the_full_matrix(self):
        for path in (
            ".github/workflows/publish-commons-images.yml",
            ".github/workflows/fridge-release.yml",
            ".github/workflows/codeql.yml",
        ):
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], [])
        self.assertEqual(
            [j for j in ci.JOBS if ci.select([".github/workflows/ci-images.yml"], TEST_FILES)[j]],
            ["crowdset", "crowdset-container"],
        )
        self.assertEqual(
            [j for j in ci.JOBS if ci.select([".github/workflows/deploy-workers.yml"], TEST_FILES)[j]],
            ["app-edge"],
        )

    def test_backend_shards_scale_down_for_small_selections(self):
        small = ci.select(["projects/commons/backend/arcade/routes.py"], TEST_FILES)
        self.assertEqual(small["backend_projects"], ["arcade"])
        self.assertEqual(small["backend_shards"], [1])
        self.assertEqual(small["frontend_projects"], [])
        for name in ("bo1_web/progress.mjs", "bo1_web/parts.mjs", "bo1_web/zombies-options.mjs", "bo1_web/controls.mjs", "bo1_web/quantico.woff2", "bo1_web/archivo-narrow.woff2", "game_web/cozy-cs-sens.mjs"):
            game_page = ci.select([f"projects/commons/backend/arcade/{name}"], TEST_FILES)
            self.assertEqual((game_page["backend_projects"], game_page["frontend_projects"]), (["arcade"], ["arcade"]))
        self.assertEqual(ci.select(["projects/commons/backend/fridge/share_games.json"], TEST_FILES)["frontend_projects"], ["fridge"])
        many_files = [*TEST_FILES, *(f"projects/commons/backend/tests/test_dice_{i}.py" for i in range(25))]
        large = ci.select(["projects/commons/backend/main.py"], many_files)
        self.assertEqual(large["backend_shards"], [1, 2])
        larger = ci.select(
            ["projects/commons/backend/main.py"],
            [*TEST_FILES, *(f"projects/commons/backend/tests/test_dice_{i}.py" for i in range(130))],
        )
        self.assertEqual(larger["backend_shards"], [1, 2, 3, 4])

    def test_frontend_shards_and_container_scale_with_selection(self):
        small = ci.select(["projects/commons/web/src/dice/App.jsx"], TEST_FILES)
        self.assertTrue(small["frontend-tests"] and small["frontend-container"])
        self.assertEqual(small["frontend_shards"], [1])
        medium_files = [*TEST_FILES, *(f"projects/commons/web/src/dice/part_{i}.test.jsx" for i in range(35))]
        self.assertEqual(ci.select(["projects/commons/web/src/dice/App.jsx"], medium_files)["frontend_shards"], [1, 2])
        large_files = [*TEST_FILES, *(f"projects/commons/web/src/dice/part_{i}.test.jsx" for i in range(110))]
        self.assertEqual(ci.select(["projects/commons/web/src/dice/App.jsx"], large_files)["frontend_shards"], [1, 2, 3])

    def test_migration_replay_tests_run_only_when_migrations_or_schema_change(self):
        files = [
            *TEST_FILES,
            "projects/commons/backend/tests/test_migration_convergence.py",
            "projects/commons/backend/tests/test_migration_upgrades.py",
        ]
        ordinary = ci.select(["projects/commons/backend/arcade/routes.py"], files)
        for name in ci.MIGRATION_TESTS:
            self.assertNotIn(f"projects/commons/backend/tests/{name}", ordinary["backend_files"])
        for trigger in (
            "projects/commons/backend/migrations/0110_dice_example.sql",
            "projects/commons/backend/commons/migrations/0013_commons_example.sql",
            "projects/commons/backend/migration_runner.py",
            "projects/commons/backend/schema_catalog_v1.sql",
            "projects/commons/backend/tests/test_migration_upgrades.py",
            "scripts/migrations.py",
            "infra/supabase/dice-local-table-grants.sql",
        ):
            with self.subTest(trigger=trigger):
                plan = ci.select([trigger], files)
                for name in ci.MIGRATION_TESTS:
                    self.assertIn(f"projects/commons/backend/tests/{name}", plan["backend_files"])

    def test_ci_and_unmapped_infrastructure_skip_unrelated_media(self):
        for path in [".github/workflows/ci.yml", "scripts/ci-selection.py", "scripts/test_ci_selection.py", "scripts/new-build.sh", ".dockerignore", "new-runtime/config.json"]:
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertTrue(all(plan[job] for job in ci.JOBS if job != "crowdset"))
                self.assertFalse(plan["crowdset"])

    def test_media_runtime_changes_still_run_alongside_shared_inputs(self):
        for runtime in ["projects/commons/backend/crowdset/hosting.py", "projects/commons/backend/compute/worker.py", "projects/commons/backend/requirements-crowdset.txt", "scripts/systemd/crowdset-worker.service"]:
            for paths in ([runtime, ".github/workflows/ci.yml"], ["scripts/new-build.sh", runtime]):
                with self.subTest(paths=paths):
                    plan = ci.select(paths, TEST_FILES)
                    self.assertTrue(plan["crowdset"])
                    self.assertTrue(plan["crowdset-container"])

    def test_empty_diff_skips_but_missing_tests_fails(self):
        self.assertFalse(any(ci.select([], TEST_FILES)[job] for job in ci.JOBS))
        with self.assertRaises(ValueError):
            ci.select(["projects/commons/backend/dice/routes.py"], [])


class BackendShardTests(unittest.TestCase):
    def test_largest_files_go_to_lightest_shard_with_path_tiebreaks(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            sizes = {"test_d.py": 3, "test_c.py": 4, "test_b.py": 4, "test_a.py": 9}
            for path, size in sizes.items():
                (root / path).write_bytes(b"x" * size)
            first, second = (ci.balanced_shard(root, sizes, shard, 2) for shard in (1, 2))
            self.assertEqual(first, ["test_a.py"])
            self.assertEqual(second, ["test_b.py", "test_c.py", "test_d.py"])
            self.assertCountEqual(first + second, sizes.keys())

            self.assertEqual(ci.balanced_shard(root, ["test_c.py", "test_b.py"], 1, 2), ["test_b.py"])
            with self.assertRaisesRegex(ValueError, "exactly once"):
                ci.balanced_shard(root, ["test_b.py", "test_b.py"], 1, 2)

    def test_heavy_db_and_migration_files_receive_higher_shard_weight(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            for name in ("test_a_db.py", "test_b_migration.py", "test_c.py", "test_d.py"):
                (root / name).write_bytes(b"x" * 10)
            first, second = (ci.balanced_shard(root, ["test_a_db.py", "test_b_migration.py", "test_c.py", "test_d.py"], s, 2) for s in (1, 2))
            self.assertEqual(first, ["test_a_db.py", "test_c.py"])
            self.assertEqual(second, ["test_b_migration.py", "test_d.py"])

    def test_real_backend_shards_split_heavy_tests_and_balance_estimated_cost(self):
        files = subprocess.check_output(["git", "-C", str(ROOT), "ls-files", "-z"], text=True).split("\0")
        plan = ci.select(["scripts/ci-selection.py"], files)
        self.assertEqual(plan["backend_shards"], [1, 2, 3, 4])
        shards = [ci.balanced_shard(ROOT, plan["backend_files"], i, 4) for i in plan["backend_shards"]]
        self.assertCountEqual([path for group in shards for path in group], plan["backend_files"])
        loads = [sum(ci.file_weight(ROOT, path) for path in group) for group in shards]
        self.assertLess(max(loads) - min(loads), max(loads) * 0.01)
        heavy = {Path(path).name: i for i, group in enumerate(shards) for path in group
                 if Path(path).name in ci.HEAVY_TEST_WEIGHTS}
        self.assertNotEqual(heavy["test_migration_convergence.py"], heavy["test_migration_upgrades.py"])
        self.assertNotEqual(heavy["test_sousvide.py"], heavy["test_sousvide_thermal.py"])
        self.assertIn("test_cc_mcp_tool_safety.py", heavy)

    def test_empty_backend_shard_succeeds_without_starting_pytest(self):
        with tempfile.TemporaryDirectory() as work:
            (Path(work) / "test_only.py").touch()
            script = str(Path(ci.__file__).resolve())
            result = subprocess.run(
                ["python3", script, "run", "backend", "--shard", "2", "--shards", "2"],
                cwd=work, env=dict(os.environ, CI_TEST_FILES='["test_only.py"]'),
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("No tests selected for backend shard 2 of 2", result.stdout)


class DiffTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "gc.auto", "0")
        self.git("config", "maintenance.auto", "false")
        self.git("config", "user.email", "ci@example.invalid")
        self.git("config", "user.name", "CI test")
        self.write("README.md")
        self.base = self.commit()
        # Git's -C keeps these history tests independent of the caller's checkout.
        original = subprocess.check_output
        self.command_patch = patch.object(ci.subprocess, "check_output", side_effect=lambda cmd, **kwargs: original(["git", "-C", str(self.root), *cmd[1:]], **kwargs))
        self.command_patch.start()
        self.addCleanup(self.command_patch.stop)

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.root), *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name)

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "test")
        return self.git("rev-parse", "HEAD")

    def test_manifest_compares_entries_with_the_event_base(self):
        path = self.root / ci.COZY_APP_MANIFEST
        path.parent.mkdir(parents=True)
        current = (ROOT / ci.COZY_APP_MANIFEST).read_text()
        old = json.loads(current)
        next(app for app in old["apps"] if app["slug"] == "ping")["binding"] = "OLD"
        path.write_text(json.dumps(old))
        base = self.commit()
        path.write_text(current)
        head = self.commit()
        for event_name, event in [
            ("pull_request", {"pull_request": {"base": {"sha": base}, "head": {"sha": head}}}),
            ("merge_group", {"merge_group": {"base_sha": base, "head_sha": head}}),
        ]:
            with self.subTest(event=event_name):
                plan = ci.event_plan(event_name, event)
                self.assertTrue(plan["apps"] and plan["app-edge"])
                self.assertEqual(plan["cozy_app_dirs"], ["projects/ping"])
        self.assertEqual(ci.event_plan("push", {"before": self.base, "after": head})["cozy_app_dirs"], APP_DIRS)

    def test_unreadable_base_manifest_selects_all_current_apps(self):
        path = self.root / ci.COZY_APP_MANIFEST
        path.parent.mkdir(parents=True)
        path.write_text((ROOT / ci.COZY_APP_MANIFEST).read_text())
        head = self.commit()
        for bad in ("{", "{}", "null", '{"apps": [42]}', '{"apps": [{}]}'):
            with self.subTest(bad=bad):
                path.write_text(bad)
                base = self.commit()
                plan = ci.event_plan("push", {"before": base, "after": head})
                self.assertEqual(plan["cozy_app_dirs"], APP_DIRS)
                self.assertTrue(plan["workout"] and plan["app-edge"] and plan["apps"])
        original = ci.subprocess.check_output
        for failed in ("ls-tree", "show"):
            def run(cmd, **kwargs):
                if cmd[1] == failed:
                    raise subprocess.CalledProcessError(1, cmd)
                return original(cmd, **kwargs)

            with self.subTest(failed=failed), patch.object(ci.subprocess, "check_output", side_effect=run):
                plan = ci.event_plan("push", {"before": base, "after": head})
                self.assertEqual(plan["cozy_app_dirs"], APP_DIRS)

    def test_pr_excludes_unrelated_base_branch_changes(self):
        self.git("checkout", "-qb", "feature")
        self.write("projects/commons/web/src/dice/App.jsx")
        head = self.commit()
        self.git("checkout", "-q", "main")
        self.write("projects/commons/backend/trips/routes.py")
        base = self.commit()
        event = {"pull_request": {"base": {"sha": base}, "head": {"sha": head}}}
        self.assertEqual(ci.changed_paths("pull_request", event), ["projects/commons/web/src/dice/App.jsx"])

    def test_push_and_merge_group_include_deletions_and_both_rename_sides(self):
        self.write("projects/commons/web/src/dice/rename me.jsx")
        before = self.commit()
        target = self.root / "projects/commons/web/src/trips/renamed.jsx"
        target.parent.mkdir(parents=True)
        (self.root / "projects/commons/web/src/dice/rename me.jsx").rename(target)
        (self.root / "README.md").unlink()
        after = self.commit()
        for name, event in [
            ("push", {"before": before, "after": after}),
            ("merge_group", {"merge_group": {"base_sha": before, "head_sha": after}}),
        ]:
            with self.subTest(event=name):
                paths = ci.changed_paths(name, event)
                self.assertEqual(set(paths), {"README.md", "projects/commons/web/src/dice/rename me.jsx", "projects/commons/web/src/trips/renamed.jsx"})
                self.assertEqual(ci.select(paths, TEST_FILES)["frontend_projects"], ["dice", "trips"])

    def test_diff_is_not_truncated_at_api_path_limits(self):
        for n in range(350):
            self.write(f"docs/{n:04d}.md")
        self.write("projects/commons/web/src/dice/App.jsx")
        head = self.commit()
        paths = ci.changed_paths("push", {"before": self.base, "after": head})
        self.assertEqual(len(paths), 351)
        self.assertTrue(ci.select(paths, TEST_FILES)["frontend-tests"])

    def test_missing_base_fails_instead_of_skipping(self):
        with self.assertRaises(subprocess.CalledProcessError):
            ci.changed_paths("push", {"before": "1" * 40, "after": self.base})

    def test_workflow_dispatch_selects_tracked_files(self):
        self.write("projects/commons/backend/arcade/routes.py")
        self.commit()
        paths = ci.changed_paths("workflow_dispatch", {})
        self.assertIn("projects/commons/backend/arcade/routes.py", paths)

    def test_plan_and_gate_commands_use_github_output_format(self):
        self.write("projects/commons/web/src/dice/App.test.jsx")
        self.write("projects/ping/src/worker.ts")
        head = self.commit()
        event_path = self.root / "event.json"
        event_path.write_text(json.dumps({"before": self.base, "after": head}))
        output_path = self.root / "output.txt"
        summary_path = self.root / "summary.md"
        env = dict(os.environ, GITHUB_EVENT_NAME="push", GITHUB_EVENT_PATH=str(event_path),
                   GITHUB_OUTPUT=str(output_path), GITHUB_STEP_SUMMARY=str(summary_path))
        script = str(Path(ci.__file__).resolve())
        result = subprocess.run(["python3", script, "plan"], cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        outputs = dict(line.split("=", 1) for line in output_path.read_text().splitlines())
        self.assertEqual(outputs["frontend-tests"], "true")
        self.assertEqual(outputs["frontend-container"], "true")
        self.assertEqual(outputs["backend-tests"], "false")
        self.assertEqual(outputs["cozy-apps"], "true")
        self.assertEqual(json.loads(outputs["cozy_app_dirs"]), ["projects/ping"])
        self.assertEqual(json.loads(outputs["frontend_files"]), ["src/dice/App.test.jsx"])
        self.assertIn("Frontend projects: dice", summary_path.read_text())
        env["CI_NEEDS"] = json.dumps({"changes": {"result": "success", "outputs": outputs},
                                      "frontend-tests": {"result": "success"},
                                      "frontend-container": {"result": "success", "outputs": {"docker-smoke": "success"}},
                                      "arcade-pages": {"result": "success", "outputs": {"shard_0": "smoke"}},
                                      "lint": {"result": "success"}})
        result = subprocess.run(["python3", script, "gate", "frontend"], cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        for lint in ({"result": "failure"}, {"result": "cancelled"}, {"result": "skipped"}, None):
            needs = json.loads(env["CI_NEEDS"])
            needs["lint"] = lint or {}
            result = subprocess.run(["python3", script, "gate", "frontend"], cwd=self.root, capture_output=True, text=True,
                                    env=dict(env, CI_NEEDS=json.dumps(needs)))
            with self.subTest(lint=lint):
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("lint: required check did not succeed", result.stderr)


class GateTests(unittest.TestCase):
    def test_merge_group_builds_images_when_their_inputs_change(self):
        for path, job in [
            (ci.WEB + "Dockerfile", "frontend-container"),
            (ci.WEB + "nginx.conf", "frontend-container"),
            ("projects/commons/backend/Dockerfile", "backend-container"),
            ("projects/commons/backend/release.py", "backend-container"),
            ("projects/commons/backend/crowdset/Dockerfile", "crowdset-container"),
        ]:
            with self.subTest(path=path), contextlib.redirect_stdout(io.StringIO()):
                plan = ci.select([path], TEST_FILES, event_name="merge_group")
                self.assertEqual(plan["container_inputs"], [job])
                self.assertEqual([name for name in ci.CONTAINER_SUITES if plan[name]], [job])
                outputs = {key: json.dumps(value) for key, value in plan.items()}
                needs = {"changes": {"result": "success", "outputs": outputs},
                         job: {"result": "success", "outputs": {"docker-smoke": "success"}}}
                ci.check_gate(needs, [job], event_name="merge_group")
                needs[job]["result"] = "skipped"
                with self.assertRaisesRegex(ValueError, job):
                    ci.check_gate(needs, [job], event_name="merge_group")
                outputs[job] = "false"
                with self.assertRaisesRegex(ValueError, job):
                    ci.check_gate(needs, [job], event_name="merge_group")

    def test_smoke_ignores_empty_matrix_outputs_but_requires_the_selected_shard(self):
        outputs = {"arcade-pages": "true", "arcade_shards": json.dumps(["smoke"])}
        completed = {f"shard_{i}": "" for i in range(len(ci.ARCADE_FULL))}
        with self.assertRaisesRegex(ValueError, "arcade-pages"):
            ci.check_arcade_shards(outputs, completed, "merge_group")
        completed["shard_0"] = "smoke"
        ci.check_arcade_shards(outputs, completed, "merge_group")
        with self.assertRaisesRegex(ValueError, "arcade-pages"):
            ci.check_arcade_shards({"frontend-tests": "true", "arcade-pages": "false", "arcade_shards": "[]"}, {}, "merge_group")

    def test_arcade_waits_for_slow_documents_and_images(self):
        source = (ROOT / ci.WEB / "e2e/arcade-pages.mjs").read_text()
        open_tab = source[source.index("async function openTab("):source.index("async function visit(")]
        harness = """
            import assert from 'node:assert/strict';
            let clock = 0;
            const performance = {now: () => clock}, sleep = async ms => {clock += ms;};
            const PATIENCE = 1000, SIZES = {desktop: [1280, 900]}, flags = {}, helpers = () => {};
            let emit;
            const chrome = {tab: async listener => {
              emit = listener;
              return {send: async () => ({result: {value: false}})};
            }};
            const tab = await openTab(chrome, 'http://127.0.0.1', {size: 'desktop'}, {});
            emit({method: 'Page.loadEventFired'});
            for (const type of ['Document', 'Image']) {
              const params = {type, requestId: type, request: {url: 'http://127.0.0.1/slow'}};
              emit({method: 'Network.requestWillBeSent', params});
              assert.equal(await tab.settle(), false, type);
              emit({method: 'Network.loadingFinished', params});
              assert.equal(await tab.settle(), true, type);
            }
        """
        subprocess.run(["node", "--input-type=module"], input=open_tab + harness, text=True, check=True)

    def test_arcade_shards_press_everything_once_between_them(self):
        source = (ROOT / ci.WEB / "e2e/arcade-pages.mjs").read_text()
        sharding = source[source.index("function parseShard("):source.index("// Roughly how many steps")]
        crawl = source[source.index("// What a smoke run presses"):source.index("const began =")]
        harness = """
            import assert from 'node:assert/strict';
            import {setTimeout as sleep} from 'node:timers/promises';
            const base = 'http://app', TABS = 3, TIME_LIMIT = 5000, began = 0, SAME_GAME = {};
            const link = (href, more) => ({kind: 'link', label: href, href, card: false, shared: false, starts: false, ...more});
            const button = (label, more) => ({kind: 'control', label, shared: false, ...more});
            const header = [link('/arcade/saves', {shared: true}), button('Menu', {shared: true})];
            const games = Array.from({length: 12}, (_, n) => `/arcade?game=g${n}`);
            // Room pages are reached only through a button, and /arcade/hidden only through one of them.
            const site = {
              '/arcade': [...header, ...games.map(game => link(game, {card: true})), link('/arcade/lobby'), button('Filter', {reveals: ['Newest', 'Oldest']})],
              '/arcade/saves': [...header, button('Export')],
              '/arcade/lobby': [...header, button('Create room', {goes: '/arcade/lobby/room'}), button('Rules')],
              '/arcade/lobby/room': [...header, button('Ready'), button('Leave', {reveals: ['Yes']}), link('/arcade/hidden')],
              '/arcade/hidden': [...header, button('Secret')],
              ...Object.fromEntries(games.map((game, n) => [game, [...header, button(`Play ${n}`), button('Mute')]])),
            };
            const covered = label => button(label, {covered: true});
            // The Co-op drawer covers Swap, which Start shows in the clear.
            site['/arcade/lobby'].push(button('Co-op', {reveals: [covered('Swap')]}), button('Start', {reveals: ['Swap']}));
            // Some pages are listed and some are not, and the list may be wrong or empty.
            const listed = {'/arcade/lobby': [9, 0, 9], '/arcade/hidden': [1, 0, 1], ...Object.fromEntries(games.slice(0, 8).map((game, n) => [game, [n + 1, 0, n + 1]]))};
            function run(flags, pages = listed, size = 'desktop', name = 'desktop-signed-in') {
              const pressed = [], looked = [];
              const openTab = async () => {
                let at = '/arcade', shown = [], fresh = false;
                const go = path => {at = path; shown = [...site[path]];};
                return {
                  open: async path => {go(path); fresh = true; return true;}, settle: async () => {await sleep(1); return true;},
                  until: async () => {}, where: async () => base + at,
                  check: async step => {if (fresh && step === at) looked.push(at); return base + at;},
                  run: async what => (what === 'links' ? shown.filter(({kind}) => kind === 'link').map(item => ({...item}))
                    : what === 'controls' ? shown.filter(({kind}) => kind === 'control').map(item => ({...item})) : null),
                  click: async (kind, {label}, step, brief) => {
                    const target = shown.find(item => item.kind === kind && item.label === label);
                    assert(target, `${label} is not on ${at}`);
                    fresh = false;
                    if (target.covered) {assert(brief); return 'covered';}
                    if (target.gone) {assert(brief); return false;}
                    pressed.push(`${target.shared ? '' : at} ${label}`);
                    if (kind === 'link') go(target.href); else if (target.goes) go(target.goes);
                    else shown = [...shown, ...(target.reveals || []).map(revealed => (revealed.kind ? revealed : button(revealed)))];
                    return 'hit';
                  },
                };
              };
              const visit = new Function('flags', 'openTab', 'base', 'TABS', 'TIME_LIMIT', 'began', 'SAME_GAME', 'sleep', 'SMOKE', 'PAGES',
                `${SHARDING}\n${CRAWL}\nreturn visit;`)(flags, openTab, base, TABS, TIME_LIMIT, performance.now(), SAME_GAME, sleep,
                {'desktop-signed-in': ['/arcade', '/arcade/lobby']}, pages);
              return visit({}, base, {name, size, signedIn: true}).then(result => ({...result, pressed: new Set(pressed), looked: new Set(looked), count: pressed.length}));
            }
            for (const size of ['desktop', 'phone']) {
              const all = await run({}, {}, size);
              assert.deepEqual(all.problems, []);
              assert.deepEqual([...all.looked].sort(), Object.keys(site).sort());
              // Phone presses a button once per route, on whichever of its pages comes first.
              const names = keys => [...new Set([...keys].map(key => (size === 'phone' ? key.replace(/\\?\\S+/, '') : key)))].sort();
              for (const name of ['Create room', 'Ready', 'Yes', 'Secret', 'Newest', 'Oldest', 'Mute', 'Swap']) assert([...all.pressed].some(key => key.endsWith(` ${name}`)), name);
              for (const pages of [listed, {}]) for (let total = 2; total <= 6; total += 1) {
                const shards = [];
                for (let index = 1; index <= total; index += 1) shards.push(await run({shard: `${index}/${total}`}, pages, size));
                const union = key => shards.flatMap(shard => [...shard[key]]);
                assert.deepEqual(shards.flatMap(({problems}) => problems), []);
                assert.deepEqual(names(union('pressed')), names(all.pressed), `${total} ${size} shards miss a press`);
                assert.deepEqual([...new Set(union('looked'))].sort(), [...all.looked].sort(), `${total} ${size} shards miss a page`);
                for (const page of Object.keys(pages)) assert.equal(shards.filter(({looked}) => looked.has(page)).length, 1, `${page} belongs to one of ${total} shards`);
              }
            }
            const lobby = site['/arcade/lobby'];
            site['/arcade/lobby'] = [...lobby.slice(0, -2), ...lobby.slice(-2).reverse()];
            assert.deepEqual((await run({})).problems, []);
            site['/arcade/lobby'] = [...lobby.slice(0, -1), button('Start', {reveals: [covered('Swap')]})];
            assert.match((await run({})).problems.join(), /Swap”: something covers it/);
            // Only a real press clears a covered button: ways that fail move on to the next, and the failure stays if none works.
            const gone = button('Swap', {gone: true});
            const ways = (...shown) => [...lobby.slice(0, -2), ...shown.map((item, n) => button(`Way ${n}`, {reveals: [item]}))];
            for (const last of ['Swap', gone]) {
              site['/arcade/lobby'] = ways(covered('Swap'), gone, covered('Swap'), last);
              for (let n = 0; n < 2; n += 1) {
                const {problems, pressed} = await run({});
                assert.equal(pressed.has('/arcade/lobby Swap') && !problems.length, last === 'Swap', `${problems}`);
                if (last === gone) assert.match(problems.join(), /Swap”: something covers it/);
              }
            }
            site['/arcade/lobby'] = lobby;
            const smoke = await run({smoke: true});
            assert.deepEqual(smoke.problems, ['/arcade: has nothing for a smoke run to press'], 'no card starts a game on this site');
            site['/arcade'].push(link('/arcade?game=g1&now', {card: true, starts: true, label: 'g1'}));
            site['/arcade?game=g1&now'] = site['/arcade?game=g1'];
            assert.deepEqual([...(await run({smoke: true})).looked].sort(), ['/arcade', '/arcade/lobby']);
            delete site['/arcade/lobby'];
            site['/arcade/lobby'] = [];
            assert((await run({smoke: true})).problems.some(problem => problem.startsWith('/arcade/lobby: has nothing')));
        """
        script = f"const SHARDING = {json.dumps(sharding)}, CRAWL = {json.dumps(crawl)};\n{textwrap.dedent(harness)}"
        result = subprocess.run(["node", "--input-type=module"], input=script, text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr[-3000:])

    def test_known_arcade_pages_split_evenly_between_shards(self):
        source = (ROOT / ci.WEB / "e2e/arcade-pages.mjs").read_text()
        pages = source[source.index("const PAGES = {"):source.index("// A tab spends")]
        share = source[source.index("function share("):source.index("const isPage =")]
        for visitor, column in (("desktop-signed-in", 0), ("desktop-signed-out", 1), ("phone-signed-in", 2), ("phone-signed-out", 1)):
            total = sum(label.startswith(visitor + " ") for label in ci.ARCADE_FULL) or 2
            size, signed_in = visitor.split("-", 1)[0], json.dumps(visitor.endswith("-in"))
            script = f'''{pages}{share}
                let SHARD;
                const parts = [];
                for (let index = 0; index < {total}; index += 1) {{SHARD = {{index, total: {total}}}; parts.push(share({{size: '{size}', signedIn: {signed_in}}}).mine);}}
                console.log(JSON.stringify({{PAGES, parts}}));'''
            with self.subTest(visitor=visitor):
                self.assertGreater(total, 1)
                output = json.loads(subprocess.run(["node", "--input-type=module"], input=script, text=True, capture_output=True, check=True).stdout)
                known = {path: steps[column] for path, steps in output["PAGES"].items() if steps[column]}
                self.assertEqual(sorted(path for part in output["parts"] for path in part), sorted(known))
                if visitor == "phone-signed-out":
                    continue  # CI runs it whole; by hand it only must not open signed-in pages
                steps = [sum(known[path] for path in part) for part in output["parts"]]
                self.assertLess(max(steps) - min(steps), 0.15 * max(steps), steps)

    def test_pr_and_queue_require_exact_builds_tests_and_shard_results(self):
        paths = [ci.WEB + "src/arcade/App.jsx", "projects/commons/backend/crowdset/hosting.py",
                 "scripts/migrations.py", "projects/ping/wrangler.jsonc"]
        pr = ci.select(paths, TEST_FILES, event_name="pull_request")
        queue = ci.select(paths, TEST_FILES, event_name="merge_group")
        containers = {"frontend-container", "backend-container", "crowdset-container"}
        self.assertEqual({job for job in ci.JOBS if pr[job] != queue[job]}, containers - {"frontend-container"})
        self.assertTrue(all(pr[job] for job in containers))
        self.assertTrue(queue["frontend-container"])
        self.assertEqual(pr["arcade_shards"], ci.ARCADE_FULL)
        self.assertEqual(queue["arcade_shards"], ["smoke"])
        for key in ("frontend_files", "backend_files", "cozy_app_dirs", "backend_shards", "frontend_shards"):
            self.assertTrue(queue[key])
            self.assertEqual(pr[key], queue[key])
        self.assertTrue(queue["app-edge"] and queue["cozy-apps"] and queue["trips"])
        self.assertIn("projects/commons/backend/tests/test_migration_runner.py", queue["backend_files"])
        for event, plan in (("pull_request", pr), ("merge_group", queue)):
            outputs = {key: json.dumps(value) for key, value in plan.items()}
            needs = {"changes": {"result": "success", "outputs": outputs},
                     **{job: {"result": "success"} for job in ci.BACKEND_REQUIRED_JOBS},
                     **{job: {"result": "success" if plan[job] else "skipped"} for job in ci.JOBS}}
            needs["arcade-pages"]["outputs"] = {f"shard_{i}": label for i, label in enumerate(plan["arcade_shards"])}
            smoke = "success" if event == "pull_request" else "skipped"
            needs["frontend-container"]["outputs"] = {"docker-smoke": smoke}
            with self.subTest(event=event), contextlib.redirect_stdout(io.StringIO()):
                ci.check_gate(needs, ci.JOBS, ci.BACKEND_REQUIRED_JOBS, event_name=event)
                for bad in {"success", "skipped", "failure", "cancelled", None} - {smoke}:
                    with patch.dict(needs["frontend-container"]["outputs"], {"docker-smoke": bad}), \
                            self.assertRaisesRegex(ValueError, "frontend-container"):
                        ci.check_gate(needs, ci.FRONTEND_JOBS, event_name=event)
                for job in (*containers, "frontend-tests", "backend-tests", "arcade-pages", "lint", "supply-chain"):
                    for result in ("failure", "cancelled", "skipped" if plan.get(job, True) else "success"):
                        with patch.dict(needs[job], result=result), self.assertRaisesRegex(ValueError, job):
                            ci.check_gate(needs, ci.JOBS, ci.BACKEND_REQUIRED_JOBS, event_name=event)
                for bad in ({}, {"shard_0": "phone-signed-out"}, {**needs["arcade-pages"]["outputs"], "shard_99": "extra"}):
                    with patch.dict(needs["arcade-pages"], outputs=bad), self.assertRaisesRegex(ValueError, "arcade-pages"):
                        ci.check_gate(needs, ci.FRONTEND_JOBS, event_name=event)
                for bad in (None, [], ["desktop-signed-in 2/3"]):
                    with patch.dict(outputs, arcade_shards=json.dumps(bad)), self.assertRaisesRegex(ValueError, "arcade-pages"):
                        ci.check_gate(needs, ci.FRONTEND_JOBS, event_name=event)
                for job in containers:
                    wrong = not plan[job]
                    with patch.dict(outputs, {job: json.dumps(wrong)}), \
                            patch.dict(needs[job], result="success" if wrong else "skipped"), \
                            self.assertRaisesRegex(ValueError, job):
                        ci.check_gate(needs, ci.JOBS, event_name=event)

    def test_workflow_reports_only_successful_arcade_shards(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        job = workflow.split("\n  arcade-pages:\n", 1)[1].split("\n  frontend:\n", 1)[0]
        self.assertIn("fromJSON(needs.changes.outputs.arcade_shards)", job)
        step = textwrap.dedent(job.split("        id: click\n        run: |\n", 1)[1].split("        env:", 1)[0])
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "outputs"
            command = 'npm() { echo "$@"; return "$STATUS"; }\n' + step
            for i, label in [*enumerate(ci.ARCADE_FULL), *enumerate(ci.ARCADE_SMOKE)]:
                self.assertIn(f"shard_{i}: ${{{{ steps.click.outputs.shard_{i} }}}}", job)
                env = dict(os.environ, LABEL=label, INDEX=str(i), GITHUB_OUTPUT=str(output))
                for status in ("1", "0"):
                    output.write_text("")
                    result = subprocess.run(["bash", "-e", "-c", command], env=dict(env, STATUS=status),
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, int(status), result.stderr)
                    args = "--smoke" if label == "smoke" else "--visitor " + label.replace(" ", " --shard ")
                    self.assertEqual(result.stdout.strip(), f"run test:arcade-pages -- {args}")
                    self.assertEqual(output.read_text(), f"shard_{i}={label}\n" if status == "0" else "")

    def test_only_deliberately_unselected_jobs_may_skip(self):
        for selected, result, passes in [
            ("true", "success", True), ("false", "skipped", True),
            ("true", "skipped", False), ("true", "failure", False),
            ("true", "cancelled", False), (None, "skipped", False),
        ]:
            with self.subTest(selected=selected, result=result):
                for job in ("trips", "backend-container"):
                    needs = {"changes": {"result": "success", "outputs": {job: selected}}, job: {"result": result}}
                    with self.subTest(job=job), contextlib.redirect_stdout(io.StringIO()):
                        if passes:
                            ci.check_gate(needs, [job])
                        else:
                            with self.assertRaisesRegex(ValueError, job):
                                ci.check_gate(needs, [job])

    def test_supply_chain_failure_is_separate_from_selection(self):
        for result in ('failure', 'cancelled', 'skipped', None):
            needs = {'changes': {'result': 'success', 'outputs': {}},
                     'supply-chain': {'result': result}}
            with self.subTest(result=result), self.assertRaisesRegex(ValueError, 'supply-chain: required'):
                ci.check_gate(needs, [], required_jobs=('supply-chain',))
        ci.check_gate({'changes': {'result': 'success', 'outputs': {}},
                       'supply-chain': {'result': 'success'}}, [], required_jobs=('supply-chain',))

    def test_backend_gate_rejects_unsuccessful_or_missing_lint(self):
        needs = {
            "changes": {"result": "success", "outputs": {**dict.fromkeys(ci.JOBS, "false"), "container_inputs": "[]"}},
            "supply-chain": {"result": "success"},
            **{job: {"result": "skipped"} for job in ci.JOBS if job not in ci.FRONTEND_JOBS},
        }
        script = str(Path(ci.__file__).resolve())
        for lint in ({"result": "success"}, {"result": "failure"}, {"result": "cancelled"}, {}, None):
            with self.subTest(lint=lint):
                results = {**needs, "lint": lint} if lint is not None else needs
                result = subprocess.run(
                    ["python3", script, "gate", "backend"],
                    env=dict(os.environ, CI_NEEDS=json.dumps(results)), capture_output=True, text=True,
                )
                if lint == {"result": "success"}:
                    self.assertEqual(result.returncode, 0, result.stderr)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("lint: required check did not succeed", result.stderr)

    def test_selection_failure_blocks_merge(self):
        with self.assertRaises(ValueError):
            ci.check_gate({"changes": {"result": "failure"}}, [])

    def test_verify_cozy_app_scripts_select_only_cozy_apps_and_workout(self):
        for path in ("scripts/verify-cozy-app.mjs", "scripts/test_verify_cozy_app.mjs"):
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], ["workout", "cozy-apps"])
                self.assertEqual(plan["cozy_app_dirs"], APP_DIRS)

    def test_factory_files_skip_unrelated_app_jobs(self):
        for path in ("factory/factory.yaml", "factory/webhooks/coolify-cozycommons.yaml", "factory/workers/worker/worker.md"):
            with self.subTest(path=path):
                plan = ci.select([path], TEST_FILES)
                self.assertEqual([j for j in ci.JOBS if plan[j]], [])


class FrontendBuildParityTests(unittest.TestCase):
    VARS = ("VITE_API_URL", "VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY")

    @staticmethod
    def _extract_vite_values(text):
        found = {}
        pattern = re.compile(
            r"(?:--build-arg\s+|^\s+)(VITE_(?:API_URL|SUPABASE_URL|SUPABASE_ANON_KEY))(?:=|:\s*)(\S+)",
            re.MULTILINE,
        )
        for name, raw_value in pattern.findall(text):
            value = raw_value.rstrip("\\").strip("'\"")
            found.setdefault(name, []).append(value)
        return found

    @staticmethod
    def _job_block(workflow_text, job_name):
        match = re.search(rf"^  {re.escape(job_name)}:\n(.*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", workflow_text, re.MULTILINE | re.DOTALL)
        if not match:
            raise AssertionError(f"Job {job_name!r} not found in workflow")
        return match.group(1)

    def test_merge_queue_keeps_non_docker_checks_and_crowdset_cache_is_read_only(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        changes = self._job_block(workflow, "changes")
        self.assertIn("- run: scripts/test-supabase-db-url.sh", changes)
        self.assertIn("container_inputs: ${{ steps.select.outputs.container_inputs }}", changes)
        frontend = self._job_block(workflow, "frontend-container")
        self.assertIn("github.event_name != 'merge_group' || contains(fromJSON(needs.changes.outputs.container_inputs), 'frontend-container')", frontend)
        steps = frontend.split("    steps:\n", 1)[1]
        checks, docker = steps.split("      - run: docker logout", 1)
        self.assertNotIn("if:", checks)
        for command in ("npm run lint", "npm run build:check", "COZY_E2E_REUSE_BUILD=1 npm run test:cross-tab-auth"):
            self.assertIn(command, checks)
        for step in docker.split("\n      - "):
            self.assertIn("if: env.BUILD_IMAGE == 'true'", step)
        self.assertIn("docker-smoke: ${{ steps.smoke.outcome }}", frontend)
        crowdset = self._job_block(workflow, "crowdset-container")
        self.assertIn("--cache-from=type=gha,scope=commons-crowdset", crowdset)
        self.assertNotIn("--cache-to", crowdset)

    def test_lint_runs_every_script_test_for_both_required_checks(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertIn("python3 -m unittest discover -s scripts -p {} -v", self._job_block(workflow, "lint"))
        for gate in ("frontend", "backend"):
            self.assertRegex(self._job_block(workflow, gate), r"needs: \[changes, .*\blint\b.*\]")

    def test_script_test_step_fails_without_files_or_on_a_failing_file(self):
        lint = self._job_block((ROOT / ".github/workflows/ci.yml").read_text(), "lint")
        step = textwrap.dedent(lint.split("Verify project selection, required-check gates and other scripts\n        run: |\n", 1)[1].split("      - ", 1)[0])
        body = "import unittest\nclass T(unittest.TestCase):\n    def test_it(self):\n        self.assertTrue({})\n"
        for files, passes in (({}, False), ({"test_a.py": "True"}, True), ({"test_a.py": "True", "test_b.py": "False"}, False)):
            with self.subTest(files=files), tempfile.TemporaryDirectory() as directory:
                (Path(directory) / "scripts").mkdir()
                for name, value in files.items():
                    (Path(directory) / "scripts" / name).write_text(body.format(value))
                # GitHub runs a step with `bash -e` and no pipefail.
                result = subprocess.run(["bash", "-e", "-c", step], cwd=directory, capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, passes, result.stderr)

    def test_every_python_install_is_hash_locked_and_wheels_only(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        installs = [line for line in workflow.splitlines() if "pip install" in line]
        self.assertGreaterEqual(len(installs), 6)
        for line in installs:
            with self.subTest(line=line.strip()):
                self.assertIn("--require-hashes --only-binary=:all:", line)
        for block in workflow.split("- uses: astral-sh/setup-uv@")[1:]:
            self.assertRegex(block.split("      - ", 1)[0], r"checksum: [0-9a-f]{64}\n")

    def test_merge_queue_does_not_save_caches_that_nothing_can_read(self):
        """Main never saves these, so a queue run always misses them and its own copy dies with its ref."""
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        npm = "cache: ${{ github.event_name != 'merge_group' && 'npm' || '' }}\n"
        for job in ("frontend-tests", "frontend-container", "arcade-pages", "arcade-rooms"):
            self.assertIn(npm, self._job_block(workflow, job))
        for job in ("fridge", "arcade-relay"):
            self.assertIn("cache: ${{ github.event_name != 'merge_group' }}\n", self._job_block(workflow, job))
        for job, tool in (("supply-chain", "osv"), ("lint", "linters")):
            block = self._job_block(workflow, job)
            self.assertIn(f"id: {tool}\n        if: github.event_name != 'merge_group'\n", block)
            self.assertIn(f"steps.{tool}.outputs.cache-hit != 'true'", block)
            self.assertIn("sha256sum --check", block)

    def test_ci_production_frontend_builds_use_production_shaped_synthetic_env_vars(self):
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
        publish_text = (ROOT / ".github/workflows/publish-commons-images.yml").read_text()
        prod_build_jobs = "\n".join(self._job_block(ci_text, j) for j in ("crowdset-container", "frontend-container"))
        ci_values = self._extract_vite_values(prod_build_jobs)
        publish_values = self._extract_vite_values(publish_text)

        for name in self.VARS:
            self.assertEqual(len(publish_values.get(name, [])), 2, f"expected web and crowdset {name} in publish-commons-images.yml")
            self.assertEqual(len(set(publish_values[name])), 1, f"expected identical {name} across web and crowdset jobs")
            self.assertGreaterEqual(len(ci_values.get(name, [])), 3, f"expected {name} in CI frontend and crowdset builds")
            prod_value = publish_values[name][0]
            for value in ci_values[name]:
                with self.subTest(var=name, value=value):
                    self.assertGreaterEqual(
                        len(value),
                        len(prod_value),
                        f"{name} in ci.yml must be at least as long as production ({len(prod_value)} chars) so gzip budgets match",
                    )
                    self.assertNotEqual(value, prod_value, f"{name} in ci.yml must stay synthetic")
                    if name.endswith("_URL"):
                        parsed = urlparse(value)
                        self.assertEqual(parsed.scheme, "https")
                        self.assertTrue(
                            parsed.hostname and parsed.hostname.endswith((".invalid", ".example")),
                            f"{name} in ci.yml must use a synthetic .invalid/.example host, got {value!r}",
                        )
                    else:
                        self.assertTrue(value.startswith("sb_publishable_"))
                        suffix = value.removeprefix("sb_publishable_")
                        self.assertTrue(
                            any(c.islower() for c in suffix)
                            and any(c.isupper() for c in suffix)
                            and any(c.isdigit() for c in suffix),
                            f"{name} in ci.yml must have high-entropy mixed characters to avoid gzip undercounting",
                        )

    def test_bundle_budget_error_prefix_matches_arcade_staging_patch(self):
        bundle_script = (ROOT / "projects/commons/web/scripts/check-bundle-size.js").read_text()
        staging_script = (ROOT / "scripts/arcade-staging/stack.py").read_text()
        block = re.search(r"PRODUCTION_PAGE_BUDGET_FAILURES = \(\n(.*?)\n\)", staging_script, re.S)
        self.assertIsNotNone(block)
        failures = re.findall(r'"([^"]+)"', block.group(1))
        self.assertEqual(len(failures), bundle_script.count("gzip budget exceeded"))
        for failure in failures:
            self.assertIn(failure, bundle_script)

    PUBLISH_JOBS = {
        "backend": "projects/commons/backend/Dockerfile",
        "web": "projects/commons/web/Dockerfile",
        "compute": "projects/commons/backend/compute/Dockerfile",
        "crowdset": "projects/commons/backend/crowdset/Dockerfile",
    }
    PUBLISH_BUILD_ARGS = {
        "GIT_SHA",
        "VITE_API_URL",
        "VITE_PERF_INGEST_URL",
        "VITE_SUPABASE_URL",
        "VITE_SUPABASE_ANON_KEY",
    }
    PUBLISH_EXPRESSIONS = {
        *(f"steps.filter.outputs.{job}" for job in PUBLISH_JOBS),
        "github.event.before",
        "github.event_name",
        "inputs.target",
        "secrets.GITHUB_TOKEN",
        "steps.push.outputs.digest",
    }
    # Every option takes a value except --load. Anything else, such as --secret, is refused.
    PUBLISH_BUILD_OPTIONS = {"--cache-from", "--cache-to", "--build-arg", "--label", "-t", "-f"}

    @staticmethod
    def _shell_commands(step):
        """Return a step's script as argv lists, with continued lines joined."""
        script = re.search(r"(?m)^        run: \|\n((?:          .*\n?|\s*\n)*)", step)
        if not script:
            return []
        lines = textwrap.dedent(script.group(1)).replace("\\\n", " ").splitlines()
        # Multi-line quotes would hide words from this check, so shlex must accept every line alone.
        return [shlex.split(line) for line in lines if line.strip()]

    def _check_build_command(self, words, dockerfile):
        self.assertEqual(words[:3], ["docker", "buildx", "build"])
        options, positional = {}, []
        rest = iter(words[3:])
        for word in rest:
            if word == "--load":
                continue
            if not word.startswith("-"):
                positional.append(word)
                continue
            name, joined, value = word.partition("=")
            self.assertIn(name, self.PUBLISH_BUILD_OPTIONS, "Build option is not allowed")
            options.setdefault(name, []).append(value if joined else next(rest))
        self.assertEqual(positional, ["."], "The build context must be the repository root")
        self.assertEqual(words[-1], ".")
        self.assertEqual(options.get("-f"), [dockerfile])
        for item in options.get("--build-arg", []):
            key, explicit, value = item.partition("=")
            self.assertIn(key, self.PUBLISH_BUILD_ARGS, "Build arg is not allowed")
            self.assertTrue(explicit and value, f"--build-arg {key} would inherit the runner's environment")
        # Runner variables include live tokens, so only the public commit may be expanded.
        variables = set(re.findall(r"\$\{?(\w+|.)", " ".join(words)))
        self.assertLessEqual(variables, {"GITHUB_SHA", "short_sha"}, "Build expands another variable")
        self.assertNotIn("`", " ".join(words))
        return options

    def _check_publish_workflow(self, text):
        """Fail unless the publish workflow can only build public images and prove their origin."""
        self.assertNotIn("\t", text)
        for pattern in (
            r"--secret\b", r"--ssh\b", r"--build-context\b", r"\bvars\s*[.\[]", r"github\s*\.\s*token",
            r"github\s*\[", r"toJSON\s*\(", r"secrets\s*\[", r"secrets\s*\.\s*(?!GITHUB_TOKEN\b)\w+",
        ):
            self.assertNotRegex(text, re.compile(pattern, re.IGNORECASE))
        expressions = {" ".join(found.split()) for found in re.findall(r"\$\{\{(.*?)\}\}", text, re.S)}
        self.assertLessEqual(expressions, self.PUBLISH_EXPRESSIONS, "Workflow expression is not allowed")

        # Exact keys also refuse a workflow-wide env, which every build step would inherit.
        top_level = [line.split(":")[0] for line in re.findall(r"(?m)^[^\s#].*$", text)]
        self.assertEqual(top_level, ["name", "on", "permissions", "jobs"])
        jobs = re.findall(r"(?m)^  ([^\s#].*)$", text[text.index("\njobs:\n"):])
        self.assertEqual(jobs, ["detect:", *(f"{job}:" for job in self.PUBLISH_JOBS)])
        self.assertEqual(len(re.findall(r"docker\s+(?:buildx\s+|image\s+|builder\s+|compose\s+)?(?:build|bake)\b", text)), 4)
        self.assertNotRegex(text, r"docker/(?:build-push|bake)-action")
        for action in re.findall(r"(?m)^\s*(?:- )?uses:\s*(\S+)", text):
            self.assertRegex(action, r"^[\w./-]+@[0-9a-f]{40}$")

        detect_block = self._job_block(text, "detect")
        detect_paths = {}
        for words in self._shell_commands(detect_block):
            if words and words[0] == "select_image" and len(words) >= 3:
                detect_paths[words[1]] = words[2:]
        self.assertEqual(set(detect_paths), set(self.PUBLISH_JOBS))
        for job, dockerfile in self.PUBLISH_JOBS.items():
            image = f"ghcr.io/cozycommons/commons-{job}"
            block = self._job_block(text, job)
            keys = re.findall(r"(?m)^    ([^\s#-][^:]*):", block)
            self.assertEqual(
                keys, ["concurrency", "needs", "if", "runs-on", "timeout-minutes", "permissions", "steps"]
            )
            permissions = re.search(r"(?m)^    permissions:\n((?:      .*\n)+)", block).group(1).split("\n")
            self.assertEqual(
                sorted(line.strip() for line in permissions if line.strip()),
                ["attestations: write", "contents: read", "id-token: write", "packages: write"],
            )
            steps = re.split(r"(?m)^      - ", block)[1:]
            build = [i for i, step in enumerate(steps) if re.search(r"docker\s+buildx\s+build\b", step)]
            attest = [i for i, step in enumerate(steps) if "uses: actions/attest-build-provenance@" in step]
            promote = [i for i, step in enumerate(steps) if f'docker push "{image}:main"' in step]
            self.assertEqual([len(build), len(attest), len(promote)], [1, 1, 1], job)
            # The VPS follows :main, so it must not move before the attestation exists.
            self.assertLess(build[0], attest[0])
            self.assertLess(attest[0], promote[0])

            step = steps[build[0]]
            self.assertNotRegex(step, r"(?m)^\s*['\"]?env['\"]?\s*:", f"The {job} build step must not set env")
            self.assertNotIn("secrets", step)
            commands = [words for words in self._shell_commands(step) if words[:2] == ["docker", "buildx"]]
            self.assertEqual(len(commands), 1)
            self._check_build_command(commands[0], dockerfile)

            step = steps[attest[0]]
            self.assertRegex(step, r"actions/attest-build-provenance@[0-9a-f]{40}(?:\s|$)")
            self.assertIn(f"subject-name: {image}\n", step)
            self.assertIn("subject-digest: ${{ steps.push.outputs.digest }}\n", step)
            self.assertNotIn("push-to-registry", step)
            promote_step = steps[promote[0]]
            self.assertRegex(
                promote_step,
                r"git fetch --no-tags --depth=50 origin main\n"
                r'\s+if git merge-base --is-ancestor "\$GITHUB_SHA" FETCH_HEAD && \\\n'
                r'\s+git diff --quiet --no-renames "\$GITHUB_SHA" FETCH_HEAD -- \\\n'
                r"(?:\s+[^\n]+\\\n)*"
                r"\s+[^\n]+; then\n"
                rf'\s+docker push "{re.escape(image)}:main"\n\s+else\n',
            )
            promote_cmds = self._shell_commands(promote_step)
            diff_line = next(
                (words for words in promote_cmds if "diff" in words and "--" in words),
                None,
            )
            self.assertIsNotNone(diff_line, f"{job} promote step must diff image paths")
            diff_paths = diff_line[diff_line.index("--") + 1:]
            # Strip trailing "; then" from bash `if ...; then`
            if diff_paths and diff_paths[-1] == "then":
                diff_paths = diff_paths[:-1]
            if diff_paths and diff_paths[-1].endswith(";"):
                diff_paths[-1] = diff_paths[-1][:-1]
            self.assertEqual(
                diff_paths,
                [".dockerignore", ".github/workflows/publish-commons-images.yml", *detect_paths[job]],
                f"{job} promote paths must match detect select_image paths",
            )

    def test_publish_commons_images_forbids_secret_build_args(self):
        """Public GHCR builds must never receive secrets or non-public build args."""
        self._check_publish_workflow((ROOT / ".github/workflows/publish-commons-images.yml").read_text())

    def test_publish_commons_images_check_catches_each_bypass(self):
        text = (ROOT / ".github/workflows/publish-commons-images.yml").read_text()
        arg = '            --build-arg "GIT_SHA=${GITHUB_SHA}" \\\n'
        api = "--build-arg VITE_API_URL=https://api.cozycommons.dev"
        build = "      - name: Build and smoke-check backend image\n"
        attest = "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8"
        guard = '          if git merge-base --is-ancestor "$GITHUB_SHA" FETCH_HEAD && \\\n'
        changes = {
            "extra job": ("\n  backend:\n", "\n  leak:\n    runs-on: ubuntu-latest\n\n  backend:\n"),
            "quoted extra job": ("\n  backend:\n", '\n  "leak":\n    runs-on: ubuntu-latest\n\n  backend:\n'),
            "secret flag": (arg, arg + "            --secret id=token,env=GHCR_TOKEN \\\n"),
            "ssh flag": (arg, arg + "            --ssh default \\\n"),
            "build context flag": (arg, arg + "            --build-context extra=/tmp \\\n"),
            "joined build arg": (arg, arg + "            --build-arg=TOKEN=value \\\n"),
            "single-quoted build arg": (arg, arg + "            --build-arg 'TOKEN=value' \\\n"),
            "double-quoted build arg": (arg, arg + '            --build-arg "TOKEN=value" \\\n'),
            "build arg split over lines": (arg, arg + "            --build-arg \\\n            TOKEN=value \\\n"),
            "bare allowed build arg": (arg, arg + "            --build-arg VITE_API_URL \\\n"),
            "runner token in an allowed arg": (api, "--build-arg VITE_API_URL=$ACTIONS_RUNTIME_TOKEN"),
            "repository variable": (api, "--build-arg VITE_API_URL=${{ vars.API }}"),
            "github.token": (api, "--build-arg VITE_API_URL=${{ github.token }}"),
            "all secrets": (api, "--build-arg VITE_API_URL=${{ toJSON(secrets) }}"),
            "indexed secret": (api, "--build-arg VITE_API_URL=${{ secrets['OTHER'] }}"),
            "other secret": ("GHCR_TOKEN: ${{ secrets.GITHUB_TOKEN }}", "GHCR_TOKEN: ${{ secrets.OTHER }}"),
            "other secret in capitals": ("GHCR_TOKEN: ${{ secrets.GITHUB_TOKEN }}", "GHCR_TOKEN: ${{ SECRETS.OTHER }}"),
            "build step env": (build, build + "        env:\n          VITE_API_URL: value\n"),
            "inline build step env": (build, build + "        env: {VITE_API_URL: value}\n"),
            "workflow env": ("\njobs:\n", "\nenv:\n  VITE_API_URL: value\n\njobs:\n"),
            "job env": ("    concurrency: publish-commons-backend\n",
                        "    concurrency: publish-commons-backend\n    env:\n      VITE_API_URL: value\n"),
            "other context": ("-f projects/commons/backend/Dockerfile .", "-f projects/commons/backend/Dockerfile /home"),
            "other Dockerfile": ("-f projects/commons/backend/Dockerfile .", "-f infra/Dockerfile ."),
            "second build": (build, "      - run: docker build /home\n" + build),
            "build action": (build, "      - uses: docker/build-push-action@" + "a" * 40 + "\n" + build),
            "missing attestation": (attest, "actions/checkout@" + "a" * 40),
            "unpinned attestation": (attest, "actions/attest-build-provenance@v4"),
            "unguarded main push": (guard, "          if true; then\n"),
            "missing permission": ("      id-token: write\n", ""),
        }
        for name, (old, new) in changes.items():
            with self.subTest(bypass=name):
                self.assertIn(old, text)
                with self.assertRaises(AssertionError):
                    self._check_publish_workflow(text.replace(old, new, 1))


if __name__ == "__main__":
    unittest.main()
