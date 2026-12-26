from typing import Any
from uuid import UUID

from fastmcp.exceptions import ToolError
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

from admin.factory import REQUESTS, active_connection, active_grant, designated_account, request_result, validated_arguments
from commons_roles import user_role
from project_access import verified_email
from .server import READ_SCOPE, ToolProvider


def allows(client, user):
    try:
        return designated_account(user.id) and bool(verified_email(user)) and user_role(client, user.id) == 'member'
    except HTTPException:
        return False


def bound_connection(client, user, access):
    family = access.claims.get('_upstream_token_id') if access.claims else None
    if not family:
        raise ToolError('Connect using the dedicated Commons OAuth installation.')
    connection = active_connection(client, 'upstream_token_id', family)
    if not connection or connection['user_id'] != str(user.id):
        raise ToolError('The Commons OAuth connection is no longer active.')
    return connection


def granted_connection(client, user, access):
    connection = bound_connection(client, user, access)
    grant = active_grant(client, 'connection_id', connection['id'])
    if not grant:
        raise ToolError('Commons admin access has not been granted to this connection.')
    return grant


def register_tools(mcp, context):
    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def factory_admin_connection() -> dict:
        """Show this OAuth connection ID for a Commons administrator to grant or revoke."""
        access = context.need_scope(READ_SCOPE)
        user = await context.signed_in_user(access)
        connection = await run_in_threadpool(bound_connection, context.service_client, user, access)
        grant = await run_in_threadpool(active_grant, context.service_client, 'connection_id', connection['id'])
        return {'connection_id': connection['id'], 'granted': grant is not None}

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def factory_admin_prepare(operation: str, arguments: dict[str, Any]) -> dict:
        """Prepare a proposal for a Commons admin to import in Admin → Agents → Factory requests. No action runs. Use exact IDs and no secrets. For a Chat invite use project_add_member with arguments {project: 'chat', body: {email: '…', role: 'member'}}; the admin must confirm it separately."""
        access = context.need_scope(READ_SCOPE)
        user = await context.signed_in_user(access)
        grant = await run_in_threadpool(granted_connection, context.service_client, user, access)
        try:
            spec, clean = validated_arguments(operation, arguments)
        except HTTPException as error:
            raise ToolError(error.detail) from None
        return {
            'proposal': {'grant_id': grant['id'], 'operation': operation, 'arguments': clean},
            'requires_separate_confirmation': spec.sensitive,
            'review_url': 'https://cozycommons.dev/admin?section=factory',
        }

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def factory_admin_result(request_id: UUID) -> dict:
        """Read the outcome of a Commons admin's exact request for this connection. Never executes or approves an action."""
        access = context.need_scope(READ_SCOPE)
        user = await context.signed_in_user(access)
        client = context.service_client

        def read():
            grant = granted_connection(client, user, access)
            rows = (client.table(REQUESTS).select('id,outcome,result_enc').eq('id', str(request_id))
                    .eq('grant_id', grant['id']).limit(1).execute().data)
            if not rows:
                raise ToolError('Request not found for this grant.')
            return request_result(rows[0])

        return await run_in_threadpool(read)


provider = ToolProvider(
    'factory-admin', register_tools,
    {'factory_admin_connection': 'read', 'factory_admin_prepare': 'read', 'factory_admin_result': 'read'},
    title='Factory Admin', description='Connection identity and results of approved Commons admin requests.',
    url='https://cozycommons.dev/admin?section=factory', can_access=allows,
)
