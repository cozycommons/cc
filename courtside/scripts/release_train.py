#!/usr/bin/env python3
"""Cut the public snapshot into an ordered train of self-contained slices, each passing its own tests.

    scripts/release_train.py --out DIR            # write DIR/<n>-<slice>/ (cumulative trees) and test each one
    scripts/release_train.py --out DIR --only 1   # build and test only the first n slices

A slice holds its seed files, every backend module they import when loaded (module-level imports, computed), and
the Python tests whose own load-time imports are all present. When a test fails because a function it calls imports
a module, script or file the slice lacks, that file joins the slice and the tests run again; a test that still fails
moves to a later slice. The last slice is the whole snapshot and must pass
everything. Text goes through scripts/export_public.py, so every slice is rewritten and gated like the snapshot.
"""
from __future__ import annotations

import argparse
import ast
import fnmatch
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import export_public  # noqa: E402 - the sibling script is the gate every slice passes

ROOT = export_public.ROOT
PYTHON = os.environ.get('COURTSIDE_PYTHON', str(Path.home() / 'repos/courtside/.venv/bin/python'))
ALWAYS = ('pyproject.toml', 'tests/conftest.py', 'tests/fixtures/*', 'backend/*/__init__.py')
# The public tree owns these (its own README, license and hash-locked lockfiles); no slice writes them.
PUBLIC_OWNED = {'README.md', 'LICENSE', 'requirements.in', 'requirements.txt'}
# Test files a slice ships only as imports for another test, still waiting on a later slice; CI passes them to
# pytest as --ignore. The last slice must leave it empty.
DEFERRED = '.train-deferred'

# (slug, seed globs, owned test globs). Order is the merge order; each slice adds to the ones before it.
TRAIN = [
    ('backtest-data', ['backend/nbastats/*', 'backend/espn/read_gateway.py', 'backend/espn/reads.py',
                       'research/data/*', 'docs/backtest-data.md', 'docs/data-inventory.md',
                       'scripts/nba_archive_collect.py', 'scripts/nba_data_inventory.py'],
     ['tests/test_nba_archive.py', 'tests/test_nba_clean.py', 'tests/test_nbastats*.py', 'tests/test_backtest_data.py',
      'tests/test_read_gateway.py', 'tests/test_dataverse*.py']),
    ('backtest-harness', ['research/__init__.py', 'research/looks.jsonl', 'research/backtest/*.py',
                          'research/backtest/protocol.json', 'research/backtest/ledger.jsonl',
                          'research/backtest/summary-2026-11-12.md', 'research/backtest/results-2026-11-12.md',
                          'backend/courtside/backtest.py', 'backend/courtside/research_looks.py', 'docs/backtesting.md'],
     ['tests/test_backtest.py']),
    ('box-form', ['research/backtest/protocol-v2.json', 'research/backtest/summary-v2-*.md'],
     ['tests/test_backtest_v2.py']),
    ('matchup-monte-carlo', ['backend/courtside/forecast_model.py', 'backend/courtside/simulation*.py',
                             'research/matchup_moments/__init__.py', 'research/matchup_moments/protocol.json',
                             'research/matchup_moments/replay.py', 'research/matchup_moments/diagnose.py',
                             'research/matchup_moments/results-2026-11-14.md', 'docs/forecast-v2.md',
                             'scripts/check-simulation-contract.mjs', 'frontend/simulation-contract.js'],
     ['tests/test_simulation*.py', 'tests/test_forecast*.py', 'tests/test_matchup_moments.py']),
    ('spread-calibration', ['research/matchup_moments/*v22*', 'research/matchup_moments/*v23*'],
     ['tests/test_matchup_v22.py']),
    ('realized-mean', ['research/autopilot_form/*rostered*'], ['tests/test_autopilot_form_study.py']),
    ('out-missed', ['research/matchup_moments/*v24*'], ['tests/test_matchup_v24.py']),
    ('limbo', ['backend/courtside/limbo*.py', 'research/limbo/*', 'docs/limbo.md'],
     ['tests/test_limbo*.py']),
    # Every study folder except the league simulator, which arrives with the autopilot results it scores.
    ('experiment-ledger', ['research/*.md', 'research/*.json', 'research/absence/*', 'research/autopilot_form/*', 'research/backtest/*', 'research/consolidation/*', 'research/data/*', 'research/fun/*', 'research/game_overlap/*', 'research/games-missed/*', 'research/games-missed-walkforward/*', 'research/gap/*', 'research/handcuff/*', 'research/hunter-retrospective/*', 'research/league_behavior/*', 'research/limbo/*', 'research/live_returns/*', 'research/luck/*', 'research/march/*', 'research/matchup_moments/*', 'research/momentum/*', 'research/pickups/*', 'research/playoff-path/*', 'research/pundit-sentiment/*', 'research/pundit_inputs/*', 'research/returner/*', 'research/rival-spots/*', 'research/role/*', 'research/rotation_signals/*', 'research/schedule_context/*', 'research/stash/*', 'research/team_switch/*', 'research/trade-return/*', 'research/upside/*', 'research/warriors/*',
                           'scripts/*_study.py', 'docs/experiments.md', 'docs/learned-parameters.md',
                           'backend/courtside/learned*.py', 'backend/courtside/lab*.py'],
     ['tests/test_*_study.py', 'tests/test_learned*.py', 'tests/test_lab*.py']),
    ('season-monte-carlo', ['backend/courtside/season*.py', 'docs/season-v2.md', 'docs/season-calibration*.md'],
     ['tests/test_season*.py']),
    ('player-reads', ['backend/courtside/player_*.py', 'backend/courtside/card*.py', 'backend/courtside/role*.py',
                      'backend/courtside/upside*.py', 'backend/courtside/durability*.py',
                      'backend/courtside/games_missed*.py', 'backend/courtside/fraud*.py',
                      'backend/courtside/keep_cost*.py', 'docs/player-card.md', 'docs/role.md', 'docs/upside.md',
                      'docs/games-missed*.md', 'docs/fraud-watch.md', 'docs/keep-cost.md'],
     ['tests/test_player_*.py', 'tests/test_role*.py', 'tests/test_upside*.py', 'tests/test_durability*.py',
      'tests/test_games_missed*.py', 'tests/test_fraud*.py', 'tests/test_keep_cost*.py']),
    ('league-sim-autopilot', ['research/league_sim/*', 'backend/courtside/autopilot*.py',
                              'backend/courtside/free_moves*.py', 'backend/courtside/ops_sim*.py',
                              'docs/league-sim.md', 'docs/autopilot.md', 'docs/free-moves.md', 'docs/ops-sim.md'],
     ['tests/test_league_sim.py', 'tests/test_autopilot*.py', 'tests/test_free_moves*.py', 'tests/test_ops_sim*.py',
      'tests/test_rotating_spots.py']),
    ('espn-client', ['backend/espn/*', 'docs/espn-reads.md', 'docs/roster-swap.md', 'docs/resilience.md',
                     'docs/upstream-cozy.md', 'docs/upstream/*'],
     ['tests/test_espn_*.py', 'tests/test_lineup*.py', 'tests/test_roster_swap*.py', 'tests/test_waiver*.py',
      'tests/test_acquisition_limits.py', 'tests/test_auto_lineup*.py']),
    ('app-and-hosting', ['*'], ['tests/test_*.py']),
]


def module_paths() -> dict[str, str]:
    found = {}
    for path in (ROOT / 'backend').rglob('*.py'):
        if '__pycache__' in path.parts:
            continue
        parts = path.relative_to(ROOT / 'backend').with_suffix('').parts
        found['.'.join(parts[:-1] if parts[-1] == '__init__' else parts)] = path.relative_to(ROOT).as_posix()
    return found


def load_imports(path: Path, modules: dict[str, str]) -> set[str]:
    """Backend modules a file imports when it is loaded; imports inside functions run later and are skipped,
    except in conftest.py, whose autouse fixtures run before every test."""
    rel = path.relative_to(ROOT).as_posix()
    deep = path.name == 'conftest.py'
    package = next((m.rsplit('.', 1)[0] for m, p in modules.items() if p == rel), '')
    found: set[str] = set()

    def visit(nodes):
        for node in nodes:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)) and not deep:
                continue
            if isinstance(node, ast.Import):
                found.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ''
                if node.level:
                    parts = package.split('.')[:len(package.split('.')) - node.level + 1]
                    base = '.'.join(parts + ([node.module] if node.module else []))
                found.add(base)
                found.update(f'{base}.{a.name}' for a in node.names)
            for child in ('body', 'orelse', 'finalbody', 'handlers'):
                visit(getattr(node, child, []) or [])
    visit(ast.parse(path.read_text()).body)
    with_parents = set()
    for name in found & modules.keys():
        parts = name.split('.')
        with_parents.update('.'.join(parts[:i]) for i in range(1, len(parts) + 1))
    return with_parents & modules.keys()


DATA_NAME = re.compile(r"""['"]([\w.-]+\.(?:json|jsonl|md|csv))['"]""")


def data_files(path: Path) -> set[str]:
    """Files beside a module that it names in a string literal: a frozen model a loader may quietly treat as
    absent (returning None) instead of failing, so no test error would point at it."""
    names = set(DATA_NAME.findall(path.read_text(errors='ignore')))
    return {(path.parent / name).relative_to(ROOT).as_posix() for name in names if (path.parent / name).is_file()}


def closed(files: set[str], modules: dict[str, str]) -> set[str]:
    todo, out = [f for f in files if f.endswith('.py')], set(files)
    while todo:
        path = ROOT / todo.pop()
        out |= data_files(path)
        for module in load_imports(path, modules):
            if modules[module] not in out:
                out.add(modules[module])
                todo.append(modules[module])
    return out


def matches(path: str, globs) -> bool:
    return any(fnmatch.fnmatch(path, g) for g in globs)


def run_tests(tree: Path, tests: list[str]) -> tuple[set[str], str]:
    """The test files that fail in `tree`, and pytest's report. The tree is a git repo, as a checkout is."""
    if not (tree / '.git').exists():
        subprocess.run(['git', 'init', '-q'], cwd=tree, check=True)
        (tree / '.git/info/exclude').write_text('.data/\n.pytest.log\n__pycache__/\n')
    subprocess.run(['git', 'add', '-A'], cwd=tree, check=True)
    subprocess.run(['git', '-c', 'user.name=train', '-c', 'user.email=train@example.invalid', 'commit', '-q',
                    '--allow-empty', '-m', 'slice'], cwd=tree, check=True)
    env = {**os.environ, 'PYTHONPATH': 'backend', 'COURTSIDE_DATA_DIR': str(tree / '.data')}
    proc = subprocess.run([PYTHON, '-m', 'pytest', '-q', '-p', 'no:cacheprovider', '-rfE',
                           '--continue-on-collection-errors', *tests], cwd=tree, env=env, capture_output=True, text=True)
    (tree / '.pytest.log').write_text(proc.stdout[-500_000:])
    failed = {line.split()[1].split('::')[0] for line in proc.stdout.splitlines() if line.startswith(('FAILED', 'ERROR'))}
    if proc.returncode not in (0, 1) and not failed:
        failed = set(tests)
    return failed, proc.stdout


def missing_files(log: str, tree: Path, public: set[str], modules: dict[str, str]) -> set[str]:
    """Public files a failed run asked for: modules, scripts and research packages it could not import, and paths
    it could not open."""
    out: set[str] = set()
    names = re.findall(r"No module named '([\w.]+)'", log)
    names += [f'{module}.{name}' for name, module in re.findall(r"cannot import name '(\w+)' from '([\w.]+)'", log)]
    for name in names:
        prefix = name.replace('.', '/')
        candidates = {modules.get(name), f'scripts/{name}.py', f'tests/{name}.py', f'{prefix}.py', f'{prefix}/__init__.py'}
        # A package import brings its code; its docs and results arrive with the slice that owns them.
        out |= {c for c in candidates if c in public} | {f for f in public if f.startswith(prefix + '/')
                                                         and f.endswith('.py')}
    # Python's open() and Node's resolver word a missing file differently.
    for path in re.findall(r"(?:No such file or directory|Cannot find module): '([^']+)'", log):
        rel = path.removeprefix(str(tree.resolve()) + '/').removeprefix(str(tree) + '/').rstrip('/')
        out |= {f for f in public if f == rel or f.startswith(rel + '/')}
    return out


def write(tree: Path, files: set[str], markers) -> bool:
    snapshot, hits = export_public.build(sorted(files), markers)
    if hits:
        print(f'{tree.name}: gate FAIL {hits}')
        return False
    for rel, body in snapshot.items():
        dest = tree / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(body)
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--only', type=int, default=len(TRAIN))
    parser.add_argument('--start', type=int, default=1,
                        help='first slice to build; slices before it are taken from --from-tree')
    parser.add_argument('--from-tree', type=Path,
                        help="a finished slice tree (a git repo this script wrote), standing in for slice START - 1")
    args = parser.parse_args()
    public = set(export_public.snapshot_files()) - PUBLIC_OWNED
    modules = module_paths()
    markers = export_public.load_markers()
    if markers.missing:
        print('gate sources missing: ' + ', '.join(markers.missing))
        return 1
    tests_all = sorted(f for f in public if f.startswith('tests/test_') and f.endswith('.py'))
    held: set[str] = set()
    if args.start > 1:
        if not args.from_tree:
            parser.error('--start needs --from-tree')
        listed = subprocess.run(['git', 'ls-files'], cwd=args.from_tree, capture_output=True, text=True, check=True)
        held = set(listed.stdout.split()) - {DEFERRED}
    report = []
    for number, (slug, seeds, owned) in enumerate(TRAIN[:args.only], start=1):
        if number < args.start:
            continue
        before = set(held)
        last = number == len(TRAIN)
        # Tests that passed in an earlier slice run again, so a later slice cannot break one unseen.
        tests = sorted(t for t in tests_all if t in held or matches(t, owned))
        files = held | set(tests) | {f for f in public if matches(f, seeds) or matches(f, ALWAYS)}
        files = closed(files, modules) & public
        tree = args.out / f'{number}-{slug}'
        failed: set[str] = set()
        for _ in range(8):
            if not write(tree, files, markers):
                return 1
            failed, log = run_tests(tree, tests) if tests else (set(), '')
            wanted = (closed(missing_files(log, tree, public, modules), modules) & public) - files
            if not failed or not wanted:
                break
            files |= wanted
        # CI runs every test file in the tree, including ones pulled in only as imports for another test. Those
        # run once more here but pull in nothing: their missing code belongs to a later slice.
        tests = sorted(set(tests) | {f for f in files if f.startswith('tests/test_') and f.endswith('.py')})
        failed, _ = run_tests(tree, tests)
        if last and failed:
            print(f'{number} {slug}: {len(failed)} test files fail in the full snapshot: {sorted(failed)}')
            return 1
        # A failing test another test imports must ship (it is a helper) and is listed for CI to skip until the
        # slice that completes it; any other failing test moves to a later slice.
        helpers = {t for t in failed if any(re.search(rf'^\s*(from|import) {Path(t).stem}\b', (ROOT / o).read_text(), re.M)
                                            for o in tests if o != t)}
        for rel in failed - helpers:
            (tree / rel).unlink()
        files -= failed - helpers
        (tree / DEFERRED).write_text(''.join(f'{t}\n' for t in sorted(helpers)))
        held = files
        row = {'slice': number, 'slug': slug, 'files': len(files), 'added': len(files - before),
               'tests_passing': len(tests) - len(failed), 'deferred': len(failed - helpers),
               'skipped_helpers': sorted(helpers)}
        report.append(row)
        print(json.dumps(row))
    (args.out / 'train.json').write_text(json.dumps(report, indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main())
