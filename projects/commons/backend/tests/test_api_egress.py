"""Source drift tripwire; the sidecar/network enforce policy at runtime."""
import ast
import importlib.util
from pathlib import Path
import re

import pytest

ROOT = Path(__file__).resolve().parents[4]
DEPLOY = ROOT / 'infra/api-egress'
SPEC = importlib.util.spec_from_file_location('egress_start', DEPLOY / 'start.py')
start = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(start)

# These are response links, request Origin/Referer headers, sandbox constants, or
# offline commands main:app never imports (bikes.ingest), not API destinations. Scope exemptions to the file so a new caller needs review.
NON_EGRESS = {
    'cozycommons.dev': {'arcade/agent_tools.py', 'arcade/mw2_fridge.py', 'arcade/routes.py', 'bikes/routes.py', 'partiful/agent_tools.py', 'resy/agent_tools.py', 'espn/agent_tools.py',
                       'ig_logger/sinks/beli/agent_tools.py', 'spotify/agent_tools.py', 'spotify/routes.py',
                       'trips/agent_tools.py', 'floor_planner/agent_tools.py', 'smart_home/agent_tools.py',
                       'cc_mcp/commons_tools.py', 'fridge/routes.py',
                       'fridge/agent_tools.py', 'coach/devices.py', 'cc_mcp/factory_admin.py', 'test_accounts/routes.py'},
    'github.com': {'partiful/agent_tools.py', 'resy/agent_tools.py', 'espn/agent_tools.py',
                   'ig_logger/sinks/beli/agent_tools.py', 'spotify/agent_tools.py', 'arcade/mc_beta_pack.py', 'arcade/h1_rooms.py'},
    'store.steampowered.com': {'arcade/h1_rooms.py'},
    'partiful.com': {'partiful/partiful_client.py'},
    'resy.com': {'resy/resy_client.py'},
    'fantasy.espn.com': {'espn/team_claims.py'},
    'venmo.com': {'venmo/links.py'},
    # Arcade lists browser parent origins for its frame, not outbound destinations.
    'localhost': {'main.py', 'dice/notifications.py', 'arcade/origin.py', 'arcade/mw2_fridge.py', 'test_accounts/routes.py', 'scripts/profile_startup.py'},
    '127.0.0.1': {'main.py', 'runtime_policy.py', 'trips/local.py', 'arcade/origin.py', 'arcade/mw2_fridge.py', 'test_accounts/routes.py',
                  'scripts/profile_startup.py'},
    's3.amazonaws.com': {'bikes/ingest.py'},
    'download.bbbike.org': {'bikes/basemap.py'},
    # bikes.model and bikes.weather_history download weather history offline; the API never imports the latter
    # and imports bikes.model for constants only.
    'archive-api.open-meteo.com': {'bikes/model.py', 'bikes/weather_history.py'},
    'mesonet.agron.iastate.edu': {'bikes/weather_history.py'},
    'api.cozycommons.dev': {'arcade/agent_tools.py', 'bikes/routes.py', 'admin/factory.py'},
    'chefs.cozycommons.dev': {'sousvide/cors.py'},
    # Client-side Prism Launcher pack manifest URLs returned inside the generated .zip, not API egress.
    'cdn.modrinth.com': {'arcade/mc_beta_pack.py'},
    'launcher.mojang.com': {'arcade/mc_beta_pack.py'},
    'libraries.minecraft.net': {'arcade/mc_beta_pack.py'},
    'maven.glass-launcher.net': {'arcade/mc_beta_pack.py'},
    'maven.legacyfabric.net': {'arcade/mc_beta_pack.py'},
    'piston-meta.mojang.com': {'arcade/mc_beta_pack.py'},
    'repo1.maven.org': {'arcade/mc_beta_pack.py'},
}


def literal_hosts(source):
    tree = ast.parse(source)
    # Documentation URLs do not become runtime strings.
    docstrings = {id(node.body[0].value) for node in ast.walk(tree)
                  if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
                  and node.body and isinstance(node.body[0], ast.Expr)
                  and isinstance(node.body[0].value, ast.Constant)}
    return {m.group(1).lower() for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings
            for m in re.finditer(r'https?://([a-zA-Z0-9][a-zA-Z0-9.-]*)', node.value)}


def test_api_literal_hosts_are_inventoried():
    allowed = {s for s in (DEPLOY / 'hosts.txt').read_text().splitlines() if s and not s.startswith('#')}
    unknown = []
    for path in (ROOT / 'projects/commons/backend').rglob('*.py'):
        rel = path.relative_to(ROOT / 'projects/commons/backend')
        if any(p in {'tests', '.venv', '__pycache__', 'crowdset', 'compute'} for p in rel.parts):
            continue  # Crowdset and compute are distinct runtimes, not main:app.
        if rel.parts[0] == 'app_runtime':
            continue  # Hosted Apps manager runs separately from main:app.
        for host in literal_hosts(path.read_text()):
            if host not in allowed and rel.as_posix() not in NON_EGRESS.get(host, set()):
                unknown.append(f'{rel}: {host}')
    assert not unknown, 'Uninventoried API hosts (review hosts.txt and docs/api-egress.md): ' + ', '.join(unknown)


def test_tripwire_sees_new_host_and_fstring():
    assert literal_hosts('url = f"https://new.example.test/{path}"') == {'new.example.test'}


@pytest.mark.parametrize('value', ['.supabase.co', '*.run.app', '127.0.0.1', 'host\nhttp_access allow all', 'EXAMPLE.com', 'a;id'])
def test_configuration_rejects_non_hostnames(value):
    with pytest.raises(ValueError):
        start.hostname(value)


def test_policy_fails_closed_and_checks_host_before_dns():
    config = start.squid_config('enforce', 'synthetic.supabase.co')
    assert config.index('http_access deny !approved') < config.index('http_access deny private')
    assert 'ssl_bump splice tls_approved\nssl_bump terminate all' in config
    assert 'dstdomain -n' in config
    with pytest.raises(ValueError):
        start.squid_config('typo', 'synthetic.supabase.co')
    audit = start.squid_config('audit', 'synthetic.supabase.co')
    assert 'http_access deny !approved' not in audit
    assert 'mode=audit' in audit


def test_offline_rollout_preflight():
    spec = importlib.util.spec_from_file_location('egress_preflight', ROOT / 'scripts/check-api-egress-config.py')
    preflight = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(preflight)
    values = {
        'SUPABASE_URL': 'https://synthetic.supabase.co',
        'EXPECTED_SUPABASE_PROJECT': 'synthetic',
        'SUPABASE_SERVICE_KEY': 'synthetic-only',
        'SUPABASE_DB_URL': 'postgresql://postgres.synthetic:synthetic@synthetic.pooler.supabase.com:5432/postgres?sslmode=require',
    }
    preflight.check(values, 'synthetic.supabase.co', 'synthetic.pooler.supabase.com')
    for override in [
        {'SUPABASE_URL': 'https://other.supabase.co'},
        {'ANALYTICS_DATABASE_URL': 'postgresql://reader:synthetic@other.pooler.supabase.com:5432/postgres'},
        {'SUPABASE_DB_URL': values['SUPABASE_DB_URL'].replace('sslmode=require', 'sslmode=disable')},
        {'SUPABASE_DB_URL': values['SUPABASE_DB_URL'].split('?')[0]},
        {'SUPABASE_DB_URL': values['SUPABASE_DB_URL'].replace('synthetic.pooler.supabase.com', 'db.synthetic.supabase.co')},
        {'SUPABASE_DB_URL': values['SUPABASE_DB_URL'] + '&hostaddr=1.1.1.1'},
    ]:
        with pytest.raises(ValueError):
            preflight.check(values | override, 'synthetic.supabase.co', 'synthetic.pooler.supabase.com')


def test_bikes_map_providers_are_inventoried():
    hosts = set((DEPLOY / 'hosts.txt').read_text().splitlines())
    assert {'geosearch.planninglabs.nyc', 'photon.komoot.io', 'share.google', 'www.google.com'} <= hosts
    assert 'geosearch.planning.nyc.gov' not in hosts
