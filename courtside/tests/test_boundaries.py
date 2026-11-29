"""The two import boundaries the repository enforces (owner, 2026-11-10), plus where model calls start.

1. Transactions: only the owner CLI and the autopilot executor reach ESPN's write calls.
2. Publish privacy: the public snapshot's module loads no private model, autopilot or pundit code.

Everything else is guarded by behaviour tests, not by import lists or file hashes.
"""
import ast
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / 'backend'


def sources():
    yield from sorted(BACKEND.rglob('*.py'))
    yield from sorted((ROOT / 'scripts').glob('*.py'))


def rel(path):
    return path.relative_to(ROOT).as_posix()


def imported(path):
    """Absolute module names one file imports, lazy imports included; `from .x import y` yields x and x.y."""
    package = list(path.relative_to(BACKEND).parts[:-1]) if BACKEND in path.parents else []
    names = []
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Import):
            names += [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            base = package[:len(package) - node.level + 1] if node.level else []
            module = '.'.join([*base, *filter(None, [node.module])])
            names += [module] + [f'{module}.{alias.name}' for alias in node.names]
    return names


def importers(module):
    return {rel(p) for p in sources() if module in imported(p) and p != BACKEND / (module.replace('.', '/') + '.py')}


def callers(attribute):
    """Files that call `<anything>.attribute(...)` or a bare `attribute(...)`."""
    found = set()
    for path in sources():
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Call):
                func = node.func
                name = func.attr if isinstance(func, ast.Attribute) else func.id if isinstance(func, ast.Name) else None
                if name == attribute:
                    found.add(rel(path))
    return found


def closure(*roots):
    seen, todo = set(), list(roots)
    while todo:
        path = todo.pop()
        if path in seen or not path.is_file():
            continue
        seen.add(path)
        todo += [BACKEND / (name.replace('.', '/') + '.py') for name in imported(path)]
    return seen


# -- 1. transactions ------------------------------------------------------------------------------

def test_only_the_cli_and_the_executor_import_the_transaction_modules():
    # waiver_claim reuses roster_swap's lock, journal and guards; it is itself CLI-only.
    assert importers('espn.roster_swap') == {'backend/courtside/cli.py', 'backend/courtside/autopilot_live.py',
                                             'backend/espn/waiver_claim.py'}
    assert importers('espn.waiver_claim') == {'backend/courtside/cli.py'}


def test_espn_write_calls_have_fixed_callers():
    # Paired add/drop and add-only bodies: the swap module only.
    assert callers('post_free_agent_swap') == {'backend/espn/roster_swap.py'}
    # LINEUP-only bodies: the lineup job, and the free lane's IR move in the executor.
    assert callers('post_lineup_transaction') == {'backend/espn/lineup.py', 'backend/courtside/autopilot_live.py'}
    # Raw transaction POSTs outside the client: waiver claims only.
    assert callers('transactions_url') - {'backend/espn/espn_client.py'} == {'backend/espn/waiver_claim.py'}
    assert callers('post_waiver_claim') | callers('post_waiver_cancel') == {'backend/espn/waiver_claim.py'}


def test_server_jobs_publish_and_scripts_cannot_reach_transaction_entrypoints():
    # The CLI is the owner's entrypoint, never a job API; reaching it would reach both modules.
    roots = [BACKEND / 'courtside' / name for name in ('publish.py', 'server.py', 'jobs.py')]
    roots += sorted((ROOT / 'scripts').glob('*.py'))
    for path in closure(*roots):
        assert not {'espn.roster_swap', 'espn.waiver_claim', 'courtside.cli'} & set(imported(path)), rel(path)


# -- 2. publish privacy ---------------------------------------------------------------------------

PRIVATE = ('autopilot', 'autopilot_live', 'autopilot_review', 'autopilot_push', 'free_moves', 'add_path',
           'pundits', 'pundit_watch', 'pundit_minutes', 'pundit_comments', 'judge', 'hold_costs', 'keep_cost', 'rest_risk',
           'fraud_watch', 'tags', 'eye_test', 'minutes_trend', 'opportunity', 'player_value', 'playbook',
           'lead_guard', 'wire_watch', 'whatif', 'next_week', 'free_agent_form', 'snipe_risk', 'trade_acceptance',
           'season_v2', 'season_v3', 'rival_spots', 'trade_watch', 'news_watch', 'absence', 'role', 'limbo_events', 'limbo', 'limbo_llm', 'stash_board', 'momentum')


def private(module):
    top, _, rest = module.partition('.')
    name = rest.split('.')[0]
    return (top == 'nbastats' or top == 'espn' and name in ('roster_swap', 'waiver_claim')
            or top == 'courtside' and (name in PRIVATE or name.startswith('season_v3')))


def test_publish_names_no_private_module():
    assert not [name for name in imported(BACKEND / 'courtside/publish.py') if private(name)]


def test_importing_publish_loads_no_private_module():
    # Static reachability through storage's lazy table setup is wider; what loads is the boundary.
    code = ('import sys, courtside.publish; '
            'print("\\n".join(m for m in sys.modules if m.startswith(("courtside", "espn", "nbastats"))))')
    loaded = subprocess.run([sys.executable, '-I', '-c', f'import sys; sys.path.insert(0, {str(BACKEND)!r}); {code}'],
                            capture_output=True, text=True, check=True).stdout.split()
    assert 'courtside.publish' in loaded
    assert not [name for name in loaded if private(name)]


# -- model calls ----------------------------------------------------------------------------------

def test_model_calls_start_only_from_the_owner_cli_and_the_nightly_script():
    """Server workers (server.py, jobs.py and their read jobs) never reach a headless model call."""
    assert callers('run_model') == {'backend/courtside/pundit_watch.py', 'backend/courtside/pundit_comments.py',
                                    'backend/courtside/miss_review.py', 'scripts/nightly_report.py'}
    assert callers('extract_item') == {'backend/courtside/pundit_watch.py'}
    model_entry = {'pundit_watch': {'poll', 'extract_item', 'run_model'}, 'pundit_comments': {'poll'},
                   'miss_review': {'run', 'call'},
                   'judge': {'run', 'ask', 'call'},
                   'news_watch': {'run', 'classify', 'attempt', 'call', 'call_codex'},
                   'limbo_llm': {'score', 'score_live', 'score_walk_forward', 'score_batch', 'call', 'call_codex'}}
    found = set()
    for path in sources():
        tree = ast.parse(path.read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and \
                    isinstance(node.func.value, ast.Name) and node.func.attr in model_entry.get(node.func.value.id, ()):
                found.add((rel(path), f'{node.func.value.id}.{node.func.attr}'))
            if isinstance(node, ast.ImportFrom) and (node.module or '').split('.')[-1] in model_entry:
                assert not model_entry[node.module.split('.')[-1]] & {a.name for a in node.names}, rel(path)
    assert found == {('backend/courtside/cli.py', 'pundit_watch.poll'), ('backend/courtside/cli.py', 'pundit_comments.poll'),
                     ('backend/courtside/cli.py', 'judge.run'), ('backend/courtside/cli.py', 'news_watch.run'),
                     ('backend/courtside/cli.py', 'limbo_llm.score'),
                     ('backend/courtside/pundit_comments.py', 'pundit_watch.run_model'),
                     ('backend/courtside/cli.py', 'miss_review.run'),
                     ('backend/courtside/miss_review.py', 'pundit_watch.run_model')}
    workers = closure(*(BACKEND / 'courtside' / f'{name}.py' for name in
                        ('server', 'jobs', 'simulation', 'radar', 'breakouts', 'lab', 'season', 'trades')))
    assert BACKEND / 'courtside/cli.py' not in workers


def test_headless_model_binaries_are_named_only_by_the_model_callers():
    """`claude -p` and `codex exec` start only from modules the rule above confines to the CLI and the
    nightly script; no other file names either binary, so a server worker cannot spawn one directly."""
    named = set()
    for path in sources():
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and (
                    node.value in ('CLAUDE_BIN', 'CODEX_BIN', 'claude', 'codex')
                    or node.value.endswith(('/bin/claude', '/bin/codex'))):
                named.add(rel(path))
    assert named == {'backend/courtside/pundit_watch.py', 'backend/courtside/news_watch.py', 'backend/courtside/limbo_llm.py',
                     'scripts/nightly_report.py'}
