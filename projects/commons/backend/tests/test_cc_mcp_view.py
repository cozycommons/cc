import json
from pathlib import Path

import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken
from mcp import McpError

from cc_mcp import commons_tools
from cc_mcp.commons_tools import VIEW_MIME_TYPE, VIEW_RESOURCE_URI
from cc_mcp.server import READ_SCOPE, build_server
from cc_mcp.view_spec import INVALID_SPEC, VIEW_SPEC_JSON_SCHEMA, validate_view_spec

WEB = Path(__file__).resolve().parents[2] / "web"
CASES = json.loads((WEB / "src/json-render/fixtures.json").read_text(encoding="utf-8"))
HARVEST = CASES[0]["spec"]
CSP_META = {"ui": {"csp": {"connectDomains": [], "resourceDomains": []}}}
STATIC_HTML = "<!doctype html><title>Cozy Commons View</title>"


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_shared_view_spec_examples(case):
    if case["valid"]:
        clean = validate_view_spec(case["spec"])
        assert clean == case["spec"]
        assert clean is not case["spec"]
        assert clean["elements"] is not case["spec"]["elements"]
    else:
        with pytest.raises(ValueError) as error:
            validate_view_spec(case["spec"])
        assert str(error.value) == INVALID_SPEC


def setup_server(monkeypatch, scopes, claims=None):
    token = AccessToken(token="test", client_id="test", scopes=scopes, claims=claims or {})
    monkeypatch.setattr("cc_mcp.server.get_access_token", lambda: token)
    return build_server(None, (commons_tools.provider,))


@pytest.mark.asyncio
async def test_mcp_view_resource_and_tool_wire_contract(monkeypatch, tmp_path, caplog):
    server = setup_server(monkeypatch, [READ_SCOPE])
    monkeypatch.setattr(commons_tools, "VIEW_STATIC_DIR", tmp_path)
    static = tmp_path / "static"
    static.mkdir()
    (static / "view-v1.html").write_text(STATIC_HTML, encoding="utf-8")

    async with Client(server) as client:
        tools = {tool.name: tool for tool in await client.list_tools()}
        tool = tools["render_view"]
        assert tool.meta["ui"]["resourceUri"] == VIEW_RESOURCE_URI
        assert tool.inputSchema["properties"]["spec"] == VIEW_SPEC_JSON_SCHEMA
        assert tool.annotations.model_dump(exclude_none=True) == {
            "readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False,
        }
        resources = await client.list_resources()
        assert [(str(resource.uri), resource.mimeType) for resource in resources] == [(VIEW_RESOURCE_URI, VIEW_MIME_TYPE)]
        [content] = await client.read_resource(VIEW_RESOURCE_URI)
        assert content.text == STATIC_HTML
        assert content.mimeType == VIEW_MIME_TYPE
        assert content.model_dump(by_alias=True)["_meta"] == CSP_META
        with pytest.raises(McpError, match="Unknown resource"):
            await client.read_resource("ui://commons/guessed.html")

        result = await client.call_tool("render_view", {"spec": HARVEST})
        assert result.structured_content == {"spec": HARVEST}
        [fallback] = result.content
        for line in ("Harvest", "Total: 12", "Name | Count", "Jo | 12", "Pears: 2.5 kg"):
            assert line in fallback.text.splitlines()

        private = "private-user-data"
        invalid = {"root": private, "elements": {private: {"type": private, "props": {}}}}
        with pytest.raises(ToolError, match="Invalid arguments for tool") as error:
            await client.call_tool("render_view", {"spec": invalid})
        assert private not in str(error.value)
        assert private not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(("scopes", "claims", "message"), [
    ([], {}, "Missing permission"),
    ([READ_SCOPE], {"_legacy_grants": {"trips": ["read"]}}, "approved before"),
])
async def test_mcp_view_denies_unscoped_and_legacy_connections(monkeypatch, scopes, claims, message):
    async with Client(setup_server(monkeypatch, scopes, claims)) as client:
        assert {tool.name for tool in await client.list_tools()} == {
            "whoami", "list_projects", "enable_project", "disable_project",
        }
        assert await client.list_resources() == []
        with pytest.raises(McpError, match=message):
            await client.read_resource(VIEW_RESOURCE_URI)
        with pytest.raises(ToolError, match=message):
            await client.call_tool("render_view", {"spec": HARVEST})


@pytest.mark.asyncio
async def test_mcp_view_development_fallback_and_unavailable(monkeypatch, tmp_path):
    server = setup_server(monkeypatch, [READ_SCOPE])
    monkeypatch.setattr(commons_tools, "VIEW_STATIC_DIR", tmp_path / "backend/cc_mcp")
    async with Client(server) as client:
        with pytest.raises(McpError, match="view is currently unavailable"):
            await client.read_resource(VIEW_RESOURCE_URI)
        dist = tmp_path / "web/dist-mcp-app"
        dist.mkdir(parents=True)
        (dist / "mcp-view.html").write_text(STATIC_HTML, encoding="utf-8")
        [content] = await client.read_resource(VIEW_RESOURCE_URI)
        assert content.text == STATIC_HTML


@pytest.mark.parametrize("count", [100, 101])
def test_collection_size_limits(count):
    table = {"root": "r", "elements": {"r": {"type": "Table", "props": {
        "columns": [{"key": "name", "label": "Name"}], "rows": [{}] * count,
    }}}}
    chart = {"root": "r", "elements": {"r": {"type": "BarChart", "props": {
        "data": [{"label": "Sample", "value": 2.5}] * count,
    }}}}
    for spec in (table, chart):
        if count == 100:
            assert validate_view_spec(spec) == spec
        else:
            with pytest.raises(ValueError, match=INVALID_SPEC):
                validate_view_spec(spec)


@pytest.mark.parametrize("count", [127, 128])
def test_element_count_limit(count):
    leaves = {str(i): {"type": "Divider", "props": {}} for i in range(count)}
    root = {"type": "Stack", "props": {}, "children": list(leaves)}
    spec = {"root": "r", "elements": {"r": root, **leaves}}
    if count == 127:
        assert validate_view_spec(spec) == spec
    else:
        with pytest.raises(ValueError, match=INVALID_SPEC):
            validate_view_spec(spec)


def test_utf8_byte_budget():
    rows = [{"name": "é" * 200} for _ in range(39)]
    table = {"root": "r", "elements": {"r": {"type": "Table", "props": {
        "columns": [{"key": "name", "label": "Name"}], "rows": rows,
    }}}}
    size = len(json.dumps(table, ensure_ascii=False, separators=(",", ":")).encode())
    rows[-1]["name"] += "a" * (16_384 - size)
    assert validate_view_spec(table) == table
    rows[-1]["name"] += "a"
    with pytest.raises(ValueError, match=INVALID_SPEC):
        validate_view_spec(table)


def test_expanded_numeric_table_exceeds_byte_budget():
    keys = ["a", "b", "c", "d", "e", "f", "g", "h"]
    table = {"root": "r", "elements": {"r": {"type": "Table", "props": {
        "columns": [{"key": k, "label": k} for k in keys],
        "rows": [{k: 1e15 for k in keys} for _ in range(100)],
    }}}}
    with pytest.raises(ValueError, match=INVALID_SPEC):
        validate_view_spec(table)


@pytest.mark.asyncio
async def test_safe_integer_bounds_preserve_exact_ids_and_reject_unsafe(monkeypatch):
    unsafe = {"root": "r", "elements": {"r": {"type": "Table", "props": {
        "columns": [{"key": "id", "label": "ID"}],
        "rows": [{"id": 9007199254740993}],
    }}}}
    with pytest.raises(ValueError, match=INVALID_SPEC):
        validate_view_spec(unsafe)
    with pytest.raises(ValueError, match=INVALID_SPEC):
        validate_view_spec({"root": "r", "elements": {"r": {"type": "BarChart", "props": {
            "data": [{"label": "Huge", "value": 1e20}],
        }}}})

    safe = {"root": "r", "elements": {"r": {"type": "Table", "props": {
        "columns": [{"key": "num", "label": "Num"}, {"key": "exact", "label": "Exact"}],
        "rows": [{"num": 9007199254740991, "exact": "9007199254740993"}],
    }}}}
    async with Client(setup_server(monkeypatch, [READ_SCOPE])) as client:
        result = await client.call_tool("render_view", {"spec": safe})
        assert result.structured_content == {"spec": safe}
        assert result.structured_content["spec"]["elements"]["r"]["props"]["rows"][0]["num"] == 9007199254740991
        [fallback] = result.content
        assert "9007199254740991 | 9007199254740993" in fallback.text.splitlines()
        with pytest.raises(ToolError, match="Invalid arguments for tool") as error:
            await client.call_tool("render_view", {"spec": unsafe})
        assert "9007199254740993" not in str(error.value)
