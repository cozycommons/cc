#!/usr/bin/env python3
"""Slop lint: rules for the anti-patterns we keep correcting, checked on the lines a change adds.

    scripts/lint.py            # lines added since the merge base with origin/main, plus uncommitted work
    scripts/lint.py --all      # every line (existing debt; informational)

Each finding names the root cause and the fix. Old lines are not checked; clean them up when you touch them.
"""
from __future__ import annotations

import argparse
import ast
import io
import re
import subprocess
import sys
import tokenize
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CODE = ('backend/', 'scripts/')
JS = ('frontend/',)
AGENTS_MAX_LINES = 150

# The git user's first name counts as history too; read at run time so it never lives in this file.
_FIRST = subprocess.run(['git', 'config', 'user.name'], cwd=ROOT, capture_output=True, text=True).stdout.split()[:1]
HISTORY = re.compile(r'\bowner\b|\b20\d\d-\d\d-\d\d\b' + ''.join(rf'|\b{re.escape(n)}\b' for n in _FIRST), re.I)
BOUND_AT_LOAD = {'time.sleep', 'time.monotonic', 'time.time', 'datetime.now', 'datetime.utcnow', 'subprocess.run',
                 'subprocess.Popen', 'urllib.request.urlopen'}

RULES = {
    'history-comment': 'History in a comment: owner quotes, dates and study results go in docs/decisions/; keep the '
                       'comment to the contract that holds now, or delete it.',
    'bound-at-load': 'binds {name} when the module loads, so a clock or patch set later never reaches it. Default the '
                     'parameter to None and resolve it inside the function.',
    'swallowed-error': 'A catch-all that only passes or continues hides failures. Catch the specific exception, or '
                       'record it (a result field, a log line) before moving on.',
    'agents-history': 'AGENTS.md holds the current architecture and hard rules; put decision history (owner quotes, '
                      'dates, evidence) in docs/decisions/ and link it from the feature doc.',
    'agents-length': f'AGENTS.md is over {AGENTS_MAX_LINES} lines: move feature detail to docs/<feature>.md and keep '
                     'only what every task needs.',
}


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    rule: str
    detail: str = ''

    def __str__(self):
        message = RULES[self.rule].format(name=self.detail) if '{name}' in RULES[self.rule] else RULES[self.rule]
        return f'{self.path}:{self.line}: [{self.rule}] {message}'


def python_findings(path: str, text: str, added: set[int] | None) -> list[Finding]:
    """Findings on `added` lines (None: every line) of one Python file."""
    hit = (lambda line: True) if added is None else added.__contains__
    found = []
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
        tree = ast.parse(text)
    except (SyntaxError, tokenize.TokenError):
        return found
    docstrings = {id(node.body[0].value) for node in ast.walk(tree)
                  if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                  and node.body and isinstance(node.body[0], ast.Expr)
                  and isinstance(node.body[0].value, ast.Constant) and isinstance(node.body[0].value.value, str)}
    doc_lines = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and id(node) in docstrings:
            doc_lines.update(range(node.lineno, node.end_lineno + 1))
    lines = text.splitlines()
    for tok in tokens:
        if tok.type == tokenize.COMMENT and hit(tok.start[0]) and HISTORY.search(tok.string):
            found.append(Finding(path, tok.start[0], 'history-comment'))
    for number in sorted(doc_lines):
        if hit(number) and number <= len(lines) and HISTORY.search(lines[number - 1]):
            found.append(Finding(path, number, 'history-comment'))
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and hit(node.lineno):
            for default in [*node.args.defaults, *[d for d in node.args.kw_defaults if d is not None]]:
                name = ast.unparse(default)
                if name in BOUND_AT_LOAD:
                    found.append(Finding(path, node.lineno, 'bound-at-load', f'{node.name}(…={name})'))
        if isinstance(node, ast.ExceptHandler) and hit(node.lineno):
            broad = node.type is None or (isinstance(node.type, ast.Name) and node.type.id in ('Exception',
                                                                                               'BaseException'))
            if broad and all(isinstance(s, (ast.Pass, ast.Continue)) for s in node.body):
                found.append(Finding(path, node.lineno, 'swallowed-error'))
    return found


JS_COMMENT = re.compile(r'(^|\s)(//|/\*|\*\s)')


def js_findings(path: str, text: str, added: set[int] | None) -> list[Finding]:
    found = []
    for number, line in enumerate(text.splitlines(), 1):
        if added is not None and number not in added:
            continue
        match = JS_COMMENT.search(line)
        if match and HISTORY.search(line[match.start():]):
            found.append(Finding(path, number, 'history-comment'))
    return found


def agents_findings(text: str, added: set[int] | None) -> list[Finding]:
    found = [Finding('AGENTS.md', n, 'agents-history') for n, line in enumerate(text.splitlines(), 1)
             if (added is None or n in added) and re.search(r'\b20\d\d-\d\d-\d\d\b|“|”', line)]
    if len(text.splitlines()) > AGENTS_MAX_LINES:
        found.append(Finding('AGENTS.md', AGENTS_MAX_LINES + 1, 'agents-length'))
    return found


def lint_file(path: str, text: str, added: set[int] | None) -> list[Finding]:
    if path == 'AGENTS.md':
        return agents_findings(text, added)
    if path.endswith('.py') and path.startswith(CODE):
        return python_findings(path, text, added)
    if path.endswith(('.js', '.jsx', '.mjs')) and path.startswith(JS) and '/dist/' not in path:
        return js_findings(path, text, added)
    return []


def added_lines(base: str) -> dict[str, set[int]]:
    """{path: added line numbers} from the merge base to the working tree (committed and uncommitted)."""
    diff = subprocess.run(['git', 'diff', '-U0', '--no-color', base, '--'], cwd=ROOT, capture_output=True,
                          text=True, check=True).stdout
    untracked = subprocess.run(['git', 'ls-files', '--others', '--exclude-standard'], cwd=ROOT,
                               capture_output=True, text=True, check=True).stdout.split()
    # Diff headers are repository-relative even when Git runs inside Courtside.
    prefix = subprocess.check_output(['git', 'rev-parse', '--show-prefix'], cwd=ROOT, text=True).strip()
    out: dict[str, set[int]] = {}
    path = None
    for line in diff.splitlines():
        if line.startswith('+++ '):
            header = line[6:]
            path = header.removeprefix(prefix) if line != '+++ /dev/null' and header.startswith(prefix) else None
        elif line.startswith('@@') and path:
            start, _, count = re.match(r'@@ -\S+ \+(\d+)(,(\d+))?', line).groups()
            n = int(count) if count is not None else 1
            out.setdefault(path, set()).update(range(int(start), int(start) + n))
    for path in untracked:
        file = ROOT / path
        if file.is_file():
            out[path] = set(range(1, sum(1 for _ in file.open(errors='ignore')) + 2))
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--all', action='store_true', help='check every line, not just added ones')
    parser.add_argument('--base', default='origin/main')
    args = parser.parse_args(argv)
    if args.all:
        paths = subprocess.run(['git', 'ls-files'], cwd=ROOT, capture_output=True, text=True,
                               check=True).stdout.split()
        changed = {p: None for p in paths}
    else:
        base = subprocess.run(['git', 'merge-base', 'HEAD', args.base], cwd=ROOT, capture_output=True, text=True,
                              check=True).stdout.strip()
        changed = added_lines(base)
    findings = []
    for path, added in sorted(changed.items()):
        file = ROOT / path
        if file.is_file():
            findings += lint_file(path, file.read_text(errors='ignore'), added)
    for finding in findings:
        print(finding)
    if findings:
        print(f'\n{len(findings)} finding(s).', file=sys.stderr)
    return 1 if findings and not args.all else 0


if __name__ == '__main__':
    raise SystemExit(main())
