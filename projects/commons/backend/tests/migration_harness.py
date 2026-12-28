"""Rehearse release upgrades in disposable databases on the allowlisted test server."""
import io
import json
import os
import re
from contextlib import ExitStack, contextmanager
from pathlib import Path
import subprocess
import sys
import tarfile
import time
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import pytest

from tests.dice_test_database import is_isolated_dice_test_database


REPO = Path(__file__).resolve().parents[4]
RECONCILIATION_RELEASE = "d3e5b3b520ab52c31d5f4cd0977b2c28e13870b2"


def checkout_release(ref, destination):
    commit = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], cwd=REPO, text=True
    ).strip()
    backend_path = "projects/commons/backend"
    if not subprocess.check_output(["git", "ls-tree", commit, "--", backend_path], cwd=REPO):
        backend_path = "backend"
    # Only what the release's migration_runner.py reads. The whole backend is 25 MB.
    files = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", commit, "--", backend_path], cwd=REPO, text=True)
    needed = [name for name in files.splitlines() if "/migrations/" in name or name.endswith((".sql", "/migration_runner.py"))]
    archive = subprocess.check_output(["git", "archive", commit, "--", *needed], cwd=REPO)
    destination.mkdir()
    with tarfile.open(fileobj=io.BytesIO(archive)) as source:
        source.extractall(destination, filter="data")
    return destination / backend_path


class MigrationDatabase:
    def __init__(self, url):
        self.url = url

    def sql(self, statement, *, check=True):
        result = subprocess.run(
            ["psql", self.url, "-X", "-v", "ON_ERROR_STOP=1", "-Atq"],
            input=statement, text=True, capture_output=True, timeout=120,
        )
        if check:
            assert result.returncode == 0, result.stdout + result.stderr
        return result

    def wait_until_blocked(self, sessions, *, seconds=15):
        """Return once this many clients of this database wait for a lock, instead of guessing how long that takes."""
        deadline = time.monotonic() + seconds
        while int(self.sql("""SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
                AND backend_type = 'client backend' AND wait_event_type = 'Lock';""").stdout) < sessions:
            assert time.monotonic() < deadline, f"{sessions} sessions never waited for a lock"
            time.sleep(0.05)

    def catalog(self):
        source = (REPO / "projects/commons/backend/schema_catalog_v1.sql").read_text()
        result = self.sql(source + "\nSELECT jsonb_agg(to_jsonb(c) ORDER BY kind COLLATE \"C\",key COLLATE \"C\") FROM pg_temp.cozy_schema_catalog_v1() c;")
        return json.loads(result.stdout)

    def release(self, backend=REPO / "projects/commons/backend", *, check=True):
        result = subprocess.run(
            [sys.executable, str(backend / "migration_runner.py"), "--family", "all"],
            env=dict(os.environ, SUPABASE_DB_URL=self.url),
            text=True, capture_output=True, timeout=120,
        )
        if check:
            assert result.returncode == 0, result.stdout + result.stderr
        return result


@contextmanager
def disposable_migration_database(*, template=None):
    if not is_isolated_dice_test_database(os.environ):
        pytest.skip("allowlisted isolated DB_URL required for migration rehearsals")
    parsed = urlparse(os.environ["DB_URL"])
    admin = MigrationDatabase(os.environ["DB_URL"])
    name = "cc_migration_" + uuid4().hex
    source = ""
    if template is not None:
        source_name = urlparse(template.url).path.removeprefix("/")
        if not re.fullmatch(r"cc_migration_[0-9a-f]{32}", source_name):
            raise ValueError("Expected a disposable migration template")
        admin.sql(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
            f"WHERE datname = '{source_name}' AND pid <> pg_backend_pid();"
        )
        source = f' TEMPLATE "{source_name}"'
    admin.sql(f'CREATE DATABASE "{name}"{source};')
    database = MigrationDatabase(urlunparse(parsed._replace(path="/" + name)))
    try:
        if template is None:
            database.sql((REPO / "scripts/supabase-test-scaffold.sql").read_text())
        yield database
    finally:
        admin.sql(f'DROP DATABASE "{name}" WITH (FORCE);')


class DatabaseTemplates:
    """Databases several test files start from, each built on first use and copied for every reader.

    A template is never handed to a test that writes. ``disposable_migration_database(template=...)``
    gives each one its own copy, in the state the build left.
    """

    def __init__(self, stack):
        self._stack = stack
        self._ready = {}

    def _get(self, name, build):
        if name not in self._ready:
            database = self._stack.enter_context(disposable_migration_database())
            build(database)
            self._ready[name] = database
        return self._ready[name]

    def released(self):
        """Every family's migrations, applied by the release command."""
        return self._get("released", MigrationDatabase.release)

    def released_without_default_grants(self):
        """A release onto a server that never gave service_role Supabase's legacy default table grants."""
        def build(database):
            database.sql("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT,INSERT,UPDATE,DELETE ON TABLES FROM service_role;")
            database.release()
        return self._get("released without default grants", build)


@pytest.fixture(scope="session")
def database_templates():
    with ExitStack() as stack:
        yield DatabaseTemplates(stack)


@pytest.fixture
def migration_database():
    with disposable_migration_database() as database:
        yield database


@pytest.fixture(scope="module")
def migrated_template(database_templates):
    return database_templates.released()


@pytest.fixture
def migrated_database(migrated_template):
    with disposable_migration_database(template=migrated_template) as database:
        yield database


@pytest.fixture
def migrated_without_default_grants(database_templates):
    with disposable_migration_database(template=database_templates.released_without_default_grants()) as database:
        yield database


@pytest.fixture(scope="module")
def reconciliation_release(tmp_path_factory):
    return checkout_release(RECONCILIATION_RELEASE, tmp_path_factory.mktemp("reconciliation") / "release")
