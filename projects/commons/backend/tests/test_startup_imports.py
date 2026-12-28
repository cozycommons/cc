import os
from pathlib import Path
import subprocess
import sys

BACKEND = Path(__file__).resolve().parents[1]
# Each is needed by a few requests at most, or by none, and must not cost memory in every idle process.
DEFERRED = {"duckdb", "instaloader", "numpy", "pglast", "PIL", "psycopg", "pygments", "requests", "scipy", "twilio"}


def _python(code: str) -> str:
    env = {**os.environ, "SUPABASE_URL": "http://127.0.0.1:54321", "SUPABASE_SERVICE_KEY": "placeholder",
           "DICE_LOCAL_HARNESS": "1"}
    result = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return result.stdout


def test_api_starts_without_optional_libraries():
    loaded = set(_python("import main, sys; print(*sys.modules)").split())
    assert not loaded & DEFERRED


def test_skipped_optional_imports_still_work_later():
    _python("import slim_imports, httpx, jsonref\n"
            "import requests, httpx._main\n"
            "assert callable(httpx.main) and jsonref.requests is None\n"
            "assert jsonref.replace_refs({'a': {'$ref': '#/b'}, 'b': 1})['a'] == 1")
