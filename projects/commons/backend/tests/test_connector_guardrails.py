"""Fast architectural guardrails for shared-API connectors and migrations.

These catch recurring connector mistakes in seconds during local dev/CI rather
than in a post-merge security sweep. Each failure names the replacement path.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from connector_auth import OAuthStateStore, explicit_mock_enabled, hash_bearer_token, pkce_challenge, resolve_row_by_token

BACKEND_ROOT = Path(__file__).resolve().parents[1]

# Existing pre-/mcp token-per-call servers. Never add new ones; register new
# agent tools on /mcp via projects/commons/backend/cc_mcp/registry.py instead.
LEGACY_TOKEN_MCP_MOUNTS = frozenset({
    "/beli/mcp",
    "/partiful/mcp",
    "/resy/mcp",
    "/espn/mcp",
    "/telemetry/mcp",
})

# Existing unauthenticated legacy onboarding endpoints (kept for backwards
# compatibility with existing CLI/script callers). New /onboard routes must
# require `Depends(current_user)` (OAuth callbacks are exempt because the
# provider redirects the browser back with a user-bound state token).
LEGACY_UNAUTH_ONBOARD_ROUTES = frozenset({
    ("espn/routes.py", "/onboard"),
    ("espn/routes.py", "/onboard/login"),
    ("ig_logger/sinks/beli/routes.py", "/onboard"),
    ("maple/routes.py", "/onboard"),
    ("partiful/routes.py", "/onboard/start"),
    ("partiful/routes.py", "/onboard/verify"),
    ("resy/routes.py", "/onboard"),
})


def _string_literal(node: ast.AST) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _has_current_user_dep(func: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for default in (*func.args.defaults, *func.args.kw_defaults):
        if not isinstance(default, ast.Call):
            continue
        callee = default.func
        is_depends = (isinstance(callee, ast.Name) and callee.id == "Depends") or (
            isinstance(callee, ast.Attribute) and callee.attr == "Depends"
        )
        if not is_depends or not default.args:
            continue
        dep = default.args[0]
        if (isinstance(dep, ast.Name) and dep.id in {"current_user", "current_user_live"}) or (
            isinstance(dep, ast.Attribute) and dep.attr in {"current_user", "current_user_live"}
        ):
            return True
    return False


def test_no_new_legacy_token_mcp_mounts():
    tree = ast.parse((BACKEND_ROOT / "main.py").read_text())
    found: set[str] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        if not (isinstance(node.func, ast.Attribute) and node.func.attr == "mount"):
            continue
        if not node.args:
            continue
        path = _string_literal(node.args[0])
        if path and path.endswith("/mcp"):
            found.add(path)
    extra = sorted(found - LEGACY_TOKEN_MCP_MOUNTS)
    assert not extra, (
        f"New token-per-call MCP mount(s) in main.py: {extra}. "
        "Register new agent tools on the shared OAuth server in "
        "projects/commons/backend/cc_mcp/registry.py instead (see docs/connectors.md)."
    )


def test_onboard_routes_require_commons_auth_or_legacy_allowlist():
    violations: list[str] = []
    for path in sorted(BACKEND_ROOT.rglob("routes.py")):
        if ".venv" in path.parts or "tests" in path.parts:
            continue
        rel = path.relative_to(BACKEND_ROOT).as_posix()
        tree = ast.parse(path.read_text())
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for dec in node.decorator_list:
                if not isinstance(dec, ast.Call) or not dec.args:
                    continue
                route_path = _string_literal(dec.args[0])
                if not route_path or not route_path.startswith("/onboard"):
                    continue
                if route_path.endswith("/callback"):
                    continue
                if (rel, route_path) in LEGACY_UNAUTH_ONBOARD_ROUTES:
                    continue
                if not _has_current_user_dep(node):
                    violations.append(f"{rel}:{node.lineno} {route_path}")
    assert not violations, (
        f"Unauthenticated onboard route(s): {violations}. "
        "Require `user=Depends(current_user)` and bind OAuth state with "
        "connector_auth.OAuthStateStore (see docs/connectors.md)."
    )


def test_beli_schema_contract_version_matches_latest_migration():
    migrations_dir = BACKEND_ROOT / "migrations"
    contract = int((migrations_dir / "BELI_SCHEMA_CONTRACT_VERSION").read_text().strip())
    versions = [
        int(match.group(1))
        for file in migrations_dir.iterdir()
        if (match := re.match(r"^(\d{4})_beli_.*\.sql$", file.name))
    ]
    assert versions, "no beli migrations found"
    latest = max(versions)
    assert contract == latest, (
        f"BELI_SCHEMA_CONTRACT_VERSION is {contract}, but latest *_beli_*.sql migration is {latest}. "
        "Review beli_schema_contract.sql and bump BELI_SCHEMA_CONTRACT_VERSION."
    )


def test_oauth_state_store_is_single_use_ttl_and_bounded(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr("connector_auth.time.time", lambda: now[0])
    store = OAuthStateStore(ttl_seconds=60, max_entries=2)
    s1 = store.issue("user-1", label="mine")
    entry = store.consume(s1.state, s1.browser_nonce)
    assert entry is not None and entry.owner_user_id == "user-1" and entry.label == "mine"
    assert entry.code_verifier and pkce_challenge(entry.code_verifier) == s1.code_challenge
    assert store.consume(s1.state, s1.browser_nonce) is None  # single-use

    s2 = store.issue("user-2")
    now[0] += 61
    assert store.consume(s2.state, s2.browser_nonce) is None  # expired

    a = store.issue("user-a")
    now[0] += 1
    b = store.issue("user-b")
    now[0] += 1
    c = store.issue("user-c")
    assert store.consume(a.state, a.browser_nonce) is None  # evicted when capacity reached
    assert store.consume(b.state, b.browser_nonce) is not None and store.consume(c.state, c.browser_nonce) is not None


def test_resolve_row_by_token_queries_by_hash_and_checks_prefix():
    seen_filters: list[tuple[str, str]] = []
    token = "ccs_" + "a" * 40
    row = {"id": "acct-1", "token_hash": hash_bearer_token(token)}

    class FakeQuery:
        def select(self, *_):
            return self

        def eq(self, key, value):
            seen_filters.append((key, value))
            return self

        def limit(self, count):
            assert count == 1
            return self

        def execute(self):
            matched = [row] if ("token_hash", row["token_hash"]) in seen_filters else []
            return SimpleNamespace(data=matched)

    db = SimpleNamespace(table=lambda name: FakeQuery())
    got = resolve_row_by_token(
        db, "spotify_accounts", token, prefix="ccs_", columns="id,token_hash", error_type=ValueError
    )
    assert got["id"] == "acct-1"
    assert seen_filters == [("token_hash", row["token_hash"])]

    with pytest.raises(ValueError):
        resolve_row_by_token(
            db, "spotify_accounts", "wrong-prefix", prefix="ccs_", columns="id,token_hash", error_type=ValueError
        )


def test_explicit_mock_enabled_requires_exact_one(monkeypatch):
    monkeypatch.delenv("EXAMPLE_USE_MOCK", raising=False)
    assert explicit_mock_enabled("EXAMPLE_USE_MOCK") is False
    for val in ("", "0", "true", "yes"):
        monkeypatch.setenv("EXAMPLE_USE_MOCK", val)
        assert explicit_mock_enabled("EXAMPLE_USE_MOCK") is False
    monkeypatch.setenv("EXAMPLE_USE_MOCK", "1")
    assert explicit_mock_enabled("EXAMPLE_USE_MOCK") is True


DIRECT_FERNET_ALLOWLIST = frozenset({
    "credential_keys.py",
    "cc_mcp/server.py",
})


def test_no_direct_fernet_outside_credential_keys():
    violations: list[str] = []
    for path in sorted(BACKEND_ROOT.rglob("*.py")):
        if ".venv" in path.parts or "tests" in path.parts:
            continue
        rel = path.relative_to(BACKEND_ROOT).as_posix()
        if rel in DIRECT_FERNET_ALLOWLIST:
            continue
        tree = ast.parse(path.read_text())
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            callee = node.func
            is_fernet = (isinstance(callee, ast.Name) and callee.id == "Fernet") or (
                isinstance(callee, ast.Attribute) and callee.attr == "Fernet"
            )
            if is_fernet:
                violations.append(f"{rel}:{node.lineno}")
    assert not violations, (
        f"Direct Fernet(...) construction outside credential_keys.py: {violations}. "
        "Use credential_keys.credentials_fernet('<PROJECT>_CREDENTIALS_KEY', ...) and register the "
        "project in scripts/rotate_credentials.py (see docs/connectors.md)."
    )


# Ratcheted baselines: historical migrations are immutable (AGENTS.md), so only
# new migrations above these numbers are checked statically.
SQL_LINT_BASELINES = (
    (BACKEND_ROOT / "migrations", 105),
    (BACKEND_ROOT / "cc_mcp" / "migrations", 3),
    (BACKEND_ROOT / "floor_planner" / "migrations", 2),
    (BACKEND_ROOT / "smart_home" / "migrations", 0),
    (BACKEND_ROOT / "fridge" / "migrations", 0),
    (BACKEND_ROOT / "trips" / "migrations", 3),
)


def _lint_migration_sql(name: str, sql: str) -> list[str]:
    lower = sql.lower()
    problems: list[str] = []
    if re.search(r"\bcreate\s+table\b", lower):
        if "enable row level security" not in lower:
            problems.append(f"{name}: CREATE TABLE must enable row level security")
        if not re.search(r"\brevoke\s+all\b.*\bfrom\s+public\b", lower, re.S):
            problems.append(f"{name}: CREATE TABLE must revoke all from public, anon, authenticated")
    if re.search(r"\bcreate\s+(or\s+replace\s+)?function\b", lower):
        if "security invoker" not in lower:
            problems.append(f"{name}: CREATE FUNCTION must declare SECURITY INVOKER")
        if not re.search(r"set\s+search_path\s*=\s*''", lower):
            problems.append(f"{name}: CREATE FUNCTION must set search_path = ''")
    return problems


def test_new_sql_migrations_enforce_rls_and_invoker_functions():
    violations: list[str] = []
    for directory, baseline in SQL_LINT_BASELINES:
        if not directory.is_dir():
            continue
        for file in sorted(directory.glob("*.sql")):
            match = re.match(r"^(\d{4})_", file.name)
            if not match or int(match.group(1)) <= baseline:
                continue
            rel = file.relative_to(BACKEND_ROOT).as_posix()
            violations.extend(_lint_migration_sql(rel, file.read_text()))
    assert not violations, (
        "New SQL migration(s) violate docs/security.md SQL rules:\n- "
        + "\n- ".join(violations)
    )


def test_sql_migration_linter_catches_missing_rls_and_unsafe_function():
    bad_table = "create table public.foo (id uuid primary key);"
    assert len(_lint_migration_sql("9999_bad.sql", bad_table)) == 2
    good_table = (
        "create table public.foo (id uuid primary key);\n"
        "alter table public.foo enable row level security;\n"
        "revoke all on public.foo from public, anon, authenticated;\n"
    )
    assert _lint_migration_sql("9999_good.sql", good_table) == []

    bad_fn = "create or replace function public.f() returns void language sql as $$ select 1; $$;"
    assert len(_lint_migration_sql("9999_bad_fn.sql", bad_fn)) == 2
    good_fn = (
        "create or replace function public.f() returns void\n"
        "language sql security invoker set search_path = '' as $$ select 1; $$;\n"
    )
    assert _lint_migration_sql("9999_good_fn.sql", good_fn) == []


def test_cached_supabase_never_caches_credential_tables():
    from supabase_cache import CachedSupabaseClient, SupabaseTTLCacheStore

    calls: list[str] = []

    class FakeRawQuery:
        def __init__(self, table_name: str):
            self._table_name = table_name

        def select(self, *_):
            return self

        def eq(self, *_):
            return self

        def execute(self):
            calls.append(self._table_name)
            return SimpleNamespace(data=[{"n": len(calls)}])

    raw = SimpleNamespace(table=lambda name: FakeRawQuery(name))
    cached = CachedSupabaseClient(raw, SupabaseTTLCacheStore(ttl_seconds=120))

    # Normal tables stay cached across repeated reads.
    first_game = cached.table("dice_games").select("*").execute()
    second_game = cached.table("dice_games").select("*").execute()
    assert first_game.data == second_game.data == [{"n": 1}]

    # Credential/token/OAuth tables bypass the TTL cache on every read.
    for sensitive in ("espn_accounts", "spotify_accounts", "cc_mcp_oauth_state", "api_tokens"):
        before = len(calls)
        r1 = cached.table(sensitive).select("*").eq("id", "1").execute()
        r2 = cached.table(sensitive).select("*").eq("id", "1").execute()
        assert len(calls) == before + 2
        assert r1.data != r2.data
