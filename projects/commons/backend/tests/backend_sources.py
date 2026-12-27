"""The shared backend's production Python, for tests that ban a pattern everywhere."""
import ast
from collections.abc import Iterator
import os
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
_SKIPPED = frozenset({"tests", "node_modules", "__pycache__", "venv"})


def production_modules(mentioning: str) -> Iterator[tuple[str, ast.Module]]:
    """Each module whose source contains the text, parsed. The text only saves parsing the rest."""
    for directory, children, names in os.walk(BACKEND):
        children[:] = [name for name in children if name not in _SKIPPED and not name.startswith(".")]
        for name in names:
            if name.endswith(".py"):
                path = Path(directory, name)
                source = path.read_text(encoding="utf-8")
                if mentioning in source:
                    yield path.relative_to(BACKEND).as_posix(), ast.parse(source)
