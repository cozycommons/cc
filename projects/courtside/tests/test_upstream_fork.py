"""Real Git merges prove the subtree boundary without contacting either remote."""
import importlib.util
from pathlib import Path
import subprocess

import pytest

SPEC = importlib.util.spec_from_file_location('pull_espn', Path(__file__).parents[1]/'scripts/pull_espn_upstream.py')
pull = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pull)


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True, stderr=subprocess.DEVNULL).strip()


def init(path):
    path.mkdir()
    git(path, 'init', '-b', 'feature')
    git(path, 'config', 'user.name', 'Synthetic')
    git(path, 'config', 'user.email', 'synthetic@example.test')


def commit(repo, message):
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', message)
    return git(repo, 'rev-parse', 'HEAD')


@pytest.mark.parametrize('conflict', [False, True])
def test_pull_merges_only_shared_espn_and_retains_local_files_and_cc_deletions(tmp_path, conflict):
    cc, local = tmp_path/'cc', tmp_path/'local'
    init(cc)
    espn = cc/'backend/espn'
    espn.mkdir(parents=True)
    (espn/'shared.py').write_text('value = 0\n')
    (espn/'cc_only.py').write_text('hosted = 0\n')
    (cc/'unrelated.py').write_text('outside_espn = True\n')
    commit(cc, 'upstream base')
    base = git(cc, 'subtree', 'split', '--prefix=backend/espn', 'HEAD')
    init(local)
    target = local
    (target/'shared.py').write_text('value = 1\n' if conflict else 'value = 0\n')
    (target/'local_only.py').write_text('local_sentinel = True\n')
    commit(local, 'private fork')
    git(local, 'fetch', str(cc), base)
    git(local, 'merge', '--allow-unrelated-histories', '-s', 'ours', '--no-ff', base, '-m', 'record source base')
    before = git(local, 'rev-parse', 'HEAD')
    (espn/'shared.py').write_text('value = 2\n')
    (espn/'cc_only.py').write_text('hosted = 2\n')
    (espn/'new_hosted.py').write_text('hosted = 3\n')
    commit(cc, 'upstream update')
    tip = git(cc, 'subtree', 'split', '--prefix=backend/espn', 'HEAD')
    git(local, 'fetch', str(cc), tip)
    assert pull.prepare(local, tip, base) == int(conflict)
    assert git(local, 'rev-parse', 'HEAD') == before  # Never commits the merge.
    assert git(local, 'rev-parse', 'MERGE_HEAD') == tip
    assert (target/'local_only.py').read_text() == 'local_sentinel = True\n'
    assert not (target/'cc_only.py').exists() and not (target/'new_hosted.py').exists()
    assert not (local/'unrelated.py').exists()
    if conflict:
        assert git(local, 'diff', '--name-only', '--diff-filter=U') == 'shared.py'
    else:
        assert (target/'shared.py').read_text() == 'value = 2\n'
    git(local, 'merge', '--abort')
    assert git(local, 'status', '--porcelain') == ''


def test_relocated_upstream_split_preserves_ancestry(tmp_path):
    cc = tmp_path / 'cc'
    init(cc)
    original = cc / pull.PREFIX
    original.mkdir(parents=True)
    (original / 'shared.py').write_text('value = 0\n')
    before = commit(cc, 'upstream base')
    base = pull.split_upstream(cc, before)

    relocated = cc / pull.UPSTREAM_PREFIX
    relocated.parent.mkdir(parents=True)
    original.rename(relocated)
    moved = commit(cc, 'move backend')
    assert pull.split_upstream(cc, moved) == base

    (relocated / 'shared.py').write_text('value = 1\n')
    (cc / 'outside.py').write_text('outside = True\n')
    updated = commit(cc, 'upstream update')
    split = pull.split_upstream(cc, updated)
    assert git(cc, 'rev-parse', f'{split}^') == base
    assert git(cc, 'ls-tree', '--name-only', split) == 'shared.py'
    assert git(cc, 'show', f'{split}:shared.py') == 'value = 1'
