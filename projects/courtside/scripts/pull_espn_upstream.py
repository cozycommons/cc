#!/usr/bin/env python3
"""Prepare an upstream merge in an isolated ESPN fork worktree; never push."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

REMOTE = 'cozy'
UPSTREAM = 'https://github.com/cozycommons/cc.git'
PREFIX = 'backend/espn'
UPSTREAM_PREFIX = 'projects/commons/backend/espn'
FORK = 'refs/heads/vendor/espn'


def git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(['git', '-C', str(repo), *args], text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=check)


def split_upstream(repo: Path, ref: str) -> str:
    git_dir = git(repo, 'rev-parse', '--absolute-git-dir').stdout.strip()
    with TemporaryDirectory(prefix='courtside-espn-split-') as directory:
        worktree = Path(directory)
        for prefix in (PREFIX, UPSTREAM_PREFIX):
            (worktree / prefix).mkdir(parents=True)
        git_args = (f'--git-dir={git_dir}', f'--work-tree={worktree}', 'subtree', 'split')
        if git(repo, 'cat-file', '-e', f'{ref}:{UPSTREAM_PREFIX}', check=False).returncode:
            return git(worktree, *git_args, f'--prefix={PREFIX}', ref).stdout.strip()

        moved = git(repo, 'log', '--first-parent', '--diff-filter=D', '-1', '--format=%H', ref, '--', f':(top){PREFIX}').stdout.strip()
        previous = git(repo, 'rev-parse', f'{moved}^1').stdout.strip()
        previous_split = git(worktree, *git_args, f'--prefix={PREFIX}', previous).stdout.strip()
        tree = git(repo, 'rev-parse', f'{ref}^{{tree}}').stdout.strip()
        # Seed the relocated subtree with its prior split so existing forks retain a merge base.
        message = (
            'Continue the ESPN split after the repository move\n\n'
            f'git-subtree-dir: {UPSTREAM_PREFIX}\n'
            f'git-subtree-mainline: {previous}\n'
            f'git-subtree-split: {previous_split}'
        )
        anchor = git(repo, 'commit-tree', tree, '-p', ref, '-m', message).stdout.strip()
        return git(worktree, *git_args, f'--prefix={UPSTREAM_PREFIX}', anchor).stdout.strip()


def prepare(repo: Path, split: str, previous: str) -> int:
    """Merge into the standalone ESPN fork, retaining local files and CC deletions."""
    if git(repo, 'status', '--porcelain').stdout:
        raise ValueError('Fork working tree must be clean before merging')
    branch = git(repo, 'branch', '--show-current').stdout.strip()
    if branch in {'', 'main', 'master'}:
        raise ValueError('Use an isolated feature branch for the ESPN fork merge')
    for descendant in (split, 'HEAD'):
        if git(repo, 'merge-base', '--is-ancestor', previous, descendant, check=False).returncode:
            raise ValueError('Expected ESPN ancestry missing; do not rewrite the fork point')
    if not git(repo, 'merge-base', '--is-ancestor', split, 'HEAD', check=False).returncode:
        print('ESPN fork already contains this upstream snapshot')
        return 0
    existing = set(git(repo, 'ls-tree', '-r', '--name-only', 'HEAD').stdout.splitlines())
    result = git(repo, 'merge', '--no-commit', '--no-ff', split, check=False)
    if result.returncode not in (0, 1):
        raise ValueError(result.stderr.strip() or 'ESPN merge failed')
    upstream = git(repo, 'ls-tree', '-r', '--name-only', split).stdout.splitlines()
    excluded = [name for name in upstream if name not in existing]
    if excluded:
        git(repo, 'rm', '-f', '--ignore-unmatch', '--', *excluded)
    unresolved = git(repo, 'diff', '--name-only', '--diff-filter=U').stdout.splitlines()
    print('Prepared isolated ESPN merge, not committed. Review new upstream ledger entries.')
    print('CC-only files retained as deleted:', len(excluded))
    print('Conflicts:', ', '.join(unresolved) or 'none')
    print('Abort in this fork worktree with git merge --abort.')
    return 1 if unresolved else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--worktree', type=Path, required=True,
                        help='new isolated fork checkout under ~/worktrees/courtside/')
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[1]
    if git(repo, 'status', '--porcelain').stdout:
        raise ValueError('Commit or set aside local edits before preparing a fork merge')
    if args.worktree.exists():
        raise ValueError('Choose a new fork worktree path; existing worktrees are never reused')
    config = json.loads((repo / 'docs/upstream/espn-fork.json').read_text())
    if REMOTE not in git(repo, 'remote').stdout.splitlines():
        git(repo, 'remote', 'add', REMOTE, UPSTREAM)
    if git(repo, 'remote', 'get-url', REMOTE).stdout.strip() != UPSTREAM:
        raise ValueError('Unexpected cozy remote URL')
    git(repo, 'remote', 'set-url', '--push', REMOTE, 'no-push://cozycommons/cc')
    git(repo, 'fetch', '--no-tags', REMOTE, 'main:refs/remotes/cozy/main')
    split = split_upstream(repo, 'refs/remotes/cozy/main')
    # The fork's tree is only backend/espn. Main's current, committed adaptations
    # seed the merge, while vendor ancestry remains outside main's rebase history.
    tree = git(repo, 'rev-parse', f'HEAD:./{PREFIX}').stdout.strip()
    if git(repo, 'rev-parse', '--verify', FORK, check=False).returncode:
        initial = git(repo, 'commit-tree', tree, '-p', config['reviewed_split'], '-m',
                      'Initialize private ESPN fork at the reviewed upstream snapshot').stdout.strip()
        git(repo, 'update-ref', FORK, initial)
    parent = git(repo, 'rev-parse', FORK).stdout.strip()
    seed = git(repo, 'commit-tree', tree, '-p', parent, '-m',
               'Seed ESPN pull from committed Courtside adaptations').stdout.strip()
    branch = 'sync/espn-' + split[:8] + '-' + seed[:8]
    git(repo, 'worktree', 'add', '-b', branch, str(args.worktree), seed)
    print('Fork worktree:', args.worktree)
    print('Seed commit for the reviewed patch:', seed)
    print('Courtside checkout is unchanged. Never push this fork to CC.')
    return prepare(args.worktree, split, config['reviewed_split'])


if __name__ == '__main__':
    raise SystemExit(main())
