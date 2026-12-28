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
        "    assert client.get('/.well-known/security.txt').status_code == 404\n"
        "    assert 'fastmcp' not in sys.modules and not main.cc_mcp_app.loaded\n"
        "    # First real agent route loads cc_mcp_app lazily and fails closed at 503 when unconfigured.\n"
        "    resp = client.get('/mcp')\n"
        "    assert resp.status_code == 503 and resp.headers.get('cache-control') == 'private, no-store'\n"
        "    assert main.cc_mcp_app.loaded and 'fastmcp' in sys.modules\n"
        "print('LAZY_MCP_OK')\n"
    )
    assert "LAZY_MCP_OK" in out


def test_lazy_agent_app_exits_fastmcp_lifespan_cleanly_across_tasks():
    out = _python(
        "import asyncio\n"
        "import httpx\n"
        "from fastmcp import FastMCP\n"
        "from lazy_mcp import LazyAgentApp\n"
        "async def run():\n"
        "    def factory():\n"
        "        m = FastMCP('test')\n"
        "        return m.http_app(path='/mcp', transport='streamable-http', stateless_http=True), ()\n"
        "    proxy = LazyAgentApp(factory)\n"
        "    async with httpx.AsyncClient(transport=httpx.ASGITransport(proxy), base_url='http://testserver') as ac:\n"
        "        assert (await ac.get('/.well-known/security.txt')).status_code == 404\n"
        "        assert not proxy.loaded\n"
        "        r1, r2 = await asyncio.gather(\n"
        "            ac.post('/mcp', json={'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {}}),\n"
        "            ac.post('/mcp', json={'jsonrpc': '2.0', 'id': 2, 'method': 'initialize', 'params': {}}),\n"
        "        )\n"
        "        assert proxy.loaded and r1.status_code in (200, 400, 406) and r2.status_code in (200, 400, 406)\n"
        "    # Closing from a different task than the first HTTP request must exit FastMCP's lifespan cleanly.\n"
        "    await proxy.aclose()\n"
        "    # Unknown websocket probes must close without loading FastMCP.\n"
        "    closed = []\n"
        "    ws_proxy = LazyAgentApp(factory)\n"
        "    async def send(msg): closed.append(msg)\n"
        "    async def recv(): return {'type': 'websocket.disconnect'}\n"
        "    await ws_proxy({'type': 'websocket', 'path': '/ws-probe'}, recv, send)\n"
        "    assert not ws_proxy.loaded and closed == [{'type': 'websocket.close', 'code': 1008}]\n"
        "asyncio.run(run())\n"
        "print('LIFESPAN_OK')\n"
    )
    assert "LIFESPAN_OK" in out


def test_skipped_optional_imports_still_work_later():
    _python("import slim_imports, httpx, jsonref\n"
            "import requests, httpx._main\n"
            "assert callable(httpx.main) and jsonref.requests is None\n"
            "assert jsonref.replace_refs({'a': {'$ref': '#/b'}, 'b': 1})['a'] == 1")
