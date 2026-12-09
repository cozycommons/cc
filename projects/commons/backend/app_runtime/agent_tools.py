"""Minimal sandbox tools on the existing OAuth connector; never accept credentials."""
import inspect
import os
from typing import Annotated, Literal
from uuid import UUID
from urllib.parse import urlsplit

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.tools import Tool
from fastmcp.server.middleware import Middleware
from mcp.types import ToolAnnotations
from pydantic import Field
from cc_mcp.server import ToolProvider, check_access
from .core import slug

def manager_url():
    value = os.environ.get('APPS_MANAGER_URL', '')
    parsed = urlsplit(value)
    if (parsed.scheme != 'https' or parsed.hostname != 'apps.cozycommons.dev' or parsed.username or parsed.password
            or parsed.port not in {None, 443} or parsed.path not in {'', '/'} or parsed.query or parsed.fragment):
        raise ToolError('Apps hosting is not configured. Ask the platform owner to finish setup.')
    return value.rstrip('/')


def caller_secret():
    # Proves to the manager that the request came from this backend, not just
    # from someone holding the user's Supabase token.
    value = os.environ.get('APPS_MANAGER_CALLER_SECRET', '')
    if len(value) < 32:
        raise ToolError('Apps hosting is not configured. Ask the platform owner to finish setup.')
    return value


async def request(token, method, path, data=None):
    try:
        async with httpx.AsyncClient(timeout=180, follow_redirects=False) as client:
            result = await client.request(method, manager_url() + path, json=data,
                headers={'Authorization': 'Bearer ' + token, 'X-Commons-Apps-Caller': caller_secret()})
        if result.status_code >= 300:
            messages = {401: 'Sign-in expired; reconnect your agent.', 403: 'Insufficient app permissions.',
                        400: 'The manifest owner and sole owner must retain ownership.',
                        404: 'App not found.', 409: 'App unavailable or idempotency key already used.',
                        422: 'Invalid Apps tool parameters.', 429: 'Apps is busy; retry with the same key.'}
            raise ToolError(messages.get(result.status_code, 'Apps manager is unavailable; retry with the same key.'))
        return result.json()
    except (httpx.HTTPError, ValueError):
        raise ToolError('Apps manager is unavailable; retry with the same key.') from None


def register_tools(mcp, context):
    arguments = {}

    class StrictAppArguments(Middleware):
        async def on_call_tool(self, context, call_next):
            allowed = arguments.get(context.message.name)
            if allowed is not None and set(context.message.arguments or {}) - allowed:
                raise ToolError('Unexpected Apps tool arguments; use the published schema.')
            return await call_next(context)

    mcp.add_middleware(StrictAppArguments())

    def app_tool(*, annotations):
        def register(function):
            arguments[function.__name__] = set(inspect.signature(function).parameters)
            tool = Tool.from_function(function, annotations=ToolAnnotations(**annotations))
            tool.parameters['additionalProperties'] = False
            mcp.add_tool(tool)
            return function
        return register

    async def access(level):
        from cc_mcp import server
        token = check_access(server.get_access_token(), provider, level)
        await context.signed_in_user(token)
        return token.token

    @app_tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def list_apps(details: bool = False) -> list:
        """List accessible apps, roles, routes and lifecycle status."""
        return await request(await access('read'), 'GET', '/api/apps?details=true' if details else '/api/apps')

    @app_tool(annotations={'readOnlyHint': False, 'openWorldHint': False})
    async def create_app(name: Annotated[str, Field(min_length=1, max_length=30)]) -> dict:
        """Create a persistent app workspace and local Git repository. Requires current Cozy Commons admin status.

        Ask the user before allocating an app. Repeating a name fails without replacing it.
        The default service starts on a private app route. Use ask_app to request app changes.
        """
        return await request(await access('edit'), 'POST', '/api/apps', {'name': name})

    @app_tool(annotations={'readOnlyHint': False, 'destructiveHint': True, 'openWorldHint': False})
    async def set_app_member(app: str, user: UUID, role: Literal['owner', 'contributor', 'member', 'none', 'viewer']) -> dict:
        """As owner, grant/revoke access using the exact Commons user UUID confirmed by the user.

        Contributors can read/change all app code and data. Revocation is not hostile-contributor eviction.
        """
        return await request(await access('edit'), 'PUT',
            f'/api/apps/{slug(app)}/members/{user}', {'role': role})

    @app_tool(annotations={'readOnlyHint': False, 'destructiveHint': True, 'openWorldHint': True})
    async def ask_app(app: str, instruction: Annotated[str, Field(min_length=1, max_length=16000)],
                      idempotency_key: Annotated[str, Field(min_length=1, max_length=128)]) -> dict:
        """Queue a Steward instruction as contributor or owner. Reuse the same key when retrying."""
        token = await access('edit')
        if not instruction.strip() or not idempotency_key.strip():
            raise ToolError('Instruction and idempotency key are required.')
        return await request(token, 'POST', f'/api/apps/{slug(app)}/steward',
                             {'instruction': instruction, 'idempotency_key': idempotency_key})

    @app_tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def app_status(app: str) -> dict:
        """Read app status. Steward request history is visible to contributors and owners."""
        return await request(await access('read'), 'GET', f'/api/apps/{slug(app)}/status')


provider = ToolProvider('apps', register_tools,
    {'list_apps': 'read', 'create_app': 'edit', 'set_app_member': 'edit',
     'ask_app': 'edit', 'app_status': 'read'},
    title='Apps', description='Cozy Commons app hosting and Steward requests.',
    url='https://apps.cozycommons.dev')
