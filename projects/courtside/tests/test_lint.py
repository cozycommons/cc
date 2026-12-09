"""The slop lint flags the anti-patterns on the lines a change adds, and nothing on clean code."""
import importlib.util
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('lint', Path(__file__).resolve().parents[1] / 'scripts' / 'lint.py')
lint = importlib.util.module_from_spec(spec)
sys.modules['lint'] = lint
spec.loader.exec_module(lint)

BAD = '''import time
def wait(delay, sleep=time.sleep):
    """Waits. Owner 2026-11-27 asked for this."""
    try:
        sleep(delay)  # owner: "make it faster"
    except Exception:
        pass
'''
GOOD = '''import time
def wait(delay, sleep=None):
    """Sleep `delay` seconds; tests pass `sleep`."""
    try:
        (sleep or time.sleep)(delay)  # A negative delay is a caller bug: let it raise.
    except ValueError as error:
        record(error)
'''


def rules(found):
    return sorted((f.line, f.rule) for f in found)


def test_each_anti_pattern_is_named_with_its_line():
    found = lint.lint_file('backend/courtside/x.py', BAD, None)
    assert rules(found) == [(2, 'bound-at-load'), (3, 'history-comment'), (5, 'history-comment'),
                            (6, 'swallowed-error')]
    assert any('wait(…=time.sleep)' in str(f) and 'Default the parameter to None' in str(f) for f in found)


def test_clean_code_and_untouched_lines_pass():
    assert lint.lint_file('backend/courtside/x.py', GOOD, None) == []
    assert lint.lint_file('backend/courtside/x.py', BAD, {1, 4}) == []      # Only unchanged lines flagged before.
    assert lint.lint_file('tests/test_x.py', BAD, None) == []               # Test scenarios may carry dates.


def test_js_comments_and_agents_md():
    js = "const a=1\n// owner, 2026-11-26: \"see the Orlando move\"\nconst url='https://x/2026-11-26'\n"
    assert rules(lint.lint_file('frontend/Field.jsx', js, None)) == [(2, 'history-comment')]
    agents = '# Courtside\n- Rule.\n- Owner 2026-11-27 said so.\n'
    assert rules(lint.lint_file('AGENTS.md', agents, {3})) == [(3, 'agents-history')]
    assert rules(lint.lint_file('AGENTS.md', '- x\n' * (lint.AGENTS_MAX_LINES + 1), set())) == [
        (lint.AGENTS_MAX_LINES + 1, 'agents-length')]
