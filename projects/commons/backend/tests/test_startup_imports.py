import os
from pathlib import Path
import subprocess
import sys

BACKEND = Path(__file__).resolve().parents[1]
# Each is needed by a few requests at most, or by none, and must not cost memory in every idle process.
DEFERRED = {
    "beartype", "duckdb", "fastmcp", "griffe", "instaloader", "mcp", "mcp_validation",
    "numpy", "pglast", "PIL", "psycopg", "pygments", "requests", "scipy", "twilio",
}


def _python(code: str) -> str:
    env = {**os.environ, "SUPABASE_URL": "http://127.0.0.1:54321", "SUPABASE_SERVICE_KEY": "placeholder",
           "DICE_LOCAL_HARNESS": "1"}
    result = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return result.stdout


def test_api_starts_without_optional_libraries():
    loaded = set(_python("import main, sys; print(*sys.modules)").split())
    assert not loaded & DEFERRED


def test_unknown_paths_return_404_without_loading_fastmcp():
    out = _python(
        "import sys, main\n"
        "from fastapi.testclient import TestClient\n"
        "with TestClient(main.app) as client:\n"
        "    assert client.get('/').status_code == 200\n"
        "    assert client.get('/favicon.ico').status_code == 404\n"
        "    assert 'fastmcp' not in sys.modules and not main.cc_mcp_app.loaded\n"
        "    # First real agent route loads cc_mcp_app lazily and fails closed at 503 when unconfigured.\n"
        "    resp = client.get('/mcp')\n"
        "    assert resp.status_code == 503 and resp.headers.get('cache-control') == 'private, no-store'\n"
        "    assert main.cc_mcp_app.loaded and 'fastmcp' in sys.modules\n"
        "print('LAZY_MCP_OK')\n"
    )
    assert "LAZY_MCP_OK" in out


def test_skipped_optional_imports_still_work_later():
    _python("import slim_imports, httpx, jsonref\n"
            "import requests, httpx._main\n"
            "assert callable(httpx.main) and jsonref.requests is None\n"
            "assert jsonref.replace_refs({'a': {'$ref': '#/b'}, 'b': 1})['a'] == 1")
