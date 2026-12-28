import json
import os
from pathlib import Path

import pytest

from runtime_policy import LOCAL_SUPABASE_URL, initialize_runtime_policy
from tests.workers import run_python


BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_DIR = Path(__file__).resolve().parents[4]
IMPORT_MAIN = (
    "import sys; "
    f"sys.path.insert(0, {str(BACKEND_DIR)!r}); "
    "import main; "
    "print(main.SUPABASE_URL)"
)
IMPORT_SCHEDULER_SETTING = (
    "import sys; "
    f"sys.path.insert(0, {str(BACKEND_DIR)!r}); "
    "import main; "
    "print(main._is_scheduler_enabled())"
)


def harness_env(supabase_url):
    return {
        **os.environ,
        "DICE_LOCAL_HARNESS": "true",
        "SUPABASE_URL": supabase_url,
        "SUPABASE_SERVICE_KEY": "synthetic-local-service-key",
        "OPENROUTER_API_KEY": "disabled-for-local-dice-testing",
        "ENABLE_SCHEDULER": "false",
    }


@pytest.fixture(scope="module")
def imports(tmp_path_factory):
    """Import the app once per case, at the same time, each in its own interpreter, directory and environment."""
    credentials, scheduler = tmp_path_factory.mktemp("credentials"), tmp_path_factory.mktemp("scheduler")
    (credentials / ".env.local").write_text(
        "SUPABASE_URL=https://example.supabase.co\n"
        "SUPABASE_SERVICE_KEY=fake-production-key\n",
        encoding="utf-8",
    )
    (scheduler / ".env.local").write_text(
        "ENABLE_SCHEDULER=true\n"
        "SUPABASE_URL=http://127.0.0.1:54321\n"
        "SUPABASE_SERVICE_KEY=synthetic-test-key\n",
        encoding="utf-8",
    )
    return run_python({
        "dotenv credentials": (IMPORT_MAIN, credentials, harness_env("http://127.0.0.1:54321")),
        "non-loopback url": (IMPORT_MAIN, tmp_path_factory.mktemp("url"), harness_env("https://example.supabase.co")),
        "scheduler on": (
            IMPORT_SCHEDULER_SETTING,
            tmp_path_factory.mktemp("off"),
            {**harness_env("http://127.0.0.1:54321"), "ENABLE_SCHEDULER": "true"},
        ),
        "regular runtime": (IMPORT_SCHEDULER_SETTING, scheduler, {
            **os.environ,
            "DICE_LOCAL_HARNESS": "",
            "ENABLE_SCHEDULER": "false",
            "SUPABASE_URL": "http://127.0.0.1:54321",
            "SUPABASE_SERVICE_KEY": "synthetic-test-key",
            "OPENROUTER_API_KEY": "disabled-for-test",
        }),
    })


def test_local_harness_policy_disables_unsafe_capabilities():
    load_calls = []
    policy = initialize_runtime_policy(
        {
            "DICE_LOCAL_HARNESS": "true",
            "ENABLE_SCHEDULER": "true",
        },
        lambda: load_calls.append(True),
    )

    assert load_calls == []
    assert policy.is_dice_sandbox is True
    assert policy.scheduler_enabled is False
    assert policy.allow_cache_warmup is False
    assert policy.allow_external_side_effects is False


def test_regular_runtime_policy_preserves_configured_capabilities():
    environment = {}

    def load_environment():
        environment["ENABLE_SCHEDULER"] = "true"

    policy = initialize_runtime_policy(environment, load_environment)

    assert policy.is_dice_sandbox is False
    assert policy.scheduler_enabled is True
    assert policy.allow_cache_warmup is True
    assert policy.allow_external_side_effects is True


def test_local_harness_policy_requires_exact_loopback_supabase_url():
    policy = initialize_runtime_policy(
        {"DICE_LOCAL_HARNESS": "true"},
        lambda: None,
    )

    policy.require_safe_supabase_url(LOCAL_SUPABASE_URL)

    for unsafe_url in (None, "http://localhost:54321", "https://example.supabase.co"):
        try:
            policy.require_safe_supabase_url(unsafe_url)
        except RuntimeError as error:
            assert f"SUPABASE_URL={LOCAL_SUPABASE_URL}" in str(error)
        else:
            raise AssertionError(f"accepted unsafe Supabase URL: {unsafe_url!r}")


def test_local_harness_ignores_dotenv_credentials(imports):
    result = imports["dotenv credentials"]

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "http://127.0.0.1:54321"


def test_local_harness_rejects_non_loopback_supabase_url(imports):
    result = imports["non-loopback url"]

    assert result.returncode != 0
    assert "DICE_LOCAL_HARNESS requires SUPABASE_URL=http://127.0.0.1:54321" in result.stderr


def test_local_harness_forces_scheduler_off(imports):
    result = imports["scheduler on"]

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "False"


def test_regular_runtime_reads_scheduler_setting_from_dotenv(imports):
    result = imports["regular runtime"]

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "True"


def test_fixture_is_loaded_after_the_canonical_schema():
    reset_script = (
        REPO_DIR / "scripts" / "reset-local-dice-db.sh"
    ).read_text(encoding="utf-8")

    assert "psql \"$DB_URL\" --set ON_ERROR_STOP=1 --file infra/supabase/dice-seed.sql" in reset_script
    assert 'projects/commons/backend/migration_runner.py --family all' in reset_script
    assert reset_script.index("projects/commons/backend/migration_runner.py") < reset_script.index("infra/supabase/dice-seed.sql")


def test_synthetic_referee_can_open_the_seeded_tournament_bankroll():
    seed = (REPO_DIR / "infra/supabase" / "dice-seed.sql").read_text(encoding="utf-8")

    assert (
        "('30000000-0000-0000-0000-000000000001', "
        "'10000000-0000-0000-0000-000000000001')"
    ) in seed


def test_sandbox_includes_compact_and_legacy_photo_fixtures():
    repository = REPO_DIR
    seed = (repository / "infra/supabase" / "dice-seed.sql").read_text(encoding="utf-8")

    assert "'/dice-dev/gallery-table.svg'" in seed
    assert "'/dice-dev/gallery-compact/display.webp'" in seed
    for variant in ("original", "display.webp", "thumb.webp"):
        assert (repository / "projects/commons/web" / "public" / "dice-dev" / "gallery-compact" / variant).is_file()


def test_feature_access_storage_is_service_role_only():
    migration = (
        BACKEND_DIR / "migrations" / "0042_dice_profile_feature_access.sql"
    ).read_text(encoding="utf-8")

    assert "revoke all on table public.dice_feature_access from anon, authenticated;" in migration
    assert "grant all on table public.dice_feature_access to service_role;" in migration
    assert "to authenticated" not in migration


def test_backend_launcher_preserves_only_an_absolute_external_venv():
    launcher = (
        REPO_DIR / "scripts" / "start-local-dice-backend.sh"
    ).read_text(encoding="utf-8")

    assert '[[ "$BACKEND_VENV_DIR" != /* ]]' in launcher
    assert 'clean_env+=("BACKEND_VENV_DIR=$BACKEND_VENV_DIR")' in launcher
    assert "DICE_LIVE_REFEREE_ENABLED" not in launcher


def test_browser_qa_lifecycle_preserves_database_and_tracks_owned_processes():
    lifecycle = (REPO_DIR / "scripts" / "dice-browser-qa.sh").read_text(
        encoding="utf-8"
    )

    assert "start|status|stop" in lifecycle
    assert "scenario" in lifecycle
    assert "DICE_QA_BACKEND_PORT" in lifecycle
    assert "DICE_QA_FRONTEND_PORT" in lifecycle
    assert "start_new_session=True" in lifecycle
    assert "dice_live_referee" in lifecycle
    assert "/dice/live/games" in lifecycle
    assert "this command will not reset it" in lifecycle
    assert "dice-dev.sh reset" not in lifecycle
    assert "dice-dev.sh stop" not in lifecycle
    for linux_only_dependency in ("/proc/", "command -v ss", "setsid"):
        assert linux_only_dependency not in lifecycle


def test_repository_documents_unix_developer_tooling_contract():
    instructions = (REPO_DIR / "AGENTS.md").read_text(encoding="utf-8")

    assert "Ubuntu (including WSL2 and Codespaces)" in instructions
    assert "macOS" in instructions
    assert "Bash 3.2" in instructions
    assert "Do not commit Linux-only" in instructions
    assert "Do not add PowerShell" in instructions


def test_codespace_stays_private_and_starts_the_synthetic_harness():
    config = json.loads(
        (REPO_DIR / ".devcontainer" / "devcontainer.json").read_text(
            encoding="utf-8"
        )
    )

    assert config["portsAttributes"]["8080"]["visibility"] == "private"
    assert config["otherPortsAttributes"]["onAutoForward"] == "ignore"
    assert "ghcr.io/devcontainers/features/sshd:1" in config["features"]
    assert config["postStartCommand"] == "scripts/start-dice-codespace.sh"

    launcher = (
        REPO_DIR / "scripts" / "start-dice-codespace.sh"
    ).read_text(encoding="utf-8")
    assert '"${CODESPACES:-}" != "true"' in launcher
    assert "scripts/dice-dev.sh setup" in launcher
    assert "scripts/dice-dev.sh codespace" in launcher
    assert "/tmp/dice-codespace.log" in launcher
    assert "start_new_session=True" in launcher


def test_local_harness_disables_sms_even_with_ambient_twilio_secrets(monkeypatch):
    from types import SimpleNamespace

    from dice import notifications

    class UnexpectedSupabaseUse:
        def table(self, _name):
            raise AssertionError("local harness must not query SMS recipients")

    runtime_policy = initialize_runtime_policy(
        {"DICE_LOCAL_HARNESS": "true"},
        lambda: None,
    )
    monkeypatch.setenv("TWILIO_ACCOUNT_SID", "ambient-secret")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "ambient-secret")
    monkeypatch.setenv("TWILIO_PHONE_NUMBER", "+15555555555")

    notifications.notify_ranked_game(
        UnexpectedSupabaseUse(),
        SimpleNamespace(ranked=True),
        runtime_policy,
    )


def test_dice_notification_link_uses_the_commons_site_url(monkeypatch):
    from types import SimpleNamespace

    from dice import notifications

    monkeypatch.setattr(notifications, "SITE_URL", "https://cozycommons.dev")
    game = SimpleNamespace(
        id="game-123",
        winner_team=1,
        team1_score=21,
        team2_score=18,
        players=[
            SimpleNamespace(team=1, display_name="Alice"),
            SimpleNamespace(team=2, display_name="Bob"),
        ],
    )

    message = notifications._build_message(game)

    assert message.endswith("https://cozycommons.dev/dice/game/game-123")
