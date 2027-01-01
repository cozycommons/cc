"""Remote MCP bridge for the SDK's checked-in action catalog."""
import json
from pathlib import Path
import re

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.tools import Tool, ToolResult
from jsonschema import Draft202012Validator
from mcp.types import ToolAnnotations
from referencing import Registry

from app_runtime.core import slug
from cc_mcp import server
from cc_mcp.apps_auth import caller_secret

CATALOG = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
MAX_BYTES = 256 * 1024
FAILED = "The Cozy App did not return a valid result. Check the app before retrying."
INVALID = "Invalid action arguments. Use the published input schema."


def tool_name(app, action):
    return f"{app.replace('-', '_')}_{action}"


def _make_client(*, transport=None):
    return httpx.AsyncClient(timeout=20, follow_redirects=False, transport=transport)


async def _post(url, token, body):
    headers = {
        "Authorization": "Bearer " + token,
        "X-Commons-Apps-Caller": caller_secret(),
        "Accept-Encoding": "identity",
        "Content-Type": "application/json",
    }
    try:
        async with _make_client() as client:
            async with client.stream("POST", url, headers=headers, content=body) as response:
                if response.status_code == 403:
                    raise ToolError("You do not have access to this Cozy App action.")
                if response.status_code != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                    raise ToolError(FAILED)
                data = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=4096):
                    if len(data) + len(chunk) > MAX_BYTES:
                        raise ToolError(FAILED)
                    data.extend(chunk)
        return json.loads(data)
    except (httpx.HTTPError, ValueError, RecursionError):
        raise ToolError(FAILED) from None


def app_provider(app, actions):
    origin = f"https://{slug(app)}.cozycommons.dev"
    validators = {}
    if app == "cc-app-edge" or not actions:
        raise ValueError("Invalid Cozy App catalog entry")
    for action, spec in actions.items():
        name = tool_name(app, action)
        if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_]*", action) or len(name) > 64:
            raise ValueError("Invalid Cozy App action name")
        schema = spec["inputSchema"]
        if schema.get("type") != "object":
            raise ValueError("Cozy App action inputs must be objects")
        Draft202012Validator.check_schema(schema)
        validators[name] = Draft202012Validator({**schema, "additionalProperties": False}, registry=Registry())

    def register(mcp, context):
        class AppTool(Tool):
            async def run(self, arguments):
                access = server.check_access(server.get_access_token(), provider, "edit")
                await context.signed_in_user(access)
                body = json.dumps(arguments, ensure_ascii=False).encode()
                if len(body) > MAX_BYTES or not validators[self.name].is_valid(arguments):
                    raise ToolError(INVALID)
                result = await _post(urls[self.name], access.token, body)
                return ToolResult(structured_content=result if isinstance(result, dict) else {"result": result})

        urls = {}
        for action, spec in actions.items():
            name = tool_name(app, action)
            urls[name] = f"{origin}/api/actions/{action}"
            mcp.add_tool(AppTool(
                name=name, description=spec["description"], parameters=validators[name].schema,
                annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True),
            ))

    provider = server.ToolProvider(
        app, register, dict.fromkeys(validators, "edit"),
        title=app.replace("-", " ").title(), description=f"Cozy App actions for {app}.", url=origin,
    )
    return provider
